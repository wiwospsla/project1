// src/core/live_ui_schema.mjs - Declarative Live Nested UI Schema for the Orange-Light / RPG-Maker-Plus Stage.
// Generates safe, XSS-free UI widget trees from live RP / Sim / Story state (zero innerHTML, zero eval, pure ESM).
// Allows both deterministic engine turns and live LLM outputs to spawn/update nested cards, stat bars,
// choice badges, and ambient alerts directly inside the visual stage.

const ALLOWED_WIDGET_TYPES = new Set(['stat_bar', 'badge', 'alert', 'card', 'choice_chips']);
const ALLOWED_TONES = new Set(['gold', 'teal', 'rose', 'muted']);

const clampPct = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
const cleanStr = (v, max = 120) => String(v ?? '').trim().slice(0, max);

// Build default live nested UI tree reflecting the EXACT current world state (always fresh every turn!).
export function buildLiveStageUi({ rpState = null, simState = null, storyProcess = null, turn = null } = {}) {
  const st = rpState || {};
  const vars = st.variables || {};
  const rels = Object.values(st.relationships || {});
  const curNpc = rels.find((n) => n.name === st.companion) || rels[0]
    || { name: st.companion || '温迪', trust: vars.trust ?? 50, mood: '平静' };
  const activeQuests = (st.quests || []).filter((q) => q.status !== 'done');
  const openGuns = (storyProcess?.foreshadows || []).filter((f) => f.status === 'planted');
  const hotSim = Array.isArray(simState?.nodes)
    ? [...simState.nodes].sort((a, b) => (b.pressure || 0) - (a.pressure || 0))[0]
    : null;

  const widgets = [
    {
      id: 'w_hud_trust', type: 'stat_bar', label: `当前同行 · ${curNpc.name} 信任`,
      value: clampPct(curNpc.trust ?? vars.trust ?? 50), max: 100, tone: 'teal',
    },
    {
      id: 'w_hud_tension', type: 'stat_bar', label: '局势张力',
      value: clampPct(vars.tension ?? 20), max: 100,
      tone: (vars.tension ?? 20) >= 65 ? 'rose' : 'gold',
    },
    {
      id: 'w_hud_badges', type: 'badge', label: '实时状态',
      tone: 'gold',
      items: [
        `第 ${st.turn ?? 0} 回合`,
        `时段 ${st.slot || 'dusk'}`,
        `心绪 ${curNpc.mood || '平静'}`,
        `背包 ${(st.inventory || []).length} 件`,
        `待办 ${activeQuests.length}`,
      ],
    },
  ];

  // Nested contextual card: flashes high-pressure sim event or open Chekhov gun right on the stage!
  if (hotSim && hotSim.pressure >= 55) {
    widgets.push({
      id: 'w_sim_alert', type: 'alert', tone: hotSim.pressure >= 75 ? 'rose' : 'gold',
      title: `暗流警示 · ${cleanStr(hotSim.label, 30)} (${hotSim.pressure}/100)`,
      body: cleanStr(hotSim.summary || '宏观压力正在积聚，点击上方「上帝视角沙盘」可切焦点博弈。', 90),
    });
  }

  // Optional nested sub-card for LLM-suggested extra UI widgets (strictly sanitized, zero arbitrary HTML/JS)
  const extraWidgets = Array.isArray(turn?.uiWidgets) ? turn.uiWidgets : [];
  for (const w of extraWidgets.slice(0, 3)) {
    const safe = sanitizeWidget(w);
    if (safe) widgets.push(safe);
  }

  if (openGuns.length > 0) {
    widgets.push({
      id: 'w_guns_card', type: 'card', tone: 'muted',
      title: `未回收伏笔 (${openGuns.length})`,
      body: cleanStr(openGuns.slice(0, 2).map((g) => `• ${g.plant}`).join('\n'), 140),
    });
  }

  return Object.freeze({
    schema: 'p1.live_stage_ui.v1',
    scene: cleanStr(st.scene || 'windblume_plaza', 40),
    slot: cleanStr(st.slot || 'dusk', 16),
    companion: cleanStr(curNpc.name, 24),
    mood: cleanStr(curNpc.mood || '平静', 16),
    widgets: Object.freeze(widgets.map((w) => Object.freeze({ ...w }))),
  });
}

