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

// Built-in pure-SVG data-URI scenery & character portrait fallbacks (zero external CDN, works 100% offline!).
const LOCATION_PALETTES = {
  windblume_plaza: ['#1d3557', '#457b9d', '#d4b272', '风花广场 · 暮色喷泉'],
  floral_whisper: ['#2b213a', '#6d4c7d', '#f2b5d4', '花语花店 · 暖灯橱窗'],
  angels_share: ['#2d1b18', '#5c3324', '#e09f3e', '天使的馈赠 · 橡木酒馆'],
  favonius_plaza: ['#1b263b', '#415a77', '#a8dadc', '西风大教堂 · 钟声台阶'],
  cider_lake_dock: ['#0d1b2a', '#1b4965', '#62b6cb', '果酒湖栈桥 · 灯影水面'],
  snow_cabin: ['#101e2e', '#2f4858', '#f2d398', '北境雪屋 · 壁炉与风雪'],
  syndicate_hall: ['#1c1926', '#3d2c4a', '#e8a87c', '辛迪加议事厅 · 圆桌火把'],
  new_lmanberg_ruins: ['#1c1b1f', '#3d3942', '#e87a7a', '旧城废墟 · 霜雾与誓言'],
  community_house: ['#182628', '#3b5249', '#c2d8b9', '公共屋十字路口 · 暗流'],
  watchtower_ridge: ['#0f2027', '#2c5364', '#dce9f2', '雪岭瞭望台 · 远烟与孤星'],
};

const svgUri = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const SCENE_ELEMENTS = {
  snow_cabin: '<path d="M210 340 L210 265 L285 215 L360 265 L360 340 Z" fill="#16202e" stroke="#f2d398" stroke-opacity="0.35"/>'
    + '<rect x="242" y="280" width="32" height="28" rx="3" fill="#ffbe6b" opacity="0.72"/>'
    + '<rect x="296" y="280" width="32" height="28" rx="3" fill="#ffbe6b" opacity="0.58"/>'
    + '<circle cx="140" cy="95" r="2.2" fill="#fff" opacity="0.55"/><circle cx="310" cy="140" r="1.8" fill="#fff" opacity="0.45"/>'
    + '<circle cx="510" cy="82" r="2.4" fill="#fff" opacity="0.5"/><circle cx="670" cy="170" r="1.7" fill="#fff" opacity="0.45"/>'
    + '<circle cx="845" cy="118" r="2.2" fill="#fff" opacity="0.55"/>',
  syndicate_hall: '<ellipse cx="480" cy="365" rx="220" ry="38" fill="#2c2238" stroke="#e8a87c" stroke-opacity="0.4"/>'
    + '<rect x="200" y="120" width="18" height="210" fill="#181222"/><rect x="742" y="120" width="18" height="210" fill="#181222"/>'
    + '<circle cx="209" cy="118" r="12" fill="#ffae63" opacity="0.7"/>'
    + '<circle cx="751" cy="118" r="12" fill="#ffae63" opacity="0.7"/>',
  angels_share: '<path d="M120 345 L120 220 L380 220 L380 345" fill="#2b1915" stroke="#e09f3e" stroke-opacity="0.32"/>'
    + '<rect x="160" y="248" width="44" height="58" rx="22" fill="#f2b866" opacity="0.32"/>'
    + '<rect x="290" y="248" width="44" height="58" rx="22" fill="#f2b866" opacity="0.28"/>',
  windblume_plaza: '<path d="M430 335 Q480 250 530 335" fill="none" stroke="#d4b272" stroke-opacity="0.45" stroke-width="3"/>'
    + '<circle cx="480" cy="275" r="5" fill="#fff" opacity="0.5"/><circle cx="410" cy="180" r="3" fill="#f2d675" opacity="0.55"/>',
  floral_whisper: '<circle cx="220" cy="300" r="14" fill="#f2b5d4" opacity="0.4"/>'
    + '<circle cx="265" cy="312" r="11" fill="#ffd6e7" opacity="0.35"/>'
    + '<circle cx="315" cy="296" r="16" fill="#d8a7c7" opacity="0.35"/>',
  cider_lake_dock: '<rect x="160" y="346" width="640" height="3" fill="#62b6cb" opacity="0.35"/>'
    + '<rect x="280" y="365" width="380" height="2" fill="#a8dadc" opacity="0.28"/>',
};

export function buildSceneBackdropSvg(sceneId = 'windblume_plaza', slot = 'dusk') {
  const [c1, c2, acc, label] = LOCATION_PALETTES[sceneId] || LOCATION_PALETTES.windblume_plaza;
  const moonY = slot === 'night' ? 76 : (slot === 'morning' ? 110 : 128);
  const deco = SCENE_ELEMENTS[sceneId] || '';
  const pillW = Math.min(340, label.length * 16 + 38);
  const pillX = Math.round(520 - pillW / 2);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 460">',
    `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>`,
    '<rect width="960" height="460" fill="url(#sky)"/>',
    `<circle cx="760" cy="${moonY}" r="52" fill="${acc}" opacity="0.18"/>`,
    `<circle cx="760" cy="${moonY}" r="22" fill="${acc}" opacity="0.62"/>`,
    '<path d="M0 320 Q220 260 440 310 T960 285 L960 460 L0 460 Z" fill="#0d131d" opacity="0.68"/>',
    deco,
    '<path d="M0 365 Q300 325 600 370 T960 350 L960 460 L0 460 Z" fill="#070a10" opacity="0.88"/>',
    `<rect x="${pillX}" y="14" width="${pillW}" height="32" rx="16" fill="rgba(7,10,16,0.68)" `
      + `stroke="${acc}" stroke-opacity="0.35"/>`,
    `<text x="520" y="35" text-anchor="middle" fill="${acc}" font-size="14" opacity="0.96" `
      + `font-family="Microsoft YaHei,sans-serif">${label}</text>`,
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

export function buildPortraitSvg(name = '温迪', mood = '平静') {
  const [fg, bg, glyph] = ACTOR_COLORS[name] || ['#d4b272', '#1d2433', String(name).slice(0, 1) || '角'];
  const caption = `${name} · ${mood}`;
  const fontSize = caption.length > 12 ? 9.5 : (caption.length > 8 ? 11 : 12.5);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">',
    `<rect width="180" height="180" rx="90" fill="${bg}"/>`,
    `<circle cx="90" cy="90" r="82" fill="none" stroke="${fg}" stroke-width="4" opacity="0.8"/>`,
    `<circle cx="90" cy="66" r="27" fill="${fg}" opacity="0.88"/>`,
    `<path d="M40 144 Q90 100 140 144" fill="${fg}" opacity="0.72"/>`,
    `<text x="90" y="75" text-anchor="middle" fill="${bg}" font-size="24" font-weight="bold" `
      + `font-family="Microsoft YaHei,sans-serif">${glyph}</text>`,
    `<rect x="18" y="138" width="144" height="24" rx="12" fill="rgba(7,10,16,0.72)"/>`,
    `<text x="90" y="154" text-anchor="middle" fill="#f4f5f7" font-size="${fontSize}" `
      + `font-family="Microsoft YaHei,sans-serif">${caption}</text>`,
    '</svg>',
  ].join('');
  return svgUri(svg);
}
