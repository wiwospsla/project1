// Builtin p1.style_pack.v1 presets wrapping legacy narrative styles (subtle/direct/echo),
// author_preference DEFAULT_DIMENSIONS, and baseline persona/visual/editorial packs.
// Pure core module: zero IO, zero clock, zero randomness. Max 140 cols.
import { BLIND_PAIR_STYLE_LABELS, DEFAULT_DIMENSIONS } from './author_preference.mjs';

export const STYLE_PACK_SCHEMA = 'p1.style_pack.v1';
export const STYLE_PACK_VERSION = 1;
export const LEGACY_STORY_STYLE_KV_PREFIX = 'story_style:';
export const LEGACY_STYLES = Object.freeze(['subtle', 'direct', 'echo']);
export const BUILTIN_STYLE_DOMAINS = Object.freeze(['narrative', 'persona', 'visual', 'editorial']);
export const ALLOWED_STYLE_PARAM_TYPES = Object.freeze(['number', 'select', 'boolean', 'enum']);

function freezeDeep(value) {
  if (!value || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    freezeDeep(value[key]);
  }
  return value;
}

function buildDimensionParams() {
  return DEFAULT_DIMENSIONS.map((dim) => {
    const paramType = dim.kind === 'enum' ? 'enum' : 'select';
    const options = Array.isArray(dim.options) ? [...dim.options] : [];
    const defaultValue = options[0] ?? '';
    return {
      id: dim.id,
      label: dim.label,
      type: paramType,
      options,
      default: defaultValue,
      description: dim.description || '',
    };
  });
}