export function sanitizeWidget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim();
  if (!ALLOWED_WIDGET_TYPES.has(type)) return null;
  const tone = ALLOWED_TONES.has(raw.tone) ? raw.tone : 'gold';
  const id = cleanStr(raw.id || `dyn_${type}`, 40).replace(/[^a-zA-Z0-9_-]/g, '_');
  if (type === 'stat_bar') {
    return {
      id, type, tone,
      label: cleanStr(raw.label || '状态', 40),
      value: clampPct(raw.value),
      max: 100,
    };
  }
  if (type === 'badge') {
    const items = Array.isArray(raw.items) ? raw.items.map((x) => cleanStr(x, 28)).filter(Boolean).slice(0, 6) : [];
    return items.length ? { id, type, tone, label: cleanStr(raw.label || '状态', 32), items } : null;
  }
  if (type === 'alert' || type === 'card') {
    const title = cleanStr(raw.title || '', 60);
    const body = cleanStr(raw.body || '', 180);
    return (title || body) ? { id, type, tone, title, body } : null;
  }
  if (type === 'choice_chips') {
    const items = Array.isArray(raw.items) ? raw.items.map((x) => cleanStr(x, 36)).filter(Boolean).slice(0, 4) : [];
    return items.length ? { id, type, tone, label: cleanStr(raw.label || '快捷动作', 32), items } : null;
  }
  return null;
}

// Built-in pure-SVG data-URI architectural scenery fallbacks (zero external CDN, works 100% offline!).
const LOCATION_PALETTES = {
  windblume_plaza: ['#304c47', '#6c7c66', '#e6c37d', '#f5e6c4', '风花广场 · 暮色喷泉'],
  floral_whisper: ['#3a3240', '#705860', '#f0c9a8', '#f6dfc4', '花语花店 · 暖灯橱窗'],
  angels_share: ['#382820', '#6d4c33', '#eab974', '#f7deb0', '天使的馈赠 · 橡木酒馆'],
  favonius_plaza: ['#2d4149', '#61797d', '#e4d5ae', '#f4ebd4', '西风大教堂 · 钟声台阶'],
  cider_lake_dock: ['#243f48', '#4d7373', '#d9c598', '#f0e6cc', '果酒湖栈桥 · 灯影水面'],
  clock_tower: ['#333938', '#686b5f', '#e5be79', '#f5e4be', '钟楼修表铺 · 黄昏齿轮'],
  snow_cabin: ['#253844', '#506a78', '#f0d096', '#f7e9cb', '北境雪屋 · 壁炉与风雪'],
  syndicate_hall: ['#2f2936', '#5a495c', '#e6b482', '#f3dfc4', '辛迪加议事厅 · 圆桌火把'],
  new_lmanberg_ruins: ['#332c30', '#60514e', '#df9b82', '#f2d9c6', '旧城废墟 · 霜雾与誓言'],
  community_house: ['#2a3f3b', '#567065', '#d7d5b2', '#eee9d2', '公共屋十字路口 · 暗流'],
  watchtower_ridge: ['#243840', '#4f6d75', '#e4d8b8', '#f4ecda', '雪岭瞭望台 · 远烟与孤星'],
};

const SLOT_TINTS = {
  morning: { top: '#c9d7cc', mid: '#efe2c3', hill: '#6d7c6d', fore: '#3f4f46', glowOpacity: 0.42 },
  afternoon: { top: '#8fb1a4', mid: '#efe0be', hill: '#596e62', fore: '#31443c', glowOpacity: 0.35 },
  dusk: { top: '#3c534d', mid: '#c48f60', hill: '#314039', fore: '#1f2b26', glowOpacity: 0.46 },
  night: { top: '#213133', mid: '#4b4640', hill: '#1c2624', fore: '#121917', glowOpacity: 0.36 },
};

