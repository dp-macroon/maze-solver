(function () {
  'use strict';

  const GLOBAL_KEY = '__ROE_MAZE_COPILOT__';
  if (window[GLOBAL_KEY] && typeof window[GLOBAL_KEY].destroy === 'function') {
    window[GLOBAL_KEY].destroy();
  }

  const CODE = { UNKNOWN: 0, FLOOR: 1, WALL: 2, DOOR: 3, KEY: 4, COOP: 5, PAD: 6 };
  const DIRS = [
    { dx: 0, dy: -1, arrow: '↑', key: 'W' },
    { dx: 0, dy: 1, arrow: '↓', key: 'S' },
    { dx: -1, dy: 0, arrow: '←', key: 'A' },
    { dx: 1, dy: 0, arrow: '→', key: 'D' },
  ];

  const STANDARD_OBJ_TYPES = new Set(['challenge', 'perk', 'donation', 'dice', 'trap']);
  const STANDARD_WS_TYPES = new Set([
    'batch', 'time', 'ok', 'err', 'init', 'tiles', 'me', 'others', 'pos',
    'here', 'region', 'ledger', 'text', 'chat', 'note', 'offer', 'offer_gone',
    'trade', 'coop', 'radio', 'board', 'bump',
  ]);
  const STANDARD_SPOT_KEYS = new Set([
    'id', 'x', 'y', 'type', 'title', 'label', 'text', 'prompt', 'marks', 'earned',
    'kind', 'status', 'answer_type', 'solves', 'tries_left', 'attempts', 'policy',
    'hints', 'verbs', 'saved_answer', 'claimed', 'offer', 'offer_name', 'cooldown_until',
    'level', 'levels_done', 'levels_max', 'cap', 'cap_left', 'after', 'lab', 'lab_level',
    'lab_done', 'reward', 'reward_name', 'forensics', 'questions', 'laptop', 'rolls',
    'client_check', 'bonusView', 'box', 'taken', 'take_max', 'radio', 'display', 'header',
  ]);

  const TRAP_NOTE_RE = /\b(trap|traps|meeting\s*trap|team\s*meeting|revolving\s*door|revolving\s*trap)\b|⚠\s*(trap|meeting)/i;
  const TRAP_SAFE_RE = /\b(no\s+trap|not\s+a?\s*trap|safe\s+here|clear\s+here)\b/i;

  const AI_PRESETS = {
    'aipipe-auto': {
      label: 'AI Pipe · Auto Failover (Recommended)',
      endpoint: 'https://aipipe.org/openai/v1/chat/completions',
      model: 'gpt-4.1',
    },
    'aipipe-openai': {
      label: 'AI Pipe · OpenAI',
      endpoint: 'https://aipipe.org/openai/v1/chat/completions',
      model: 'gpt-4.1',
    },
    'aipipe-gemini': {
      label: 'AI Pipe · Gemini',
      endpoint: 'https://aipipe.org/geminiv1beta/models/gemini-2.5-flash:generateContent',
      model: 'gemini-2.5-flash',
    },
    'aipipe-openrouter': {
      label: 'AI Pipe · OpenRouter',
      endpoint: 'https://aipipe.org/openrouter/v1/chat/completions',
      model: 'openai/gpt-4.1-mini',
    },
    'openrouter': {
      label: 'OpenRouter (Direct)',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openai/gpt-4o-mini',
    },
    'openai': {
      label: 'OpenAI (Direct)',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
    },
    'custom': {
      label: 'Custom OpenAI-Compatible',
      endpoint: '',
      model: 'gpt-4o-mini',
    },
  };

  const AI_STORAGE_KEY = 'roe-copilot-ai-v4';
  const DB_STORAGE_KEY = 'roe-copilot-db-v7';

  function loadAIConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(AI_STORAGE_KEY) || '{}');
      let preset = saved.preset && AI_PRESETS[saved.preset] ? saved.preset : 'aipipe-auto';
      if (preset === 'aipipe-openrouter' && !saved.userPickedOpenRouter) preset = 'aipipe-auto';
      const usePresetModel = preset === 'aipipe-auto' && saved.preset === 'aipipe-openrouter';
      return {
        preset,
        endpoint: usePresetModel ? AI_PRESETS[preset].endpoint : (saved.endpoint || AI_PRESETS[preset].endpoint),
        apiKey: saved.apiKey || '',
        model: (usePresetModel || saved.model === 'gpt-4.1-nano' || saved.model === 'gpt-4o-mini') ? AI_PRESETS[preset].model : (saved.model || AI_PRESETS[preset].model),
        autoSolveOnStep: saved.autoSolveOnStep ?? false,
        autoSubmitVerified: saved.autoSubmitVerified ?? false,
      };
    } catch {
      return {
        preset: 'aipipe-auto',
        endpoint: AI_PRESETS['aipipe-auto'].endpoint,
        apiKey: '',
        model: AI_PRESETS['aipipe-auto'].model,
        autoSolveOnStep: false,
        autoSubmitVerified: false,
      };
    }
  }

  function saveAIConfig(cfg) {
    try { localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(cfg)); } catch (_) {}
  }

  function loadPersistentDB() {
    try {
      const raw = JSON.parse(localStorage.getItem(DB_STORAGE_KEY) || '{}');
      return {
        tasks: raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
        verifiedCache: raw.verifiedCache && typeof raw.verifiedCache === 'object' ? raw.verifiedCache : {},
        confirmedTraps: Array.isArray(raw.confirmedTraps) ? raw.confirmedTraps : [],
        visitedTiles: Array.isArray(raw.visitedTiles) ? raw.visitedTiles : [],
        inaccessibleTiles: Array.isArray(raw.inaccessibleTiles) ? raw.inaccessibleTiles : [],
      };
    } catch {
      return { tasks: {}, verifiedCache: {}, confirmedTraps: [], visitedTiles: [], inaccessibleTiles: [] };
    }
  }

  const persisted = loadPersistentDB();

  const CP = {
    activePath: [],
    activeTarget: null,
    exploring: false,
    exploreRunId: 0,
    navigating: false,
    navRunId: 0,
    pauseOnSpot: false,
    autoNoteTraps: true,
    showOverlay: true,
    seenAlertSpots: new Set(),
    notedTraps: new Set(),
    confirmedTraps: new Set(persisted.confirmedTraps),
    visitedTiles: new Set(persisted.visitedTiles),
    inaccessibleTiles: new Set(persisted.inaccessibleTiles),
    failedFrontiers: new Map(), // key -> { count, until }
    completedTaskIds: new Set(),
    learnedWalkableCodes: new Set([CODE.FLOOR, CODE.DOOR, CODE.PAD]),
    sharedMap: null,
    checkpointsAlerted: new Set(),
    ai: loadAIConfig(),
    solvingSpotKey: null,
    lastSolve: null,
    solveCache: new Map(Object.entries(persisted.verifiedCache)),
    autoSolvedKeys: new Set(),
    taskDB: persisted.tasks,     // keyed by `${worldId}:${spotId}`
    externalTabs: new Map(),     // spotId -> { win, url, title, room, x, y, openedAt, capturedText, completionCode }
    errors: [],                  // { msg, at, context }
    taskFilter: { query: '', status: 'all', type: 'all' },
    intel: {
      rooms: new Map(),
      spots: new Map(),
      unknownWs: [],
      events: [],
    },
    attachedWs: null,
    wsListener: null,
    windowListeners: [],
    hudTab: 'nav',
    minimized: false,
    rafId: null,
    timerId: null,
    saveTimer: null,
    overlayCanvas: null,
    overlayCtx: null,
    hudEl: null,
  };

  function schedulePersistDB() {
    if (CP.saveTimer) return;
    CP.saveTimer = setTimeout(() => {
      CP.saveTimer = null;
      try {
        const verifiedCacheObj = {};
        for (const [k, v] of CP.solveCache.entries()) {
          if (v && v.verified === true) verifiedCacheObj[k] = v;
        }
        const payload = {
          tasks: CP.taskDB,
          verifiedCache: verifiedCacheObj,
          confirmedTraps: [...CP.confirmedTraps].slice(-500),
          visitedTiles: [...CP.visitedTiles].slice(-4000),
          inaccessibleTiles: [...CP.inaccessibleTiles].slice(-1000),
        };
        localStorage.setItem(DB_STORAGE_KEY, JSON.stringify(payload));
      } catch (_) {}
    }, 600);
  }

  function logError(context, err) {
    const msg = err?.message || String(err);
    CP.errors.push({ context, msg, at: new Date().toLocaleTimeString() });
    if (CP.errors.length > 30) CP.errors.shift();
  }

  // =========================================================================
  // 1. Helpers, Hashing, Classification & Persistent Task Memory
  // =========================================================================
  const getMaze = () => window.maze;
  const getS = () => window.maze?.S;
  const keyOf = (x, y) => `${x},${y}`;
  const parseKey = (k) => { const [x, y] = k.split(',').map(Number); return { x, y }; };
  const worldIdOf = (S) => S?.world?.id || 'default';
  const taskDbKey = (S, spotId) => `${worldIdOf(S)}:${spotId}`;

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function sha256Hex(text) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  function fastHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

 function classifyTask(spot) {
    if (!spot) return 'other';
    const title = String(spot.title || '').toLowerCase();
    const text = `${title} ${spot.text || ''} ${spot.prompt || ''}`.toLowerCase();
    if (/api\s*desk/.test(title)) return 'api_desk';
    if (/food\s*stall|forecast/.test(title)) return 'food_stall';
    if (/jigsaw|puzzle\s*table/.test(title)) return 'jigsaw';
    if (/chess|fen\b|checkmate|mate\s+in\s+\d/.test(text)) return 'chess';
    if (/sign\s*language|selfie|video|sing|compose|audio|melody|instrument/.test(text)) return 'multimodal';
    if (spot.lab) return 'lab';
    if (spot.forensics || /debrief|observatory/.test(title)) return 'forensics';
    const verbs = spot.verbs || [];
    if (verbs.includes('link') && !verbs.includes('answer')) return 'external';
    if (/\b(infer|inference|deduce|hypothesis|bayes|probability|clue|consistent\s+with|must\s+be\s+true)\b/.test(text)) return 'inference';
    if (/\b(api|endpoint|http|curl|bearer|header|status\s*code|webhook|rest|post\s+\/)\b/.test(text)) return 'api_investigation';
    if (/\b(ip|cidr|subnet|dns|tcp|udp|port|packet|latency|routing|tls|ssl)\b/.test(text)) return 'networking';
    if (/\b(bug|debug|traceback|exception|off-by-one|failing\s*test|faulty)\b/.test(text)) return 'debugging';
    if (/\b(csv|json|dataframe|pandas|sql|table|mean|median|std|correlation|regression|dataset)\b/.test(text)) return 'data_analysis';
    if (/\b(python|javascript|function|algorithm|regex|base64|hex|hash|sha-?256|cipher|code)\b/.test(text)) return 'programming';
    if (/\b(sum|total|percent|ratio|average|calculate|compute|multiply|divide|equation)\b/.test(text) || spot.answer_type === 'number') return 'arithmetic';
    if (/\b(logic|puzzle|true|false|liar|sequence|pattern|riddle)\b/.test(text)) return 'logical_reasoning';
    return 'other';
  }
  function normalizeStatus(rawStatus, attempts = 0) {
    if (rawStatus === 'solved' || rawStatus === 'completed') return 'completed';
    if (rawStatus === 'failed' || rawStatus === 'locked') return 'failed';
    if (rawStatus === 'pending') return 'attempted';
    if (attempts > 0) return 'attempted';
    return 'pending';
  }

  function upsertTaskRecord(S, spot, extra = {}) {
    if (!spot?.id) return null;
    const dbk = taskDbKey(S, spot.id);
    const prev = CP.taskDB[dbk] || {};
    const led = (S?.ledger || []).find((l) => l.id === spot.id);
    const x = spot.x ?? prev.x ?? S?.me?.x ?? null;
    const y = spot.y ?? prev.y ?? S?.me?.y ?? null;
    const room = (x !== null && y !== null) ? regionNameAt(S, x, y) : (prev.room || 'Unknown');
    const question = [spot.text, spot.prompt].filter(Boolean).join('\n').trim() || prev.question || '';
    const attempts = spot.attempts ?? prev.attempts ?? 0;
    const rawStatus = led?.status || spot.status || prev.rawStatus || 'open';
    const status = extra.status || normalizeStatus(rawStatus, attempts);
    const taskType = (spot.text || spot.prompt || spot.lab || spot.forensics) ? classifyTask(spot) : (prev.taskType || classifyTask(spot));
    const isTeam = Boolean(spot.coop || spot.radio || /\b(team|co-?op|partner|another\s+player)\b/i.test(`${spot.title || ''} ${question}`));

    const rec = {
      id: spot.id,
      worldId: worldIdOf(S),
      title: led?.title || spot.title || prev.title || `Task (${x},${y})`,
      question,
      questionHash: question ? fastHash(question + JSON.stringify(spot.questions || [])) : (prev.questionHash || ''),
      x, y, room,
      taskType,
      url: extra.url || prev.url || null,
      status,
      rawStatus,
      marks: led?.max ?? spot.marks ?? prev.marks ?? null,
      earned: led?.earned ?? spot.earned ?? prev.earned ?? 0,
      triesLeft: spot.tries_left ?? prev.triesLeft ?? null,
      attempts,
      solves: spot.solves ?? prev.solves ?? 0,
      level: led?.level ?? spot.level ?? prev.level ?? null,
      isTeam,
      completionCode: extra.completionCode ?? prev.completionCode ?? null,
      lastAnswer: extra.lastAnswer ?? prev.lastAnswer ?? null,
      confidence: extra.confidence ?? prev.confidence ?? null,
      updatedAt: new Date().toISOString(),
    };
    CP.taskDB[dbk] = rec;
    schedulePersistDB();
    return rec;
  }

  function canonAnswer(v, type, cs) {
    if (type === 'number') {
      const n = Number(String(v).replace(/[,\s₹$]/g, ''));
      return Number.isFinite(n) && String(v).trim() !== '' ? String(Math.round(n * 1e9) / 1e9) : '';
    }
    if (type === 'list') {
      return String(v).split(/[,\n]/).map((s) => s.trim()).filter(Boolean).map((s) => (cs ? s : s.toLowerCase())).join(',');
    }
    const s = String(v).trim().replace(/\s+/g, ' ');
    return cs ? s : s.toLowerCase();
  }

  async function verifyClientCheck(spot, answer) {
    if (!spot || spot.kind !== 'client' || !spot.client_check) return null;
    const cc = spot.client_check;
    const h = await sha256Hex(cc.salt + canonAnswer(answer, cc.type, cc.case_sensitive));
    return h === cc.sha256;
  }

  function tryDecodeBase64(val) {
    if (typeof val !== 'string' || val.length < 4 || val.length % 4 !== 0) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(val)) return null;
    try {
      const bin = atob(val);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const str = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (/[\x00-\x08\x0E-\x1F]/.test(str)) return null;
      try { return JSON.parse(str); } catch { return str; }
    } catch (_) {
      return null;
    }
  }

  function learnFromCurrentTile(S) {
    if (!S?.me || !S?.map) return;
    const k = keyOf(S.me.x, S.me.y);
    if (!CP.visitedTiles.has(k)) {
      CP.visitedTiles.add(k);
      schedulePersistDB();
    }
    const c = S.map[S.me.y * S.W + S.me.x];
    if (c !== undefined && c !== CODE.UNKNOWN && c !== CODE.WALL && c !== CODE.KEY && c !== CODE.COOP) {
      CP.learnedWalkableCodes.add(c);
    }
  }

  function isWalkable(S, x, y) {
    if (!S?.map || x < 0 || y < 0 || x >= S.W || y >= S.H) return false;
    const c = S.map[y * S.W + x];
    if (CP.learnedWalkableCodes.has(c)) return true;
    if (c === CODE.KEY) {
      const door = S.doors?.get(keyOf(x, y));
      const inv = S.inventory || {};
      if (door?.key && inv[`key:${door.key}`] > 0) return true;
      if (door?.name && inv[`key:${door.name}`] > 0) return true;
      return Object.keys(inv).some((k) => k.startsWith('key:') && inv[k] > 0 && door?.name && door.name.toLowerCase().includes(k.slice(4).toLowerCase()));
    }
    return false;
  }

  function regionAt(S, x, y) {
    if (!S?.regions) return null;
    for (const r of S.regions.values()) {
      if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r;
    }
    return null;
  }

  function regionNameAt(S, x, y) {
    return regionAt(S, x, y)?.name || 'Corridor';
  }

  function hasTrapWarningNote(S, x, y) {
    const notes = S?.notes?.get(keyOf(x, y));
    if (!notes || !notes.length) return false;
    return notes.some((n) => {
      const txt = String(n?.text || '');
      return TRAP_NOTE_RE.test(txt) && !TRAP_SAFE_RE.test(txt);
    });
  }

  function isConfirmedTrap(S, x, y) {
    const k = keyOf(x, y);
    if (CP.confirmedTraps.has(k)) return true;
    const o = S?.objs?.get(k);
    if (o && o.type === 'trap') {
      CP.confirmedTraps.add(k);
      schedulePersistDB();
      return true;
    }
    if (CP.sharedMap?.traps?.some((t) => t.x === x && t.y === y)) return true;
    return false;
  }

  function isTrapHazard(S, x, y) {
    return isConfirmedTrap(S, x, y) || hasTrapWarningNote(S, x, y);
  }

  function syncCompletedTasks(S) {
    if (!S) return;
    for (const l of S.ledger || []) {
      if (l?.id && (l.status === 'solved' || l.status === 'pending' || l.status === 'failed')) {
        CP.completedTaskIds.add(l.id);
      }
    }
    for (const o of S.objs?.values() || []) {
      if (o?.type === 'challenge') {
        upsertTaskRecord(S, o);
        if (o.status === 'solved' || o.status === 'pending' || o.status === 'failed') {
          CP.completedTaskIds.add(o.id);
        }
      }
    }
    if (S.here?.type === 'challenge') {
      upsertTaskRecord(S, S.here);
      if (S.here.status === 'solved' || S.here.status === 'pending' || S.here.status === 'failed') {
        CP.completedTaskIds.add(S.here.id);
      }
    }
  }

  function isTaskFinished(S, obj, led = null) {
    if (!obj) return true;
    if (CP.completedTaskIds.has(obj.id)) return true;
    const ledRow = led || (S?.ledger || []).find((l) => l.id === obj.id);
    const statuses = [obj.status, ledRow?.status, S?.here?.id === obj.id ? S.here.status : null];
    if (statuses.some((st) => st === 'solved' || st === 'pending' || st === 'failed')) {
      CP.completedTaskIds.add(obj.id);
      return true;
    }
    const st = ledRow?.status || obj.status || 'open';
    if (st === 'locked' && !(S?.inventory?.retry > 0)) return true;
    if (obj.cap_left === 0 && !obj.after) return true;
    return false;
  }

  // =========================================================================
  // 2. Tier-1 Local Solver + Explainable Agentic JS AI Solver
  // =========================================================================
  function solveLocallySync(spot) {
    const raw = `${spot.text || ''}\n${spot.prompt || ''}`.trim();
    if (!raw || spot.forensics) return null;
    const hasClientOracle = spot.kind === 'client' && Boolean(spot.client_check);
    if (!hasClientOracle && raw.length > 260) return null;

    const b64Match = raw.match(/base64[^A-Za-z0-9+/]*([A-Za-z0-9+/]{8,}={0,2})/i);
    if (b64Match && /decode|decrypt|what\s+does/i.test(raw)) {
      const dec = tryDecodeBase64(b64Match[1]);
      if (dec !== null) {
        return {
          answer: typeof dec === 'string' ? dec : JSON.stringify(dec),
          explanation: 'Decoded Base64 string locally using UTF-8 decoder.',
          source: 'local:base64',
          confidence: 0.98,
        };
      }
    }

    const hexMatch = raw.match(/\b(?:hex|hexadecimal)[^0-9a-f]*([0-9a-f]{8,})\b/i);
    if (hexMatch && /decode|ascii|utf-?8|string/i.test(raw) && hexMatch[1].length % 2 === 0) {
      try {
        const bytes = new Uint8Array(hexMatch[1].match(/.{2}/g).map((h) => parseInt(h, 16)));
        const txt = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (!/[\x00-\x08\x0E-\x1F]/.test(txt)) {
          return { answer: txt, explanation: 'Decoded hexadecimal bytes locally as UTF-8.', source: 'local:hex', confidence: 0.98 };
        }
      } catch (_) {}
    }

    const exprMatch = raw.match(/(?:compute|calculate|evaluate|what\s+is|=)\s*:?\s*([0-9+\-*/().%\s^]{3,80})\??$/im);
    if (exprMatch) {
      const expr = exprMatch[1].replace(/\^/g, '**').trim();
      if (/^[0-9+\-*/().%\s*]+$/.test(expr) && /[+\-*/%]/.test(expr)) {
        try {
          const val = Function(`"use strict"; return (${expr});`)();
          if (typeof val === 'number' && Number.isFinite(val)) {
            return {
              answer: String(Math.round(val * 1e9) / 1e9),
              explanation: `Evaluated arithmetic expression (${expr}) locally.`,
              source: 'local:math',
              confidence: 0.98,
            };
          }
        } catch (_) {}
      }
    }

    const listMatch = raw.match(/\[([0-9.,\s\-]+)\]/);
    if (listMatch && raw.length <= 220) {
      const nums = listMatch[1].split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
      if (nums.length >= 2) {
        if (/\bsum\b|\btotal\b/i.test(raw) && !/mean|avg|average|median|min|max/i.test(raw)) {
          const v = nums.reduce((a, b) => a + b, 0);
          return { answer: String(Math.round(v * 1e6) / 1e6), explanation: `Summed ${nums.length} numbers locally.`, source: 'local:sum', confidence: 0.96 };
        }
        if (/\bmean\b|\baverage\b/i.test(raw) && !/sum|total|median|min|max/i.test(raw)) {
          const v = nums.reduce((a, b) => a + b, 0) / nums.length;
          return { answer: String(Math.round(v * 1e6) / 1e6), explanation: `Computed arithmetic mean of ${nums.length} numbers locally.`, source: 'local:mean', confidence: 0.96 };
        }
        if (/\bmedian\b/i.test(raw) && !/sum|total|mean|avg|min|max/i.test(raw)) {
          const s = [...nums].sort((a, b) => a - b);
          const m = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
          return { answer: String(Math.round(m * 1e6) / 1e6), explanation: `Computed median of ${nums.length} sorted numbers locally.`, source: 'local:median', confidence: 0.96 };
        }
        if (/\bmax(?:imum)?\b/i.test(raw) && !/sum|mean|median|min/i.test(raw)) {
          return { answer: String(Math.max(...nums)), explanation: `Found maximum of ${nums.length} numbers locally.`, source: 'local:max', confidence: 0.96 };
        }
        if (/\bmin(?:imum)?\b/i.test(raw) && !/sum|mean|median|max/i.test(raw)) {
          return { answer: String(Math.min(...nums)), explanation: `Found minimum of ${nums.length} numbers locally.`, source: 'local:min', confidence: 0.96 };
        }
      }
    }
    return null;
  }

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  async function runAgenticJS(codeStr, argNames = [], argValues = []) {
    const fn = new AsyncFunction(...argNames, `"use strict";\n${codeStr}`);
    const out = await fn(...argValues);
    if (out === undefined || out === null) return '';
    if (typeof out === 'object') return JSON.stringify(out);
    return String(out).trim();
  }

  function sanitizeAnswerForType(ans, spot) {
    let s = String(ans ?? '').trim();
    if (!s) return '';
    if ((s.startsWith('`') && s.endsWith('`')) || (s.startsWith('"') && s.endsWith('"') && !s.slice(1, -1).includes('"'))) {
      s = s.slice(1, -1).trim();
    }
    if (spot?.answer_type === 'number' && !spot?.forensics) {
      const cleaned = s.replace(/[₹$,\s]/g, '').replace(/\.$/, '');
      if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cleaned)) {
        const n = Number(cleaned);
        if (Number.isFinite(n)) return String(Math.round(n * 1e9) / 1e9);
      }
      const m = s.match(/(-?\d[\d,]*(?:\.\d+)?)/);
      if (m && s.length < 40) {
        const n = Number(m[1].replace(/,/g, ''));
        if (Number.isFinite(n)) return String(Math.round(n * 1e9) / 1e9);
      }
    }
    return s;
  }

  async function findSha256Variant(spot, rawAns) {
    if (!spot || spot.kind !== 'client' || !spot.client_check || !rawAns) return null;
    const cc = spot.client_check;
    const cands = new Set();
    const base = String(rawAns).trim();
    cands.add(base);
    cands.add(sanitizeAnswerForType(base, spot));
    cands.add(base.replace(/^[`"']|[`"']$/g, '').trim());
    cands.add(base.replace(/\.$/, '').trim());

    if (cc.type === 'number') {
      const n = Number(base.replace(/[₹$,\s%]/g, ''));
      if (Number.isFinite(n)) {
        for (const v of [n, Math.round(n), Math.floor(n), Math.ceil(n), Math.abs(n), n * 100, n / 100]) {
          cands.add(String(v));
          for (const d of [0, 1, 2, 3, 4]) cands.add(v.toFixed(d));
        }
      }
    } else if (cc.type === 'list') {
      cands.add(base.replace(/[\[\]]/g, '').trim());
      cands.add(base.split(/\n+/).map((x) => x.trim()).filter(Boolean).join(', '));
    }

    for (const c of cands) {
      if (!c) continue;
      if (await verifyClientCheck(spot, c)) return c;
    }
    return null;
  }

  function parseAIResponse(txt) {
    const raw = String(txt || '').trim();
    const codeTag = raw.match(/<CODE>([\s\S]*?)<\/CODE>/i);
    const ansTag = raw.match(/<ANSWER>([\s\S]*?)<\/ANSWER>/i);
    const expTag = raw.match(/<EXPLANATION>([\s\S]*?)<\/EXPLANATION>/i);
    const confTag = raw.match(/<CONFIDENCE>([\s\S]*?)<\/CONFIDENCE>/i);
    if (codeTag || ansTag) {
      const code = codeTag ? codeTag[1].replace(/^```(?:js|javascript)?\s*|```$/gi, '').trim() : '';
      const answer = ansTag ? ansTag[1].trim() : '';
      const explanation = expTag ? expTag[1].trim() : '';
      const confidence = confTag ? Number(confTag[1].trim()) : 0.85;
      return { code, answer, explanation, confidence: Number.isFinite(confidence) ? confidence : 0.85 };
    }

    const jsBlock = raw.match(/```(?:js|javascript)\s*([\s\S]*?)```/i);
    if (jsBlock) return { code: jsBlock[1].trim(), answer: '', explanation: 'Computed via generated JS.', confidence: 0.85 };

    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : raw;
    const start = candidate.indexOf('{'), end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      const slice = candidate.slice(start, end + 1);
      try { return JSON.parse(slice); } catch (_) {
        try { return JSON.parse(slice.replace(/\\([^"\\\/bfnrtu])/g, '\\\\$1')); } catch (_) {}
      }
    }

    const cleanLine = raw.replace(/^answer\s*:\s*/i, '').trim();
    if (cleanLine) return { code: '', answer: cleanLine, explanation: '', confidence: 0.7 };
    throw new Error('Empty AI response');
  }

  function buildRouteCandidates(cfg, { preferSecondary = false } = {}) {
    if (cfg.preset === 'aipipe-auto') {
      const primaryModel = (cfg.model || 'gpt-4.1').replace(/^openai\//, '');
      const list = [
        { kind: 'openai', label: `aipipe-openai/${primaryModel}`, endpoint: 'https://aipipe.org/openai/v1/chat/completions', model: primaryModel },
        { kind: 'gemini', label: 'aipipe-gemini/gemini-2.5-flash', endpoint: 'https://aipipe.org/geminiv1beta/models/gemini-2.5-flash:generateContent', model: 'gemini-2.5-flash' },
        { kind: 'openai', label: 'aipipe-openai/gpt-4.1-mini', endpoint: 'https://aipipe.org/openai/v1/chat/completions', model: 'gpt-4.1-mini' },
        { kind: 'gemini', label: 'aipipe-gemini/gemini-2.0-flash', endpoint: 'https://aipipe.org/geminiv1beta/models/gemini-2.0-flash:generateContent', model: 'gemini-2.0-flash' },
        { kind: 'openai', label: 'aipipe-openrouter/gpt-4.1-mini', endpoint: 'https://aipipe.org/openrouter/v1/chat/completions', model: 'openai/gpt-4.1-mini' },
      ];
      if (preferSecondary && list.length >= 2) return [list[1], list[0], ...list.slice(2)];
      return list;
    }
    if (cfg.preset === 'aipipe-gemini' || /geminiv1beta/i.test(cfg.endpoint)) {
      const m = (cfg.model || 'gemini-2.5-flash').replace(/^google\//, '');
      return [{ kind: 'gemini', label: `aipipe-gemini/${m}`, endpoint: `https://aipipe.org/geminiv1beta/models/${encodeURIComponent(m)}:generateContent`, model: m }];
    }
    return [{ kind: 'openai', label: cfg.model || 'custom', endpoint: cfg.endpoint, model: cfg.model }];
  }

  async function fetchWithTimeout(url, opts, timeoutMs = 45000) {
    const ctrl = new AbortController();
    const id = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...opts, signal: ctrl.signal });
    } finally {
      clearTimeout(id);
    }
  }

  async function requestLLM(systemPrompt, userPrompt, { maxTokens = null, preferSecondary = false } = {}) {
    const cfg = CP.ai;
    const routes = buildRouteCandidates(cfg, { preferSecondary });
    const errors = [];

    for (const rt of routes) {
      try {
        let res, data, content = '';
        if (rt.kind === 'gemini') {
          res = await fetchWithTimeout(rt.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey.trim()}` },
            body: JSON.stringify({
              systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: { temperature: 0, ...(maxTokens ? { maxOutputTokens: maxTokens } : {}) },
            }),
          });
          data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
          content = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        } else {
          res = await fetchWithTimeout(rt.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey.trim()}` },
            body: JSON.stringify({
              model: rt.model,
              temperature: 0,
              ...(maxTokens ? { max_tokens: maxTokens } : {}),
              messages: [
                ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
                { role: 'user', content: userPrompt },
              ],
            }),
          });
          data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
          content = data?.choices?.[0]?.message?.content || '';
        }
        if (!content) throw new Error('Empty response');
        return { content, usedLabel: rt.label };
      } catch (e) {
        errors.push(`${rt.label}: ${e.name === 'AbortError' ? 'Timeout' : (e.message || e)}`);
      }
    }
    throw new Error(errors.join(' | '));
  }

  function buildSpotPayloadForAI(spot) {
    const extra = {};
    const skip = new Set(['client_check', 'verbs', 'x', 'y', 'id', 'type', 'title', 'level', 'kind', 'answer_type', 'forensics', 'policy', 'text', 'prompt', 'hints', 'status', 'solves', 'marks', 'earned']);
    for (const [k, v] of Object.entries(spot || {})) {
      if (skip.has(k) || v === undefined || v === null) continue;
      extra[k] = v;
    }
    return extra;
  }

  function answersAgree(a, b, spot) {
    const ca = canonAnswer(sanitizeAnswerForType(a, spot), spot?.answer_type || 'text', false);
    const cb = canonAnswer(sanitizeAnswerForType(b, spot), spot?.answer_type || 'text', false);
    if (!ca || !cb) return false;
    if (ca === cb) return true;
    if (spot?.answer_type === 'number') {
      const na = Number(ca), nb = Number(cb);
      if (Number.isFinite(na) && Number.isFinite(nb)) {
        return Math.abs(na - nb) <= Math.max(1e-6, Math.abs(na) * 1e-4);
      }
    }
    return false;
  }

 async function callAgenticAI(spot, retryFeedback = '', { preferSecondary = false, prevCode = '' } = {}) {
    const cfg = CP.ai;
    if (!cfg.apiKey) throw new Error('Set your AI Pipe / OpenRouter / OpenAI API key in the Solve tab first.');

    const intelSnippet = {
      rooms: [...CP.intel.rooms.values()].slice(-30),
      spots: [...CP.intel.spots.values()].slice(-20),
    };
    const extraFields = buildSpotPayloadForAI(spot);
    const category = classifyTask(spot);

    const categoryRules = {
      inference: 'INFERENCE MODE: Enumerate all valid hypotheses/assignments in JS, filter by EVERY constraint in SPOT & INTEL, verify uniqueness, and return the exact deduced answer.',
      chess: 'CHESS MODE: Parse the exact FEN/board/move list from SPOT in JS, generate legal moves, check tactical motifs (mate, fork, pin, skewer), and return the exact move notation requested (UCI or SAN).',
      forensics: 'FORENSICS MODE: Cross-reference SPOT.questions with INTEL.rooms, INTEL.spots (decoded base64 & HTTP headers). Output one answer per line in exact order.',
    }[category] || '';

    const systemPrompt = [
      'You are an ultra-accurate solver for the IIT Madras TDS ROE Maze. Tasks have strictly LIMITED TRIES — never invent missing data.',
      'Runtime variables `SPOT` (full task object) and `INTEL` (recorded maze rooms/observatories/sensors) are passed directly into your `<CODE>` async JS function.',
      'ALWAYS use `SPOT` and `INTEL` directly in JS instead of manually re-typing numbers, tables, CSVs, JSONs, or strings.',
      categoryRules,
      'Respond using ONLY these XML tags:',
      '<CODE>// Compute & verify in JS using SPOT and INTEL, then `return <exact_answer>;`</CODE>',
      '<ANSWER>exact final answer matching answer_type (no units/prose/markdown; for forensics, one answer per line)</ANSWER>',
      '<EXPLANATION>1-2 concise sentences explaining how the answer was derived and verified.</EXPLANATION>',
      '<CONFIDENCE>0.95</CONFIDENCE>',
      'If critical data is missing from SPOT and INTEL, set CONFIDENCE below 0.4 and explain what is missing.',
    ].filter(Boolean).join('\n');

    const userPrompt = [
      `Title: ${spot.title || ''}${spot.level ? ` (Level ${spot.level})` : ''} | Category: ${category}`,
      `Kind: ${spot.kind || ''} | Answer Type: ${spot.answer_type || 'text'} | Forensics: ${Boolean(spot.forensics)}${spot.tries_left !== undefined ? ` | Tries Left: ${spot.tries_left}` : ''}`,
      spot.policy ? `Policy: ${spot.policy}` : '',
      `Text:\n${spot.text || ''}`,
      spot.prompt ? `Prompt:\n${spot.prompt}` : '',
      Array.isArray(spot.questions) && spot.questions.length ? `Questions (${spot.questions.length} — output exactly ${spot.questions.length} lines):\n${spot.questions.map((q, i) => `${i + 1}. ${typeof q === 'string' ? q : JSON.stringify(q)}`).join('\n')}` : '',
      spot.hints?.length ? `Hints:\n- ${spot.hints.join('\n- ')}` : '',
      Object.keys(extraFields).length ? `Additional Task Fields (also in SPOT):\n${JSON.stringify(extraFields).slice(0, 3500)}` : '',
      (intelSnippet.rooms.length || intelSnippet.spots.length) ? `Recorded Maze Intel (also in INTEL):\n${JSON.stringify(intelSnippet).slice(0, 3500)}` : '',
      prevCode ? `PREVIOUS CODE:\n${prevCode.slice(0, 2200)}` : '',
      retryFeedback ? `FEEDBACK TO FIX: ${retryFeedback}` : '',
    ].filter(Boolean).join('\n\n');

    const { content, usedLabel } = await requestLLM(systemPrompt, userPrompt, { preferSecondary });
    const parsed = parseAIResponse(content);

    const rawTextAns = parsed.answer !== undefined && parsed.answer !== null ? sanitizeAnswerForType(parsed.answer, spot) : '';
    let computedAns = '';
    let finalAns = rawTextAns;
    let source = `ai:${usedLabel}`;
    let agreed = null;

    if (parsed.code && typeof parsed.code === 'string' && parsed.code.trim()) {
      try {
        const computed = await runAgenticJS(parsed.code, ['SPOT', 'INTEL'], [spot, intelSnippet]);
        if (computed !== '') {
          computedAns = sanitizeAnswerForType(computed, spot);
          finalAns = computedAns;
          source = `agentic-js:${usedLabel}`;
          if (rawTextAns) agreed = answersAgree(computedAns, rawTextAns, spot);
        }
      } catch (jsErr) {
        if (!retryFeedback) {
          return await callAgenticAI(spot, `Your JS code threw a runtime error: "${jsErr.message}". Fix the bug and return a clean <CODE> block.`, { preferSecondary, prevCode: parsed.code });
        }
        if (!finalAns) throw new Error(`Agentic JS error: ${jsErr.message}`);
      }
    }

    if (spot.forensics && Array.isArray(spot.questions) && spot.questions.length > 1 && finalAns) {
      const lines = finalAns.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length !== spot.questions.length && !retryFeedback) {
        return await callAgenticAI(
          spot,
          `Forensics requires EXACTLY ${spot.questions.length} non-empty lines, but got ${lines.length}. Fix and return exactly ${spot.questions.length} lines.`,
          { preferSecondary, prevCode: parsed.code || '' }
        );
      }
    }

    return {
      answer: finalAns,
      altAnswer: (agreed === false && rawTextAns && rawTextAns !== computedAns) ? rawTextAns : null,
      agreed,
      explanation: parsed.explanation || '',
      category,
      source,
      confidence: Number(parsed.confidence ?? 0.85),
      code: parsed.code || null,
    };
  }

  async function testAIConnection() {
    const cfg = CP.ai;
    if (!cfg.apiKey) return setToast('Paste your personal AI Pipe / API token first.');
    if (!cfg.endpoint) return setToast('Select a provider or enter an endpoint URL.');
    const t0 = Date.now();
    setToast('Testing AI connection...');
    try {
      const { usedLabel } = await requestLLM('', 'Reply with only the number 2.', { maxTokens: 16 });
      setToast(`✓ Connected via ${usedLabel} (${Date.now() - t0}ms) — ready!`);
      return true;
    } catch (e) {
      logError('AI Test', e);
      setToast(`✗ Connection failed: ${e.message || e}`);
      return false;
    }
  }

  function fillAnswerInput(ans) {
    const inp = document.getElementById('answer');
    if (inp) {
      inp.value = ans;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function submitSpotAnswer(spot, answer) {
    const maze = getMaze();
    const S = getS();
    if (!maze || !S || !spot?.id) return null;
    const extra = {};
    if (spot.kind === 'client' && spot.client_check) {
      extra.client_ok = await verifyClientCheck(spot, answer);
    }
    const r = await maze.cmd({ t: 'answer', spot: spot.id, answer, ...extra });
    if (r?.spot) {
      const o = S.objs?.get(keyOf(S.me.x, S.me.y));
      if (o && o.id === spot.id) o.status = r.spot.status;
      upsertTaskRecord(S, r.spot, { lastAnswer: answer });
      syncCompletedTasks(S);
    }
    return r;
  }

  // =========================================================================
  // 3. External Tab Manager & Lab API Handoff
  // =========================================================================
  function detectLabAPI(win, url) {
    let docText = '', docHtml = '';
    try {
      docText = String(win?.document?.body?.innerText || '');
      docHtml = String(win?.document?.documentElement?.innerHTML || '');
    } catch (_) {}
    const combined = `${docText}\n${docHtml}`;
    const apiMatch = combined.match(/https?:\/\/[^\s"'<>]+\/maze\/api\/lab\/([a-z0-9_-]+)\/task/i);
    const relMatch = combined.match(/\/maze\/api\/lab\/([a-z0-9_-]+)\/task/i);
    const urlSlugMatch = String(url || '').match(/\/lab\/([a-z0-9_-]+)/i);
    const slug = apiMatch?.[1] || relMatch?.[1] || urlSlugMatch?.[1];
    if (!slug) return null;
    const origin = new URL(url, location.origin).origin;
    const base = `${origin}/maze/api/lab/${slug}`;

    let ticket = null;
    for (const candidateUrl of [url, win?.location?.href].filter(Boolean)) {
      try {
        const u = new URL(candidateUrl, location.origin);
        const q = new URLSearchParams(u.search);
        const h = new URLSearchParams(u.hash.replace(/^#/, ''));
        ticket = h.get('ticket') || q.get('ticket') || h.get('token') || q.get('token') || null;
        if (!ticket) {
          const mJwt = String(candidateUrl).match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
          if (mJwt) ticket = mJwt[0];
        }
        if (ticket) break;
      } catch (_) {}
    }
    if (!ticket) {
      try {
        for (const st of [win.sessionStorage, win.localStorage]) {
          for (let i = 0; i < st.length; i++) {
            const k = st.key(i), v = st.getItem(k) || '';
            if (/ticket|lab|token/i.test(k) && /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v)) { ticket = v; break; }
          }
          if (ticket) break;
        }
      } catch (_) {}
    }
    if (!ticket) {
      const jwtMatch = combined.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
      if (jwtMatch) ticket = jwtMatch[0];
    }
    const checkHint = (combined.match(/\/check\s+([^\n<]+)/i) || [])[1] || '';
    return { slug, base, ticket, checkHint };
  }

  function buildCrossOriginBookmarkSnippet() {
    const routes = buildRouteCandidates(CP.ai);
    const cfg = JSON.stringify({ apiKey: CP.ai.apiKey, routes });
    return `(async()=>{const cfg=${cfg};const txt=(document.body.innerText||'').slice(0,6000);const ctrls=[...document.querySelectorAll('input,textarea,select,button,code,pre')].slice(0,45).map((e,i)=>({cid:i+1,tag:e.tagName,id:e.id,name:e.name,type:e.type,ph:e.placeholder,val:e.value,txt:(e.textContent||'').trim().slice(0,80)}));const sys='You are an assistant for a web task. Return ONLY <ANSWER>proposed answer</ANSWER><EXPLANATION>brief steps</EXPLANATION>. Do NOT auto-submit.';const usr='Title: '+document.title+'\\nText:\\n'+txt+'\\nControls:\\n'+JSON.stringify(ctrls);let out='';for(const rt of cfg.routes){try{const isG=rt.kind==='gemini';const r=await fetch(rt.endpoint,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+cfg.apiKey},body:JSON.stringify(isG?{systemInstruction:{parts:[{text:sys}]},contents:[{role:'user',parts:[{text:usr}]}],generationConfig:{temperature:0}}:{model:rt.model,temperature:0,messages:[{role:'system',content:sys},{role:'user',content:usr}]})});const d=await r.json();if(!r.ok)continue;out=isG?(d.candidates?.[0]?.content?.parts?.map(p=>p.text).join('')||''):(d.choices?.[0]?.message?.content||'');if(out)break;}catch(_){}}console.log('[ROE Tab Helper]',out);})();`;
  }

  async function handleExternalLinkTask(spot, { autoTriggered = false } = {}) {
    const maze = getMaze(), S = getS();
    if (!maze || !spot?.id) return null;

    // Reuse existing open tab for this spot if still open
    const existing = CP.externalTabs.get(spot.id);
    if (existing?.win && !existing.win.closed && !autoTriggered) {
      existing.win.focus();
      setToast(`Focused existing tab for "${spot.title}".`);
      return existing;
    }

    const win = !autoTriggered ? window.open('about:blank', '_blank') : null;
    try {
      setToast(`Opening external task "${spot.title}"...`);
      const r = await maze.cmd({ t: 'link', spot: spot.id });
      const url = r?.url;
      if (!url) {
        win?.close();
        setToast('Server did not return a link URL.');
        return null;
      }
      if (win) win.location = url;

      let isCrossOrigin = false;
      let capturedText = '';
      if (win) {
        for (let i = 0; i < 30; i++) {
          await new Promise((res) => setTimeout(res, 150));
          try {
            const ready = win.location.href !== 'about:blank' && win.document?.readyState === 'complete';
            const bodyTxt = String(win.document?.body?.innerText || '').trim();
            if (ready && bodyTxt.length > 40) {
              capturedText = bodyTxt.slice(0, 3500);
              break;
            }
          } catch {
            isCrossOrigin = true;
            break;
          }
        }
      }

      const tabEntry = {
        spotId: spot.id,
        title: spot.title || `External (${S.me.x},${S.me.y})`,
        x: S.me.x, y: S.me.y,
        room: regionNameAt(S, S.me.x, S.me.y),
        url,
        win,
        isCrossOrigin,
        capturedText,
        completionCode: null,
        openedAt: new Date().toLocaleTimeString(),
      };
      CP.externalTabs.set(spot.id, tabEntry);
      upsertTaskRecord(S, spot, { url, status: 'attempted' });

      if (win && !isCrossOrigin) {
        await new Promise((res) => setTimeout(res, 300));
        let labInfo = detectLabAPI(win, url);
        if (labInfo && !labInfo.ticket) {
          try {
            const btns = [...win.document.querySelectorAll('button')];
            const copyTickBtn = btns.find((b) => /copy\s+(?:my\s+)?ticket/i.test(b.textContent || ''));
            if (copyTickBtn) {
              copyTickBtn.click();
              await new Promise((res) => setTimeout(res, 150));
              const clip = (await navigator.clipboard.readText()).trim();
              if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(clip)) labInfo.ticket = clip;
            }
          } catch (_) {}
        }
        if (labInfo?.base && labInfo?.ticket) {
          const curlCmd = `curl -s -X POST ${labInfo.base}/task -H "Authorization: Bearer ${labInfo.ticket}" -H "Content-Type: application/json" -d '{}'`;
          try { await navigator.clipboard.writeText(curlCmd); } catch (_) {}
          const nextStep = `Lab curl copied (0 tokens)! Paste into 'python roe_lab_agent.py' terminal & press Enter.`;
          CP.lastSolve = {
            spotId: spot.id, title: spot.title, category: 'lab',
            answer: `Lab API -> /lab/${labInfo.slug} (curl copied)`,
            explanation: 'Detected Lab API & Bearer ticket from opened tab.',
            source: 'lab-handoff:0-tokens', verified: null, confidence: 1.0,
            externalUrl: url, nextStep, error: null, ts: new Date().toLocaleTimeString(),
          };
          setToast(`✓ ${nextStep}`);
          renderHUD();
          return CP.lastSolve;
        }
      }

      const nextStep = spot.lab
        ? 'Switch to the opened tab to solve & submit (marks sync back automatically).'
        : 'Solve in the opened tab, copy the completion code, return here, and click "Hand In".';
      CP.lastSolve = {
        spotId: spot.id, title: spot.title, category: 'external',
        answer: isCrossOrigin ? 'Cross-origin tab linked' : 'External tab linked & text captured',
        explanation: capturedText ? `Captured ${capturedText.length} chars of visible question text.` : 'Cross-origin page; use manual verification in the opened tab.',
        source: 'external-tab-manager', verified: null, confidence: null,
        externalUrl: url, nextStep, error: null, ts: new Date().toLocaleTimeString(),
      };
      setToast(nextStep);
      renderHUD();
      return CP.lastSolve;
    } catch (e) {
      win?.close();
      logError('External Link', e);
      setToast(`External link error: ${e.message || e}`);
      return null;
    }
  }

  async function handInClipboardToken(targetSpotId = null) {
    const maze = getMaze(), S = getS();
    const spot = targetSpotId ? { id: targetSpotId, title: CP.externalTabs.get(targetSpotId)?.title || targetSpotId } : S?.here;
    if (!maze || !spot?.id) return setToast('Step onto the external ? task first.');
    let token = document.getElementById('token')?.value?.trim() || '';
    if (!token) {
      try { token = (await navigator.clipboard.readText()).trim(); } catch (_) {}
    }
    if (!token) return setToast('Copy the completion code from the external tab first.');
    try {
      const r = await maze.cmd({ t: 'token', spot: spot.id, token });
      const tab = CP.externalTabs.get(spot.id);
      if (tab) tab.completionCode = token;
      if (r?.spot) {
        S.here = r.spot;
        const o = S.objs?.get(keyOf(S.me.x, S.me.y));
        if (o) o.status = r.spot.status;
        upsertTaskRecord(S, r.spot, { completionCode: token });
        syncCompletedTasks(S);
      }
      setToast(r?.message || 'Code handed in & recorded!');
      renderHUD();
    } catch (e) {
      logError('Hand In', e);
      setToast(`Hand-in error: ${e.message || e}`);
    }
  }

  async function solveActiveTask({ autoTriggered = false, forceFresh = false } = {}) {
    const S = getS();
    let spot = S?.here;
    if (!spot || spot.type !== 'challenge') {
      if (!autoTriggered) setToast('Step onto a ? task (or press E) first.');
      return null;
    }
    upsertTaskRecord(S, spot);
    const verbs = spot.verbs || [];

    if (verbs.includes('roll') && !spot.rolls && !verbs.includes('answer')) {
      try {
        setToast(`Rolling die on "${spot.title}"...`);
        const r = await getMaze().cmd({ t: 'roll', spot: spot.id });
        if (r?.spot) {
          S.here = spot.bonusView ? { ...r.spot, bonusView: true } : r.spot;
          spot = S.here;
          upsertTaskRecord(S, spot);
          setToast(`Rolled a ${r.die}! Solving revealed task...`);
        }
      } catch (e) {
        logError('Roll', e);
        setToast(`Roll error: ${e.message || e}`);
        return null;
      }
    }

    const updatedVerbs = spot.verbs || [];
    if (updatedVerbs.includes('link') && !updatedVerbs.includes('answer')) {
      if (autoTriggered) return null;
      return await handleExternalLinkTask(spot, { autoTriggered: false });
    }
    if (!updatedVerbs.includes('answer')) {
      if (!autoTriggered) setToast('No direct answer/link/roll action available right now.');
      return null;
    }
    if (isTaskFinished(S, spot)) return null;

    const qHash = fastHash(`${spot.text || ''}|${spot.prompt || ''}|${JSON.stringify(spot.questions || [])}`);
    const spotKey = `${spot.id}:L${spot.level || 0}:${qHash}`;

    if (!forceFresh && CP.solveCache.has(spotKey)) {
      const cached = CP.solveCache.get(spotKey);
      fillAnswerInput(cached.answer);
      CP.lastSolve = cached;
      setToast(`Loaded verified cached answer (0 tokens): ${cached.answer}`);
      if (CP.hudTab === 'solve') renderHUD();
      return cached;
    }
    if (autoTriggered && CP.autoSolvedKeys.has(spotKey)) return null;
    if (CP.solvingSpotKey === spotKey) return null;
    CP.solvingSpotKey = spotKey;
    if (autoTriggered) CP.autoSolvedKeys.add(spotKey);

    try {
      let result = solveLocallySync(spot);
      let verified = result ? await verifyClientCheck(spot, result.answer) : null;
      if (verified === false) {
        const hit = await findSha256Variant(spot, result.answer);
        if (hit) { result.answer = hit; verified = true; }
        else result = null;
      }

      if (!result && CP.ai.apiKey) {
        setToast(`Solving "${spot.title}" (${classifyTask(spot)})...`);
        result = await callAgenticAI(spot);
        verified = await verifyClientCheck(spot, result.answer);

        if (verified === false) {
          const hit = await findSha256Variant(spot, result.answer);
          if (hit) {
            result.answer = hit;
            result.source += '+sha-fmt';
            verified = true;
          } else {
            for (let retry = 1; retry <= 2 && verified === false; retry++) {
              setToast(`SHA-256 mismatch — self-correcting (${retry}/2)...`);
              result = await callAgenticAI(
                spot,
                `Previous answer "${result.answer}" FAILED exact SHA-256 verification. Fix the bug in your JS code and recompute.`,
                { preferSecondary: retry === 2, prevCode: result.code || '' }
              );
              verified = await verifyClientCheck(spot, result.answer);
              if (verified === false) {
                const hit2 = await findSha256Variant(spot, result.answer);
                if (hit2) { result.answer = hit2; result.source += '+sha-fmt'; verified = true; }
              }
            }
          }
        } else if (verified === null && result.agreed === false && result.altAnswer) {
          setToast(`Cross-checking "${spot.title}" (Code=${result.answer} vs AI=${result.altAnswer})...`);
          try {
            const tie = await callAgenticAI(
              spot,
              `Conflicting candidates: Code="${result.answer}" vs Reasoning="${result.altAnswer}". Verify carefully with clean JS over SPOT & INTEL.`,
              { preferSecondary: true, prevCode: result.code || '' }
            );
            if (tie?.answer) {
              const matchesPrimary = answersAgree(tie.answer, result.answer, spot);
              const matchesAlt = answersAgree(tie.answer, result.altAnswer, spot);
              result = { ...tie, agreed: matchesPrimary || matchesAlt || tie.agreed, source: `${tie.source} (2-model check)` };
            }
          } catch (_) {}
        }
      }

      if (!result || !result.answer) {
        const msg = CP.ai.apiKey ? 'Could not solve automatically — click Copy Task.' : 'Add your AI Pipe token in the Solve tab for AI solving.';
        CP.lastSolve = { spotId: spot.id, title: spot.title, answer: null, source: null, verified: null, error: msg, ts: new Date().toLocaleTimeString() };
        if (!autoTriggered) setToast(msg);
        if (CP.hudTab === 'solve') renderHUD();
        return null;
      }

      fillAnswerInput(result.answer);
      const conf = Number(result.confidence ?? 0.85);
      const nextStep = verified === true
        ? 'SHA-256 verified 100% — safe to click Check!'
        : verified === false
          ? 'WARNING: Failed SHA-256 check! Do NOT submit — click ↻ Re-solve.'
          : conf < 0.75
            ? 'LOW CONFIDENCE — verify manually before clicking Check!'
            : result.agreed === true
              ? 'JS Code & AI agree — review briefly and click Check.'
              : 'Review answer & explanation before clicking Check.';

      CP.lastSolve = {
        spotId: spot.id, title: spot.title, category: result.category || classifyTask(spot),
        answer: result.answer, explanation: result.explanation || '',
        source: result.source, verified, agreed: result.agreed,
        confidence: conf, nextStep, error: null, ts: new Date().toLocaleTimeString(),
      };
      upsertTaskRecord(S, spot, { lastAnswer: result.answer, confidence: conf });
      if (verified !== false) {
        CP.solveCache.set(spotKey, CP.lastSolve);
        if (verified === true) schedulePersistDB();
      }

      // Strictly only auto-submit 100% SHA-256 verified answers
      const canAutoSubmit = CP.ai.autoSubmitVerified && verified === true;
      if (canAutoSubmit) {
        const sub = await submitSpotAnswer(spot, result.answer);
        setToast(`Auto-submitted "${result.answer}" (SHA-256 ✓): ${sub?.message || sub?.result || 'done'}`);
      } else {
        const badge = verified === true ? 'SHA-256 ✓' : verified === false ? 'SHA-256 ✗' : `Conf ${Math.round(conf * 100)}%`;
        setToast(`Filled: ${result.answer} [${badge}]`);
      }
      if (CP.hudTab === 'solve') renderHUD();
      return CP.lastSolve;
    } catch (e) {
      logError('Solve', e);
      CP.lastSolve = { spotId: spot.id, title: spot.title, answer: null, source: null, verified: null, error: e.message || String(e), ts: new Date().toLocaleTimeString() };
      setToast(`Solve error: ${e.message || e}`);
      if (CP.hudTab === 'solve') renderHUD();
      return null;
    } finally {
      if (CP.solvingSpotKey === spotKey) CP.solvingSpotKey = null;
    }
  }

  // =========================================================================
  // 4. Forensics, WS Observer & Trap Auto-Noting
  // =========================================================================
  function recordWsMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'batch' && Array.isArray(m.m)) { m.m.forEach(recordWsMessage); return; }

    if (m.t === 'region' && m.region?.name) {
      const name = m.region.name;
      const standardKeys = new Set(['t', 'region', 'chat', 'text', 'sign']);
      const hiddenFields = {};
      for (const [k, v] of Object.entries(m)) {
        if (!standardKeys.has(k) && v !== undefined && v !== null) hiddenFields[k] = v;
      }
      const prev = CP.intel.rooms.get(name) || { room: name, sign: null, hiddenFields: {}, inspectText: null };
      const merged = {
        room: name, sign: m.sign ?? prev.sign,
        hiddenFields: { ...prev.hiddenFields, ...hiddenFields },
        inspectText: prev.inspectText, seenAt: new Date().toLocaleTimeString(),
      };
      CP.intel.rooms.set(name, merged);
      if (m.sign || Object.keys(hiddenFields).length) {
        CP.intel.events.push({ kind: 'room', room: name, sign: m.sign || null, hidden: hiddenFields, at: merged.seenAt });
        if (CP.intel.events.length > 200) CP.intel.events.shift();
      }
      return;
    }

    if (m.t === 'here' && m.spot) {
      const S = getS();
      if (m.spot.type === 'challenge') upsertTaskRecord(S, m.spot);
      captureSpotForensics(m.spot);
      if (m.spot.type === 'challenge' && CP.ai.autoSolveOnStep && !CP.exploring) {
        setTimeout(() => solveActiveTask({ autoTriggered: true }), 120);
      }
      return;
    }

    if (m.t && !STANDARD_WS_TYPES.has(m.t)) {
      CP.intel.unknownWs.push({ t: m.t, payload: m, at: new Date().toLocaleTimeString() });
      if (CP.intel.unknownWs.length > 50) CP.intel.unknownWs.shift();
      if (CP.hudTab === 'intel') renderHUD();
    }
  }

  async function captureSpotForensics(spot) {
    if (!spot?.id) return;
    const S = getS();
    const decodedFields = {};
    for (const [k, v] of Object.entries(spot)) {
      if (STANDARD_SPOT_KEYS.has(k) || v === undefined || v === null) continue;
      const dec = tryDecodeBase64(v);
      decodedFields[k] = dec !== null ? dec : v;
    }
    const isSpecial = spot.type === 'observe' || !STANDARD_OBJ_TYPES.has(spot.type) || Object.keys(decodedFields).length > 0 || spot.header;
    if (!isSpecial) return;

    const prev = CP.intel.spots.get(spot.id) || {
      id: spot.id, type: spot.type || 'unknown', title: spot.title || spot.label || spot.id,
      display: spot.display || null, decodedFields: {}, headers: null,
    };
    const rec = {
      ...prev, display: spot.display ?? prev.display,
      decodedFields: { ...prev.decodedFields, ...decodedFields },
      seenAt: new Date().toLocaleTimeString(),
    };
    CP.intel.spots.set(spot.id, rec);

    if (spot.header && !rec.headers && S?.world?.id && S?.token && typeof fetch === 'function') {
      try {
        const res = await fetch(`/maze/api/w/${encodeURIComponent(S.world.id)}/console`, {
          headers: { Authorization: `Bearer ${S.token}` },
        });
        const hdrs = {};
        res.headers.forEach((val, key) => {
          if (/^(x-|observatory|maze|sensor|reading|code|token|secret)/i.test(key)) hdrs[key] = val;
        });
        rec.headers = hdrs;
        CP.intel.spots.set(spot.id, rec);
      } catch (_) {}
    }
    if (CP.hudTab === 'intel') renderHUD();
  }

  function ensureWsObserver() {
    const S = getS();
    if (!S?.ws || S.ws === CP.attachedWs) return;
    if (CP.attachedWs && CP.wsListener) {
      try { CP.attachedWs.removeEventListener('message', CP.wsListener); } catch (_) {}
    }
    CP.wsListener = (e) => {
      if (typeof e.data === 'string' && e.data.startsWith('{')) {
        try { recordWsMessage(JSON.parse(e.data)); } catch (_) {}
      }
    };
    try {
      S.ws.addEventListener('message', CP.wsListener);
      CP.attachedWs = S.ws;
    } catch (_) {}
  }

  async function checkAndAutoNoteTrap(S) {
    if (!S?.me) return false;
    const { x, y } = S.me;
    const k = keyOf(x, y);
    const obj = S.objs?.get(k);
    if (!obj || obj.type !== 'trap') return false;

    CP.confirmedTraps.add(k);
    schedulePersistDB();

    if (!CP.autoNoteTraps) return false;
    if (CP.notedTraps.has(k) || hasTrapWarningNote(S, x, y)) {
      CP.notedTraps.add(k);
      return false;
    }
    CP.notedTraps.add(k);
    const trapTxt = String(S.trapNote?.text || '');
    const noteMsg = /meeting/i.test(trapTxt)
      ? '⚠ MEETING TRAP here (-1 min)! Avoid this square.'
      : /revolving/i.test(trapTxt)
        ? '⚠ REVOLVING DOOR trap here! Avoid this square.'
        : '⚠ TRAP here! Avoid this square.';
    try {
      await getMaze().cmd({ t: 'note', text: noteMsg });
      setToast(`Auto-noted trap at (${x},${y})!`);
      return true;
    } catch (_) {
      CP.notedTraps.delete(k);
      return false;
    }
  }

  function trapFreezeLeftMs(S) {
    if (!S?.trapNote?.until) return 0;
    return Math.max(0, S.trapNote.until - (Date.now() + (S.offset || 0)));
  }

  // =========================================================================
  // 5. Loop-Proof Trap-Safe Dijkstra Pathfinding & ROI Priority Engine
  // =========================================================================
  function runDijkstra(S, start, { strictAvoidTraps = true } = {}) {
    const startKey = keyOf(start.x, start.y);
    const dist = new Map([[startKey, 0]]);
    const prev = new Map();
    const heap = [[0, startKey]];

    while (heap.length > 0) {
      let minIdx = 0;
      for (let i = 1; i < heap.length; i++) {
        if (heap[i][0] < heap[minIdx][0]) minIdx = i;
      }
      const [d, cur] = heap.splice(minIdx, 1)[0];
      if (d > (dist.get(cur) ?? Infinity)) continue;

      const { x, y } = parseKey(cur);
      for (const dir of DIRS) {
        const nx = x + dir.dx, ny = y + dir.dy;
        if (!isWalkable(S, nx, ny)) continue;
        const hardTrap = isTrapHazard(S, nx, ny);
        if (strictAvoidTraps && hardTrap) continue;

        const nk = keyOf(nx, ny);
        const nd = d + (hardTrap ? 500 : 1);
        if (nd < (dist.get(nk) ?? Infinity)) {
          dist.set(nk, nd);
          prev.set(nk, cur);
          heap.push([nd, nk]);
        }
      }
    }
    return { dist, prev };
  }

  function buildPath(prev, startKey, targetKey) {
    if (startKey === targetKey) return [parseKey(startKey)];
    if (!prev.has(targetKey)) return null;
    const path = [];
    let cur = targetKey;
    while (cur && cur !== startKey) {
      path.push(parseKey(cur));
      cur = prev.get(cur);
    }
    path.push(parseKey(startKey));
    path.reverse();
    return path;
  }

  function pathCorners(path) {
    if (!path || path.length <= 2) return path || [];
    const pts = [path[0]];
    for (let i = 1; i < path.length - 1; i++) {
      const dx1 = path[i].x - path[i - 1].x, dy1 = path[i].y - path[i - 1].y;
      const dx2 = path[i + 1].x - path[i].x, dy2 = path[i + 1].y - path[i].y;
      if (dx1 !== dx2 || dy1 !== dy2) pts.push(path[i]);
    }
    pts.push(path[path.length - 1]);
    return pts;
  }

  function anyHazardNearPath(S, path) {
    if (!path || path.length < 2) return false;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of path) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    minX = Math.max(0, minX - 2); maxX = Math.min(S.W - 1, maxX + 2);
    minY = Math.max(0, minY - 2); maxY = Math.min(S.H - 1, maxY + 2);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        if (isTrapHazard(S, x, y)) return true;
      }
    }
    return false;
  }

  function isRunCancelled(runKind, runId) {
    if (runId === null) return false;
    if (runKind === 'explore') return CP.exploreRunId !== runId;
    if (runKind === 'nav') return CP.navRunId !== runId;
    return false;
  }

  function stopNavigation(msg) {
    if (!CP.navigating) return;
    CP.navigating = false;
    CP.navRunId++;
    try { getMaze()?.cmd({ t: 'stop' }).catch(() => {}); } catch (_) {}
    if (msg) setToast(msg);
  }

  async function waitUntilStopped(S, runKind, runId, targetWp, remainingPath = [], { timeoutMs = 15000 } = {}) {
    const start = Date.now();
    const graceEnd = start + Math.min(140, Math.max(60, Math.floor((S.stepMs || 180) * 0.65)));
    while (Date.now() < graceEnd) {
      if (isRunCancelled(runKind, runId)) return 'cancelled';
      if (S.moving) break;
      if (targetWp && S.me.x === targetWp.x && S.me.y === targetWp.y) return 'arrived';
      if (trapFreezeLeftMs(S) > 0) { await checkAndAutoNoteTrap(S); return 'trapped'; }
      await new Promise((r) => setTimeout(r, 20));
    }

    while (Date.now() - start < timeoutMs) {
      if (isRunCancelled(runKind, runId)) return 'cancelled';
      if (remainingPath.length > 1) {
        const aheadHazard = remainingPath.some((p) => (p.x !== S.me.x || p.y !== S.me.y) && isTrapHazard(S, p.x, p.y));
        if (aheadHazard) {
          try { await getMaze().cmd({ t: 'stop' }); } catch (_) {}
          return 'reroute';
        }
      }
      if (isConfirmedTrap(S, S.me.x, S.me.y) || trapFreezeLeftMs(S) > 0) {
        await checkAndAutoNoteTrap(S);
        return 'trapped';
      }
      if (targetWp && S.me.x === targetWp.x && S.me.y === targetWp.y) return 'arrived';
      if (!S.moving) {
        if (!targetWp || (S.me.x === targetWp.x && S.me.y === targetWp.y)) return 'arrived';
        return 'reroute';
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    return 'timeout';
  }

  async function travelAlongPath(path, label = '', runId = null, { runKind = 'explore' } = {}) {
    const maze = getMaze(), S = getS();
    if (!maze || !S || !path || path.length < 2) return 'arrived';

    const goal = path[path.length - 1];
    CP.activePath = path;
    CP.activeTarget = { x: goal.x, y: goal.y, label };

    if (!anyHazardNearPath(S, path)) {
      S.travelTo = [goal.x, goal.y];
      await maze.cmd({ t: 'travel', x: goal.x, y: goal.y });
      if (runId !== null) {
        return await waitUntilStopped(S, runKind, runId, goal, path, {
          timeoutMs: Math.max(5000, path.length * (S.stepMs || 180) + 4000),
        });
      }
      return 'started';
    }

    const waypoints = pathCorners(path).slice(1);
    for (const wp of waypoints) {
      if (isRunCancelled(runKind, runId)) return 'cancelled';
      S.travelTo = [wp.x, wp.y];
      await maze.cmd({ t: 'travel', x: wp.x, y: wp.y });
      const st = await waitUntilStopped(S, runKind, runId, wp, path, { timeoutMs: 12000 });
      if (st !== 'arrived') return st;
    }
    return 'arrived';
  }

  async function navigateToGoal(goalX, goalY, label = '') {
    const S = getS();
    if (!S?.me || !S?.map) return false;
    stopExploring();
    stopNavigation();

    CP.navigating = true;
    const runId = ++CP.navRunId;
    const goalKey = keyOf(goalX, goalY);
    const niceLabel = label || `(${goalX},${goalY})`;

    try {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (CP.navRunId !== runId) return false;
        if (S.me.x === goalX && S.me.y === goalY) {
          CP.activePath = [];
          setToast(`Arrived at ${niceLabel}!`);
          if (CP.ai.autoSolveOnStep && S.here?.type === 'challenge') {
            setTimeout(() => solveActiveTask({ autoTriggered: true }), 150);
          }
          return true;
        }

        await checkAndAutoNoteTrap(S);
        const freezeMs = trapFreezeLeftMs(S);
        if (freezeMs > 0) {
          setToast(`Trap noted! Waiting ${Math.ceil(freezeMs / 1000)}s then auto-resuming -> ${niceLabel}...`);
          await new Promise((r) => setTimeout(r, Math.min(900, freezeMs + 250)));
          continue;
        }

        const startKey = keyOf(S.me.x, S.me.y);
        const { dist, prev } = runDijkstra(S, S.me, { strictAvoidTraps: true });
        if (!dist.has(goalKey)) {
          CP.inaccessibleTiles.add(goalKey);
          schedulePersistDB();
          setToast(`⚠ Blocked by trap/wall — cannot reach ${niceLabel} safely.`);
          return false;
        }
        const path = buildPath(prev, startKey, goalKey);
        if (!path || path.length < 2) {
          setToast(`Cannot find safe path to ${niceLabel}.`);
          return false;
        }

        setToast(attempt === 0 ? `Walking ${path.length - 1} steps -> ${niceLabel}` : `Rerouting (${path.length - 1} steps) -> ${niceLabel}...`);
        try {
          const st = await travelAlongPath(path, niceLabel, runId, { runKind: 'nav' });
          if (st === 'cancelled') return false;
          if (st === 'arrived' && S.me.x === goalX && S.me.y === goalY) {
            CP.activePath = [];
            setToast(`Arrived at ${niceLabel}!`);
            if (CP.ai.autoSolveOnStep && S.here?.type === 'challenge') {
              setTimeout(() => solveActiveTask({ autoTriggered: true }), 150);
            }
            return true;
          }
        } catch (err) {
          if (trapFreezeLeftMs(S) > 0 || /wait|trap|freeze|busy|move|cool|second/i.test(String(err?.message || ''))) {
            await checkAndAutoNoteTrap(S);
            await new Promise((r) => setTimeout(r, 700));
            continue;
          }
          logError('Navigate', err);
          setToast(err?.message || String(err));
          return false;
        }
      }
      setToast(`Paused navigation to ${niceLabel} after repeated detours.`);
      return false;
    } finally {
      if (CP.navRunId === runId) CP.navigating = false;
    }
  }

  function getSpecialSpots(S) {
    if (!S?.objs) return [];
    const list = [];
    for (const o of S.objs.values()) {
      if (!STANDARD_OBJ_TYPES.has(o.type)) {
        list.push({ id: o.id, type: o.type, x: o.x, y: o.y, room: regionNameAt(S, o.x, o.y) });
      }
    }
    return list;
  }

  function findNearestReachableTileTo(S, dist, prev, startKey, tx, ty) {
    let bestKey = null, bestScore = Infinity;
    for (const [k, d] of dist.entries()) {
      const { x, y } = parseKey(k);
      const score = (Math.abs(x - tx) + Math.abs(y - ty)) * 10 + d * 0.1;
      if (score < bestScore) { bestScore = score; bestKey = k; }
    }
    if (!bestKey) return null;
    const p = buildPath(prev, startKey, bestKey);
    return { coord: parseKey(bestKey), path: p, steps: p ? p.length - 1 : 0 };
  }

  function estimateSolveSeconds(taskType) {
    const map = { arithmetic: 15, programming: 25, data_analysis: 35, debugging: 35, networking: 30, api_investigation: 45, forensics: 40, lab: 60, external: 55, logical_reasoning: 30, other: 35 };
    return map[taskType] || 35;
  }

  function getReachableTasks(S) {
    if (!S?.me || !S?.map) return [];
    syncCompletedTasks(S);
    const { dist, prev } = runDijkstra(S, S.me, { strictAvoidTraps: true });
    let fallback = null;
    const startKey = keyOf(S.me.x, S.me.y);
    const ledgerById = new Map((S.ledger || []).map((l) => [l.id, l]));
    const nowServer = Date.now() + (S.offset || 0);
    const leftMin = S.clock?.ends_at ? Math.max(0, (S.clock.ends_at - nowServer) / 60000) : 45;
    const list = [];

    for (const o of S.objs.values()) {
      if (o.type !== 'challenge') continue;
      const led = ledgerById.get(o.id);
      if (isTaskFinished(S, o, led)) continue;
      const rec = CP.taskDB[taskDbKey(S, o.id)] || {};
      const k = keyOf(o.x, o.y);
      let useDist = dist, usePrev = prev, walled = false, near = null;
      if (!useDist.has(k)) {
        if (!fallback) fallback = runDijkstra(S, S.me, { strictAvoidTraps: false });
        if (fallback.dist.has(k)) { useDist = fallback.dist; usePrev = fallback.prev; }
        else { walled = true; near = findNearestReachableTileTo(S, dist, prev, startKey, o.x, o.y); }
      }
      const d = walled ? 9999 : useDist.get(k);
      const solves = o.solves ?? rec.solves ?? 0;
      const marks = led?.max ?? rec.marks ?? 2;
      const level = led?.level || o.level || 1;
      const path = walled ? (near?.path || null) : buildPath(usePrev, startKey, k);
      const steps = walled ? (near?.steps ?? 999) : (path ? path.length - 1 : d);
      const walkSec = Math.round((steps * (S.stepMs || 180)) / 100) / 10;
      const taskType = rec.taskType || classifyTask(o);
      const estTotalSec = walkSec + estimateSolveSeconds(taskType);
      const onCooldown = Boolean(o.cooldown_until && o.cooldown_until > nowServer);
      const triesLeft = o.tries_left ?? rec.triesLeft ?? null;
      const isTeam = Boolean(rec.isTeam);
      const conf = rec.confidence ?? 0.75;

      // ROI + Maze Rules:
      // 1. Early-start boost: API desk (15m runner) & Food stall (high marks + free check) jump to #1 early.
      // 2. Diversity bonus: Level 1 of a new task kind pays better than Level 2+ (3x cap rule).
      // 3. Observatory guard: De-prioritize Debrief if Observatory intel hasn't been captured yet.
      let strategicBonus = 0;
      if (taskType === 'api_desk' && leftMin > 16) strategicBonus += 40;
      if (taskType === 'food_stall' && leftMin > 12) strategicBonus += 25;
      if (taskType === 'lab' && leftMin > 10) strategicBonus += 10;
      if (level === 1 && !led?.earned) strategicBonus += 4;
      if (level >= 2) strategicBonus -= (level - 1) * 1.5;
      if (/debrief/i.test(led?.title || rec.title || '') && CP.intel.spots.size === 0) strategicBonus -= 30;

      const roi = (marks / Math.max(10, estTotalSec)) * 60;
      const easeBonus = Math.min(2.5, solves * 0.25);
      const triesPenalty = triesLeft === 1 ? -0.6 : 0;
      const teamPenalty = isTeam ? -1.5 : 0;
      const cooldownPenalty = onCooldown ? -50 : 0;
      const walledPenalty = walled ? -100 : 0;
      const priorityScore = roi * (0.6 + 0.4 * conf) + easeBonus + strategicBonus + (o.reward ? 0.8 : 0) + triesPenalty + teamPenalty + cooldownPenalty + walledPenalty;

      list.push({
        id: o.id, x: o.x, y: o.y, steps, cost: d, sec: walkSec, estTotalSec: Math.round(estTotalSec),
        solves, marks, level,
        title: led?.title || rec.title || `Task (${o.x},${o.y})`,
        room: regionNameAt(S, o.x, o.y),
        taskType, isTeam, triesLeft, walled, nearCoord: near?.coord || null,
        onCooldown, status: rec.status || 'pending', url: rec.url || null,
        priorityScore, path,
      });
    }
    list.sort((a, b) => b.priorityScore - a.priorityScore);
    return list;
  }

  function findBestTarget(S, mode) {
    if (!S?.me || !S?.map) return null;
    const { dist, prev } = runDijkstra(S, S.me, { strictAvoidTraps: true });
    const startKey = keyOf(S.me.x, S.me.y);

    if (mode === 'task') {
      const tasks = getReachableTasks(S).filter((t) => !t.walled && t.path);
      if (!tasks.length) return null;
      return { x: tasks[0].x, y: tasks[0].y, path: tasks[0].path, label: tasks[0].title, steps: tasks[0].steps };
    }

    if (mode === 'gift') {
      const cands = [];
      for (const o of S.objs.values()) {
        if ((o.type !== 'perk' || o.claimed) && o.type !== 'donation') continue;
        const k = keyOf(o.x, o.y);
        if (dist.has(k)) {
          const lbl = o.type === 'donation' ? `Donation ♥ (${o.x},${o.y})` : `Gift $ (${o.x},${o.y})`;
          cands.push({ x: o.x, y: o.y, cost: dist.get(k) + (o.type === 'donation' ? 3 : 0), k, label: lbl });
        }
      }
      cands.sort((a, b) => a.cost - b.cost);
      if (!cands.length) return null;
      const b = cands[0];
      const path = buildPath(prev, startKey, b.k);
      return { x: b.x, y: b.y, path, label: b.label, steps: path.length - 1 };
    }

    if (mode === 'frontier') {
      const now = Date.now();
      const cands = [];
      for (let y = 0; y < S.H; y++) {
        for (let x = 0; x < S.W; x++) {
          const k = keyOf(x, y);
          if (k === startKey || !dist.has(k) || isTrapHazard(S, x, y)) continue;
          const fail = CP.failedFrontiers.get(k);
          if (fail && fail.until > now) continue;
          let unseen = 0;
          for (const d of DIRS) {
            const nx = x + d.dx, ny = y + d.dy;
            if (nx >= 0 && ny >= 0 && nx < S.W && ny < S.H && S.map[ny * S.W + nx] === CODE.UNKNOWN) unseen++;
          }
          if (unseen > 0) {
            const dCost = dist.get(k);
            const inRoomPenalty = regionAt(S, x, y) ? 0.6 : 0;
            cands.push({ x, y, k, score: dCost + inRoomPenalty - unseen * 0.4, cost: dCost, unseen });
          }
        }
      }
      cands.sort((a, b) => a.score - b.score);
      if (!cands.length) return null;
      const b = cands[0];
      const path = buildPath(prev, startKey, b.k);
      return { x: b.x, y: b.y, k: b.k, path, label: `Frontier (${b.x},${b.y})`, steps: path.length - 1 };
    }

    if (mode === 'social') {
      const cands = [];
      for (const r of S.regions.values()) {
        if (!r.market) continue;
        for (let y = r.y; y < r.y + r.h; y++) {
          for (let x = r.x; x < r.x + r.w; x++) {
            const k = keyOf(x, y);
            if (dist.has(k)) cands.push({ x, y, k, cost: dist.get(k), label: r.name });
          }
        }
      }
      for (let y = 0; y < S.H; y++) {
        for (let x = 0; x < S.W; x++) {
          if (S.map[y * S.W + x] === CODE.PAD) {
            const k = keyOf(x, y);
            if (dist.has(k)) cands.push({ x, y, k, cost: dist.get(k), label: `Team Pad (${x},${y})` });
          }
        }
      }
      cands.sort((a, b) => a.cost - b.cost);
      if (!cands.length) return null;
      const b = cands[0];
      const path = buildPath(prev, startKey, b.k);
      return { x: b.x, y: b.y, path, label: b.label, steps: path.length - 1 };
    }
    return null;
  }

  // =========================================================================
  // 6. Loop-Proof Trap-Safe "Explore All"
  // =========================================================================
  function stopExploring(msg) {
    if (!CP.exploring) return;
    CP.exploring = false;
    CP.exploreRunId++;
    try { getMaze()?.cmd({ t: 'stop' }).catch(() => {}); } catch (_) {}
    if (msg) setToast(msg);
    renderHUD();
  }

  async function startExploring() {
    const S = getS();
    if (!S?.me || !S?.map) return setToast('Enter a maze first.');
    stopNavigation();
    CP.exploring = true;
    const runId = ++CP.exploreRunId;
    for (const o of S.objs.values()) CP.seenAlertSpots.add(o.id);
    setToast('Exploring all trap-free paths (Esc or WASD to stop)...');
    renderHUD();

    try {
      while (CP.exploring && CP.exploreRunId === runId) {
        syncCompletedTasks(S);
        learnFromCurrentTile(S);
        await checkAndAutoNoteTrap(S);
        const freezeMs = trapFreezeLeftMs(S);
        if (freezeMs > 0) {
          setToast(`Trap noted! Waiting ${Math.ceil(freezeMs / 1000)}s then resuming...`);
          await new Promise((r) => setTimeout(r, Math.min(900, freezeMs + 250)));
          continue;
        }

        if (CP.pauseOnSpot) {
          for (const o of S.objs.values()) {
            if (!CP.seenAlertSpots.has(o.id) && ((o.type === 'challenge' && !isTaskFinished(S, o)) || (o.type === 'perk' && !o.claimed))) {
              CP.seenAlertSpots.add(o.id);
              stopExploring(`Found new ${o.type === 'challenge' ? '? Task' : '$ Gift'} at (${o.x},${o.y})!`);
              return;
            }
          }
        }

        const target = findBestTarget(S, 'frontier');
        if (!target) {
          stopExploring('All reachable trap-free paths explored!');
          return;
        }

        const startPos = keyOf(S.me.x, S.me.y);
        const hopPath = target.path.length > 13 ? target.path.slice(0, 13) : target.path;

        try {
          const st = await travelAlongPath(hopPath, target.label, runId, { runKind: 'explore' });
          if (st === 'trapped') {
            await checkAndAutoNoteTrap(S);
            continue;
          }
          // Loop guard: if we didn't move at all, put this frontier on cooldown
          if (keyOf(S.me.x, S.me.y) === startPos && st !== 'cancelled') {
            const prevF = CP.failedFrontiers.get(target.k) || { count: 0, until: 0 };
            CP.failedFrontiers.set(target.k, { count: prevF.count + 1, until: Date.now() + 25000 });
          }
        } catch (err) {
          if (trapFreezeLeftMs(S) > 0 || /wait|trap|freeze|busy|move|cool|second/i.test(String(err?.message || ''))) {
            await checkAndAutoNoteTrap(S);
            await new Promise((r) => setTimeout(r, 850));
            continue;
          }
          throw err;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    } catch (e) {
      logError('Explore', e);
      stopExploring(`Explorer paused: ${e.message || e}`);
    }
  }

  // =========================================================================
  // 7. Copiers, Task JSON Export/Import & Team Map Share
  // =========================================================================
  async function copyActiveTask() {
    const S = getS(), h = S?.here;
    if (!h || h.type !== 'challenge') return setToast('Step onto a ? task (or press E) first.');
    const lines = [
      h.forensics
        ? 'Solve this TDS ROE Maze Forensics task accurately. Output ONLY one answer per line in exact order.'
        : 'Solve this TDS ROE Maze task accurately. Put the EXACT final answer on line 1, then a brief 2-line check.',
      `Title: ${h.title}${h.level ? ` (Level ${h.level})` : ''} | Category: ${classifyTask(h)}`,
      `Marks: ${h.marks} | Answer Type: ${h.answer_type || 'text'} | Kind: ${h.kind}`,
      h.policy ? `Policy: ${h.policy}` : '',
      '---',
      h.text || '',
      h.prompt ? `\nPrompt:\n${h.prompt}` : '',
      h.hints?.length ? `\nHints:\n- ${h.hints.join('\n- ')}` : '',
    ].filter(Boolean).join('\n');
    await navigator.clipboard.writeText(lines);
    setToast(`Copied "${h.title}" to clipboard!`);
  }

  async function copyAllIntel() {
    const S = getS();
    const payload = {
      rooms: [...CP.intel.rooms.values()],
      spots: [...CP.intel.spots.values()],
      specialSpotsOnMap: getSpecialSpots(S),
      unknownWsMessages: CP.intel.unknownWs,
      recentEvents: CP.intel.events.slice(-40),
    };
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    setToast(`Copied Intel (${payload.rooms.length} rooms, ${payload.spots.length} spots)!`);
  }

  async function copySignedResult() {
    const maze = getMaze();
    if (!maze) return;
    try {
      setToast('Fetching signed result...');
      const r = await maze.cmd({ t: 'receipt' });
      await navigator.clipboard.writeText(r.receipt);
      setToast(`Copied signed result (${r.claims?.total ?? 0} marks) — paste in exam & Save!`);
    } catch (e) {
      logError('Receipt', e);
      setToast(`Result error: ${e.message || e}`);
    }
  }

  async function exportTaskDB() {
    const records = Object.values(CP.taskDB);
    await navigator.clipboard.writeText(JSON.stringify({ version: 7, exportedAt: new Date().toISOString(), tasks: records }, null, 2));
    setToast(`Exported ${records.length} task records as JSON to clipboard!`);
  }

  function importTaskDB() {
    const raw = window.prompt('Paste Task Database JSON to merge:');
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : (Array.isArray(data.tasks) ? data.tasks : []);
      let added = 0;
      for (const t of list) {
        if (!t?.id) continue;
        const k = `${t.worldId || worldIdOf(getS())}:${t.id}`;
        CP.taskDB[k] = { ...(CP.taskDB[k] || {}), ...t };
        added++;
      }
      schedulePersistDB();
      setToast(`Imported ${added} task records!`);
      renderHUD();
    } catch (e) {
      setToast(`Invalid JSON: ${e.message}`);
    }
  }

  async function exportTeamMap() {
    const S = getS();
    if (!S?.map) return setToast('No map loaded yet.');
    const walls = [], walkable = [];
    for (let y = 0; y < S.H; y++) {
      for (let x = 0; x < S.W; x++) {
        const c = S.map[y * S.W + x];
        if (c === CODE.WALL) walls.push(`${x},${y}`);
        else if (c !== CODE.UNKNOWN) walkable.push(`${x},${y}`);
      }
    }
    const ledgerById = new Map((S.ledger || []).map((l) => [l.id, l]));
    const traps = [...S.objs.values()].filter((o) => o.type === 'trap').map((o) => ({ x: o.x, y: o.y, id: o.id }));
    for (const [k] of S.notes || []) {
      const { x, y } = parseKey(k);
      if (hasTrapWarningNote(S, x, y) && !traps.some((t) => t.x === x && t.y === y)) {
        traps.push({ x, y, id: `noted-${k}` });
      }
    }
    const payload = {
      version: 7, world: S.world?.id || 'unknown', w: S.W, h: S.H,
      exportedAt: new Date().toISOString(),
      walls, walkable,
      tasks: [...S.objs.values()].filter((o) => o.type === 'challenge').map((o) => ({
        x: o.x, y: o.y, id: o.id, solves: o.solves ?? 0,
        title: ledgerById.get(o.id)?.title || '', marks: ledgerById.get(o.id)?.max ?? null,
      })),
      gifts: [...S.objs.values()].filter((o) => o.type === 'perk' || o.type === 'donation').map((o) => ({ x: o.x, y: o.y, id: o.id, type: o.type })),
      traps, doors: [...S.doors.values()], regions: [...S.regions.values()],
    };
    await navigator.clipboard.writeText(JSON.stringify(payload));
    setToast(`Exported map (${payload.tasks.length} tasks, ${payload.traps.length} traps)!`);
  }

  function importTeamMap() {
    const raw = window.prompt('Paste teammate Map JSON to overlay:');
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      if (!CP.sharedMap) CP.sharedMap = { tasks: [], gifts: [], traps: [], walls: new Set() };
      const addUnique = (arr, items) => {
        const seen = new Set(arr.map((i) => `${i.x},${i.y}`));
        for (const it of items || []) {
          const k = `${it.x},${it.y}`;
          if (!seen.has(k)) { seen.add(k); arr.push(it); }
        }
      };
      addUnique(CP.sharedMap.tasks, data.tasks);
      addUnique(CP.sharedMap.gifts, data.gifts);
      addUnique(CP.sharedMap.traps, data.traps);
      for (const w of data.walls || []) CP.sharedMap.walls.add(w);
      setToast(`Merged team map: ${CP.sharedMap.tasks.length} tasks, ${CP.sharedMap.traps.length} traps!`);
      renderHUD();
    } catch (e) {
      setToast(`Invalid JSON: ${e.message}`);
    }
  }

  // =========================================================================
  // 8. Live Canvas Overlay
  // =========================================================================
  function mountOverlay() {
    const mapCanvas = document.getElementById('map');
    if (!mapCanvas) return;
    const parent = mapCanvas.parentElement;
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';

    const ov = document.createElement('canvas');
    ov.id = 'roe-copilot-overlay';
    Object.assign(ov.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '5' });
    parent.appendChild(ov);
    CP.overlayCanvas = ov;
    CP.overlayCtx = ov.getContext('2d');

    const loop = () => { drawOverlay(); CP.rafId = requestAnimationFrame(loop); };
    CP.rafId = requestAnimationFrame(loop);
  }

  function drawOverlay() {
    const ov = CP.overlayCanvas, ctx = CP.overlayCtx;
    const mapCanvas = document.getElementById('map');
    const S = getS(), maze = getMaze();
    if (!ov || !ctx || !mapCanvas || !S?.map || !S?.me || document.getElementById('game')?.hidden) return;

    const r = mapCanvas.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    const tw = Math.round(r.width * dpr), th = Math.round(r.height * dpr);
    if (ov.width !== tw || ov.height !== th) { ov.width = tw; ov.height = th; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, r.width, r.height);
    if (!CP.showOverlay) return;

    let origin;
    try { origin = maze.tileToClient(0, 0); } catch { return; }
    const ox = origin.x - r.left, oy = origin.y - r.top, z = S.zoom;
    const toXY = (x, y) => [ox + x * z, oy + y * z];

    if (CP.sharedMap) {
      for (const t of CP.sharedMap.tasks) {
        if (S.objs.has(keyOf(t.x, t.y))) continue;
        const [cx, cy] = toXY(t.x, t.y);
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, z * 0.42, 0, Math.PI * 2); ctx.stroke();
      }
      for (const tr of CP.sharedMap.traps) {
        const [cx, cy] = toXY(tr.x, tr.y);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.95)';
        ctx.lineWidth = 2;
        ctx.strokeRect(cx - z * 0.45, cy - z * 0.45, z * 0.9, z * 0.9);
      }
    }

    for (const o of S.objs.values()) {
      const [cx, cy] = toXY(o.x, o.y);
      if (cx < -z || cy < -z || cx > r.width + z || cy > r.height + z) continue;
      if (o.type === 'trap') {
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.95)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, z * 0.58, 0, Math.PI * 2); ctx.stroke();
      } else if (!STANDARD_OBJ_TYPES.has(o.type)) {
        ctx.strokeStyle = 'rgba(217, 70, 239, 0.9)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, z * 0.54, 0, Math.PI * 2); ctx.stroke();
      } else if (o.type === 'challenge' && !isTaskFinished(S, o) && o.solves > 0 && z >= 16) {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
        ctx.fillRect(cx + z * 0.12, cy - z * 0.62, Math.max(16, z * 0.75), 11);
        ctx.fillStyle = '#38bdf8';
        ctx.font = '700 9px monospace';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(`✓${o.solves}`, cx + z * 0.5, cy - z * 0.62 + 5.5);
      }
    }

    if (CP.activePath.length > 1) {
      ctx.save();
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = Math.max(2, z * 0.14);
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      CP.activePath.forEach((p, idx) => {
        const [cx, cy] = toXY(p.x, p.y);
        if (idx === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
      const last = CP.activePath[CP.activePath.length - 1];
      const [gx, gy] = toXY(last.x, last.y);
      ctx.setLineDash([]);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(gx, gy, z * 0.52, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  // =========================================================================
  // 9. Live Dashboard & Draggable HUD
  // =========================================================================
  function setToast(msg) {
    const el = document.getElementById('cp-toast');
    if (el) el.textContent = msg;
  }

  function addWindowListener(type, fn) {
    window.addEventListener(type, fn);
    CP.windowListeners.push([type, fn]);
  }

  function mountHUD() {
    const hud = document.createElement('div');
    hud.id = 'roe-copilot-hud';
    Object.assign(hud.style, {
      position: 'fixed', left: '12px', bottom: '12px', width: '380px',
      zIndex: '99999', background: 'rgba(15, 23, 42, 0.95)', color: '#e2e8f0',
      border: '1px solid #334155', borderRadius: '10px',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px',
      boxShadow: '0 10px 28px rgba(0,0,0,0.48)', overflow: 'hidden',
    });

    hud.innerHTML = `
      <div id="cp-head" style="display:flex;align-items:center;justify-content:space-between;padding:7px 10px;background:#1e293b;cursor:move;user-select:none;border-bottom:1px solid #334155;">
        <span style="font-weight:700;color:#38bdf8;">⚡ ROE Co-Pilot v7.0</span>
        <span id="cp-clock" style="color:#fbbf24;font-weight:700;">--:--</span>
        <button id="cp-min" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:15px;line-height:1;">−</button>
      </div>
      <div id="cp-body" style="padding:8px 10px;display:flex;flex-direction:column;gap:8px;">
        <div id="cp-stats" style="font-size:11px;color:#cbd5e1;line-height:1.45;"></div>
        <div id="cp-perk-bar" style="display:none;background:#1e293b;border:1px solid #475569;border-radius:6px;padding:6px;font-size:11px;"></div>
        <div style="display:flex;gap:3px;">
          <button data-cptab="nav" style="flex:1;padding:5px 2px;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">Nav</button>
          <button data-cptab="tasks" style="flex:1;padding:5px 2px;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">Tasks</button>
          <button data-cptab="solve" style="flex:1;padding:5px 2px;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">Solve</button>
          <button data-cptab="intel" style="flex:1;padding:5px 2px;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">Intel</button>
          <button data-cptab="tools" style="flex:1;padding:5px 2px;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">Tools</button>
        </div>
        <div id="cp-content"></div>
        <div id="cp-toast" style="font-size:11px;color:#fde047;min-height:14px;word-break:break-word;"></div>
      </div>
    `;
    document.body.appendChild(hud);
    CP.hudEl = hud;

    hud.querySelectorAll('[data-cptab]').forEach((b) => {
      b.onclick = () => { CP.hudTab = b.dataset.cptab; renderHUD(); };
    });

    document.getElementById('cp-min').onclick = () => {
      CP.minimized = !CP.minimized;
      document.getElementById('cp-body').style.display = CP.minimized ? 'none' : 'flex';
      document.getElementById('cp-min').textContent = CP.minimized ? '+' : '−';
    };

    const head = document.getElementById('cp-head');
    let drag = false, ox = 0, oy = 0;
    head.onmousedown = (e) => {
      if (e.target.tagName === 'BUTTON') return;
      drag = true; const r = hud.getBoundingClientRect(); ox = e.clientX - r.left; oy = e.clientY - r.top;
    };
    addWindowListener('mousemove', (e) => {
      if (!drag) return;
      hud.style.left = `${Math.max(0, e.clientX - ox)}px`;
      hud.style.top = `${Math.max(0, e.clientY - oy)}px`;
      hud.style.bottom = 'auto';
    });
    addWindowListener('mouseup', () => { drag = false; });
    addWindowListener('keydown', (e) => {
      if (e.altKey && e.key.toLowerCase() === 'm') {
        hud.style.display = hud.style.display === 'none' ? 'block' : 'none';
      } else if ((CP.exploring || CP.navigating) && !e.target.closest('input, textarea, select') && ['Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd', 'W', 'A', 'S', 'D'].includes(e.key)) {
        stopExploring('Manual override — Explore All stopped.');
        stopNavigation('Manual override — navigation stopped.');
      }
    });

    CP.timerId = setInterval(tick, 1000);
    renderHUD();
  }

  function tick() {
    ensureWsObserver();
    const S = getS();
    if (S) syncCompletedTasks(S);
    if (S?.me) {
      learnFromCurrentTile(S);
      checkAndAutoNoteTrap(S);
    }
    if (S?.here) captureSpotForensics(S.here);

    const clk = document.getElementById('cp-clock');
    if (S?.clock && clk) {
      const leftMs = Math.max(0, S.clock.ends_at - (Date.now() + (S.offset || 0)));
      const mins = Math.floor(leftMs / 60000), secs = Math.floor((leftMs % 60000) / 1000);
      clk.textContent = leftMs ? `${mins}:${String(secs).padStart(2, '0')}` : 'TIME UP';
      clk.style.color = leftMs < 5 * 60000 ? '#f87171' : '#fbbf24';
      const minsCeil = Math.ceil(leftMs / 60000);
      for (const m of [30, 15, 5, 2]) {
        if (minsCeil === m && !CP.checkpointsAlerted.has(m)) {
          CP.checkpointsAlerted.add(m);
          setToast(`CHECKPOINT (${m}m left): Click "Copy Result" -> paste in exam & Save!`);
        }
      }
    }
    if (!CP.minimized) renderStatsAndPerks();
  }

  function renderStatsAndPerks() {
    const S = getS();
    const statsEl = document.getElementById('cp-stats');
    const perkBar = document.getElementById('cp-perk-bar');
    if (!statsEl) return;
    if (!S?.me || !S?.map) {
      statsEl.textContent = 'Waiting for maze entry...';
      if (perkBar) perkBar.style.display = 'none';
      return;
    }
    const worldTasks = Object.values(CP.taskDB).filter((t) => t.worldId === worldIdOf(S));
    const completed = worldTasks.filter((t) => t.status === 'completed').length;
    const pending = worldTasks.filter((t) => t.status === 'pending' || t.status === 'attempted').length;
    const extCount = worldTasks.filter((t) => t.url || t.taskType === 'external' || t.taskType === 'lab').length;
    const traps = CP.confirmedTraps.size;
    const errCount = CP.errors.length;
    const best = getReachableTasks(S)[0];

    statsEl.innerHTML =
      `Pos: <b>(${S.me.x},${S.me.y})</b> · Marks: <b style="color:#4ade80">${S.total ?? 0}</b> · Visited: <b>${CP.visitedTiles.size}</b><br>` +
      `Tasks: <b>${worldTasks.length}</b> (<span style="color:#4ade80">✓${completed}</span> · <span style="color:#38bdf8">⏳${pending}</span> · 🌐${extCount}) · Traps: <b style="color:#f87171">${traps}</b>${errCount ? ` · <span style="color:#f87171">⚠${errCount} err</span>` : ''}` +
      (best ? `<br><span style="color:#94a3b8;">Next:</span> <b style="color:#fde047;">${escapeHtml(best.title)}</b> (${best.marks}m · ~${best.estTotalSec}s)` : '');

    if (perkBar) {
      const inv = S.inventory || {};
      const actions = [];
      const PASSIVE_AT_TASK = new Set(['hint', 'swap', 'retry', 'teleport']);
      for (const [k, n] of Object.entries(inv)) {
        if (!n) continue;
        if (k.startsWith('minutes:') || k.startsWith('freeze:')) actions.push({ perk: k, label: `Use +${k.split(':')[1]}m` });
        else if (k === 'bonus') actions.push({ perk: k, label: 'Open Bonus Task' });
        else if (k.startsWith('key:')) actions.push({ perk: k, label: `Where: ${k.slice(4)}` });
        else if (k === 'skip' && S.trapNote && Date.now() - S.trapNote.at < 25000) actions.push({ perk: k, label: 'Skip Trap Wait!' });
        else if (!PASSIVE_AT_TASK.has(k) && k !== 'skip' && k !== 'reveal' && k !== 'compass') actions.push({ perk: k, label: `Use: ${k}` });
      }
      if (actions.length) {
        perkBar.style.display = 'flex';
        perkBar.style.flexWrap = 'wrap';
        perkBar.style.gap = '4px';
        perkBar.innerHTML = actions.map((a) => `<button data-quickperk="${escapeHtml(a.perk)}" style="padding:3px 6px;background:#7c3aed;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;font-weight:700;">${escapeHtml(a.label)}</button>`).join('');
        perkBar.querySelectorAll('[data-quickperk]').forEach((b) => {
          b.onclick = async () => {
            try {
              const r = await getMaze().cmd({ t: 'use', perk: b.dataset.quickperk });
              if (r.door && r.at) S.travelTo = r.at;
              setToast(r.text || `Used ${b.dataset.quickperk}!`);
              renderHUD();
            } catch (e) { setToast(e.message || String(e)); }
          };
        });
      } else {
        perkBar.style.display = 'none';
      }
    }
  }

  function renderHUD() {
    if (!CP.hudEl) return;
    renderStatsAndPerks();
    CP.hudEl.querySelectorAll('[data-cptab]').forEach((b) => {
      const active = b.dataset.cptab === CP.hudTab;
      b.style.background = active ? '#0284c7' : '#334155';
      b.style.color = active ? '#fff' : '#cbd5e1';
    });

    const box = document.getElementById('cp-content');
    const S = getS();
    if (!box) return;

    if (CP.hudTab === 'nav') {
      const extTabs = [...CP.externalTabs.values()];
      box.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          <button id="cp-explore" style="padding:6px;background:${CP.exploring ? '#dc2626' : '#0d9488'};color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">${CP.exploring ? '■ Stop Explore' : '▶ Explore All'}</button>
          <button id="cp-go-task" style="padding:6px;background:#0284c7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">→ Best ? Task</button>
          <button id="cp-go-gift" style="padding:6px;background:#7c3aed;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">→ Gift $ / ♥</button>
          <button id="cp-go-social" style="padding:6px;background:#475569;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">→ Cafe / Door</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-top:6px;font-size:11px;color:#94a3b8;">
          <label style="cursor:pointer;"><input type="checkbox" id="cp-autonote-cb" ${CP.autoNoteTraps ? 'checked' : ''}> Auto-note traps</label>
          <label style="cursor:pointer;"><input type="checkbox" id="cp-pause-cb" ${CP.pauseOnSpot ? 'checked' : ''}> Pause on new ?/$</label>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px;margin-top:6px;">
          <button id="cp-solve-now" style="padding:6px 4px;background:#16a34a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">⚡ Solve Now</button>
          <button id="cp-copy-task" style="padding:6px 4px;background:#334155;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Copy Task</button>
          <button id="cp-copy-res" style="padding:6px 4px;background:#d97706;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Copy Result</button>
        </div>
        ${extTabs.length ? `<div style="margin-top:6px;background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:5px;font-size:10px;">
          <b style="color:#38bdf8;">Linked External Tabs (${extTabs.length}):</b>
          ${extTabs.map((t) => `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:3px;">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;">${escapeHtml(t.title)}${t.completionCode ? ' ✓' : ''}</span>
            <div style="display:flex;gap:3px;">
              <button data-extfocus="${escapeHtml(t.spotId)}" style="padding:2px 5px;background:#0284c7;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:10px;">Tab</button>
              <button data-extgo="${escapeHtml(t.spotId)}" style="padding:2px 5px;background:#475569;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:10px;">Go</button>
            </div>
          </div>`).join('')}
        </div>` : ''}
      `;

      const goMode = async (mode) => {
        stopExploring();
        const t = findBestTarget(getS(), mode);
        if (!t) return setToast(`No reachable ${mode} found yet.`);
        await navigateToGoal(t.x, t.y, t.label);
      };
      document.getElementById('cp-go-task').onclick = () => goMode('task');
      document.getElementById('cp-go-gift').onclick = () => goMode('gift');
      document.getElementById('cp-go-social').onclick = () => goMode('social');
      document.getElementById('cp-explore').onclick = () => (CP.exploring ? stopExploring('Stopped.') : startExploring());
      document.getElementById('cp-pause-cb').onchange = (e) => { CP.pauseOnSpot = e.target.checked; };
      document.getElementById('cp-autonote-cb').onchange = (e) => { CP.autoNoteTraps = e.target.checked; };
      document.getElementById('cp-solve-now').onclick = () => solveActiveTask({ autoTriggered: false });
      document.getElementById('cp-copy-task').onclick = copyActiveTask;
      document.getElementById('cp-copy-res').onclick = copySignedResult;
      box.querySelectorAll('[data-extfocus]').forEach((b) => {
        b.onclick = () => {
          const tab = CP.externalTabs.get(b.dataset.extfocus);
          if (tab?.win && !tab.win.closed) tab.win.focus();
          else if (tab?.url) window.open(tab.url, '_blank');
        };
      });
      box.querySelectorAll('[data-extgo]').forEach((b) => {
        b.onclick = () => {
          const tab = CP.externalTabs.get(b.dataset.extgo);
          if (tab) navigateToGoal(tab.x, tab.y, tab.title);
        };
      });
    } else if (CP.hudTab === 'tasks') {
      const reachable = getReachableTasks(S);
      const reachMap = new Map(reachable.map((t) => [t.id, t]));
      const allWorldTasks = Object.values(CP.taskDB).filter((t) => t.worldId === worldIdOf(S));
      const f = CP.taskFilter;
      const filtered = allWorldTasks.filter((t) => {
        if (f.status !== 'all' && t.status !== f.status) return false;
        if (f.type !== 'all' && t.taskType !== f.type) return false;
        if (f.query && !`${t.title} ${t.room} ${t.taskType} ${t.question}`.toLowerCase().includes(f.query.toLowerCase())) return false;
        return true;
      }).sort((a, b) => (reachMap.get(b.id)?.priorityScore ?? -999) - (reachMap.get(a.id)?.priorityScore ?? -999));

      const hasTp = (S?.inventory?.teleport || 0) > 0;
      box.innerHTML = `
        <div style="display:grid;grid-template-columns:1.2fr 0.9fr 0.9fr;gap:4px;margin-bottom:5px;">
          <input id="cp-tf-q" value="${escapeHtml(f.query)}" placeholder="Search title/room..." style="padding:3px 5px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:10px;">
          <select id="cp-tf-st" style="padding:3px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:10px;">
            ${['all', 'pending', 'attempted', 'completed', 'failed'].map((s) => `<option value="${s}" ${f.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
          <select id="cp-tf-ty" style="padding:3px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:10px;">
            ${['all', 'arithmetic', 'programming', 'data_analysis', 'debugging', 'networking', 'api_investigation', 'forensics', 'lab', 'external', 'logical_reasoning', 'other'].map((ty) => `<option value="${ty}" ${f.type === ty ? 'selected' : ''}>${ty}</option>`).join('')}
          </select>
        </div>
        <div style="max-height:190px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">
          ${filtered.length ? filtered.slice(0, 25).map((t) => {
            const rt = reachMap.get(t.id);
            const stColor = t.status === 'completed' ? '#4ade80' : t.status === 'failed' ? '#f87171' : t.status === 'attempted' ? '#fbbf24' : '#38bdf8';
            return `<div style="display:flex;justify-content:space-between;align-items:center;background:#0f172a;padding:5px 7px;border-radius:6px;border:1px solid #1e293b;">
              <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:225px;">
                <b style="color:#e2e8f0;">${escapeHtml(t.title)}</b> <span style="color:${stColor};font-size:10px;">[${t.status}]</span><br>
                <span style="font-size:10px;color:#94a3b8;">${t.taskType} · ${rt ? (rt.walled ? '🔒' : `${rt.steps}st`) : `${t.x},${t.y}`} · ${t.marks ?? '?'}m · ${escapeHtml(t.room)}${t.isTeam ? ' · 👥' : ''}${t.url ? ' · 🌐' : ''}</span>
              </div>
              <div style="display:flex;gap:3px;">
                ${t.x !== null ? `<button data-tgo="${escapeHtml(t.id)}" style="padding:3px 7px;background:${rt?.walled ? '#475569' : '#0284c7'};color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:700;font-size:10px;">${rt?.walled ? 'Near' : 'Go'}</button>` : ''}
                ${hasTp && t.x !== null ? `<button data-ttp="${escapeHtml(t.id)}" style="padding:3px 5px;background:#7c3aed;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:10px;">⚡</button>` : ''}
              </div>
            </div>`;
          }).join('') : '<div style="color:#94a3b8;padding:6px;">No matching tasks. Click ▶ Explore All to discover tasks.</div>'}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-top:5px;">
          <button id="cp-tdb-exp" style="padding:4px;background:#334155;color:#e2e8f0;border:none;border-radius:5px;cursor:pointer;font-size:10px;font-weight:700;">Export Tasks JSON</button>
          <button id="cp-tdb-imp" style="padding:4px;background:#334155;color:#e2e8f0;border:none;border-radius:5px;cursor:pointer;font-size:10px;font-weight:700;">Import Tasks JSON</button>
        </div>
      `;
      document.getElementById('cp-tf-q').oninput = (e) => { CP.taskFilter.query = e.target.value; renderHUD(); };
      document.getElementById('cp-tf-st').onchange = (e) => { CP.taskFilter.status = e.target.value; renderHUD(); };
      document.getElementById('cp-tf-ty').onchange = (e) => { CP.taskFilter.type = e.target.value; renderHUD(); };
      document.getElementById('cp-tdb-exp').onclick = exportTaskDB;
      document.getElementById('cp-tdb-imp').onclick = importTaskDB;
      box.querySelectorAll('[data-tgo]').forEach((b) => {
        b.onclick = async () => {
          stopExploring();
          const id = b.dataset.tgo;
          const rt = reachMap.get(id);
          const rec = CP.taskDB[taskDbKey(S, id)];
          if (rt?.walled && rt.nearCoord) await navigateToGoal(rt.nearCoord.x, rt.nearCoord.y, `Near ${rec.title}`);
          else if (rec) await navigateToGoal(rec.x, rec.y, rec.title);
        };
      });
      box.querySelectorAll('[data-ttp]').forEach((b) => {
        b.onclick = async () => {
          stopExploring();
          const rec = CP.taskDB[taskDbKey(S, b.dataset.ttp)];
          if (!rec) return;
          try { await getMaze().cmd({ t: 'use', perk: 'teleport', x: rec.x, y: rec.y }); setToast(`Teleported to ${rec.title}!`); renderHUD(); }
          catch (e) { setToast(e.message || String(e)); }
        };
      });
    } else if (CP.hudTab === 'solve') {
      const ls = CP.lastSolve;
      const presetOpts = Object.entries(AI_PRESETS).map(([k, v]) => `<option value="${k}" ${CP.ai.preset === k ? 'selected' : ''}>${v.label}</option>`).join('');
      const isCustom = CP.ai.preset === 'custom';
      box.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:5px;font-size:11px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="color:#94a3b8;">Provider</span>
            <a href="https://aipipe.org/login" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline;font-size:10px;">Get AI Pipe Token ↗</a>
          </div>
          <select id="cp-ai-preset" style="width:100%;padding:4px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:11px;">${presetOpts}</select>
          <input id="cp-ai-ep" value="${escapeHtml(CP.ai.endpoint)}" placeholder="https://.../v1/chat/completions" style="display:${isCustom ? 'block' : 'none'};width:100%;box-sizing:border-box;padding:4px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:11px;">
          <div style="display:grid;grid-template-columns:1.2fr 1fr;gap:5px;">
            <label style="color:#94a3b8;">Your Personal Token
              <input id="cp-ai-key" type="password" value="${escapeHtml(CP.ai.apiKey)}" placeholder="Paste AI Pipe / API key" style="width:100%;box-sizing:border-box;margin-top:2px;padding:4px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:11px;">
            </label>
            <label style="color:#94a3b8;">Model
              <input id="cp-ai-model" value="${escapeHtml(CP.ai.model)}" style="width:100%;box-sizing:border-box;margin-top:2px;padding:4px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:11px;">
            </label>
          </div>
          <div style="display:flex;justify-content:space-between;color:#94a3b8;">
            <label style="cursor:pointer;"><input type="checkbox" id="cp-ai-auto" ${CP.ai.autoSolveOnStep ? 'checked' : ''}> Auto-solve on step</label>
            <label style="cursor:pointer;"><input type="checkbox" id="cp-ai-sub" ${CP.ai.autoSubmitVerified ? 'checked' : ''}> Auto-submit SHA-256 ✓</label>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;">
            <button id="cp-ai-save" style="padding:5px 3px;background:#334155;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Save</button>
            <button id="cp-ai-test" style="padding:5px 3px;background:#0284c7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Test Key</button>
            <button id="cp-ai-clear" style="padding:5px 3px;background:#475569;color:#fca5a5;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Clear</button>
          </div>
          <div style="display:grid;grid-template-columns:1.35fr 0.45fr 0.95fr;gap:4px;">
            <button id="cp-ai-run" style="padding:6px 4px;background:#16a34a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">⚡ Solve / Link</button>
            <button id="cp-ai-rerun" style="padding:6px 3px;background:#475569;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;font-weight:700;" title="Force fresh solve">↻</button>
            <button id="cp-handin-btn" style="padding:6px 4px;background:#0284c7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Hand In</button>
          </div>
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:6px;font-size:10px;color:#cbd5e1;min-height:42px;line-height:1.4;">
            ${ls ? (ls.error ? `<span style="color:#f87171">${escapeHtml(ls.error)}</span>` : `<b>${escapeHtml(ls.title)}</b> [${ls.category || 'task'}] (${ls.ts})<br>Answer: <b style="color:#4ade80">${escapeHtml(ls.answer)}</b>${ls.confidence ? ` · Conf: <b>${Math.round(ls.confidence * 100)}%</b>` : ''}<br>${ls.explanation ? `<span style="color:#cbd5e1">${escapeHtml(ls.explanation)}</span><br>` : ''}Mode: ${escapeHtml(ls.source)}${ls.verified === true ? ' · <b style="color:#4ade80">SHA-256 ✓</b>' : ls.verified === false ? ' · <b style="color:#f87171">MISMATCH ✗</b>' : ''}${ls.nextStep ? `<br><span style="color:#38bdf8">${escapeHtml(ls.nextStep)}</span>` : ''}`) : 'Token stays local in your browser only. Tier-1 math/base64/hex works offline.'}
          </div>
        </div>
      `;

      const syncFromInputs = () => {
        const preset = document.getElementById('cp-ai-preset').value;
        CP.ai = {
          preset,
          endpoint: preset === 'custom' ? document.getElementById('cp-ai-ep').value.trim() : AI_PRESETS[preset].endpoint,
          apiKey: document.getElementById('cp-ai-key').value.trim(),
          model: document.getElementById('cp-ai-model').value.trim(),
          autoSolveOnStep: document.getElementById('cp-ai-auto').checked,
          autoSubmitVerified: document.getElementById('cp-ai-sub').checked,
        };
        saveAIConfig(CP.ai);
      };
      document.getElementById('cp-ai-preset').onchange = (e) => {
        const k = e.target.value;
        CP.ai.preset = k;
        CP.ai.userPickedOpenRouter = (k === 'aipipe-openrouter');
        if (k !== 'custom') { CP.ai.endpoint = AI_PRESETS[k].endpoint; CP.ai.model = AI_PRESETS[k].model; }
        saveAIConfig(CP.ai);
        renderHUD();
      };
      document.getElementById('cp-ai-save').onclick = () => { syncFromInputs(); setToast('Saved personal token locally.'); };
      document.getElementById('cp-ai-test').onclick = () => { syncFromInputs(); testAIConnection(); };
      document.getElementById('cp-ai-clear').onclick = () => { CP.ai.apiKey = ''; saveAIConfig(CP.ai); setToast('Cleared token.'); renderHUD(); };
      document.getElementById('cp-ai-run').onclick = () => { syncFromInputs(); solveActiveTask({ autoTriggered: false, forceFresh: false }); };
      document.getElementById('cp-ai-rerun').onclick = () => { syncFromInputs(); solveActiveTask({ autoTriggered: false, forceFresh: true }); };
      document.getElementById('cp-handin-btn').onclick = () => handInClipboardToken();
    } else if (CP.hudTab === 'intel') {
      const rooms = [...CP.intel.rooms.values()];
      const spots = [...CP.intel.spots.values()];
      const special = getSpecialSpots(S);
      box.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px;">
          <button id="cp-copy-intel" style="padding:5px;background:#16a34a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Copy All Intel</button>
          <button id="cp-inspect-room" style="padding:5px;background:#0284c7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Inspect Room</button>
        </div>
        <div style="max-height:185px;overflow-y:auto;font-size:10px;background:#0f172a;padding:6px;border-radius:6px;border:1px solid #1e293b;line-height:1.45;">
          ${CP.errors.length ? `<b style="color:#f87171;">Unresolved Errors (${CP.errors.length}):</b><br>` + CP.errors.slice(-5).map((er) => `• [${er.at}] ${escapeHtml(er.context)}: ${escapeHtml(er.msg)}`).join('<br>') + '<br><br>' : ''}
          ${special.length ? `<b style="color:#e879f9;">Special Spots (${special.length}):</b><br>` + special.map((sp, i) => `<div style="display:flex;justify-content:space-between;margin:2px 0;"><span>• <b>${escapeHtml(sp.type)}</b> (${sp.x},${sp.y}) · ${escapeHtml(sp.room)}</span><button data-sgo="${i}" style="padding:1px 6px;background:#9333ea;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:10px;">Go</button></div>`).join('') + '<br>' : ''}
          ${spots.length ? `<b style="color:#38bdf8;">Decoded Spot Intel (${spots.length}):</b><br>` + spots.map((o) => `• <b>${escapeHtml(o.title)}</b> [${escapeHtml(o.type)}]: ${escapeHtml(JSON.stringify(o.decodedFields))}`).join('<br>') + '<br><br>' : ''}
          ${rooms.length ? `<b style="color:#fbbf24;">Room Forensics (${rooms.length}):</b><br>` + rooms.slice(-12).map((r) => `• <b>${escapeHtml(r.room)}</b>${r.sign ? ` — ${escapeHtml(r.sign)}` : ''}${r.inspectText ? ` | ${escapeHtml(r.inspectText)}` : ''}`).join('<br>') : '<span style="color:#94a3b8;">Auto-logs room signs, hidden WS sensors & decoded clues.</span>'}
        </div>
      `;
      document.getElementById('cp-copy-intel').onclick = copyAllIntel;
      document.getElementById('cp-inspect-room').onclick = async () => {
        try {
          const r = await getMaze().cmd({ t: 'inspect' });
          const prev = CP.intel.rooms.get(r.room) || { room: r.room, sign: null, hiddenFields: {}, inspectText: null };
          prev.inspectText = r.text;
          CP.intel.rooms.set(r.room, prev);
          setToast(`Recorded inspect for ${r.room}.`);
          renderHUD();
        } catch (e) { setToast(e.message || String(e)); }
      };
      box.querySelectorAll('[data-sgo]').forEach((b) => {
        b.onclick = () => { const sp = special[Number(b.dataset.sgo)]; navigateToGoal(sp.x, sp.y, `${sp.type} (${sp.x},${sp.y})`); };
      });
    } else if (CP.hudTab === 'tools') {
      box.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          <button id="cp-export" style="padding:6px;background:#334155;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;font-weight:600;">Export Map JSON</button>
          <button id="cp-import" style="padding:6px;background:#334155;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;font-weight:600;">Import Team Map</button>
          <button id="cp-toggle-ov" style="padding:6px;background:#334155;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;">Overlay: ${CP.showOverlay ? 'ON' : 'OFF'}</button>
          <button id="cp-tab-agent" style="padding:6px;background:#7c3aed;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Copy Tab Helper</button>
          <button id="cp-clear-err" style="padding:6px;background:#475569;color:#e2e8f0;border:none;border-radius:6px;cursor:pointer;">Clear Errors (${CP.errors.length})</button>
          <button id="cp-reset-db" style="padding:6px;background:#7f1d1d;color:#fecaca;border:none;border-radius:6px;cursor:pointer;">Reset Local DB</button>
        </div>
        <div style="font-size:10px;color:#94a3b8;margin-top:6px;line-height:1.4;">
          • Toggle HUD: <b>Alt+M</b> · Stop walk: <b>Esc / WASD</b><br>
          • Visited: <b>${CP.visitedTiles.size}</b> · Inaccessible: <b>${CP.inaccessibleTiles.size}</b> · Cached ✓: <b>${CP.solveCache.size}</b>
        </div>
      `;
      document.getElementById('cp-export').onclick = exportTeamMap;
      document.getElementById('cp-import').onclick = importTeamMap;
      document.getElementById('cp-toggle-ov').onclick = () => { CP.showOverlay = !CP.showOverlay; renderHUD(); };
      document.getElementById('cp-tab-agent').onclick = async () => { await navigator.clipboard.writeText(buildCrossOriginBookmarkSnippet()); setToast('Copied External Tab Helper to clipboard!'); };
      document.getElementById('cp-clear-err').onclick = () => { CP.errors = []; renderHUD(); };
      document.getElementById('cp-reset-db').onclick = () => {
        if (!window.confirm('Clear locally stored tasks, traps, and cache? (Your AI token is kept.)')) return;
        localStorage.removeItem(DB_STORAGE_KEY);
        CP.taskDB = {}; CP.confirmedTraps.clear(); CP.visitedTiles.clear(); CP.inaccessibleTiles.clear(); CP.solveCache.clear();
        setToast('Local task DB cleared.');
        renderHUD();
      };
    }
  }

  function destroy() {
    stopExploring();
    stopNavigation();
    for (const [type, fn] of CP.windowListeners) {
      try { window.removeEventListener(type, fn); } catch (_) {}
    }
    CP.windowListeners = [];
    if (CP.attachedWs && CP.wsListener) {
      try { CP.attachedWs.removeEventListener('message', CP.wsListener); } catch (_) {}
    }
    if (CP.rafId) cancelAnimationFrame(CP.rafId);
    if (CP.timerId) clearInterval(CP.timerId);
    if (CP.saveTimer) clearTimeout(CP.saveTimer);
    CP.overlayCanvas?.remove();
    CP.hudEl?.remove();
  }

  function boot() {
    if (!window.maze || !document.getElementById('map')) return setTimeout(boot, 250);
    ensureWsObserver();
    mountOverlay();
    mountHUD();
    window[GLOBAL_KEY] = {
      CP, classifyTask, solveLocallySync, solveActiveTask, handleExternalLinkTask,
      detectLabAPI, handInClipboardToken, testAIConnection, verifyClientCheck,
      getReachableTasks: () => getReachableTasks(getS()),
      getSpecialSpots: () => getSpecialSpots(getS()),
      findBestTarget: (mode) => findBestTarget(getS(), mode),
      exportTaskDB, importTaskDB, exportTeamMap, importTeamMap,
      navigateToGoal, stopNavigation, startExploring, stopExploring, destroy,
    };
  }

  boot();
})();