const RAW_BUILTIN_PACKS = [
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.narrative.subtle',
    packVersion: '1.0.0',
    domain: 'narrative',
    label: BLIND_PAIR_STYLE_LABELS.subtle || '含蓄动作',
    legacyStyle: 'subtle',
    builtin: true,
    description: '以停顿、视线和可见动作承接已知事实，克制直白情绪说明。',
    params: [
      { id: 'restraint', label: '克制强度', type: 'number', min: 0, max: 100, step: 5, default: 75 },
      { id: 'action_ratio', label: '动作占比', type: 'number', min: 0, max: 100, step: 5, default: 70 },
      { id: 'keep_silence', label: '保留留白', type: 'boolean', default: true },
      { id: 'detail_focus', label: '细节侧重', type: 'select', options: ['环境意象', '人物动作', '关系张力', '旧物线索'], default: '人物动作' },
    ],
    hooks: ['rankStoryCandidates', 'prompt', 'draft_template'],
    requires: [],
    effects: {
      candidateWeight: { subtle: 1.35, direct: 0.9, echo: 1.0 },
      directiveKey: 'narrative.subtle_action',
      templateMode: 'subtle',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.narrative.direct',
    packVersion: '1.0.0',
    domain: 'narrative',
    label: BLIND_PAIR_STYLE_LABELS.direct || '明确对话',
    legacyStyle: 'direct',
    builtin: true,
    description: '以清晰直接的对话与明确立场推动场景，减少含混暗示。',
    params: [
      { id: 'clarity', label: '表达直白度', type: 'number', min: 0, max: 100, step: 5, default: 80 },
      { id: 'dialogue_density', label: '对白比例', type: 'select', options: ['留白较多', '均衡', '对白密集'], default: '对白密集' },
      { id: 'explicit_intent', label: '显式表意', type: 'boolean', default: true },
      { id: 'pacing', label: '节奏密度', type: 'select', options: ['慢节奏', '均衡', '紧凑'], default: '紧凑' },
    ],
    hooks: ['rankStoryCandidates', 'prompt', 'draft_template'],
    requires: [],
    effects: {
      candidateWeight: { subtle: 0.9, direct: 1.35, echo: 0.95 },
      directiveKey: 'narrative.direct_dialogue',
      templateMode: 'direct',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.narrative.echo',
    packVersion: '1.0.0',
    domain: 'narrative',
    label: BLIND_PAIR_STYLE_LABELS.echo || '旧细节回响',
    legacyStyle: 'echo',
    builtin: true,
    description: '回响已公开的旧线索与物象，不凭空制造新秘密或越界信息。',
    params: [
      { id: 'echo_strength', label: '回响权重', type: 'number', min: 0, max: 100, step: 5, default: 75 },
      { id: 'callback_window', label: '回溯跨度', type: 'enum', options: ['recent', 'chapter', 'arc'], default: 'chapter' },
      { id: 'motif_strict', label: '仅引用已公开线索', type: 'boolean', default: true },
      { id: 'detail_focus', label: '细节侧重', type: 'select', options: ['环境意象', '人物动作', '关系张力', '旧物线索'], default: '旧物线索' },
    ],
    hooks: ['rankStoryCandidates', 'prompt', 'draft_template'],
    requires: [],
    effects: {
      candidateWeight: { subtle: 1.0, direct: 0.9, echo: 1.4 },
      directiveKey: 'narrative.clue_echo',
      templateMode: 'echo',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.narrative.dimensions',
    packVersion: '1.0.0',
    domain: 'narrative',
    label: '作者偏好四维基线',
    legacyStyle: null,
    builtin: true,
    description: '将 author_preference 的 4 个默认维度（叙事呈现、节奏密度、对白比例、细节侧重）收敛为受控参数包。',
    params: buildDimensionParams(),
    hooks: ['rankStoryCandidates', 'prompt'],
    requires: [],
    effects: {
      dimensionSource: 'author_preference.DEFAULT_DIMENSIONS',
      directiveKey: 'narrative.preference_dimensions',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.persona.voice',
    packVersion: '1.0.0',
    domain: 'persona',
    label: '角色口吻基线',
    legacyStyle: null,
    builtin: true,
    description: '控制角色说话节奏、防备姿态与称谓习惯，不依赖自由文本形容词。',
    params: [
      { id: 'formality', label: '措辞正式度', type: 'number', min: 0, max: 100, step: 5, default: 50 },
      { id: 'defense_mode', label: '防御方式', type: 'enum', options: ['open', 'guarded', 'deflect', 'dry_humor'], default: 'guarded' },
      { id: 'keep_honorifics', label: '保持称谓习惯', type: 'boolean', default: true },
      { id: 'reply_length', label: '句长倾向', type: 'select', options: ['短句', '均衡', '偏长'], default: '均衡' },
    ],
    hooks: ['persona_system_prompt', 'dialogue_template'],
    requires: [],
    effects: {
      directiveKey: 'persona.voice_baseline',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.visual.direction',
    packVersion: '1.0.0',
    domain: 'visual',
    label: '镜头与节奏基线',
    legacyStyle: null,
    builtin: true,
    description: '控制分镜切换速度、字幕模式与镜头运动倾向，供 direction 与 film_export 消费。',
    params: [
      { id: 'shot_tempo', label: '镜头节奏', type: 'select', options: ['舒缓', '均衡', '明快'], default: '均衡' },
      { id: 'motion_level', label: '运镜幅度', type: 'number', min: 0, max: 100, step: 10, default: 40 },
      { id: 'subtitle_mode', label: '字幕模式', type: 'enum', options: ['bottom', 'cinematic', 'minimal', 'off'], default: 'bottom' },
      { id: 'soft_transition', label: '柔和转场', type: 'boolean', default: true },
    ],
    hooks: ['direction_timeline', 'film_export'],
    requires: [],
    effects: {
      directiveKey: 'visual.direction_baseline',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.editorial.layout',
    packVersion: '1.0.0',
    domain: 'editorial',
    label: '分镜版式基线',
    legacyStyle: null,
    builtin: true,
    description: '控制导出分镜页的版式密度、字号层级与页眉注释开关。',
    params: [
      { id: 'layout_preset', label: '版式模板', type: 'enum', options: ['compact', 'standard', 'airy'], default: 'standard' },
      { id: 'font_scale', label: '字号缩放', type: 'number', min: 80, max: 140, step: 5, default: 100 },
      { id: 'show_annotations', label: '显示备注栏', type: 'boolean', default: true },
      { id: 'density_mode', label: '留白密度', type: 'select', options: ['紧凑', '适中', '宽松'], default: '适中' },
    ],
    hooks: ['editorial_export'],
    requires: [],
    effects: {
      directiveKey: 'editorial.layout_baseline',
    },
  },
  {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_PACK_VERSION,
    id: 'builtin.visual.terra_atlas',
    packVersion: '1.0.0',
    domain: 'visual',
    label: 'Terra 星图',
    legacyStyle: null,
    builtin: true,
    description: '深底星图与金/青色细线强调，搭配舒缓长镜头与克制转场，一键切换为 Terra 观测外观。',
    params: [
      {
        id: 'palette',
        label: '配色方案',
        type: 'enum',
        options: ['high_contrast', 'cool_mist', 'warm_dusk', 'ink_paper', 'neutral'],
        default: 'high_contrast',
      },
      {
        id: 'cameraBias',
        label: '景别倾向',
        type: 'enum',
        options: ['wide', 'balanced', 'medium', 'close', 'portrait', 'panel'],
        default: 'wide',
      },
      { id: 'shot_tempo', label: '镜头节奏', type: 'select', options: ['舒缓', '均衡', '明快'], default: '舒缓' },
      { id: 'motion_level', label: '运镜幅度', type: 'number', min: 0, max: 100, step: 10, default: 30 },
      { id: 'soft_transition', label: '柔和转场', type: 'boolean', default: true },
      { id: 'subtitle_mode', label: '字幕模式', type: 'enum', options: ['cinematic', 'minimal', 'bottom', 'off'], default: 'cinematic' },
    ],
    hooks: ['direction_timeline', 'film_export', 'style_tokens'],
    requires: [],
    effects: {
      directiveKey: 'visual.terra_atlas',
      presetTheme: 'terra_atlas',
    },
  },
];

const BUILTIN_PACKS = freezeDeep(RAW_BUILTIN_PACKS);

const LEGACY_STYLE_INDEX = Object.freeze({
  subtle: BUILTIN_PACKS.find((p) => p.legacyStyle === 'subtle') || null,
  direct: BUILTIN_PACKS.find((p) => p.legacyStyle === 'direct') || null,
  echo: BUILTIN_PACKS.find((p) => p.legacyStyle === 'echo') || null,
});

export function listBuiltinStylePacks() {
  return BUILTIN_PACKS.slice();
}

export function findBuiltinStylePack(id, packVersion) {
  const safeId = typeof id === 'string' ? id.trim() : '';
  if (!safeId) return null;
  const hasVersion = typeof packVersion === 'string' && packVersion.trim().length > 0;
  const safeVersion = hasVersion ? packVersion.trim() : '';
  for (const pack of BUILTIN_PACKS) {
    if (pack.id !== safeId) continue;
    if (!hasVersion || pack.packVersion === safeVersion) return pack;
  }
  return null;
}

export function legacyStyleToPack(legacyStyle) {
  if (typeof legacyStyle !== 'string') return null;
  const key = legacyStyle.trim().toLowerCase();
  if (!key || key === 'auto') return null;
  return LEGACY_STYLE_INDEX[key] || null;
}

export function legacyStoryStyleKvKey(scopeId = 'windblume') {
  const scope = typeof scopeId === 'string' && scopeId.trim() ? scopeId.trim() : 'windblume';
  return `${LEGACY_STORY_STYLE_KV_PREFIX}${scope}`;
}

export function readLegacyStoryStylePreset(saved, scopeId = 'windblume') {
  const scope = typeof scopeId === 'string' && scopeId.trim() ? scopeId.trim() : 'windblume';
  const raw = saved && typeof saved === 'object' ? saved : {};
  const history = Array.isArray(raw.history) ? raw.history.slice() : [];
  const counts = { subtle: 0, direct: 0, echo: 0 };
  for (const item of history) {
    if (item && LEGACY_STYLES.includes(item.style)) counts[item.style] += 1;
  }
  const latest = history.length ? history[history.length - 1]?.style : undefined;
  const enabled = raw.enabled === true;
  const preferred = enabled && LEGACY_STYLES.includes(latest) ? latest : 'auto';
  const rev = Number.isFinite(Number(raw.rev)) ? Number(raw.rev) : 0;
  const pack = legacyStyleToPack(preferred);
  return {
    kvKey: legacyStoryStyleKvKey(scope),
    layer: 'legacy_preset',
    scopeId: scope,
    enabled,
    preferred,
    rev,
    counts,
    history,
    isLegacyFallback: true,
    pack,
  };
}
