// src/core/iceberg_engine.mjs - Standalone Iceberg undercurrent engine with its own lifecycle.
// Pure zero-dependency ESM (no clock, no randomness, no IO, no imports, <= 140 cols, no raw newline split).
// Lifecycle per factor: submerged -> surfacing -> emerged -> aftermath (cooldown, then may re-awaken).
// Multi-source evidence pushes emergence (diminishing returns per repeated source), every change is logged,
// and the whole store can be replayed from an event log to an identical hash.
// Contract adapter: fromCubeIcebergs / toCubeIcebergs keep cube.icebergNodes shape and never touch other cube fields.

export const ICEBERG_LEVELS = Object.freeze(['submerged', 'surfacing', 'emerged', 'aftermath']);
export const ICEBERG_WATER_ZH = Object.freeze({
  submerged: '深水潜伏',
  surfacing: '冒尖征兆',
  emerged: '出水显现',
  aftermath: '余波沉淀',
});

const HYSTERESIS = 8;
const EMERGED_HOLD_TICKS = 3;
const COOLDOWN_TICKS = 10;
const CROWD_LIMIT = 3;
const STALE_TICKS = 20;
const ORPHAN_AFTER_TICKS = 10;
const DIMINISH = 0.25;
const MAX_STEP = 1000;

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const r2 = (v) => Math.round(v * 100) / 100;
const num = (v, d) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, r2(num(v, lo))));
const safeId = (s) => String(s).replace(/[^a-z0-9_]/gi, '_');
const isStore = (s) => Boolean(s) && s.schema === 'p1.iceberg_store.v1' && s.nodes && typeof s.nodes === 'object';

function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}