const svgUri = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const SCENE_ELEMENTS = {
  floral_whisper:
    '<g opacity="0.96">'
    + '<rect x="130" y="128" width="420" height="232" rx="4" fill="#2c2427" stroke="#b89872" stroke-opacity="0.45" stroke-width="2"/>'
    + '<path d="M110 132 L152 84 L528 84 L570 132 Z" fill="#3a2f2e" stroke="#d4b588" stroke-opacity="0.45" stroke-width="2"/>'
    + '<path d="M126 132 L152 104 L528 104 L554 132 Z" fill="#6b3e37" opacity="0.88"/>'
    + '<rect x="166" y="156" width="118" height="148" rx="6" fill="#261f1e" stroke="#d7b98c" stroke-width="3"/>'
    + '<rect x="174" y="164" width="102" height="132" rx="3" fill="url(#winGlow)"/>'
    + '<path d="M225 164 V296 M174 230 H276" stroke="#47332a" stroke-width="4"/>'
    + '<rect x="308" y="156" width="90" height="198" rx="6" fill="#31241e" stroke="#d7b98c" stroke-width="3"/>'
    + '<rect x="320" y="172" width="66" height="92" rx="3" fill="url(#winGlow)" opacity="0.85"/>'
    + '<circle cx="384" cy="284" r="4" fill="#e5be79"/>'
    + '<rect x="422" y="156" width="96" height="148" rx="6" fill="#261f1e" stroke="#d7b98c" stroke-width="3"/>'
    + '<rect x="430" y="164" width="80" height="132" rx="3" fill="url(#winGlow)"/>'
    + '<path d="M470 164 V296 M430 230 H510" stroke="#47332a" stroke-width="4"/>'
    + '<path d="M160 156 Q225 190 290 156 Q353 186 416 156 Q470 188 524 156" fill="none" stroke="#c89f69" stroke-width="2" opacity="0.6"/>'
    + '<rect x="150" y="308" width="142" height="18" rx="3" fill="#463329" stroke="#9e7a52" stroke-opacity="0.5"/>'
    + '<g opacity="0.9">'
    + '<circle cx="176" cy="300" r="10" fill="#e7a69c"/><circle cx="192" cy="296" r="12" fill="#f3d8a8"/>'
    + '<circle cx="212" cy="301" r="9" fill="#d99499"/><circle cx="236" cy="297" r="11" fill="#f2e2be"/>'
    + '<circle cx="258" cy="301" r="10" fill="#e2a898"/><circle cx="274" cy="298" r="8" fill="#88aa8f"/>'
    + '<circle cx="444" cy="300" r="11" fill="#f1d39f"/><circle cx="468" cy="296" r="12" fill="#e4a49c"/>'
    + '<circle cx="492" cy="300" r="10" fill="#92b093"/>'
    + '</g>'
    + '<path d="M624 360 V184 Q624 166 644 166 H660" fill="none" stroke="#2c2b29" stroke-width="5"/>'
    + '<circle cx="660" cy="186" r="24" fill="#f4cf88" opacity="0.24"/>'
    + '<rect x="651" y="176" width="18" height="22" rx="4" fill="#f7dca4" stroke="#5b432c" stroke-width="2"/>'
    + '<path d="M680 356 L720 198 H880 V356 Z" fill="#232c2b" opacity="0.88"/>'
    + '<rect x="748" y="226" width="38" height="58" rx="4" fill="#e8be78" opacity="0.58"/>'
    + '<rect x="810" y="226" width="38" height="58" rx="4" fill="#e8be78" opacity="0.46"/>'
    + '</g>',
  windblume_plaza:
    '<g opacity="0.95">'
    + '<path d="M120 356 V206 L190 156 L260 206 V356 Z" fill="#24312f" stroke="#c8b087" stroke-opacity="0.32" stroke-width="1.5"/>'
    + '<rect x="166" y="226" width="28" height="44" rx="14" fill="url(#winGlow)" opacity="0.65"/>'
    + '<path d="M700 356 V218 L770 168 L840 218 V356 Z" fill="#24312f" stroke="#c8b087" stroke-opacity="0.32" stroke-width="1.5"/>'
    + '<rect x="752" y="236" width="28" height="44" rx="14" fill="url(#winGlow)" opacity="0.55"/>'
    + '<path d="M250 186 Q480 232 710 186" fill="none" stroke="#d8bb83" stroke-opacity="0.6" stroke-width="2"/>'
    + '<path d="M310 199 L320 219 L330 201 M390 210 L400 230 L410 211 '
    + 'M470 214 L480 234 L490 214 M550 208 L560 228 L570 206 '
    + 'M630 197 L640 217 L650 195" fill="#d9a466" opacity="0.72"/>'
    + '<ellipse cx="480" cy="348" rx="126" ry="22" fill="#324642" stroke="#d5be90" stroke-opacity="0.55" stroke-width="2"/>'
    + '<path d="M446 344 V290 H514 V344" fill="#394f4a" stroke="#d5be90" stroke-opacity="0.45"/>'
    + '<path d="M416 290 Q480 264 544 290 Q480 310 416 290 Z" fill="#46605a" stroke="#e4ce9c" stroke-opacity="0.5"/>'
    + '<path d="M472 284 L480 228 L488 284 Z" fill="#4f6c65"/>'
    + '<path d="M480 232 Q442 252 436 286 M480 232 Q518 252 524 286" '
    + 'fill="none" stroke="#d8ebde" stroke-opacity="0.52" stroke-width="2.5"/>'
    + '<circle cx="348" cy="242" r="18" fill="#f3cd87" opacity="0.2"/><rect x="342" y="232" width="12" height="18" rx="3" fill="#f6dca5"/>'
    + '<circle cx="612" cy="242" r="18" fill="#f3cd87" opacity="0.2"/><rect x="606" y="232" width="12" height="18" rx="3" fill="#f6dca5"/>'
    + '</g>',
  angels_share:
    '<g opacity="0.96">'
    + '<rect x="112" y="138" width="490" height="222" fill="#2c1f19" stroke="#c89e64" stroke-opacity="0.45" stroke-width="2"/>'
    + '<path d="M90 142 L152 88 H564 L624 142 Z" fill="#3b261c" stroke="#dcb67e" stroke-opacity="0.45" stroke-width="2"/>'
    + '<path d="M180 140 V360 M360 140 V360 M540 140 V360 M112 222 H602" stroke="#1e1410" stroke-width="7" opacity="0.65"/>'
    + '<path d="M148 310 V222 A48 48 0 0 1 244 222 V310 Z" fill="url(#winGlow)" stroke="#cfa76c" stroke-width="4"/>'
    + '<path d="M196 174 V310 M148 250 H244" stroke="#422a1d" stroke-width="4"/>'
    + '<path d="M402 310 V222 A48 48 0 0 1 498 222 V310 Z" fill="url(#winGlow)" stroke="#cfa76c" stroke-width="4"/>'
    + '<path d="M450 174 V310 M402 250 H498" stroke="#422a1d" stroke-width="4"/>'
    + '<rect x="284" y="218" width="76" height="140" rx="38" fill="#3e271c" stroke="#d5ad70" stroke-width="3"/>'
    + '<rect x="300" y="182" width="44" height="22" rx="4" fill="#5e3923" stroke="#e4c283"/>'
    + '<ellipse cx="690" cy="316" rx="28" ry="44" fill="#3f281b" stroke="#aa7e4c" stroke-width="2"/>'
    + '<ellipse cx="754" cy="322" rx="24" ry="38" fill="#342016" stroke="#997044" stroke-width="2"/>'
    + '<path d="M620 172 H652 L658 202 L620 202 Z" fill="#f3cd87" opacity="0.72"/>'
    + '<circle cx="638" cy="188" r="34" fill="#f3c572" opacity="0.22"/>'
    + '</g>',
  favonius_plaza:
    '<g opacity="0.95">'
    + '<path d="M356 320 V142 L480 44 L604 142 V320 Z" fill="#2c3a3e" stroke="#cfc29e" stroke-opacity="0.45" stroke-width="2"/>'
    + '<path d="M250 330 V192 L308 118 L366 192 V330 Z" fill="#253337" stroke="#c0b391" stroke-opacity="0.38" stroke-width="2"/>'
    + '<path d="M594 330 V192 L652 118 L710 192 V330 Z" fill="#253337" stroke="#c0b391" stroke-opacity="0.38" stroke-width="2"/>'
    + '<circle cx="480" cy="166" r="46" fill="url(#winGlow)" stroke="#e4cf9b" stroke-width="4" opacity="0.88"/>'
    + '<circle cx="480" cy="166" r="28" fill="none" stroke="#3d4b4a" stroke-width="2.5"/>'
    + '<path d="M480 120 V212 M434 166 H526 M447 133 L513 199 M513 133 L447 199" stroke="#3d4b4a" stroke-width="2.5"/>'
    + '<path d="M442 320 V252 A38 38 0 0 1 518 252 V320 Z" fill="#1e292b" stroke="#d5be8f" stroke-width="3"/>'
    + '<rect x="260" y="320" width="440" height="12" fill="#3a4a4c"/><rect x="210" y="332" width="540" height="14" fill="#2f3d40"/>'
    + '<rect x="160" y="346" width="640" height="18" fill="#263235"/>'
    + '</g>',
  cider_lake_dock:
    '<g opacity="0.95">'
    + '<rect x="0" y="294" width="960" height="166" fill="#1f343a" opacity="0.92"/>'
    + '<path d="M0 294 Q180 282 360 294 T720 294 T960 290 L960 326 L0 326 Z" fill="#2e4e54" opacity="0.65"/>'
    + '<rect x="140" y="328" width="680" height="16" rx="2" fill="#463529" stroke="#9e825f" stroke-opacity="0.45"/>'
    + '<rect x="190" y="344" width="14" height="58" fill="#2e231c"/><rect x="360" y="344" width="14" height="58" fill="#2e231c"/>'
    + '<rect x="590" y="344" width="14" height="58" fill="#2e231c"/><rect x="756" y="344" width="14" height="58" fill="#2e231c"/>'
    + '<path d="M210 318 V246 M380 318 V246 M580 318 V246 M750 318 V246" stroke="#36281f" stroke-width="5"/>'
    + '<circle cx="380" cy="240" r="22" fill="#f2cf84" opacity="0.28"/><rect x="373" y="232" width="14" height="16" rx="3" fill="#f8e1ae"/>'
    + '<circle cx="580" cy="240" r="22" fill="#f2cf84" opacity="0.28"/><rect x="573" y="232" width="14" height="16" rx="3" fill="#f8e1ae"/>'
    + '<rect x="330" y="356" width="102" height="3" fill="#f0d599" opacity="0.4"/>'
    + '<rect x="530" y="366" width="96" height="3" fill="#f0d599" opacity="0.35"/>'
    + '<rect x="260" y="388" width="440" height="2" fill="#9bc2be" opacity="0.25"/>'
    + '</g>',
  clock_tower:
    '<g opacity="0.96">'
    + '<rect x="364" y="84" width="232" height="276" fill="#2c302e" stroke="#cfb684" stroke-opacity="0.48" stroke-width="2"/>'
    + '<path d="M342 88 L480 28 L618 88 Z" fill="#3a332b" stroke="#e1be80" stroke-opacity="0.5"/>'
    + '<circle cx="480" cy="176" r="56" fill="#f2e2be" stroke="#c89e5a" stroke-width="6"/>'
    + '<circle cx="480" cy="176" r="46" fill="none" stroke="#3a4540" stroke-width="2" stroke-dasharray="3 9"/>'
    + '<path d="M480 176 L480 138 M480 176 L508 188" stroke="#243530" stroke-width="4" stroke-linecap="round"/>'
    + '<rect x="404" y="264" width="152" height="96" rx="4" fill="#241f1c" stroke="#c9a56d" stroke-width="2.5"/>'
    + '<rect x="420" y="278" width="54" height="58" rx="3" fill="url(#winGlow)" opacity="0.82"/>'
    + '<rect x="486" y="278" width="54" height="58" rx="3" fill="url(#winGlow)" opacity="0.72"/>'
    + '</g>',
  snow_cabin:
    '<g opacity="0.95">'
    + '<path d="M180 344 V246 L300 166 L420 246 V344 Z" fill="#212d36" stroke="#e6cd99" stroke-opacity="0.45" stroke-width="2"/>'
    + '<rect x="230" y="268" width="44" height="38" rx="3" fill="url(#winGlow)"/>'
    + '<rect x="322" y="268" width="44" height="38" rx="3" fill="url(#winGlow)" opacity="0.82"/>'
    + '<path d="M620 346 L652 214 L684 346 Z M674 346 L712 186 L750 346 Z M736 346 L768 232 L800 346 Z" fill="#1e2d32"/>'
    + '<circle cx="140" cy="95" r="2.2" fill="#f7f2e2" opacity="0.65"/><circle cx="310" cy="120" r="1.8" fill="#f7f2e2" opacity="0.5"/>'
    + '<circle cx="510" cy="82" r="2.4" fill="#f7f2e2" opacity="0.6"/><circle cx="670" cy="150" r="1.9" fill="#f7f2e2" opacity="0.55"/>'
    + '<circle cx="845" cy="118" r="2.2" fill="#f7f2e2" opacity="0.65"/>'
    + '</g>',
  syndicate_hall:
    '<g opacity="0.95">'
    + '<ellipse cx="480" cy="358" rx="236" ry="38" fill="#322732" stroke="#dcb081" stroke-opacity="0.48" stroke-width="2"/>'
    + '<rect x="196" y="108" width="24" height="230" fill="#201822"/><rect x="740" y="108" width="24" height="230" fill="#201822"/>'
    + '<circle cx="208" cy="108" r="24" fill="#f0b672" opacity="0.28"/><circle cx="752" cy="108" r="24" fill="#f0b672" opacity="0.28"/>'
    + '<path d="M320 278 V186 A160 110 0 0 1 640 186 V278" fill="none" stroke="#c8a074" stroke-opacity="0.32" stroke-width="3"/>'
    + '</g>',
  generic_courtyard:
    '<g opacity="0.94">'
    + '<path d="M124 352 V218 L206 168 L288 218 V352 Z" fill="#273230" stroke="#cfb689" stroke-opacity="0.35" stroke-width="2"/>'
    + '<rect x="172" y="236" width="38" height="52" rx="4" fill="url(#winGlow)" opacity="0.72"/>'
    + '<path d="M672 352 V212 L754 162 L836 212 V352 Z" fill="#273230" stroke="#cfb689" stroke-opacity="0.35" stroke-width="2"/>'
    + '<rect x="720" y="232" width="38" height="52" rx="4" fill="url(#winGlow)" opacity="0.65"/>'
    + '<path d="M320 352 V264 A160 100 0 0 1 640 264 V352" fill="none" stroke="#c8b087" stroke-opacity="0.38" stroke-width="4"/>'
    + '</g>',
};

