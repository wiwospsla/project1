// Pure deterministic W3C DTCG Design Token compiler for P1 StylePacks.
// Compiles StylePack selections or STYLE_EFFECT objects into DTCG token trees
// ({ $type, $value }) and sanitized CSS custom properties (--p1-*).
// Zero I/O, zero wall-clock, zero randomness, max 140 cols.
import {
  STYLE_EFFECT_SCHEMA,
  compileStyleEffect,
  createDefaultStyleEffect,
} from './style_compiler.mjs';
import { canonicalJson, sha256Hex } from './style_pack_schema.mjs';

export const STYLE_TOKENS_SCHEMA = 'p1.style_tokens.dtcg.v1';
export const STYLE_TOKENS_DEFAULT_SELECTOR = ':root';
export const STYLE_CSS_PREFIX = '--p1-';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_CSS_VALUE_RE = /[^a-zA-Z0-9#(),.%_\-\s/]/g;
const SAFE_SELECTOR_RE = /[^a-zA-Z0-9_.#:\-[\]=*\s,>+~]/g;
const SAFE_KEY_RE = /[^a-zA-Z0-9_-]/g;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Controlled palette hex tables keyed by STYLE_PALETTES values.
 * Every color token value is a strict 6-digit hex string.
 */
const PALETTE_HEX_TABLE = Object.freeze({
  neutral: Object.freeze({
    bg: '#14171c',
    surface: '#1d222a',
    surfaceRaised: '#262d38',
    border: '#343d4b',
    ink: '#e8edf2',
    inkMuted: '#9aa5b4',
    accent: '#6c9bd2',
    accentAlt: '#8ab4a6',
    line: '#455164',
  }),
  warm_dusk: Object.freeze({
    bg: '#1a1514',
    surface: '#261e1c',
    surfaceRaised: '#332724',
    border: '#4d3a33',
    ink: '#f5ebe4',
    inkMuted: '#baa59a',
    accent: '#d99a5b',
    accentAlt: '#c96f5d',
    line: '#5c463d',
  }),
  cool_mist: Object.freeze({
    bg: '#101820',
    surface: '#182430',
    surfaceRaised: '#203142',
    border: '#324a61',
    ink: '#e6f0f7',
    inkMuted: '#96aec2',
    accent: '#5fb0d8',
    accentAlt: '#7ac7b8',
    line: '#3d5a73',
  }),
  ink_paper: Object.freeze({
    bg: '#f4efe6',
    surface: '#ebe4d6',
    surfaceRaised: '#fdfaf3',
    border: '#cfc5b4',
    ink: '#1f1c18',
    inkMuted: '#635b4e',
    accent: '#2c4c63',
    accentAlt: '#8c3b32',
    line: '#b8ad9b',
  }),
  high_contrast: Object.freeze({
    bg: '#0b0e14',
    surface: '#121824',
    surfaceRaised: '#192233',
    border: '#2c3d59',
    ink: '#f0f4f8',
    inkMuted: '#93a7c4',
    accent: '#d6a84f',
    accentAlt: '#4ecdc4',
    line: '#3b5275',
  }),
});

const TERRA_ATLAS_HEX = Object.freeze({
  bg: '#090d14',
  surface: '#0f1622',
  surfaceRaised: '#162030',
  border: '#283a54',
  ink: '#eef3f8',
  inkMuted: '#8ca3bd',
  accent: '#d8ab4e',
  accentAlt: '#45c7be',
  line: '#2f4969',
});

const EDITORIAL_SPACE_TABLE = Object.freeze({
  compact: Object.freeze({ unit: 4, panelPad: 10, gap: 6, radius: 4, hairline: 1 }),
  standard: Object.freeze({ unit: 6, panelPad: 16, gap: 10, radius: 6, hairline: 1 }),
  spacious: Object.freeze({ unit: 8, panelPad: 24, gap: 16, radius: 8, hairline: 1 }),
  split: Object.freeze({ unit: 6, panelPad: 14, gap: 12, radius: 6, hairline: 1 }),
});

const MOTION_DURATION_MS = Object.freeze({
  none: 0,
  drift: 680,
  zoom_out: 920,
  ken_burns: 1200,
});

const CAMERA_ZOOM_TABLE = Object.freeze({
  wide: 1.0,
  balanced: 1.06,
  medium: 1.12,
  close: 1.24,
  portrait: 1.2,
  panel: 1.04,
});

function sanitizeTokenSegment(raw) {
  return String(raw || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(SAFE_KEY_RE, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

function sanitizeHexColor(raw, fallback = '#14171c') {
  const str = String(raw || '').trim();
  return HEX_COLOR_RE.test(str) ? str.toLowerCase() : fallback;
}

function sanitizeCssSelector(selector) {
  const raw = typeof selector === 'string' ? selector.trim() : '';
  const cleaned = raw.replace(SAFE_SELECTOR_RE, '').trim();
  return cleaned || STYLE_TOKENS_DEFAULT_SELECTOR;
}

function sanitizeCssValue(raw) {
  const str = String(raw ?? '')
    .replace(/[\r\n;{}<>\\]/g, ' ')
    .replace(/url\s*\(/gi, ' ')
    .replace(/expression\s*\(/gi, ' ')
    .replace(SAFE_CSS_VALUE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return str;
}

function hasTerraAtlasPack(effect) {
  const applied = Array.isArray(effect?.appliedPacks) ? effect.appliedPacks : [];
  return applied.some((p) => p && p.packId === 'builtin.visual.terra_atlas');
}

function normalizeEffect(effect) {
  const base = createDefaultStyleEffect();
  if (!isPlainObject(effect)) {
    return { ...base, appliedPacks: [] };
  }
  const render = isPlainObject(effect.render) ? { ...base.render, ...effect.render } : base.render;
  const decision = isPlainObject(effect.decision) ? { ...base.decision, ...effect.decision } : base.decision;
  const appliedPacks = Array.isArray(effect.appliedPacks) ? effect.appliedPacks : [];
  const prompt = Array.isArray(effect.prompt) ? effect.prompt : [];
  return { decision, prompt, render, appliedPacks };
}

function buildTokensFromEffect(effect) {
  const norm = normalizeEffect(effect);
  const render = norm.render;
  const decision = norm.decision;
  const isTerra = hasTerraAtlasPack(norm);

  const paletteKey = Object.hasOwn(PALETTE_HEX_TABLE, render.palette)
    ? render.palette
    : 'neutral';
  const palette = isTerra && paletteKey === 'high_contrast'
    ? TERRA_ATLAS_HEX
    : PALETTE_HEX_TABLE[paletteKey];

  const layoutKey = Object.hasOwn(EDITORIAL_SPACE_TABLE, render.editorialLayout)
    ? render.editorialLayout
    : 'standard';
  const space = EDITORIAL_SPACE_TABLE[layoutKey];

  const shotRate = isFiniteNum(render.shotRate) ? clamp(render.shotRate, 1, 20) : 5;
  const durationBase = Object.hasOwn(MOTION_DURATION_MS, render.motion)
    ? MOTION_DURATION_MS[render.motion]
    : 0;
  const paceFactor = round2(clamp(5 / shotRate, 0.4, 2.0));
  const transitionMs = render.transition === 'cut' ? 0 : Math.round(240 * paceFactor);
  const motionMs = Math.round(durationBase * paceFactor);

  const cameraBiasKey = Object.hasOwn(CAMERA_ZOOM_TABLE, render.cameraBias)
    ? render.cameraBias
    : 'balanced';
  const cameraZoom = CAMERA_ZOOM_TABLE[cameraBiasKey];

  const fontScaleBoost = isFiniteNum(decision.tagBoosts?.['editorial:font_scale'])
    ? decision.tagBoosts['editorial:font_scale']
    : 0;
  const fontScaleRatio = round2(clamp(1 + (fontScaleBoost * 2) / 100, 0.8, 1.4));
  const showAnnotations = decision.tagBoosts?.['editorial:annotations'] === 0 ? 0 : 1;

  return {
    color: {
      bg: { $type: 'color', $value: sanitizeHexColor(palette.bg) },
      surface: { $type: 'color', $value: sanitizeHexColor(palette.surface) },
      surfaceRaised: { $type: 'color', $value: sanitizeHexColor(palette.surfaceRaised) },
      border: { $type: 'color', $value: sanitizeHexColor(palette.border) },
      ink: { $type: 'color', $value: sanitizeHexColor(palette.ink) },
      inkMuted: { $type: 'color', $value: sanitizeHexColor(palette.inkMuted) },
      accent: { $type: 'color', $value: sanitizeHexColor(palette.accent) },
      accentAlt: { $type: 'color', $value: sanitizeHexColor(palette.accentAlt) },
      line: { $type: 'color', $value: sanitizeHexColor(palette.line) },
    },
    typography: {
      scale: { $type: 'number', $value: fontScaleRatio },
      baseSize: { $type: 'dimension', $value: `${round2(14 * fontScaleRatio)}px` },
      lineHeight: { $type: 'number', $value: layoutKey === 'compact' ? 1.4 : (layoutKey === 'spacious' ? 1.7 : 1.55) },
      tracking: { $type: 'dimension', $value: isTerra ? '0.04em' : '0.01em' },
    },
    space: {
      unit: { $type: 'dimension', $value: `${space.unit}px` },
      panelPad: { $type: 'dimension', $value: `${space.panelPad}px` },
      gap: { $type: 'dimension', $value: `${space.gap}px` },
      radius: { $type: 'dimension', $value: `${space.radius}px` },
      hairline: { $type: 'dimension', $value: `${space.hairline}px` },
    },
    motion: {
      transitionMs: { $type: 'duration', $value: `${transitionMs}ms` },
      durationMs: { $type: 'duration', $value: `${motionMs}ms` },
      shotRate: { $type: 'number', $value: round2(shotRate) },
      cameraZoom: { $type: 'number', $value: cameraZoom },
      pacingDensity: { $type: 'number', $value: round2(clamp(decision.pacingDensity ?? 0.5, 0, 1)) },
    },
    editorial: {
      layoutCode: {
        $type: 'number',
        $value: layoutKey === 'compact' ? 1 : (layoutKey === 'standard' ? 2 : (layoutKey === 'spacious' ? 3 : 4)),
      },
      showAnnotations: { $type: 'number', $value: showAnnotations },
      dialogueRatio: { $type: 'number', $value: round2(clamp(decision.dialogueRatio ?? 0.5, 0, 1)) },
      restraintBias: { $type: 'number', $value: round2(clamp(decision.restraintBias ?? 0.5, 0, 1)) },
    },
  };
}

function isTokenLeaf(node) {
  return isPlainObject(node) && Object.hasOwn(node, '$value') && Object.hasOwn(node, '$type');
}

function flattenTokens(node, prefix, out) {
  if (!isPlainObject(node)) return;
  const keys = Object.keys(node).sort();
  for (const key of keys) {
    const seg = sanitizeTokenSegment(key);
    if (!seg) continue;
    const val = node[key];
    const nextPath = prefix ? `${prefix}-${seg}` : seg;
    if (isTokenLeaf(val)) {
      const cleaned = val.$type === 'color'
        ? sanitizeHexColor(val.$value)
        : sanitizeCssValue(val.$value);
      if (cleaned !== '') {
        out.push([`${STYLE_CSS_PREFIX}${nextPath}`, cleaned]);
      }
    } else if (isPlainObject(val)) {
      flattenTokens(val, nextPath, out);
    }
  }
}

/**
 * Compile a StylePack selection against packs into a W3C DTCG token document.
 * Token groups:
 * - color: bg, surface, surfaceRaised, border, ink, inkMuted, accent, accentAlt, line (all 6-digit hex)
 * - typography: scale, baseSize, lineHeight, tracking
 * - space: unit, panelPad, gap, radius, hairline
 * - motion: transitionMs, durationMs, shotRate, cameraZoom, pacingDensity
 * - editorial: layoutCode, showAnnotations, dialogueRatio, restraintBias
 * Any invalid or missing input falls back to the default style effect without throwing.
 */
export function compileStyleTokens(selection, packs = [], context = {}) {
  let effect = null;
  if (isPlainObject(selection)) {
    const compiled = compileStyleEffect(selection, packs, context);
    if (compiled && compiled.ok) effect = compiled;
  }
  return buildTokensFromEffect(effect || createDefaultStyleEffect());
}

/**
 * Convert a W3C DTCG token document into a CSS custom-property block string.
 * Sanitizes selectors, variable names, and values to prevent injection.
 */
export function tokensToCssVars(tokens, options = {}) {
  const selector = sanitizeCssSelector(options?.selector || STYLE_TOKENS_DEFAULT_SELECTOR);
  const pairs = [];
  if (isPlainObject(tokens)) {
    flattenTokens(tokens, '', pairs);
  }
  if (pairs.length === 0) {
    return `${selector} {}`;
  }
  const lines = pairs.map(([name, value]) => `  ${name}: ${value};`);
  return `${selector} {\n${lines.join('\n')}\n}`;
}

function looksLikeEffect(source) {
  if (!isPlainObject(source)) return false;
  if (source.schema === STYLE_EFFECT_SCHEMA) return true;
  return isPlainObject(source.render) && isPlainObject(source.decision);
}

function extractSelection(source) {
  if (!isPlainObject(source)) return null;
  if (Array.isArray(source.packs)) return source;
  if (isPlainObject(source.selection) && Array.isArray(source.selection.packs)) {
    return source.selection;
  }
  return null;
}

/**
 * Resolve tokens, CSS custom properties, and deterministic hash from either:
 * - a persisted style selection (from style_selection_v1) or { selection } wrapper,
 * - a resolveStyleSelection() result object ({ ok, packs, ... }),
 * - an already-compiled STYLE_EFFECT object, or
 * - missing/invalid input (falls back safely to default effect).
 */
export function resolveStyleTokens(source, opts = {}) {
  const packs = Array.isArray(opts?.packs) ? opts.packs : [];
  const context = isPlainObject(opts?.context) ? opts.context : {};
  const selector = opts?.selector || STYLE_TOKENS_DEFAULT_SELECTOR;

  let kind = 'default';
  let tokens;
  const selection = extractSelection(source);

  if (looksLikeEffect(source)) {
    kind = 'effect';
    tokens = buildTokensFromEffect(source);
  } else if (selection) {
    const compiled = compileStyleEffect(selection, packs, context);
    if (compiled && compiled.ok) {
      kind = 'selection';
      tokens = buildTokensFromEffect(compiled);
    } else {
      kind = 'default';
      tokens = buildTokensFromEffect(createDefaultStyleEffect());
    }
  } else {
    kind = 'default';
    tokens = buildTokensFromEffect(createDefaultStyleEffect());
  }

  const css = tokensToCssVars(tokens, { selector });
  const hash = sha256Hex(canonicalJson({
    schema: STYLE_TOKENS_SCHEMA,
    tokens,
  }));

  return {
    ok: true,
    source: kind,
    tokens,
    css,
    hash,
  };
}