// Deterministic 32-bit FNV-1a, hex.
function fnv(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function hashIceberg(store) {
  const body = stable({
    tick: store.tick,
    nodes: store.nodes,
    evidenceLog: store.evidenceLog,
    transitionLog: store.transitionLog,
  });
  return `${fnv(body)}${fnv(`${body.length}:${body}`)}`;
}

function levelFor(em, surfaceAt, emergeAt, prev) {
  if (prev === 'aftermath') return 'aftermath';
  if (prev === 'emerged' && em >= emergeAt - HYSTERESIS) return 'emerged';
  if (em >= emergeAt) return 'emerged';
  if (em >= surfaceAt) return 'surfacing';
  if ((prev === 'surfacing' || prev === 'emerged') && em >= surfaceAt - HYSTERESIS) return 'surfacing';
  return 'submerged';
}

export function createIcebergStore(nodes = {}, opts = {}) {
  return {
    schema: 'p1.iceberg_store.v1',
    tick: Math.max(0, Math.trunc(num(opts?.tick, 0))),
    nextSeq: 1,
    nodes: clone(nodes) || {},
    evidenceLog: [],
    transitionLog: [],
    eventLog: [],
  };
}

function normEvidence(list) {
  const map = new Map();
  for (const e of Array.isArray(list) ? list : []) {
    const source = String(e?.source || '').trim();
    if (!source) continue;
    const cur = map.get(source) || { source, total: 0, count: 0, lastTick: 0 };
    cur.total = r2(cur.total + num(e.total ?? e.delta, 0));
    cur.count += Math.max(1, Math.trunc(num(e.count, 1)));
    cur.lastTick = Math.max(cur.lastTick, Math.trunc(num(e.lastTick ?? e.tick, 0)));
    map.set(source, cur);
  }
  return [...map.values()];
}

function pushEvent(store, ev) {
  return { ...store, eventLog: [...store.eventLog, clone(ev)] };
}

export function upsertFactor(store, raw = {}) {
  if (!isStore(store)) return { ok: false, code: 'BAD_STORE', store };
  let id;
  let nextSeq = store.nextSeq;
  if (raw.id) {
    id = safeId(raw.id);
  } else {
    id = `ice_${nextSeq}`;
    while (Object.prototype.hasOwnProperty.call(store.nodes, id)) {
      nextSeq += 1;
      id = `ice_${nextSeq}`;
    }
    nextSeq += 1;
  }
  const prev = store.nodes[id];
  const surfaceAt = clamp(raw.surfaceAt ?? prev?.surfaceAt ?? 40, 10, 95);
  const emergeAt = clamp(raw.emergeAt ?? prev?.emergeAt ?? 75, surfaceAt + 5, 100);
  const emergence = clamp(raw.emergence ?? prev?.emergence ?? 10);
  const waterLevel = ICEBERG_LEVELS.includes(raw.waterLevel)
    ? raw.waterLevel
    : levelFor(emergence, surfaceAt, emergeAt, prev?.waterLevel || 'submerged');
  const sources = Array.isArray(raw.sources)
    ? [...new Set(raw.sources.map((s) => String(s).trim()).filter(Boolean))]
    : (prev?.sources || []);
  const node = {
    ...(prev ? clone(prev) : {}),
    id,
    label: String(raw.label || prev?.label || id).slice(0, 48),
    domain: String(raw.domain || prev?.domain || '暗线').slice(0, 24),
    emergence,
    ratePerTick: num(raw.ratePerTick, prev?.ratePerTick ?? 0),
    surfaceAt,
    emergeAt,
    waterLevel,
    passiveFactors: Array.isArray(raw.passiveFactors)
      ? raw.passiveFactors.map((f) => ({ ...f }))
      : (prev?.passiveFactors || []),
    aftermathNote: String(raw.aftermathNote ?? prev?.aftermathNote ?? '').slice(0, 120),
    sources,
    evidence: Array.isArray(raw.evidence) ? normEvidence(raw.evidence) : (prev?.evidence || []),
  };
  if (waterLevel !== prev?.waterLevel) node.levelSince = store.tick;
  const next = pushEvent({ ...store, nextSeq, nodes: { ...store.nodes, [id]: node } }, { type: 'upsert', raw });
  return { ok: true, id, store: next };
}

export function recordEvidence(store, factorId, input = {}) {
  if (!isStore(store)) return { ok: false, code: 'BAD_STORE', store };
  const node = store.nodes[factorId];
  if (!node) return { ok: false, code: 'UNKNOWN_FACTOR', store };
  const source = String(input?.source || '').trim();
  if (!source) return { ok: false, code: 'EMPTY_SOURCE', store };
  const delta = Number(input?.delta);
  if (!Number.isFinite(delta)) return { ok: false, code: 'BAD_DELTA', store };
  const tick = input.tick === undefined || input.tick === null ? store.tick : Math.max(0, Math.trunc(num(input.tick, store.tick)));
  const note = String(input.note || '').slice(0, 120);
  const inCooldown = node.waterLevel === 'aftermath' && tick < num(node.cooldownUntil, 0);
  let nextNode = node;
  const transitions = [];
  let applied = 0;
  let status = 'applied';
  if (inCooldown) {
    status = 'cooldown';
  } else {
    const evidence = clone(node.evidence || []);
    let entry = evidence.find((e) => e.source === source);
    if (!entry) {
      entry = { source, total: 0, count: 0, lastTick: tick };
      evidence.push(entry);
    }
    applied = r2(delta / (1 + DIMINISH * entry.count));
    entry.total = r2(entry.total + applied);
    entry.count += 1;
    entry.lastTick = Math.max(entry.lastTick, tick);
    nextNode = { ...node, emergence: clamp(node.emergence + applied), evidence };
    if (node.waterLevel !== 'aftermath') {
      const lvl = levelFor(nextNode.emergence, nextNode.surfaceAt, nextNode.emergeAt, nextNode.waterLevel);
      if (lvl !== nextNode.waterLevel) moveLevel(nextNode, lvl, tick, 'evidence', transitions);
    }
  }
  const entryLog = {
    seq: store.evidenceLog.length + 1, factorId, source, delta, applied, note, tick, status,
    emergenceAfter: nextNode.emergence,
  };
  const next = pushEvent({
    ...store,
    nodes: { ...store.nodes, [factorId]: nextNode },
    evidenceLog: [...store.evidenceLog, entryLog],
    transitionLog: [...store.transitionLog, ...transitions.map((t, i) => ({ seq: store.transitionLog.length + i + 1, ...t }))],
  }, { type: 'evidence', factorId, source, delta, note, tick });
  return { ok: true, status, applied, store: next, entry: entryLog, transitions };
}

function moveLevel(node, to, tick, reason, out) {
  out.push({ id: node.id, label: node.label, from: node.waterLevel, to, emergence: node.emergence, tick, reason });
  node.waterLevel = to;
  node.levelSince = tick;
}

function stepNode(node, tick, transitions, passiveApplied) {
  if (node.levelSince === undefined) node.levelSince = tick - 1;
  if (node.waterLevel === 'aftermath') {
    if (tick >= num(node.cooldownUntil, 0) && node.emergence >= node.surfaceAt) {
      moveLevel(node, 'surfacing', tick, 'reawaken', transitions);
    }
    return;
  }
  if (node.waterLevel === 'submerged' || node.waterLevel === 'surfacing') {
    for (const f of node.passiveFactors || []) {
      passiveApplied.push({ icebergId: node.id, tick, ...f, scaledDelta: num(f.delta, 0) });
    }
  }
  node.emergence = clamp(node.emergence + num(node.ratePerTick, 0));
  const lvl = levelFor(node.emergence, node.surfaceAt, node.emergeAt, node.waterLevel);
  if (lvl !== node.waterLevel) moveLevel(node, lvl, tick, 'threshold', transitions);
  if (node.waterLevel === 'emerged' && tick - node.levelSince >= num(node.emergedHold, EMERGED_HOLD_TICKS)) {
    node.emergence = Math.min(node.emergence, Math.max(10, node.surfaceAt - 10));
    node.ratePerTick = 0;
    node.cooldownUntil = tick + num(node.cooldownTicks, COOLDOWN_TICKS);
    if (!node.aftermathNote) node.aftermathNote = '已演完沉为余波';
    moveLevel(node, 'aftermath', tick, 'emerged_hold_elapsed', transitions);
  }
}

export function stepIcebergStore(store, ticks = 1) {
  if (!isStore(store)) return { ok: false, code: 'BAD_STORE', store, transitions: [], passiveApplied: [] };
  const n = Math.max(1, Math.min(MAX_STEP, Math.trunc(num(ticks, 1)) || 1));
  const nodes = clone(store.nodes);
  const ids = Object.keys(nodes).sort();
  const transitions = [];
  const passiveApplied = [];
  let tick = store.tick;
  for (let i = 0; i < n; i += 1) {
    tick += 1;
    for (const id of ids) stepNode(nodes[id], tick, transitions, passiveApplied);
  }
  const next = pushEvent({
    ...store,
    tick,
    nodes,
    transitionLog: [...store.transitionLog, ...transitions.map((t, i) => ({ seq: store.transitionLog.length + i + 1, ...t }))],
  }, { type: 'step', ticks: n });
  return { ok: true, store: next, transitions, passiveApplied };
}

export function explainFactor(store, factorId) {
  const node = isStore(store) ? store.nodes[factorId] : null;
  if (!node) return { ok: false, code: 'UNKNOWN_FACTOR', text: '' };
  const level = node.waterLevel;
  const toSurface = r2(node.surfaceAt - node.emergence);
  const toEmerge = r2(node.emergeAt - node.emergence);
  const top = [...(node.evidence || [])].sort((a, b) => b.total - a.total || (a.source < b.source ? -1 : 1)).slice(0, 3);
  const head = `「${node.label}」当前处于【${ICEBERG_WATER_ZH[level]}】，浮现度 ${node.emergence}`;
  const parts = [`${head}（冒尖线 ${node.surfaceAt}，出水线 ${node.emergeAt}）。`];
  if (level === 'submerged') {
    parts.push(toSurface > 0
      ? `浮现度低于冒尖线，还差 ${toSurface} 才会冒尖。`
      : '浮现度已达到冒尖线，将在下一次刻度推进或证据结算时冒尖。');
  } else if (level === 'surfacing') {
    parts.push(toSurface > 0
      ? `浮现度已回落到冒尖线以下，但仍在 ${HYSTERESIS} 点缓冲带内，所以保持冒尖不闪烁；距出水还差 ${Math.max(0, toEmerge)}。`
      : `浮现度已越过冒尖线，距出水线还差 ${Math.max(0, toEmerge)}。`);
  } else if (level === 'emerged') {
    parts.push(`浮现度已越过出水线，显现约 ${EMERGED_HOLD_TICKS} 个刻度后会沉为余波。`);
  } else {
    const wait = Math.max(0, num(node.cooldownUntil, 0) - store.tick);
    parts.push(wait > 0 ? `余波冷却中，还需 ${wait} 个刻度，期间新证据不计入。` : '冷却已结束，新证据把浮现度推过冒尖线后可重新冒尖。');
  }
  if (num(node.ratePerTick, 0) !== 0) parts.push(`自身每刻度推动 ${node.ratePerTick}。`);
  if (top.length) {
    parts.push(`主要证据来源：${top.map((e) => `${e.source}（累计 ${e.total}，${e.count} 次）`).join('、')}。`);
  } else {
    parts.push('目前没有任何来源的证据。');
  }
  return {
    ok: true,
    id: factorId,
    waterLevel: level,
    distanceToSurface: toSurface,
    distanceToEmerge: toEmerge,
    topSources: top.map((e) => ({ source: e.source, total: e.total, count: e.count })),
    text: parts.join(''),
  };
}

export function diagnoseIceberg(store) {
  if (!isStore(store)) return { ok: false, code: 'BAD_STORE', findings: [], healthy: false };
  const findings = [];
  const add = (code, severity, id, message, extra = {}) => findings.push({ code, severity, id, message, ...extra });
  const surfacing = [];
  for (const id of Object.keys(store.nodes).sort()) {
    const n = store.nodes[id];
    const ev = n.evidence || [];
    const live = n.waterLevel === 'submerged' || n.waterLevel === 'surfacing';
    const lastEv = ev.reduce((m, e) => Math.max(m, e.lastTick), -1);
    if (num(n.ratePerTick, 0) <= 0 && n.emergence <= 0 && ev.length === 0) {
      add('dead_factor', 'error', id, `「${n.label}」浮现度为 0、无自增、无证据，不会再动。`);
    } else if (live && num(n.ratePerTick, 0) <= 0 && (n.sources || []).length === 0
      && (ev.length === 0 || store.tick - lastEv >= STALE_TICKS)) {
      add('stuck_factor', 'warn', id, `「${n.label}」无自增、无来源且长期无新证据，卡在${ICEBERG_WATER_ZH[n.waterLevel]}。`);
    }
    for (const [i, f] of (n.passiveFactors || []).entries()) {
      if (!f || !String(f.target || '').trim()) {
        add('missing_passive_target', 'warn', id, `「${n.label}」第 ${i + 1} 个被动因子没有 target。`, { index: i });
      }
    }
    if (n.waterLevel === 'surfacing') surfacing.push(id);
    if (store.tick >= ORPHAN_AFTER_TICKS) {
      for (const s of n.sources || []) {
        if (!ev.some((e) => e.source === s)) add('orphaned_source', 'warn', id, `来源「${s}」已声明但从未提供证据。`, { source: s });
      }
    }
    for (const e of ev) {
      if ((n.sources || []).length > 0 && !n.sources.includes(e.source)) {
        add('undeclared_source', 'info', id, `证据来源「${e.source}」未在 sources 中声明。`, { source: e.source });
      }
    }
  }
  if (surfacing.length > CROWD_LIMIT) {
    add('crowded_surfacing', 'warn', null, `同时冒尖的因子有 ${surfacing.length} 个，超过上限 ${CROWD_LIMIT}。`, { ids: surfacing });
  }
  return { ok: true, healthy: findings.every((f) => f.severity === 'info'), findings, count: findings.length };
}

export function replayIceberg(initialNodes, eventLog, opts = {}) {
  let store = createIcebergStore(initialNodes || {}, opts);
  const events = Array.isArray(eventLog) ? eventLog : [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i] || {};
    let res;
    if (ev.type === 'upsert') res = upsertFactor(store, clone(ev.raw) || {});
    else if (ev.type === 'evidence') res = recordEvidence(store, ev.factorId, ev);
    else if (ev.type === 'step') res = stepIcebergStore(store, ev.ticks);
    else res = { ok: false, code: 'BAD_EVENT' };
    if (!res.ok) return { ok: false, code: res.code, index: i, store, hash: hashIceberg(store) };
    store = res.store;
  }
  return { ok: true, store, hash: hashIceberg(store), applied: events.length };
}

// Contract adapter. Nodes keep exactly the cube.icebergNodes shape (extra standalone fields ride along).
export function fromCubeIcebergs(cube) {
  const store = createIcebergStore(cube?.icebergNodes || {}, { tick: cube?.tick });
  const log = cube?.icebergLog;
  if (log && typeof log === 'object') {
    store.evidenceLog = clone(log.evidenceLog || []);
    store.transitionLog = clone(log.transitionLog || []);
    store.eventLog = clone(log.eventLog || []);
    store.nextSeq = Math.max(1, Math.trunc(num(log.nextSeq, 1)));
  }
  return store;
}

export function toCubeIcebergs(store, cube) {
  if (!isStore(store)) return { ok: false, code: 'BAD_STORE', cube };
  const base = cube || {};
  const next = { ...base, tick: store.tick, icebergNodes: clone(store.nodes) };
  if (store.evidenceLog.length || store.transitionLog.length || store.eventLog.length) {
    next.icebergLog = clone({
      evidenceLog: store.evidenceLog,
      transitionLog: store.transitionLog,
      eventLog: store.eventLog,
      nextSeq: store.nextSeq,
    });
  }
  return { ok: true, cube: next };
}
