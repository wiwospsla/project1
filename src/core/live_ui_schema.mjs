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