function resolveBackdropKey(sceneId = '') {
  const s = String(sceneId || '').trim().toLowerCase();
  if (SCENE_ELEMENTS[s]) return s;
  if (/floral|flower|花语|花店/.test(s)) return 'floral_whisper';
  if (/windblume|plaza|风花|广场/.test(s)) return 'windblume_plaza';
  if (/angel|share|tavern|天使|酒馆/.test(s)) return 'angels_share';
  if (/favonius|cathedral|church|西风|教堂/.test(s)) return 'favonius_plaza';
  if (/cider|lake|dock|果酒|湖|栈桥/.test(s)) return 'cider_lake_dock';
  if (/clock|watch|钟|修表/.test(s)) return 'clock_tower';
  if (/snow|cabin|雪屋/.test(s)) return 'snow_cabin';
  if (/syndicate|hall|议事/.test(s)) return 'syndicate_hall';
  return 'generic_courtyard';
}

export function buildSceneBackdropSvg(sceneId = 'windblume_plaza', slot = 'dusk') {
  const key = resolveBackdropKey(sceneId);
  const pal = LOCATION_PALETTES[key] || LOCATION_PALETTES.windblume_plaza;
  const [, , acc, glow] = pal;
  const tint = SLOT_TINTS[slot] || SLOT_TINTS.dusk;
  const moonY = slot === 'night' ? 78 : (slot === 'morning' ? 104 : 118);
  const deco = SCENE_ELEMENTS[key] || SCENE_ELEMENTS.generic_courtyard;
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 460" preserveAspectRatio="xMidYMid slice">',
    '<defs>',
    '<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">',
    `<stop offset="0%" stop-color="${tint.top}"/>`,
    `<stop offset="68%" stop-color="${pal[1]}"/>`,
    `<stop offset="100%" stop-color="${tint.mid}"/>`,
    '</linearGradient>',
    '<linearGradient id="winGlow" x1="0" y1="0" x2="0" y2="1">',
    `<stop offset="0%" stop-color="${glow}" stop-opacity="0.95"/>`,
    `<stop offset="100%" stop-color="${acc}" stop-opacity="0.58"/>`,
    '</linearGradient>',
    '</defs>',
    '<rect width="960" height="460" fill="url(#sky)"/>',
    `<circle cx="760" cy="${moonY}" r="74" fill="${glow}" opacity="${(tint.glowOpacity * 0.42).toFixed(2)}"/>`,
    `<circle cx="760" cy="${moonY}" r="24" fill="${glow}" opacity="${(tint.glowOpacity + 0.34).toFixed(2)}"/>`,
    `<path d="M0 306 Q200 248 440 296 T960 274 L960 460 L0 460 Z" fill="${tint.hill}" opacity="0.78"/>`,
    deco,
    `<path d="M0 360 Q280 338 560 366 T960 352 L960 460 L0 460 Z" fill="${tint.fore}" opacity="0.92"/>`,
    '<path d="M0 360 Q280 338 560 366 T960 352" fill="none" stroke="#d5be90" stroke-opacity="0.22" stroke-width="1.5"/>',
    '</svg>',
  ].join('');
  return svgUri(svg);
}

