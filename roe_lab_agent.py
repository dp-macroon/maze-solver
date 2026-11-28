#!/usr/bin/env python3
"""
TDS ROE Maze Universal Lab Agent v5.1 (Batch + Interactive + API Desk · Zero Dependencies)

Features:
- Mode A (Batch): Auto-probes /check schema, validates JSON locally (blocks NaN/Infinity),
  prunes invalid tests for free, and protects net marks.
- Mode B (Interactive): Auto-detects custom endpoints (e.g. /investigate), runs multi-step
  Python + live API() loop with persistent STATE, and submits SUBMIT_PAYLOAD.
- Mode C (--api-desk): 15-minute background worker for continuous API Desk requests.
- Persistent token-safe state saved to `.roe_lab_state.json` (never logs or saves tokens).
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import socket
import sys
import time
import traceback
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from typing import Any, Dict, List, Optional, Tuple

STATE_FILE = ".roe_lab_state.json"


def save_safe_state(lab_base: str, summary: Dict[str, Any]) -> None:
    """Persists non-sensitive lab investigation progress locally (never stores tokens/tickets)."""
    try:
        existing: Dict[str, Any] = {}
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                existing = json.load(f)
        existing[lab_base] = {**summary, "updated_at": time.strftime("%Y-%m-%d %H:%M:%S")}
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(existing, f, indent=2)
    except Exception:
        pass


def validate_payload(payload: Any, inferred_key: Optional[str] = None) -> Tuple[bool, Any, str]:
    """Validates JSON serializability, rejects NaN/Infinity, and enforces discovered top-level key."""
    if payload is None:
        return False, payload, "Payload is None."
    if inferred_key:
        if not isinstance(payload, dict):
            payload = {inferred_key: payload}
        elif inferred_key not in payload and len(payload) == 1:
            only_val = next(iter(payload.values()))
            if isinstance(only_val, (list, str, dict)):
                payload = {inferred_key: only_val}
    try:
        encoded = json.dumps(payload, allow_nan=False)
        if encoded in ("{}", "[]", '""', "null"):
            return False, payload, f"Payload is empty ({encoded})."
    except (TypeError, ValueError) as e:
        return False, payload, f"Invalid JSON payload (e.g., NaN/Infinity or non-serializable object): {e}"
    return True, payload, ""


def diagnose_http_error(status: int, resp: Any, url: str) -> str:
    if status == 401:
        return f"HTTP 401 Unauthorized on {url} — your lab ticket may have expired. Re-copy the example curl from the lab page."
    if status == 403:
        return f"HTTP 403 Forbidden on {url} — access denied for this action or lab."
    if status == 409:
        return f"HTTP 409 Conflict on {url} — no checks remaining or task already submitted."
    if status == 429:
        return f"HTTP 429 Rate Limited on {url} — slow down requests and retry shortly."
    if status == 0:
        return f"Network/Timeout error on {url}: {resp}"
    return f"HTTP {status} on {url}: {str(resp)[:260]}"


def http_json(
    url: str,
    payload: Any = None,
    bearer: str = "",
    timeout: int = 55,
    method: str = "POST",
    retries: int = 1,
) -> Tuple[int, Any]:
    method = method.upper()
    data = None
    if method != "GET":
        data = json.dumps(payload if payload is not None else {}, allow_nan=False).encode("utf-8")

    headers = {
        "Content-Type": "application/json",
        "User-Agent": "ROE-Universal-Lab-Agent/5.1",
    }
    if bearer:
        headers["Authorization"] = f"Bearer {bearer.strip()}"

    last_err = ""
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                try:
                    return resp.status, json.loads(raw)
                except json.JSONDecodeError:
                    return resp.status, {"raw": raw}
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = {"error": raw}
            if e.code in (429, 502, 503, 504) and attempt < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            return e.code, parsed
        except (urllib.error.URLError, TimeoutError, socket.timeout) as e:
            last_err = str(e)
            if attempt < retries:
                time.sleep(1.2 * (attempt + 1))
                continue
            return 0, {"error": f"Network/timeout error: {last_err}"}
    return 0, {"error": last_err or "Unknown network error"}


def request_aipipe_llm(system_prompt: str, user_prompt: str, aipipe_token: str, model: str = "gpt-4.1") -> Tuple[str, str]:
    routes = [
        ("openai", f"aipipe-openai/{model}", "https://aipipe.org/openai/v1/chat/completions", model),
        ("openai", "aipipe-openai/gpt-4.1-mini", "https://aipipe.org/openai/v1/chat/completions", "gpt-4.1-mini"),
        ("gemini", "aipipe-gemini/gemini-2.5-flash", "https://aipipe.org/geminiv1beta/models/gemini-2.5-flash:generateContent", "gemini-2.5-flash"),
        ("gemini", "aipipe-gemini/gemini-2.0-flash", "https://aipipe.org/geminiv1beta/models/gemini-2.0-flash:generateContent", "gemini-2.0-flash"),
        ("openai", "aipipe-openrouter/gpt-4.1-mini", "https://aipipe.org/openrouter/v1/chat/completions", "openai/gpt-4.1-mini"),
    ]
    seen_labels = set()
    errors: List[str] = []
    for kind, label, endpoint, mdl in routes:
        if label in seen_labels:
            continue
        seen_labels.add(label)
        try:
            if kind == "gemini":
                body = {
                    "systemInstruction": {"parts": [{"text": system_prompt}]},
                    "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                    "generationConfig": {"temperature": 0},
                }
                status, resp = http_json(endpoint, body, aipipe_token, timeout=75)
                if not (200 <= status < 300):
                    raise RuntimeError(f"HTTP {status}: {str(resp)[:180]}")
                parts = resp.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                txt = "".join(p.get("text", "") for p in parts).strip()
            else:
                body = {
                    "model": mdl,
                    "temperature": 0,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                }
                status, resp = http_json(endpoint, body, aipipe_token, timeout=75)
                if not (200 <= status < 300):
                    raise RuntimeError(f"HTTP {status}: {str(resp)[:180]}")
                txt = resp.get("choices", [{}])[0].get("message", {}).get("content", "").strip()
            if txt:
                return txt, label
            raise RuntimeError("Empty content")
        except Exception as e:
            errors.append(f"{label}: {e}")
    raise RuntimeError("All AI Pipe routes failed: " + " | ".join(errors))


def extract_code_block(text: str) -> Optional[str]:
    m = re.search(r"<CODE>([\s\S]*?)</CODE>", text, re.IGNORECASE)
    if m:
        code = m.group(1).strip()
        return re.sub(r"^```(?:python|py)?\s*|```$", "", code, flags=re.IGNORECASE).strip()
    m2 = re.search(r"```(?:python|py)\s*([\s\S]*?)```", text, re.IGNORECASE)
    if m2:
        return m2.group(1).strip()
    return None


def extract_quality(resp: Any) -> Optional[float]:
    if not isinstance(resp, dict):
        return None
    fb = resp.get("feedback") if isinstance(resp.get("feedback"), dict) else {}
    for q in (resp.get("quality"), fb.get("quality"), resp.get("score"), fb.get("score")):
        if isinstance(q, (int, float)):
            return float(q) / 100.0 if float(q) > 1.0 else float(q)
    return None


def check_passed(status: int, resp: Any) -> bool:
    if not (200 <= status < 300) or not isinstance(resp, dict):
        return False
    q = extract_quality(resp)
    if q is not None:
        fb = resp.get("feedback") if isinstance(resp.get("feedback"), dict) else {}
        inv = fb.get("invalid_tests") or []
        return q >= 0.99 or (q >= 0.90 and not inv)
    if resp.get("ok") is True or resp.get("pass") is True or resp.get("passed") is True or resp.get("valid") is True:
        return True
    checks = resp.get("checks")
    if isinstance(checks, list) and checks and all(isinstance(c, dict) and (c.get("ok") or c.get("pass") or c.get("passed")) for c in checks):
        return True
    return False


def prune_invalid_tests(payload: Any, invalid_1based: List[int]) -> Optional[Dict[str, Any]]:
    if not isinstance(payload, dict) or not isinstance(payload.get("tests"), list) or not invalid_1based:
        return None
    bad = set(int(i) for i in invalid_1based)
    kept = [t for idx, t in enumerate(payload["tests"], start=1) if idx not in bad]
    return {**payload, "tests": kept} if kept else None


def discover_files_dict(task_data: Any) -> Dict[str, Any]:
    if not isinstance(task_data, dict):
        return {}
    if isinstance(task_data.get("files"), dict):
        return task_data["files"]
    inner = task_data.get("task")
    if isinstance(inner, dict) and isinstance(inner.get("files"), dict):
        return inner["files"]
    return {}


def smart_preview(obj: Any, max_chars: int = 16000) -> str:
    def _trim(val: Any, path: str = "") -> Any:
        if isinstance(val, str):
            if len(val) > 2400:
                return val[:2400] + f"\n... [TRUNCATED {len(val)} chars total; full string is in TASK{path}]"
            return val
        if isinstance(val, list):
            if len(val) > 35:
                return val[:25] + [f"... [{len(val)} items total; full list is in TASK{path}]"]
            return [_trim(x, f"{path}[{i}]") for i, x in enumerate(val)]
        if isinstance(val, dict):
            return {k: _trim(v, f"{path}[{k!r}]") for k, v in val.items()}
        return val
    return json.dumps(_trim(obj), indent=2)[:max_chars]


def probe_lab_endpoints(base: str, ticket: str, http_fn) -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "mode": "batch", "hint": "", "inferred_key": None,
        "alt_endpoint": None, "alt_probe": None, "check_status": None, "check_resp": None,
    }
    try:
        st, resp = http_fn(f"{base}/check", {}, ticket)
        info["check_status"] = st
        info["check_resp"] = resp
        if 400 <= st < 500:
            err_code = str(resp.get("error") or "") if isinstance(resp, dict) else ""
            msg = str(resp.get("message") or "") if isinstance(resp, dict) else str(resp)
            info["hint"] = f"Empty-body /check probe (HTTP {st}, 0% cost): {json.dumps(resp)[:450]}"
            use_m = re.search(r"\buse\s+/?([a-z][a-z0-9_-]{2,24})\b", msg, re.IGNORECASE)
            if st in (404, 405) or err_code.lower() in ("bad_action", "not_found", "unsupported", "no_check", "use_investigate") or use_m:
                info["mode"] = "interactive"
                if use_m:
                    alt = use_m.group(1).strip("/")
                    if alt.lower() not in ("this", "that", "the", "your", "json", "csv", "post"):
                        info["alt_endpoint"] = alt
                        try:
                            st_a, resp_a = http_fn(f"{base}/{alt}", {}, ticket)
                            info["alt_probe"] = f"POST /{alt} {{}} -> HTTP {st_a}: {json.dumps(resp_a)[:450]}"
                            info["hint"] += f"\nEmpty-body /{alt} probe (HTTP {st_a}): {json.dumps(resp_a)[:450]}"
                        except Exception:
                            pass
            else:
                m = re.match(r"^bad_([a-z0-9_]+)$", err_code, re.IGNORECASE)
                if m and m.group(1).lower() not in ("request", "body", "json", "input", "action"):
                    info["inferred_key"] = m.group(1)
                    info["hint"] += f"  --> REQUIRED TOP-LEVEL JSON WRAPPER KEY: PAYLOAD = {{'{info['inferred_key']}': ...}}"
    except Exception:
        pass
    return info


def solve_interactive_lab(
    base: str, ticket: str, task_data: Any, aipipe_token: str, probe_info: Dict[str, Any],
    model: str = "gpt-4.1", max_steps: int = 8, http_fn=http_json, llm_fn=request_aipipe_llm, t0: Optional[float] = None,
) -> Dict[str, Any]:
    t0 = t0 or time.time()
    files_obj = discover_files_dict(task_data)
    alt_ep = probe_info.get("alt_endpoint")
    print(f"[Lab Agent v5.1] Interactive Mode (endpoint hint: /{alt_ep or 'custom'}, max {max_steps} steps)...")

    history: List[str] = []
    api_log: List[Dict[str, Any]] = []
    shared_state: Dict[str, Any] = {}
    last_route: str = model

    def make_api_caller():
        def API(endpoint: str, body: Optional[Dict[str, Any]] = None, method: str = "POST") -> Dict[str, Any]:
            ep = str(endpoint).strip()
            url = ep if ep.startswith("http") else f"{base}/{ep.lstrip('/')}"
            if method.upper() != "GET" and body is not None:
                ok_v, body, err_v = validate_payload(body)
                if not ok_v:
                    return {"status": 0, "ok": False, "data": {"error": f"Blocked invalid local body: {err_v}"}}
            try:
                st, resp = http_fn(url, body if body is not None else {}, ticket, method=method)
            except TypeError:
                st, resp = http_fn(url, body if body is not None else {}, ticket)
            api_log.append({"endpoint": ep, "method": method, "body": body, "status": st, "response": resp})
            print(f"[Lab Agent v5.1]   API {method} /{ep.lstrip('/')} -> HTTP {st} | {str(resp)[:150]}")
            return {"status": st, "ok": 200 <= st < 300, "data": resp}
        return API

    for step in range(1, max_steps + 1):
        print(f"[Lab Agent v5.1] Interactive step {step}/{max_steps}...")
        sys_prompt = (
            "You are an autonomous incident-response and forensics Python 3 agent for TDS ROE Maze Interactive Labs.\n"
            "Available globals: `TASK`, `FILES`, `STATE` (persistent dict), `API(endpoint, body=None, method='POST')`.\n"
            "Rules:\n"
            "1. Minimize paid API calls; respect any query budget in TASK.\n"
            "2. Never invent facts—verify root causes, IDs, and enums directly from TASK and API responses.\n"
            "3. Store findings in `STATE` and `print(...)` concise observations.\n"
            "4. When ready to submit, assign `SUBMIT_PAYLOAD = {...}` matching `/submit` schema.\n"
            "5. Return ONLY a `<CODE>...</CODE>` block of Python 3 stdlib code."
        )
        usr_prompt = (
            f"Lab API Base: {base}\n"
            + (f"Endpoint Hints:\n{probe_info.get('hint', '')}\n" if probe_info.get("hint") else "")
            + f"TASK:\n{smart_preview(task_data, 15000)}\n"
            + (f"\nPREVIOUS STEPS:\n" + "\n---\n".join(history[-5:]) if history else "")
            + f"\n\nStep {step}/{max_steps}: "
            + ("FINAL step — assign `SUBMIT_PAYLOAD = {...}`!" if step == max_steps else "Investigate via `API(...)` or assign `SUBMIT_PAYLOAD = {...}`.")
        )

        llm_text, used_route = llm_fn(sys_prompt, usr_prompt, aipipe_token, model)
        last_route = used_route
        code = extract_code_block(llm_text)
        if not code:
            history.append(f"Step {step}: No <CODE> block returned.")
            continue

        api_before = len(api_log)
        ns: Dict[str, Any] = {"TASK": task_data, "FILES": files_obj, "STATE": shared_state, "API": make_api_caller(), "BASE_URL": base}
        buf = io.StringIO()
        err_tb = ""
        try:
            with redirect_stdout(buf):
                exec(compile(code, f"<interactive_step_{step}>", "exec"), ns, ns)
        except Exception:
            err_tb = traceback.format_exc()[-1400:]

        stdout_txt = buf.getvalue().strip()
        new_calls = api_log[api_before:]

        if "SUBMIT_PAYLOAD" in ns and ns["SUBMIT_PAYLOAD"] is not None:
            ok_v, sub_payload, err_v = validate_payload(ns["SUBMIT_PAYLOAD"])
            if not ok_v:
                history.append(f"Step {step} LOCAL VALIDATION FAILED (0 API cost): {err_v}")
                continue
            st_s, sub_resp = http_fn(f"{base}/submit", sub_payload, ticket)
            print(f"[Lab Agent v5.1] POST /submit -> HTTP {st_s} | {str(sub_resp)[:240]}")
            save_safe_state(base, {"mode": "interactive", "steps": step, "submit_status": st_s})
            if 200 <= st_s < 300:
                return {"submitted": True, "mode": "interactive", "route": used_route, "steps": step, "seconds": round(time.time() - t0, 1), "submit_response": sub_resp}
            history.append(f"Step {step} SUBMIT FAILED: {diagnose_http_error(st_s, sub_resp, '/submit')}")
            continue

        obs = [f"Step {step}:"]
        if err_tb:
            obs.append(f"Python error:\n{err_tb}")
        if stdout_txt:
            obs.append(f"Output:\n{stdout_txt[:3500]}")
        if new_calls:
            obs.append("API calls:\n" + "\n".join(f"{c['method']} /{c['endpoint'].lstrip('/')} -> HTTP {c['status']}: {json.dumps(c['response'])[:1400]}" for c in new_calls[-6:]))
        history.append("\n".join(obs))
        save_safe_state(base, {"mode": "interactive", "steps": step, "state_keys": list(shared_state.keys())})

    return {"submitted": False, "mode": "interactive", "steps": max_steps, "route": last_route, "last_observation": history[-1][:1200] if history else ""}


def solve_any_lab(
    base_url: str, ticket: str, aipipe_token: str, schema_hint: str = "",
    max_attempts: int = 2, model: str = "gpt-4.1", http_fn=http_json, llm_fn=request_aipipe_llm,
) -> Dict[str, Any]:
    t0 = time.time()
    base = base_url.rstrip("/")
    print(f"\n[Lab Agent v5.1] 1/4 POST {base}/task ...")
    st_t, task_data = http_fn(f"{base}/task", {}, ticket)
    if not (200 <= st_t < 300):
        raise RuntimeError(diagnose_http_error(st_t, task_data, f"{base}/task"))

    probe_info = probe_lab_endpoints(base, ticket, http_fn)
    inferred_key: Optional[str] = probe_info.get("inferred_key")
    if not schema_hint and probe_info.get("hint"):
        schema_hint = probe_info["hint"]

    if probe_info.get("mode") == "interactive":
        return solve_interactive_lab(base, ticket, task_data, aipipe_token, probe_info, model=model, max_steps=8, http_fn=http_fn, llm_fn=llm_fn, t0=t0)

    best_payload: Optional[Any] = None
    best_quality: float = -1.0
    best_route: str = model
    feedback = ""
    files_obj = discover_files_dict(task_data)

    for attempt in range(1, max_attempts + 1):
        print(f"[Lab Agent v5.1] 2/4 Generating & locally validating solver (attempt {attempt}/{max_attempts})...")
        sys_prompt = (
            "You are a fast, ultra-accurate Python 3 problem-solving agent for TDS ROE Maze Lab APIs.\n"
            "Globals: `TASK` and `FILES`. Return ONLY `<CODE>...</CODE>` (stdlib only) assigning `PAYLOAD = {...}`.\n"
            "1. Read all rules/constraints in `TASK` and `assert` your reference function on any examples.\n"
            "2. Never output NaN/Infinity; round floats cleanly.\n"
            "3. For test-generation labs: pack diverse boundary/off-by-one/tier-transition tests up to `max_tests`.\n"
            "4. For forecasting/optimization labs (e.g. Food stall): account for right-censored demand on stockout rows (sold==prepared), "
            "order at the Newsvendor critical fractile q* = unit_margin / (unit_margin + waste_cost), enforce slot capacities, "
            "and use local holdout validation (0% check cost)."
        )
        usr_prompt = (
            f"Lab API Base: {base}\n"
            + (f"Schema Hint: {schema_hint}\n" if schema_hint else "")
            + f"TASK:\n{smart_preview(task_data, 16000)}\n"
            + (f"\nPREVIOUS FEEDBACK:\n{feedback}\n" if feedback else "")
        )

        llm_text, used_route = llm_fn(sys_prompt, usr_prompt, aipipe_token, model)
        code = extract_code_block(llm_text)
        if not code:
            feedback = "Return ONLY a <CODE>...</CODE> block defining `PAYLOAD = {...}`."
            continue

        ns: Dict[str, Any] = {"TASK": task_data, "FILES": files_obj}
        buf = io.StringIO()
        try:
            with redirect_stdout(buf):
                exec(compile(code, "<lab_agent_v5>", "exec"), ns, ns)
            if "PAYLOAD" not in ns:
                raise KeyError("Code did not assign `PAYLOAD = {...}`")
            ok_v, payload, err_v = validate_payload(ns["PAYLOAD"], inferred_key)
            if not ok_v:
                raise ValueError(err_v)
        except Exception:
            feedback = f"Local Python/validation error (0% check cost):\n{traceback.format_exc()[-1400:]}"
            print(f"[Lab Agent v5.1]   Local validation caught error on attempt {attempt} (0% cost), retrying...")
            continue

        st_c, chk_resp = http_fn(f"{base}/check", payload, ticket)
        q = extract_quality(chk_resp)
        fb = chk_resp.get("feedback") if isinstance(chk_resp, dict) and isinstance(chk_resp.get("feedback"), dict) else {}
        chk_meta = chk_resp.get("checks") if isinstance(chk_resp, dict) and isinstance(chk_resp.get("checks"), dict) else {}
        print(f"[Lab Agent v5.1] 3/4 POST /check -> HTTP {st_c} | quality={q} | {str(chk_resp)[:200]}")
        save_safe_state(base, {"mode": "batch", "attempt": attempt, "quality": q, "status": st_c})

        if st_c in (404, 405) or (isinstance(chk_resp, dict) and str(chk_resp.get("error", "")).lower() == "bad_action"):
            probe_info["mode"] = "interactive"
            return solve_interactive_lab(base, ticket, task_data, aipipe_token, probe_info, model=model, max_steps=8, http_fn=http_fn, llm_fn=llm_fn, t0=t0)

        if st_c == 409 or (isinstance(chk_resp, dict) and chk_resp.get("error") == "no_checks"):
            if best_payload is None:
                best_payload, best_quality, best_route = payload, 0.01, used_route
            break

        if q is not None and q > best_quality:
            best_quality, best_payload, best_route = q, payload, used_route

        survivors, invalid_tests = fb.get("survivors"), fb.get("invalid_tests")
        if 200 <= st_c < 300 and isinstance(survivors, list) and len(survivors) == 0 and isinstance(invalid_tests, list) and invalid_tests:
            pruned = prune_invalid_tests(payload, invalid_tests)
            if pruned:
                st_s, sub_resp = http_fn(f"{base}/submit", pruned, ticket)
                if 200 <= st_s < 300:
                    return {"submitted": True, "route": used_route, "seconds": round(time.time() - t0, 1), "pruned_invalid": invalid_tests, "submit_response": sub_resp}

        if check_passed(st_c, chk_resp):
            st_s, sub_resp = http_fn(f"{base}/submit", payload, ticket)
            if not (200 <= st_s < 300):
                raise RuntimeError(diagnose_http_error(st_s, sub_resp, f"{base}/submit"))
            return {"submitted": True, "route": used_route, "seconds": round(time.time() - t0, 1), "quality": q, "submit_response": sub_resp}

        checks_left = chk_meta.get("checks_left")
        next_cost = chk_meta.get("next_cost", 0.0)
        left_mult = chk_meta.get("left", 1.0)
        if best_payload is not None and best_quality >= 0.25:
            if checks_left == 0 or (isinstance(next_cost, (int, float)) and (next_cost >= 0.10 or best_quality * left_mult >= max(0.0, left_mult - next_cost))):
                st_s, sub_resp = http_fn(f"{base}/submit", best_payload, ticket)
                if 200 <= st_s < 300:
                    return {"submitted": True, "route": best_route, "seconds": round(time.time() - t0, 1), "quality": best_quality, "submit_response": sub_resp}

        feedback = f"{diagnose_http_error(st_c, chk_resp, '/check')}\nRefine previous code:\n{code[:1200]}"

    if best_payload is not None and best_quality > 0:
        st_s, sub_resp = http_fn(f"{base}/submit", best_payload, ticket)
        if 200 <= st_s < 300:
            return {"submitted": True, "route": best_route, "seconds": round(time.time() - t0, 1), "quality": best_quality, "submit_response": sub_resp}

    return {"submitted": False, "attempts": max_attempts, "best_quality": best_quality, "last_feedback": feedback}


def run_api_desk_worker(
    base_url: str,
    ticket: str,
    aipipe_token: str,
    model: str = "gpt-4.1",
    duration_sec: int = 930,
    poll_interval: float = 4.0,
    http_fn=http_json,
    llm_fn=request_aipipe_llm,
) -> None:
    """
    Long-running background worker for API Desk (15-minute stream).
    Polls /task, solves each incoming request with Python + AI Pipe,
    validates JSON, and submits continuously until time expires or server signals completion.
    """
    base = base_url.rstrip("/")
    deadline = time.time() + duration_sec
    solved_ids = set()
    print(f"[API Desk Worker] Started for {base} (running up to {duration_sec // 60}m)...")

    while time.time() < deadline:
        st, task_data = http_fn(f"{base}/task", {}, ticket)
        if not (200 <= st < 300):
            print(f"[API Desk Worker] {diagnose_http_error(st, task_data, f'{base}/task')}")
            if st in (401, 403, 410):
                break
            time.sleep(poll_interval)
            continue

        if isinstance(task_data, dict) and (task_data.get("done") or task_data.get("finished")):
            print("[API Desk Worker] Server signaled completion!")
            break

        req_id = (
            str(task_data.get("id") or task_data.get("request_id") or hash(json.dumps(task_data, sort_keys=True)))
            if isinstance(task_data, dict)
            else str(time.time())
        )
        if req_id in solved_ids:
            time.sleep(poll_interval)
            continue

        try:
            sys_p = (
                "You are an ultra-fast Python 3 worker answering live API Desk requests. "
                "Return ONLY `<CODE>...</CODE>` (stdlib only) assigning `PAYLOAD = {...}` matching the response schema in `TASK`."
            )
            usr_p = f"TASK:\n{smart_preview(task_data, 12000)}"
            llm_text, route = llm_fn(sys_p, usr_p, aipipe_token, model)
            code = extract_code_block(llm_text)
            if not code:
                time.sleep(poll_interval)
                continue
            ns: Dict[str, Any] = {"TASK": task_data, "FILES": discover_files_dict(task_data)}
            exec(compile(code, "<api_desk>", "exec"), ns, ns)
            ok_v, payload, err_v = validate_payload(ns.get("PAYLOAD"))
            if not ok_v:
                print(f"[API Desk Worker] Skipped invalid payload: {err_v}")
                time.sleep(poll_interval)
                continue
            st_s, sub_resp = http_fn(f"{base}/submit", payload, ticket)
            print(f"[API Desk Worker] req={req_id[:12]} via {route} -> HTTP {st_s} | {str(sub_resp)[:180]}")
            if 200 <= st_s < 300:
                solved_ids.add(req_id)
        except Exception as e:
            print(f"[API Desk Worker] Error on req={req_id[:12]}: {e}")

        time.sleep(poll_interval)


def parse_any_lab_input(raw: str) -> Tuple[str, str]:
    url_m = re.search(r"https?://[^\s'\"]+/maze/api/lab/[a-z0-9_-]+", raw, re.IGNORECASE)
    tok_m = re.search(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", raw)
    if not url_m or not tok_m:
        raise ValueError("Could not find both a `/maze/api/lab/<name>` URL and an `eyJ...` ticket.")
    return url_m.group(0), tok_m.group(0)


def interactive_loop(aipipe_token: str, model: str, max_attempts: int) -> None:
    print("=" * 68)
    print("  TDS ROE Maze — Universal Lab Agent v5.1 (Batch + Interactive)")
    print("=" * 68)
    print("Paste ANY lab's example curl command and press Enter (type 'quit' to exit).\n")
    while True:
        try:
            line = input("Paste lab curl command (or 'quit') > ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nExiting.")
            return
        if not line:
            continue
        if line.lower() in ("q", "quit", "exit"):
            return
        try:
            base, ticket = parse_any_lab_input(line)
            res = solve_any_lab(base, ticket, aipipe_token, max_attempts=max_attempts, model=model)
            print("Result:", json.dumps(res, indent=2)[:700], "\n")
        except Exception as e:
            print(f"[Error] {e}\n")


def run_self_tests() -> None:
    # 1. Payload validation (NaN rejection + wrapper key)
    ok_nan, _, err_nan = validate_payload({"x": float("nan")})
    assert not ok_nan and ("NaN" in err_nan or "JSON" in err_nan)
    ok_wrap, wrapped, _ = validate_payload([{"a": 1}], inferred_key="plan")
    assert ok_wrap and wrapped == {"plan": [{"a": 1}]}

    # 2. Mode A (Batch)
    submitted_a = {}
    def mock_http_a(url: str, payload: Any, bearer: str, timeout: int = 55, method: str = "POST"):
        if url.endswith("/task"):
            return 200, {"lab": "forecast_test", "task": {"files": {"data.csv": "item,price\na,10\nb,25"}}}
        if url.endswith("/check") and payload == {}:
            return 400, {"error": "bad_plan", "message": "Send plan."}
        if url.endswith("/check"):
            ok = isinstance(payload, dict) and payload.get("plan", [{}])[0].get("quantity") == 35
            return 200, {"quality": 1.0 if ok else 0.0, "ok": ok}
        if url.endswith("/submit"):
            submitted_a.update(payload)
            return 200, {"ok": True, "marks": 4}
        return 404, {}

    def mock_llm_a(sys_p: str, usr_p: str, token: str, model: str):
        return "<CODE>rows=FILES['data.csv'].splitlines()[1:]; PAYLOAD=[{'quantity': sum(int(r.split(',')[1]) for r in rows)}]</CODE>", "mock"

    base_a, tok = parse_any_lab_input("curl -X POST https://tds-network-games.sanand.workers.dev/maze/api/lab/forecast/task -H 'Authorization: Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig1234567890'")
    out_a = solve_any_lab(base_a, tok, "tok", http_fn=mock_http_a, llm_fn=mock_llm_a)
    assert out_a["submitted"] is True and submitted_a["plan"][0]["quantity"] == 35

    # 3. Mode B (Interactive)
    submitted_b = {}
    step_n = {"n": 0}
    def mock_http_b(url: str, payload: Any, bearer: str, timeout: int = 55, method: str = "POST"):
        if url.endswith("/task"):
            return 200, {"lab": "incident", "task": {"brief": "Call /investigate then /submit."}}
        if url.endswith("/check"):
            return 400, {"error": "bad_action", "message": "Use investigate for the incident."}
        if url.endswith("/investigate") and payload == {}:
            return 400, {"error": "bad_query", "message": "Provide service."}
        if url.endswith("/investigate"):
            return 200, {"logs": ["ERROR db pool exhausted"]}
        if url.endswith("/submit"):
            submitted_b.update(payload)
            return 200, {"ok": True, "gained": 3.5}
        return 404, {}

    def mock_llm_b(sys_p: str, usr_p: str, token: str, model: str):
        step_n["n"] += 1
        if step_n["n"] == 1:
            return "<CODE>r = API('investigate', {'service': 'db'}); STATE['logs'] = r['data']['logs']; print(STATE['logs'])</CODE>", "mock"
        return "<CODE>SUBMIT_PAYLOAD = {'root_cause': 'db pool exhausted'}</CODE>", "mock"

    base_b, tok = parse_any_lab_input("curl -X POST https://tds-network-games.sanand.workers.dev/maze/api/lab/incident/task -H 'Authorization: Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig1234567890'")
    out_b = solve_any_lab(base_b, tok, "tok", http_fn=mock_http_b, llm_fn=mock_llm_b)
    assert out_b["submitted"] is True and out_b["mode"] == "interactive" and submitted_b["root_cause"] == "db pool exhausted"

    # 4. Error diagnostics
    assert "expired" in diagnose_http_error(401, {}, "/task").lower()
    assert "Network/Timeout" in diagnose_http_error(0, "timed out", "/task")

    print("ALL roe_lab_agent.py v5.1 TESTS PASSED! (Validation + Batch + Interactive + Error Diagnostics)")


def main() -> None:
    ap = argparse.ArgumentParser(description="TDS ROE Maze Universal Lab Agent v5.1")
    ap.add_argument("--base", help="Lab API base URL")
    ap.add_argument("--ticket", help="Bearer ticket JWT")
    ap.add_argument("--curl", help="Full example curl command from any lab page")
    ap.add_argument("--schema", default="", help="Optional /check schema hint")
    ap.add_argument("--aipipe-token", default=os.environ.get("AIPIPE_TOKEN", ""), help="AI Pipe token")
    ap.add_argument("--model", default="gpt-4.1", help="Primary AI Pipe model")
    ap.add_argument("--attempts", type=int, default=2, help="Max /check attempts in batch mode")
    ap.add_argument("--test", action="store_true", help="Run built-in self-test suite")
    ap.add_argument("--api-desk", action="store_true", help="Run 15-minute background worker for API Desk")
    args = ap.parse_args()

    if args.test:
        run_self_tests()
        return

    token = args.aipipe_token.strip() or input("Paste your AI Pipe token (from https://aipipe.org/login): ").strip()
    if not token:
        sys.exit("AI Pipe token is required.")

    if args.api_desk and (args.curl or (args.base and args.ticket)):
        base, ticket = parse_any_lab_input(args.curl) if args.curl else (args.base, args.ticket)
        run_api_desk_worker(base, ticket, token, model=args.model)
        return

    if args.curl or (args.base and args.ticket):
        base, ticket = parse_any_lab_input(args.curl) if args.curl else (args.base, args.ticket)
        res = solve_any_lab(base, ticket, token, schema_hint=args.schema, max_attempts=args.attempts, model=args.model)
        print(json.dumps(res, indent=2))
    else:
        interactive_loop(token, args.model, args.attempts)


if __name__ == "__main__":
    main()
