// ROE Maze observatory grabber.
// Paste in the Console ONE SQUARE BEFORE the observatory, then step onto it and wait ~35 s.
// (Pasting while already on the square still works, except calibration may need the fallback.)
(() => {
  if (window.__obsHooked) { console.log('Already running. Results so far:', window.__obs); return; }
  window.__obsHooked = true;
  const LOG = console.log.bind(console);
  const R = window.__obs = { display: null, pressure: null, calibration: null, trace: null, crew: null, readings: [], total: null, token: null };
  const world = new URLSearchParams(location.hash.slice(1)).get('world');

  // 1. Catch the console.info("[observatory]", "Calibration ...") line when it is written.
  ['info', 'log', 'debug'].forEach(k => {
    const orig = console[k].bind(console);
    console[k] = (...a) => {
      try { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
            if (/\[observatory\]|calibrat/i.test(s)) R.calibration = s; } catch (e) {}
      return orig(...a);
    };
  });

  // 2. Catch the X-Console-Trace response header (and the auth token, for a fallback request).
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    try { const h = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
          const a = h.get('Authorization'); if (a) R.token = a; } catch (e) {}
    const res = await origFetch(input, init);
    try { const t = res.headers.get('X-Console-Trace'); if (t) R.trace = t; } catch (e) {}
    return res;
  };

  async function fetchTraceFallback() {
    if (R.trace || !world) return;
    const tokens = new Set(R.token ? [R.token] : []);
    for (const st of [localStorage, sessionStorage]) {
      try { for (let i = 0; i < st.length; i++) {
        (String(st.getItem(st.key(i))).match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g) || []).forEach(t => tokens.add('Bearer ' + t));
      } } catch (e) {}
    }
    for (const t of tokens) {
      try { const r = await origFetch(`/maze/api/w/${encodeURIComponent(world)}/console`, { headers: { Authorization: t } });
            const v = r.headers.get('X-Console-Trace'); if (v) { R.trace = v; return; } } catch (e) {}
    }
  }

  // 3. Read the screen, the hidden crew code and every live reading.
  let seenAt = null, lastNote = 0;
  LOG('[grabber] armed. Play normally; it wakes up when you reach the observatory ◉ (do not reload the page).');
  const timer = setInterval(() => {
    const panel = document.querySelector('#console-panel');
    if (panel?.dataset.crew) R.crew = panel.dataset.crew;
    const scr = document.querySelector('#console-screen b');
    if (scr && !seenAt) { seenAt = Date.now(); LOG('[grabber] observatory found — stay on this square ~35 s'); }
    if (scr) { R.display = scr.textContent.trim(); const m = R.display.match(/(-?\d+(?:\.\d+)?)\s*hPa/i); if (m) R.pressure = +m[1]; }
    const n = document.querySelector('#console-n')?.textContent.match(/\((\d+) of (\d+)\)/);
    const v = document.querySelector('#console-live')?.textContent.trim();
    if (n && v && !isNaN(+v)) { R.total = +n[2]; R.readings[+n[1] - 1] = +v; }
    const got = R.readings.filter(x => x !== undefined).length;
    if (scr && Date.now() - lastNote > 5000) { lastNote = Date.now(); LOG(`[grabber] readings ${got}/${R.total ?? '?'}…`); }
    if ((R.total && got >= R.total) || (seenAt && Date.now() - seenAt > 120000)) { clearInterval(timer); finish(); }
  }, 250);

  // 4. Print everything.
  async function finish() {
    await fetchTraceFallback();
    const xs = R.readings.filter(x => x !== undefined);
    const s = [...xs].sort((a, b) => a - b), N = s.length, sum = xs.reduce((a, b) => a + b, 0);
    const median = N ? (N % 2 ? s[(N - 1) / 2] : (s[N / 2 - 1] + s[N / 2]) / 2) : null;
    const max = Math.max(...xs), min = Math.min(...xs);
    const calNum = R.calibration?.match(/calibration\D*(-?\d+(?:\.\d+)?)/i)?.[1] ?? null;
    const crewCode = R.crew?.replace(/^.*code\s*/i, '') ?? null;
    const out = [
      '===== OBSERVATORY =====',
      `Screen text   : ${R.display}`,
      `Pressure      : ${R.pressure ?? '(not found — see screen text)'}`,
      `Calibration   : ${calNum ?? R.calibration ?? 'NOT CAUGHT → Console filter: observatory (Info level on)'}`,
      `Trace header  : ${R.trace ?? 'NOT CAUGHT → Network filter: console → Response Headers → X-Console-Trace'}`,
      `Crew code     : ${crewCode ?? 'NOT FOUND'}   (raw: ${R.crew})`,
      `Readings (${N}/${R.total}) : ${JSON.stringify(R.readings)}`,
      `Sum ${sum} | Mean ${N ? (sum / N).toFixed(2) : '-'} | Median ${median}`,
      `Max ${max} (#${R.readings.indexOf(max) + 1}) | Min ${min} (#${R.readings.indexOf(min) + 1})`,
      `First ${R.readings[0]} | Last ${R.readings[R.total - 1]} | Range ${max - min}`,
      `Sorted        : ${JSON.stringify(s)}`,
      '=======================',
    ].join('\n');
    LOG(out);
    try { await navigator.clipboard.writeText(out); LOG('(copied to clipboard)'); } catch (e) {}
    // Also pin the results on the page, so you can read them in the debrief without DevTools.
    const box = document.createElement('pre');
    box.textContent = out + '\n(click to hide / show)';
    box.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;max-width:46vw;max-height:60vh;overflow:auto;margin:0;padding:10px;font:12px/1.4 monospace;white-space:pre-wrap;background:#111;color:#0f0;border:2px solid #0f0;border-radius:6px;opacity:.95;cursor:pointer';
    box.onclick = () => { box.style.maxHeight = box.style.maxHeight === '24px' ? '60vh' : '24px'; };
    document.body.appendChild(box);
  }
})();