const ACTOR_COLORS = {
  '温迪': ['#57c5b6', '#153a3a', '风'],
  '芙萝拉': ['#f2b5d4', '#3b2033', '花'],
  '迪卢克': ['#e87a7a', '#3d1919', '焰'],
  '琴': ['#90cdf4', '#1a2e4a', '剑'],
  '安柏': ['#f6ad55', '#3f2814', '矢'],
  '旅者': ['#d4b272', '#2d2415', '旅'],
  Technoblade: ['#f2a7b3', '#3b1520', '冠'],
  Philza: ['#7dd3c8', '#15322f', '羽'],
  Tommy: ['#f6ad55', '#3b2412', '盘'],
  Ranboo: ['#cbd5e1', '#1f242e', '半'],
  Dream: ['#68d391', '#143022', '面'],
  '同行者': ['#d4b272', '#2d2415', '旅'],
};

const PORTRAIT_RECIPES = {
  '迪卢克': {
    bg1: '#2d1215', bg2: '#120a0c', rim: '#e05a47', hair: '#b92b27', hairHi: '#e64b3b',
    coat: '#1c1b22', trim: '#d9b872', eye: '#e04f3e', skin: '#f6dfcc',
    extra: '<path d="M52 136 L90 158 L128 136 L142 198 L38 198 Z" fill="#1b1a22" stroke="#d9b872" stroke-width="2"/>'
      + '<path d="M74 138 L90 166 L106 138" fill="#8f241f"/>'
      + '<circle cx="90" cy="144" r="5" fill="#f3c969"/>'
      + '<path d="M56 80 Q50 116 60 144 Q72 128 70 98 Z" fill="#9c221f"/>'
      + '<path d="M124 80 Q130 116 120 144 Q108 128 110 98 Z" fill="#9c221f"/>'
      + '<path d="M62 54 Q90 30 120 54 L126 78 Q106 60 90 66 Q74 60 54 78 Z" fill="#b92b27"/>'
      + '<path d="M66 56 Q90 38 112 52" stroke="#f06e5c" stroke-width="2" fill="none" opacity="0.65"/>'
      + '<path d="M72 88 L82 90 M108 88 L98 90" stroke="#4a1616" stroke-width="2.4" stroke-linecap="round"/>',
  },
  '温迪': {
    bg1: '#123333', bg2: '#08181b', rim: '#57c5b6', hair: '#2a4d5c', hairHi: '#57c5b6',
    coat: '#1f4e4b', trim: '#d9c487', eye: '#4cd4be', skin: '#f9e6d8',
    extra: '<path d="M56 140 L90 156 L124 140 L140 198 L40 198 Z" fill="#234d49" stroke="#e4cf95" stroke-width="2"/>'
      + '<path d="M62 126 Q90 148 118 126" fill="none" stroke="#e8e2cf" stroke-width="8"/>'
      + '<path d="M58 84 Q52 124 64 150 Q70 126 68 98 Z" fill="#2c5f66"/>'
      + '<path d="M122 84 Q128 124 116 150 Q110 126 112 98 Z" fill="#2c5f66"/>'
      + '<path d="M56 142 L60 156 M124 142 L120 156" stroke="#57c5b6" stroke-width="3" stroke-linecap="round"/>'
      + '<path d="M52 54 Q90 22 128 52 L114 48 Q90 36 66 48 Z" fill="#204a42"/>'
      + '<path d="M114 42 Q132 22 142 36 Q128 42 118 50 Z" fill="#f7f7f2"/>'
      + '<path d="M60 54 Q90 36 120 56 L122 76 Q104 62 90 68 Q76 62 58 76 Z" fill="#2a4d5c"/>',
  },
  Technoblade: {
    bg1: '#35141f', bg2: '#12080c', rim: '#f2a7b3', hair: '#d87a8c', hairHi: '#f7c2cc',
    coat: '#5c1925', trim: '#e6be67', eye: '#b81d38', skin: '#f6d7d2',
    extra: '<path d="M46 136 Q90 154 134 136 L146 198 L34 198 Z" fill="#6b1d2a" stroke="#e6be67" stroke-width="2"/>'
      + '<path d="M52 136 Q90 152 128 136" stroke="#f5f1ed" stroke-width="11" fill="none"/>'
      + '<path d="M60 56 Q90 34 120 56 L126 112 Q116 96 114 78 Q90 62 66 78 Q64 96 54 112 Z" fill="#d87a8c"/>'
      + '<path d="M60 52 L66 32 L78 46 L90 26 L102 46 L114 32 L120 52 Z" fill="#f0c85c" stroke="#9e741c" stroke-width="2"/>'
      + '<circle cx="90" cy="44" r="3.5" fill="#d62828"/><circle cx="71" cy="46" r="2.5" fill="#2a9d8f"/>'
      + '<circle cx="109" cy="46" r="2.5" fill="#2a9d8f"/>',
  },
  '琴': {
    bg1: '#162842', bg2: '#09111d', rim: '#90cdf4', hair: '#e8c86b', hairHi: '#fae6a2',
    coat: '#203b66', trim: '#d9b872', eye: '#5ba4cf', skin: '#f7e5d6',
    extra: '<path d="M54 138 L90 158 L126 138 L142 198 L38 198 Z" fill="#1e385f" stroke="#d9b872" stroke-width="2"/>'
      + '<path d="M58 58 Q90 32 122 58 L126 86 Q104 64 90 70 Q76 64 54 86 Z" fill="#e8c86b"/>'
      + '<path d="M84 36 Q92 22 104 34" stroke="#2c5385" stroke-width="5" fill="none" stroke-linecap="round"/>',
  },
  '旅者': {
    bg1: '#282114', bg2: '#0f0d09', rim: '#d4b272', hair: '#c9a659', hairHi: '#ebd294',
    coat: '#f1efe8', trim: '#d4b272', eye: '#d49d3b', skin: '#f8e6d4',
    extra: '<path d="M54 138 L90 156 L126 138 L142 198 L38 198 Z" fill="#ece8dc" stroke="#d4b272" stroke-width="2"/>'
      + '<path d="M62 138 L90 162 L118 138" fill="#2b2620"/>'
      + '<path d="M58 58 Q90 32 122 58 L124 84 Q104 62 90 68 Q76 62 56 84 Z" fill="#c9a659"/>',
  },
};

