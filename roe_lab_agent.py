#!/usr/bin/env python3
"""
TDS ROE Maze Universal Lab Agent v4.0 (Dual-Mode: Batch + Interactive Investigation · Zero Dependencies)

Designed for the 45-minute ROE: leave ONE terminal open in interactive mode (`python roe_lab_agent.py`),
paste the "Copy an example command" curl line from ANY Lab page (bugs, forecast, incident, or any unseen
Sunday lab), and hit Enter.

How v4.0 adapts automatically to ANY unseen lab:
  1. Mode A (Batch / Optimization / Testing Labs — e.g., bugs, forecast):
     Auto-probes /check schema at 0% cost, writes & locally self-tests Python solver, uses cost-guarded
     checks (default 2 checks max), prunes invalid tests for free, and submits the best net-score payload.
  2. Mode B (Interactive / Multi-Step / Custom-Endpoint Labs — e.g., incident):
     Automatically triggers whenever /check returns `bad_action` / `Use <endpoint>` / 404 / 405, or TASK
     describes interactive tools/actions. Probes discovered endpoints at 0% cost, runs a multi-step
     Python + Live API (`API(endpoint, body)`) investigation loop, analyzes evidence in Python, and
     submits `SUBMIT_PAYLOAD` to `/submit` (auto-fixing any HTTP 400 schema feedback).

Quick Start:
  export AIPIPE_TOKEN="eyJ..."          # Windows PowerShell: $env:AIPIPE_TOKEN="eyJ..."
  python roe_lab_agent.py               # Interactive mode: paste ANY lab's example curl & press Enter!
  python roe_lab_agent.py --curl '...'  # One-shot mode
  python roe_lab_agent.py --test        # Built-in self-test suite (Mode A + Mode B)
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from typing import Any, Dict, List, Optional, Tuple


def http_json(url: str, payload: Any, bearer: str, timeout: int = 55) -> Tuple[int, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else b"{}"
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {bearer.strip()}",
            "User-Agent": "ROE-Universal-Lab-Agent/4.0",
        },
    )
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
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, {"error": raw}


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
    """Keeps 100% of rules, enums, constraints, and examples intact; only trims giant data blobs."""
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
    """
    Zero-cost endpoint & schema discovery:
    - Calls POST /check with {} (HTTP 400 costs 0% checks).
    - Detects whether this is a standard batch lab (e.g. bad_plan, bad_tests) OR an interactive lab
      (e.g. bad_action / "Use investigate..." / HTTP 404/405).
    - If an alternate action endpoint (like `investigate`) is mentioned, probes that endpoint with {} too!
    """
    info: Dict[str, Any] = {
        "mode": "batch",
        "hint": "",
        "inferred_key": None,
        "alt_endpoint": None,
        "alt_probe": None,
        "check_status": None,
        "check_resp": None,
    }
    try:
        st, resp = http_fn(f"{base}/check", {}, ticket)
        info["check_status"] = st
        info["check_resp"] = resp
        if 400 <= st < 500:
            err_code = str(resp.get("error") or "") if isinstance(resp, dict) else ""
            msg = str(resp.get("message") or "") if isinstance(resp, dict) else str(resp)
            info["hint"] = f"Empty-body /check probe (HTTP {st}, 0% cost): {json.dumps(resp)[:450]}"

            # Detect interactive / non-standard /check labs (like `incident`: "bad_action", "Use investigate for the incident.")
            use_m = re.search(r"\buse\s+/?([a-z][a-z0-9_-]{2,24})\b", msg, re.IGNORECASE)
            if (
                st in (404, 405)
                or err_code.lower() in ("bad_action", "not_found", "unsupported", "no_check", "use_investigate")
                or use_m
            ):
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
    base: str,
    ticket: str,
    task_data: Any,
    aipipe_token: str,
    probe_info: Dict[str, Any],
    model: str = "gpt-4.1",
    max_steps: int = 8,
    http_fn=http_json,
    llm_fn=request_aipipe_llm,
    t0: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Mode B: Autonomous Multi-Step Interactive / Investigation Lab Agent.
    Gives Python live `API(endpoint, body)` access so it can query `/investigate` (or any endpoint
    described in TASK), inspect logs/metrics/traces in Python, deduce the exact answer, and submit
    `SUBMIT_PAYLOAD` to `/submit` (with automatic HTTP 400 schema self-correction).
    """
    t0 = t0 or time.time()
    files_obj = discover_files_dict(task_data)
    alt_ep = probe_info.get("alt_endpoint")
    print(f"[Universal Lab Agent] Switching to Interactive Investigation Mode (endpoint hint: /{alt_ep or 'custom'}, up to {max_steps} steps)...")

    history: List[str] = []
    api_log: List[Dict[str, Any]] = []
    submitted_resp: Any = None
    last_route: str = model

    def make_api_caller():
        def API(endpoint: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
            ep = str(endpoint).strip()
            url = ep if ep.startswith("http") else f"{base}/{ep.lstrip('/')}"
            st, resp = http_fn(url, body if body is not None else {}, ticket)
            entry = {"endpoint": ep, "body": body, "status": st, "response": resp}
            api_log.append(entry)
            short_ep = ep if len(ep) < 40 else ep[-40:]
            print(f"[Universal Lab Agent]   API POST /{short_ep.lstrip('/')} {json.dumps(body or {})[:90]} -> HTTP {st} | {str(resp)[:160]}")
            return {"status": st, "ok": 200 <= st < 300, "data": resp}
        return API

    # Persistent scratchpad dict `STATE` so Python can keep collected logs/findings across steps!
    shared_state: Dict[str, Any] = {}

    for step in range(1, max_steps + 1):
        print(f"[Universal Lab Agent] Interactive step {step}/{max_steps}...")
        sys_prompt = (
            "You are an elite autonomous incident-response, forensics, and problem-solving Python 3 agent for ANY TDS ROE Maze Interactive Lab.\n"
            "You run inside a live Python 3 environment with these pre-loaded variables:\n"
            "- `TASK`: the full JSON returned by POST /task.\n"
            "- `FILES`: any file dict from TASK.\n"
            "- `STATE`: a persistent dict preserved across steps (store collected logs/evidence here).\n"
            "- `API(endpoint, body_dict)`: calls `POST {base}/{endpoint}` with Bearer auth and returns `{'status': int, 'ok': bool, 'data': parsed_json}`.\n"
            "  Example: `res = API('investigate', {'action': '...', ...})` or `res = API('check', {...})`.\n"
            "\n"
            "YOUR GOAL: Solve the lab accurately with MINIMUM paid calls and maximum marks!\n"
            "RULES:\n"
            "1. Read `TASK` carefully to see what investigation actions/endpoints/commands exist, what costs/budgets apply, and what exact JSON fields `/submit` requires.\n"
            "2. In early steps, write Python code in `<CODE>...</CODE>` to run high-value investigation calls via `API(...)` (batching independent safe queries in one script if allowed, while respecting any query budget/cost in TASK!), parse & cross-reference the returned data in Python, store key findings in `STATE`, and `print(...)` a concise summary of what you discovered.\n"
            "3. Do NOT guess or fabricate facts — verify root causes, timelines, culprits, and exact IDs/enum strings directly from `TASK` and `API(...)` responses.\n"
            "4. When you have enough verified evidence to submit the final answer, assign `SUBMIT_PAYLOAD = {...}` in your `<CODE>` block matching the exact schema `/submit` expects (do NOT call `API('submit', ...)` manually unless needed; setting `SUBMIT_PAYLOAD` lets the harness submit and handle any 400 validation error cleanly).\n"
            "5. Return ONLY a `<CODE>...</CODE>` block of pure Python 3 standard-library code."
        )

        usr_prompt = (
            f"Lab API Base: {base}\n"
            + (f"Discovered Endpoint / Schema Hints:\n{probe_info.get('hint', '')}\n" if probe_info.get("hint") else "")
            + f"TASK (also in Python variable `TASK`):\n{smart_preview(task_data, 15000)}\n"
            + (f"\nPREVIOUS STEPS & OBSERVATIONS:\n" + "\n---\n".join(history[-5:]) if history else "")
            + (f"\n\nStep {step}/{max_steps}: " + ("This is the FINAL step — you MUST set `SUBMIT_PAYLOAD = {...}` with your best verified answer!" if step == max_steps else "Investigate via `API(...)` and print findings, OR set `SUBMIT_PAYLOAD = {...}` when ready to submit."))
        )

        llm_text, used_route = llm_fn(sys_prompt, usr_prompt, aipipe_token, model)
        last_route = used_route
        code = extract_code_block(llm_text)
        if not code:
            history.append(f"Step {step}: No <CODE> block returned. Return ONLY <CODE>...</CODE>.")
            continue

        api_before = len(api_log)
        ns: Dict[str, Any] = {
            "TASK": task_data,
            "FILES": files_obj,
            "STATE": shared_state,
            "API": make_api_caller(),
            "BASE_URL": base,
        }
        buf = io.StringIO()
        err_tb = ""
        try:
            with redirect_stdout(buf):
                exec(compile(code, f"<interactive_step_{step}>", "exec"), ns, ns)
        except Exception:
            err_tb = traceback.format_exc()[-1400:]
            print(f"[Universal Lab Agent]   Python error on step {step}, feeding back...")

        stdout_txt = buf.getvalue().strip()
        new_calls = api_log[api_before:]

        # Check if script directly called API('submit', ...) and succeeded
        for c in new_calls:
            if c["endpoint"].strip("/").endswith("submit") and 200 <= c["status"] < 300:
                dt = round(time.time() - t0, 1)
                print(f"[Universal Lab Agent] ✓ SUBMITTED in {dt}s via {used_route}! Marks sync back to maze.")
                return {
                    "submitted": True,
                    "mode": "interactive",
                    "route": used_route,
                    "steps": step,
                    "seconds": dt,
                    "submit_response": c["response"],
                }

        # Check if script assigned SUBMIT_PAYLOAD
        if "SUBMIT_PAYLOAD" in ns and ns["SUBMIT_PAYLOAD"] is not None:
            sub_payload = ns["SUBMIT_PAYLOAD"]
            print(f"[Universal Lab Agent] Submitting final payload to POST {base}/submit ...")
            st_s, sub_resp = http_fn(f"{base}/submit", sub_payload, ticket)
            print(f"[Universal Lab Agent] POST /submit -> HTTP {st_s} | {str(sub_resp)[:260]}")
            if 200 <= st_s < 300:
                dt = round(time.time() - t0, 1)
                print(f"[Universal Lab Agent] ✓ SUBMITTED in {dt}s via {used_route}! Marks sync back to maze.")
                return {
                    "submitted": True,
                    "mode": "interactive",
                    "route": used_route,
                    "steps": step,
                    "seconds": dt,
                    "submit_response": sub_resp,
                }
            # HTTP 400 on /submit -> feed exact schema error back so next step fixes keys/values!
            history.append(
                f"Step {step} SUBMIT FAILED (HTTP {st_s}):\n"
                f"Payload sent: {json.dumps(sub_payload)[:800]}\n"
                f"Server response: {json.dumps(sub_resp)[:1500]}\n"
                f"Fix the payload schema/values and assign `SUBMIT_PAYLOAD` again."
            )
            continue

        # Record step observations for next reasoning turn
        obs_parts = [f"Step {step} observation:"]
        if err_tb:
            obs_parts.append(f"Python error:\n{err_tb}")
        if stdout_txt:
            obs_parts.append(f"Printed output:\n{stdout_txt[:4000]}")
        if new_calls:
            calls_fmt = []
            for c in new_calls[-6:]:
                calls_fmt.append(f"POST /{c['endpoint'].lstrip('/')} {json.dumps(c['body'] or {})[:220]} -> HTTP {c['status']}: {json.dumps(c['response'])[:1800]}")
            obs_parts.append("API calls made:\n" + "\n".join(calls_fmt))
        elif not stdout_txt and not err_tb:
            obs_parts.append("Your code ran with no API calls, no print output, and no SUBMIT_PAYLOAD. Print your findings or call API(...) or assign SUBMIT_PAYLOAD.")
        history.append("\n".join(obs_parts))

    return {
        "submitted": False,
        "mode": "interactive",
        "steps": max_steps,
        "route": last_route,
        "last_observation": history[-1][:1200] if history else "",
    }


def solve_any_lab(
    base_url: str,
    ticket: str,
    aipipe_token: str,
    schema_hint: str = "",
    max_attempts: int = 2,
    model: str = "gpt-4.1",
    http_fn=http_json,
    llm_fn=request_aipipe_llm,
) -> Dict[str, Any]:
    t0 = time.time()
    base = base_url.rstrip("/")
    print(f"\n[Universal Lab Agent] 1/4 POST {base}/task ...")
    st_t, task_data = http_fn(f"{base}/task", {}, ticket)
    if not (200 <= st_t < 300):
        raise RuntimeError(f"/task failed (HTTP {st_t}): {task_data}")
    keys = list(task_data.keys()) if isinstance(task_data, dict) else [str(type(task_data))]
    print(f"[Universal Lab Agent] Loaded task keys: {keys}")

    # Zero-cost endpoint & schema auto-discovery
    probe_info = probe_lab_endpoints(base, ticket, http_fn)
    inferred_key: Optional[str] = probe_info.get("inferred_key")
    probed_hint = probe_info.get("hint", "")
    if not schema_hint and probed_hint:
        schema_hint = probed_hint
    elif schema_hint and inferred_key and inferred_key not in schema_hint:
        schema_hint += f" | Top-level key: {inferred_key}"
    if schema_hint:
        print(f"[Universal Lab Agent] Auto-discovered hint: {schema_hint[:190]}")

    # Route interactive / investigation labs (like `incident`) straight to Mode B!
    if probe_info.get("mode") == "interactive":
        return solve_interactive_lab(
            base, ticket, task_data, aipipe_token, probe_info,
            model=model, max_steps=8, http_fn=http_fn, llm_fn=llm_fn, t0=t0,
        )

    # Mode A: Standard Check-and-Submit Labs (bugs, forecast, optimization, CSV, etc.)
    best_payload: Optional[Any] = None
    best_quality: float = -1.0
    best_route: str = model
    feedback = ""
    files_obj = discover_files_dict(task_data)

    for attempt in range(1, max_attempts + 1):
        print(f"[Universal Lab Agent] 2/4 Generating & locally verifying Python solver (attempt {attempt}/{max_attempts})...")
        sys_prompt = (
            "You are a fast, ultra-accurate universal Python 3 problem-solving agent for ANY TDS ROE Maze Lab API.\n"
            "You have full access to `TASK` (the exact JSON from POST /task) and `FILES` (any file dict) in Python.\n"
            "Return ONLY a <CODE>...</CODE> block of Python 3 code (standard library only: json, csv, math, datetime, re, collections, itertools, statistics, heapq) "
            "that assigns `PAYLOAD = {...}` matching the exact JSON schema expected by POST /check and POST /submit.\n"
            "MANDATORY ACCURACY RULES (to score 95-100% on Check 1 at 0% cost):\n"
            "1. Read EVERY rule, enum value, field name, unit, rounding rule, and constraint in `TASK` carefully.\n"
            "2. If `TASK` contains examples, write a reference solver function FIRST and `assert` it matches EVERY example before building `PAYLOAD`!\n"
            "3. If this is a test-generation / bug-bounty lab: use your verified reference function to compute 100% exact `expected` outputs, "
            "and pack up to `max_tests` high-leverage boundary, off-by-one (x-1, x, x+1), eligibility, tier-transition, zero/empty, and combined-rule tests.\n"
            "4. If this is a forecasting, inventory, scheduling, ML, or optimization lab: parse ALL columns of ALL `FILES` (dates, day-of-week, slot, weather, events, holidays, prices, costs, capacities). "
            "Use conditional regression/grouped effects + local holdout validation (0% check cost) to pick the best model, and optimize for the EXACT objective "
            "(e.g., for profit with waste vs. stockouts, account for right-censored demand on stockout rows where sold==prepared, order at the Newsvendor critical fractile q* = unit_margin / (unit_margin + waste_cost), enforce slot capacity caps, and on retries scale each item up when lost_sales_margin > waste_cost or down when waste_cost > lost_sales_margin!).\n"
            "5. Never guess or hardcode sample outputs; always compute `PAYLOAD` directly from `TASK` and `FILES`."
        )
        usr_prompt = (
            f"Lab API Base: {base}\n"
            + (f"Schema / Validation Hint: {schema_hint}\n" if schema_hint else "")
            + f"TASK (full object available as Python variable `TASK`):\n{smart_preview(task_data, 16000)}\n"
            + (f"\nPREVIOUS ATTEMPT FEEDBACK (fix EVERY issue listed):\n{feedback}\n" if feedback else "")
        )

        llm_text, used_route = llm_fn(sys_prompt, usr_prompt, aipipe_token, model)
        code = extract_code_block(llm_text)
        if not code:
            feedback = "Return ONLY a <CODE>...</CODE> block defining `PAYLOAD = {...}`."
            continue

        # Execute Python locally (0% check cost!) — catches assertion/syntax/runtime errors before touching /check!
        ns: Dict[str, Any] = {"TASK": task_data, "FILES": files_obj}
        buf = io.StringIO()
        try:
            with redirect_stdout(buf):
                exec(compile(code, "<universal_lab_agent>", "exec"), ns, ns)
            if "PAYLOAD" not in ns:
                raise KeyError("Your code did not assign `PAYLOAD = {...}`")
            payload = ns["PAYLOAD"]
            if inferred_key:
                if not isinstance(payload, dict):
                    payload = {inferred_key: payload}
                elif inferred_key not in payload and len(payload) == 1:
                    only_val = next(iter(payload.values()))
                    if isinstance(only_val, (list, str)):
                        payload = {inferred_key: only_val}
            json.dumps(payload)
        except Exception:
            feedback = f"Local Python error (0% check cost spent — fix and retry):\n{traceback.format_exc()[-1400:]}"
            print(f"[Universal Lab Agent]   Local self-check caught error on attempt {attempt} (0% cost), retrying...")
            continue

        # Tool: POST /check
        st_c, chk_resp = http_fn(f"{base}/check", payload, ticket)
        q = extract_quality(chk_resp)
        fb = chk_resp.get("feedback") if isinstance(chk_resp, dict) and isinstance(chk_resp.get("feedback"), dict) else {}
        chk_meta = chk_resp.get("checks") if isinstance(chk_resp, dict) and isinstance(chk_resp.get("checks"), dict) else {}
        print(f"[Universal Lab Agent] 3/4 POST /check -> HTTP {st_c} | quality={q} | {str(chk_resp)[:220]}")

        # Dynamic fallback: if /check rejects with bad_action or 404/405, escalate to Interactive Mode B!
        if st_c in (404, 405) or (isinstance(chk_resp, dict) and str(chk_resp.get("error", "")).lower() == "bad_action"):
            probe_info["mode"] = "interactive"
            probe_info["hint"] = (probe_info.get("hint", "") + f"\n/check returned HTTP {st_c}: {json.dumps(chk_resp)[:450]}").strip()
            return solve_interactive_lab(
                base, ticket, task_data, aipipe_token, probe_info,
                model=model, max_steps=8, http_fn=http_fn, llm_fn=llm_fn, t0=t0,
            )

        if st_c == 409 or (isinstance(chk_resp, dict) and chk_resp.get("error") == "no_checks"):
            print("[Universal Lab Agent] No checks remaining — stopping retries immediately.")
            if best_payload is None:
                best_payload = payload
                best_quality = 0.01
                best_route = used_route
            break

        if q is not None and q > best_quality:
            best_quality = q
            best_payload = payload
            best_route = used_route

        # Free local pruning when all faulty versions/survivors are already caught
        survivors = fb.get("survivors")
        invalid_tests = fb.get("invalid_tests")
        if (
            200 <= st_c < 300
            and isinstance(survivors, list) and len(survivors) == 0
            and isinstance(invalid_tests, list) and len(invalid_tests) > 0
        ):
            pruned = prune_invalid_tests(payload, invalid_tests)
            if pruned:
                print(f"[Universal Lab Agent] ★ All survivors caught! Pruning invalid tests {invalid_tests} locally (0% cost) & submitting...")
                st_s, sub_resp = http_fn(f"{base}/submit", pruned, ticket)
                if 200 <= st_s < 300:
                    dt = round(time.time() - t0, 1)
                    print(f"[Universal Lab Agent] ✓ SUBMITTED in {dt}s via {used_route}! Marks sync back to maze.")
                    return {"submitted": True, "route": used_route, "seconds": dt, "pruned_invalid": invalid_tests, "submit_response": sub_resp}

        # Passed -> Submit immediately!
        if check_passed(st_c, chk_resp):
            print(f"[Universal Lab Agent] 4/4 /check PASSED! Submitting...")
            st_s, sub_resp = http_fn(f"{base}/submit", payload, ticket)
            if not (200 <= st_s < 300):
                raise RuntimeError(f"/submit failed (HTTP {st_s}): {sub_resp}")
            dt = round(time.time() - t0, 1)
            print(f"[Universal Lab Agent] ✓ SUBMITTED in {dt}s via {used_route} (quality={q})! Marks sync back to maze.")
            return {"submitted": True, "route": used_route, "seconds": dt, "quality": q, "submit_response": sub_resp}

        # Cost-aware stop: protect net marks if next check costs more than potential gain
        checks_left = chk_meta.get("checks_left")
        next_cost = chk_meta.get("next_cost", 0.0)
        left_mult = chk_meta.get("left", 1.0)
        if best_payload is not None and best_quality >= 0.25:
            if checks_left == 0 or (isinstance(next_cost, (int, float)) and (next_cost >= 0.10 or best_quality * left_mult >= max(0.0, left_mult - next_cost))):
                print(f"[Universal Lab Agent] Protecting net marks (best quality={best_quality:.2f}, next_cost={next_cost}) -> submitting best payload!")
                st_s, sub_resp = http_fn(f"{base}/submit", best_payload, ticket)
                if 200 <= st_s < 300:
                    dt = round(time.time() - t0, 1)
                    print(f"[Universal Lab Agent] ✓ SUBMITTED BEST PAYLOAD in {dt}s (quality={best_quality:.2f})!")
                    return {"submitted": True, "route": best_route, "seconds": dt, "quality": best_quality, "submit_response": sub_resp}

        p_shape = f"type={type(payload).__name__}, keys={list(payload.keys()) if isinstance(payload, dict) else None}, sample={json.dumps(payload)[:320]}"
        feedback = f"Your previous PAYLOAD ({p_shape}) got HTTP {st_c}: {json.dumps(chk_resp)[:2000]}\nRefine your previous approach (do NOT regress):\n{code[:1200]}"

    if best_payload is not None and best_quality > 0:
        print(f"[Universal Lab Agent] Submitting best payload found (quality={best_quality:.2f})...")
        st_s, sub_resp = http_fn(f"{base}/submit", best_payload, ticket)
        if 200 <= st_s < 300:
            dt = round(time.time() - t0, 1)
            print(f"[Universal Lab Agent] ✓ SUBMITTED BEST PAYLOAD in {dt}s (quality={best_quality:.2f})!")
            return {"submitted": True, "route": best_route, "seconds": dt, "quality": best_quality, "submit_response": sub_resp}

    return {"submitted": False, "attempts": max_attempts, "best_quality": best_quality, "last_feedback": feedback}


def parse_any_lab_input(raw: str) -> Tuple[str, str]:
    """Extracts Lab API base URL and Bearer eyJ... ticket from ANY pasted curl command, URL, or ticket block."""
    url_m = re.search(r"https?://[^\s'\"]+/maze/api/lab/[a-z0-9_-]+", raw, re.IGNORECASE)
    tok_m = re.search(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", raw)
    if not url_m or not tok_m:
        raise ValueError("Could not find both a `/maze/api/lab/<name>` URL and an `eyJ...` ticket in your input.")
    return url_m.group(0), tok_m.group(0)


def interactive_loop(aipipe_token: str, model: str, max_attempts: int) -> None:
    print("=" * 68)
    print("  TDS ROE Maze — Universal Lab Agent v4.0 (Batch + Interactive)")
    print("=" * 68)
    print("Leave this terminal open during the 45-minute ROE!")
    print("On ANY Lab page (bugs, forecast, incident, or unseen), click")
    print("'Copy an example command', paste it below, and press Enter.")
    print("(Type 'quit' to exit.)\n")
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
            print("Result:", json.dumps(res, indent=2)[:600], "\n")
        except Exception as e:
            print(f"[Error] {e}\n")


def run_self_tests() -> None:
    # Test 1: Mode A (Batch CSV / Forecast-style lab)
    submitted_a = {}
    def mock_http_a(url: str, payload: Any, bearer: str, timeout: int = 55):
        if url.endswith("/task"):
            return 200, {"lab": "forecast_test", "task": {"rules": "Sum prices", "files": {"data.csv": "item,price\na,10\nb,25"}}}
        if url.endswith("/check") and payload == {}:
            return 400, {"error": "bad_plan", "message": "Send the plan as CSV text or list."}
        if url.endswith("/check"):
            ok = isinstance(payload, dict) and isinstance(payload.get("plan"), list) and payload["plan"][0]["quantity"] == 35
            return 200, {"quality": 1.0 if ok else 0.0, "ok": ok}
        if url.endswith("/submit"):
            submitted_a.update(payload)
            return 200, {"ok": True, "marks": 4}
        return 404, {}

    def mock_llm_a(sys_p: str, usr_p: str, token: str, model: str):
        assert "PAYLOAD = {'plan': ...}" in usr_p
        return "<CODE>rows=FILES['data.csv'].splitlines()[1:]; PAYLOAD=[{'date':'2026-11-29','slot':'am','item':'chai','quantity': sum(int(r.split(',')[1]) for r in rows)}]</CODE>", "mock-gpt-4.1"

    base_a, tok = parse_any_lab_input("curl -X POST https://tds-network-games.sanand.workers.dev/maze/api/lab/forecast/task -H 'Authorization: Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig1234567890'")
    out_a = solve_any_lab(base_a, tok, "tok", http_fn=mock_http_a, llm_fn=mock_llm_a)
    assert out_a["submitted"] is True and submitted_a["plan"][0]["quantity"] == 35

    # Test 2: Mode B (Interactive Incident-style lab with /investigate + /submit)
    submitted_b = {}
    step_counter = {"n": 0}
    def mock_http_b(url: str, payload: Any, bearer: str, timeout: int = 55):
        if url.endswith("/task"):
            return 200, {"lab": "incident", "task": {"brief": "API latency spiked. Call /investigate with {'service': ...} then /submit {'root_cause': ...}."}}
        if url.endswith("/check"):
            return 400, {"error": "bad_action", "message": "Use investigate for the incident."}
        if url.endswith("/investigate") and payload == {}:
            return 400, {"error": "bad_query", "message": "Provide service name, e.g. {'service': 'db'}"}
        if url.endswith("/investigate"):
            return 200, {"logs": ["ERROR db connection pool exhausted at 14:02"]}
        if url.endswith("/submit"):
            if "root_cause" not in payload:
                return 400, {"error": "missing_field", "message": "Required key: root_cause"}
            submitted_b.update(payload)
            return 200, {"ok": True, "gained": 3.5}
        return 404, {}

    def mock_llm_b(sys_p: str, usr_p: str, token: str, model: str):
        step_counter["n"] += 1
        if step_counter["n"] == 1:
            assert "Empty-body /investigate probe" in usr_p
            return "<CODE>res = API('investigate', {'service': 'db'}); STATE['logs'] = res['data']['logs']; print(STATE['logs'])</CODE>", "mock-gpt-4.1"
        return "<CODE>SUBMIT_PAYLOAD = {'root_cause': 'db connection pool exhausted'}</CODE>", "mock-gpt-4.1"

    base_b, tok = parse_any_lab_input("curl -X POST https://tds-network-games.sanand.workers.dev/maze/api/lab/incident/task -H 'Authorization: Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig1234567890'")
    out_b = solve_any_lab(base_b, tok, "tok", http_fn=mock_http_b, llm_fn=mock_llm_b)
    assert out_b["submitted"] is True and out_b["mode"] == "interactive" and submitted_b["root_cause"] == "db connection pool exhausted"

    print("ALL roe_lab_agent.py v4.0 DUAL-MODE TESTS PASSED! (Mode A Batch + Mode B Interactive Incident!)")


def main() -> None:
    ap = argparse.ArgumentParser(description="TDS ROE Maze Universal Lab Agent v4.0")
    ap.add_argument("--base", help="Lab API base URL")
    ap.add_argument("--ticket", help="Bearer ticket JWT")
    ap.add_argument("--curl", help="Full example curl command from any lab page")
    ap.add_argument("--schema", default="", help="Optional /check body schema hint (auto-probed if omitted)")
    ap.add_argument("--aipipe-token", default=os.environ.get("AIPIPE_TOKEN", ""), help="AI Pipe token (or AIPIPE_TOKEN env var)")
    ap.add_argument("--model", default="gpt-4.1", help="Primary AI Pipe model (default: gpt-4.1)")
    ap.add_argument("--attempts", type=int, default=2, help="Max /check attempts in batch mode (default: 2)")
    ap.add_argument("--test", action="store_true", help="Run built-in dual-mode self-test suite")
    args = ap.parse_args()

    if args.test:
        run_self_tests()
        return

    token = args.aipipe_token.strip()
    if not token:
        token = input("Paste your AI Pipe token (from https://aipipe.org/login): ").strip()
    if not token:
        sys.exit("AI Pipe token is required.")

    if args.curl or (args.base and args.ticket):
        base, ticket = parse_any_lab_input(args.curl) if args.curl else (args.base, args.ticket)
        res = solve_any_lab(base, ticket, token, schema_hint=args.schema, max_attempts=args.attempts, model=args.model)
        print(json.dumps(res, indent=2))
    else:
        interactive_loop(token, args.model, args.attempts)


if __name__ == "__main__":
    main()