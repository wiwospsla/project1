// src/core/rm_database.mjs - RPG Maker MZ-style Visual Database Schema & Pure Helpers.
// Keeps Actors, Maps/Locations, Items, Switches, Variables, Lorebook & Window Skin preferences
// in one clean, editable, zero-dependency, XSS-safe structure (no clock / random / IO, <= 140 cols).

export const WINDOW_SKINS = Object.freeze([
  Object.freeze({ id: 'gilded', name: '鎏金星夜（66RPG 典藏）' }),
  Object.freeze({ id: 'parchment', name: '羊皮古卷（纸感叙事）' }),
  Object.freeze({ id: 'jade', name: '松霜青玉（清雅古风）' }),
  Object.freeze({ id: 'obsidian', name: '暗夜毛玻璃（极简电影）' }),
]);

const SKIN_IDS = new Set(WINDOW_SKINS.map((s) => s.id));
const str = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const clampInt = (v, lo, hi, dft = 0) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dft;
};

// Build a clean editable RPG Maker MZ-style database snapshot from current RP state + locations + NPCs.
export function buildDatabaseFromRp({ rpState = {}, locations = [], npcs = {}, uiPrefs = {} } = {}) {
  const rels = rpState.relationships || npcs || {};
  const actors = Object.entries(rels).map(([id, info], idx) => ({
    id: str(id, 32) || `actor_${idx + 1}`,
    name: str(info?.name, 28) || str(id, 28),
    role: str(info?.role, 40) || '同行者',
    location: str(info?.location, 40) || '',
    trust: clampInt(info?.trust, 0, 100, 50),
    mood: str(info?.mood, 20) || '平静',
  }));
  const maps = (Array.isArray(locations) ? locations : []).map((l, idx) => ({
    id: str(l?.id, 40) || `map_${idx + 1}`,
    name: str(l?.name, 32) || `地点 ${idx + 1}`,
    desc: str(l?.desc, 120),
  }));
  const items = (Array.isArray(rpState.inventory) ? rpState.inventory : []).map((name, idx) => ({
    id: `item_${idx + 1}`,
    name: str(name, 36),
    note: '背包持有',
  })).filter((it) => it.name);
  const switches = Object.entries(rpState.switches || {}).map(([key, val]) => ({
    key: str(key, 40),
    value: Boolean(val),
  })).filter((s) => s.key);
  const variables = Object.entries(rpState.variables || {}).map(([key, val]) => ({
    key: str(key, 40),
    value: clampInt(val, -99999, 99999, 0),
  })).filter((v) => v.key);
  const lorebook = (Array.isArray(rpState.lorebook) ? rpState.lorebook : []).map((l, idx) => ({
    id: str(l?.id, 40) || `lore_${idx + 1}`,
    keys: Array.isArray(l?.keys) ? l.keys.map((k) => str(k, 24)).filter(Boolean) : [],
    content: str(l?.content, 300),
  })).filter((l) => l.content);
  const skin = SKIN_IDS.has(uiPrefs?.skin) ? uiPrefs.skin : 'gilded';
  return {
    schema: 'p1.rm_database.v1',
    preset: str(rpState.preset || 'windblume', 24),
    skin,
    actors,
    maps,
    items,
    switches,
    variables,
    lorebook,
  };
}

// Validate and apply an edited database section onto the live RP state cleanly (immutable update).
export function applyDatabasePatch(rpState = {}, patch = {}, currentMeta = {}) {
  const section = str(patch?.section, 24);
  if (section === 'skin') {
    const skin = SKIN_IDS.has(patch.skin) ? patch.skin : 'gilded';
    return { ok: true, rpState, skin, meta: currentMeta };
  }
  if (section === 'actors') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 24) : null;
    if (!list) return { ok: false, code: 'INVALID_ACTORS' };
    const nextRels = {};
    for (const a of list) {
      const id = str(a?.id, 32).replace(/[^a-zA-Z0-9_-]/g, '_');
      const name = str(a?.name, 28);
      if (!id || !name) continue;
      nextRels[id] = {
        name,
        role: str(a?.role, 40) || '角色',
        location: str(a?.location, 40),
        trust: clampInt(a?.trust, 0, 100, 50),
        affinity: clampInt(a?.trust, 0, 100, 50),
        mood: str(a?.mood, 20) || '平静',
      };
    }
    if (!Object.keys(nextRels).length) return { ok: false, code: 'EMPTY_ACTORS' };
    const first = Object.values(nextRels)[0];
    const hasComp = Object.values(nextRels).some((r) => r.name === rpState.companion);
    const nextRp = {
      ...rpState,
      companion: hasComp ? rpState.companion : first.name,
      relationships: nextRels,
    };
    return { ok: true, rpState: nextRp, meta: { ...currentMeta, npcs: nextRels } };
  }
  if (section === 'maps') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 24) : null;
    if (!list) return { ok: false, code: 'INVALID_MAPS' };
    const nextMaps = list.map((m, i) => ({
      id: str(m?.id, 40).replace(/[^a-zA-Z0-9_-]/g, '_') || `map_${i + 1}`,
      name: str(m?.name, 32),
      desc: str(m?.desc, 120),
    })).filter((m) => m.name);
    if (!nextMaps.length) return { ok: false, code: 'EMPTY_MAPS' };
    const hasScene = nextMaps.some((m) => m.id === rpState.scene);
    const nextRp = { ...rpState, scene: hasScene ? rpState.scene : nextMaps[0].id };
    return { ok: true, rpState: nextRp, meta: { ...currentMeta, locations: nextMaps } };
  }
  if (section === 'items') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 40) : null;
    if (!list) return { ok: false, code: 'INVALID_ITEMS' };
    const inv = list.map((it) => (typeof it === 'string' ? str(it, 36) : str(it?.name, 36))).filter(Boolean);
    return { ok: true, rpState: { ...rpState, inventory: inv }, meta: currentMeta };
  }
  if (section === 'switches') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 40) : null;
    if (!list) return { ok: false, code: 'INVALID_SWITCHES' };
    const nextSw = {};
    for (const s of list) {
      const k = str(s?.key, 40).replace(/[^a-zA-Z0-9_-]/g, '_');
      if (k) nextSw[k] = Boolean(s?.value);
    }
    return { ok: true, rpState: { ...rpState, switches: nextSw }, meta: currentMeta };
  }
  if (section === 'variables') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 40) : null;
    if (!list) return { ok: false, code: 'INVALID_VARIABLES' };
    const nextVars = {};
    for (const v of list) {
      const k = str(v?.key, 40).replace(/[^a-zA-Z0-9_-]/g, '_');
      if (k) nextVars[k] = clampInt(v?.value, -99999, 99999, 0);
    }
    return { ok: true, rpState: { ...rpState, variables: nextVars }, meta: currentMeta };
  }
  if (section === 'lorebook') {
    const list = Array.isArray(patch.items) ? patch.items.slice(0, 40) : null;
    if (!list) return { ok: false, code: 'INVALID_LOREBOOK' };
    const nextLore = list.map((l, i) => {
      const keys = Array.isArray(l?.keys)
        ? l.keys.map((k) => str(k, 24)).filter(Boolean)
        : String(l?.keys || '').split(/[,，\s]+/).map((k) => k.trim()).filter(Boolean);
      return { id: str(l?.id, 40) || `lore_${i + 1}`, keys, content: str(l?.content, 300) };
    }).filter((l) => l.content && l.keys.length);
    return { ok: true, rpState: { ...rpState, lorebook: nextLore }, meta: currentMeta };
  }
  return { ok: false, code: 'INVALID_DB_SECTION' };
}