export function buildPortraitSvg(name = '温迪', mood = '平静') {
  const [fg, bg, glyph] = ACTOR_COLORS[name] || ['#d4b272', '#1d2433', String(name).slice(0, 1) || '角'];
  const rec = PORTRAIT_RECIPES[name];
  const mouth = /笑|喜|安|释然/.test(mood)
    ? '<path d="M83 108 Q90 114 97 108" stroke="#9e5a54" stroke-width="2" fill="none" stroke-linecap="round"/>'
    : (/怒|冷|凝|警|戒|紧/.test(mood)
      ? '<path d="M84 110 L96 109" stroke="#8a4d4a" stroke-width="2" fill="none" stroke-linecap="round"/>'
      : '<path d="M84 109 Q90 111 96 109" stroke="#9e5a54" stroke-width="1.8" fill="none" stroke-linecap="round"/>');
  if (rec) {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 200">',
      `<defs><linearGradient id="pbg" x1="0" y1="0" x2="0" y2="1">`,
      `<stop offset="0%" stop-color="${rec.bg1}"/><stop offset="100%" stop-color="${rec.bg2}"/></linearGradient></defs>`,
      '<rect width="180" height="200" rx="12" fill="url(#pbg)"/>',
      `<circle cx="90" cy="84" r="56" fill="${rec.rim}" opacity="0.16"/>`,
      '<rect x="81" y="114" width="18" height="26" rx="6" fill="#eccab6"/>',
      `<ellipse cx="90" cy="86" rx="31" ry="35" fill="${rec.skin}"/>`,
      '<ellipse cx="77" cy="91" rx="6.5" ry="5" fill="#fff"/>',
      '<ellipse cx="103" cy="91" rx="6.5" ry="5" fill="#fff"/>',
      `<circle cx="77" cy="91" r="4" fill="${rec.eye}"/><circle cx="103" cy="91" r="4" fill="${rec.eye}"/>`,
      '<circle cx="78.5" cy="89.5" r="1.4" fill="#fff"/><circle cx="104.5" cy="89.5" r="1.4" fill="#fff"/>',
      mouth,
      rec.extra,
      `<rect x="3" y="3" width="174" height="194" rx="10" fill="none" stroke="${rec.rim}" stroke-opacity="0.7" stroke-width="2.5"/>`,
      `<rect x="14" y="168" width="152" height="22" rx="6" fill="rgba(7,10,16,0.78)" stroke="${rec.rim}" stroke-opacity="0.4"/>`,
      `<text x="90" y="183" text-anchor="middle" fill="#f7f4eb" font-size="11" `
        + `font-family="Microsoft YaHei,sans-serif">${name} · ${mood}</text>`,
      '</svg>',
    ].join('');
    return svgUri(svg);
  }
  const caption = `${name} · ${mood}`;
  const fontSize = caption.length > 12 ? 9.5 : (caption.length > 8 ? 11 : 12.5);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 200">',
    `<rect width="180" height="200" rx="12" fill="${bg}"/>`,
    `<rect x="4" y="4" width="172" height="192" rx="10" fill="none" stroke="${fg}" stroke-width="3" opacity="0.8"/>`,
    `<circle cx="90" cy="76" r="30" fill="${fg}" opacity="0.88"/>`,
    `<path d="M36 164 Q90 108 144 164 L144 196 L36 196 Z" fill="${fg}" opacity="0.72"/>`,
    `<text x="90" y="85" text-anchor="middle" fill="${bg}" font-size="24" font-weight="bold" `
      + `font-family="Microsoft YaHei,sans-serif">${glyph}</text>`,
    `<rect x="14" y="166" width="152" height="24" rx="6" fill="rgba(7,10,16,0.78)"/>`,
    `<text x="90" y="182" text-anchor="middle" fill="#f4f5f7" font-size="${fontSize}" `
      + `font-family="Microsoft YaHei,sans-serif">${caption}</text>`,
    '</svg>',
  ].join('');
  return svgUri(svg);
}
