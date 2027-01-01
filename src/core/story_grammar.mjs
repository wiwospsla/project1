// Pure story-grammar compiler and deterministic beat generator (zero IO, zero clock, zero PRNG globals).
// StoryGrammar constructor/Parser and optional rng function are passed via dependency injection.

export const GRAMMAR_ERROR_CODES = Object.freeze({
  MISSING_PARSER: 'GRAMMAR_PARSER_REQUIRED',
  INVALID_RULES: 'GRAMMAR_RULES_INVALID',
  PARAM_INERT: 'GRAMMAR_PARAM_INERT',
});

export const STORY_FACTOR_KINDS = Object.freeze([
  'structure',
  'role',
  'event',
  'conflict',
  'motif',
  'arc',
]);

const DEFAULT_ACTORS = ['Amber', 'Jean', 'Kaeya', 'Lisa', 'Diluc', 'Venti'];
const DEFAULT_PLACES = ['Mondstadt Plaza', 'Windrise', 'Starfell Lake', 'Favonius Library', 'Dawn Winery'];
const DEFAULT_TRANSITIONS = ['Then', 'Moments later', 'Without hesitation', 'At the same beat'];
const DEFAULT_STRUCTURE = ['%opening%', '%turn%', '%response%', '%resolve%'];

const PACING_LEVELS = {
  slow: 0.2,
  calm: 0.25,
  balanced: 0.5,
  steady: 0.55,
  fast: 0.8,
  rapid: 0.9,
  tense: 0.85,
};

const DIALOGUE_LEVELS = {
  none: 0.0,
  low: 0.2,
  medium: 0.5,
  balanced: 0.5,
  high: 0.85,
  dense: 0.9,
};

const DETAIL_MODES = ['action', 'sensory', 'emotion', 'balanced'];

const clamp01 = (v, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return Math.round(n * 1000) / 1000;
};

const resolveDensity = (raw, table, fallback) => {
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  }
  return clamp01(raw, fallback);
};

const resolveDetailFocus = (raw) => {
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (DETAIL_MODES.includes(key)) return key;
  }
  const n = Number(raw);
  if (Number.isFinite(n)) {
    if (n >= 0.7) return 'sensory';
    if (n <= 0.3) return 'action';
    return 'emotion';
  }
  return 'balanced';
};

const normalizeList = (raw, fallback) => {
  if (!Array.isArray(raw)) return [...fallback];
  const cleaned = raw.map((item) => String(item ?? '').trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : [...fallback];
};

const hashSeed = (seed) => {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.abs(Math.trunc(seed)) >>> 0) || 1;
  }
  const text = String(seed ?? 'story-grammar-default');
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h || 1;
};

export const createSeededRng = (seed = 1) => {
  let state = hashSeed(seed);
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

const stableSignature = (factors) => {
  const keys = Object.keys(factors).sort();
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, factors[k]])));
};

export const normalizeStoryFactors = (styleEffectOrFactors = {}) => {
  const src = styleEffectOrFactors && typeof styleEffectOrFactors === 'object' ? styleEffectOrFactors : {};
  const pacingRaw = src.pacingDensity ?? src.pacing_density ?? src.pacing;
  const dialogueRaw = src.dialogueDensity ?? src.dialogue_density ?? src.dialogue;
  const detailRaw = src.detailFocus ?? src.detail_focus ?? src.detail;
  const structRaw = src.structureSegments ?? src.structure_segments ?? src.structure ?? src.segments;
  return {
    pacingDensity: resolveDensity(pacingRaw, PACING_LEVELS, 0.5),
    dialogueDensity: resolveDensity(dialogueRaw, DIALOGUE_LEVELS, 0.5),
    detailFocus: resolveDetailFocus(detailRaw),
    structureSegments: normalizeList(structRaw, DEFAULT_STRUCTURE),
    actors: normalizeList(src.actors ?? src.heroes, DEFAULT_ACTORS),
    places: normalizeList(src.places, DEFAULT_PLACES),
    transitions: normalizeList(src.transitions, DEFAULT_TRANSITIONS),
  };
};

const buildPacingRules = (pacing) => {
  if (pacing >= 0.7) {
    return {
      pacing_cue: ['strikes swiftly', 'rushes past', 'cuts straight through', 'snaps into motion'],
      beat_tempo: ['rapid', 'urgent', 'breathless'],
      opening: ['[rapid] %actor% %pacing_cue% %place%'],
      resolve: ['%transition%, %actor% bolts forward'],
    };
  }
  if (pacing <= 0.3) {
    return {
      pacing_cue: ['lingers quietly at', 'pauses beside', 'walks slowly across', 'drifts through'],
      beat_tempo: ['unhurried', 'still', 'measured'],
      opening: ['[slow] %actor% %pacing_cue% %place%'],
      resolve: ['%transition%, %actor% lets the silence settle'],
    };
  }
  return {
    pacing_cue: ['steps into', 'arrives at', 'moves through', 'turns toward'],
    beat_tempo: ['steady', 'balanced', 'measured'],
    opening: ['[balanced] %actor% %pacing_cue% %place%'],
    resolve: ['%transition%, %actor% holds position'],
  };
};

const buildDialogueRules = (dialogue) => {
  if (dialogue >= 0.7) {
    return {
      dialogue_line: [
        '"Hold on, look at the gate!"',
        '"Did you hear that signal?"',
        '"Stay close and follow my lead."',
        '"Answer me before the bell fades."',
      ],
      turn: ['%actor% calls out: %dialogue_line%'],
    };
  }
  if (dialogue <= 0.3) {
    return {
      dialogue_line: ['in silence', 'with a brief nod', 'without a word'],
      turn: ['%actor% reacts %dialogue_line%'],
    };
  }
  return {
    dialogue_line: ['"Watch the wind."', '"We keep moving."', '"Check the ridge."'],
    turn: ['%actor% murmurs %dialogue_line%'],
  };
};

const buildDetailRules = (focus) => {
  if (focus === 'sensory') {
    return {
      detail_line: ['amber lantern light flickers', 'cool breeze carries pine scent', 'distant chimes ripple across stone'],
    };
  }
  if (focus === 'action') {
    return {
      detail_line: ['boots skid on cobbles', 'blade catches the edge of dusk', 'cloak snaps taut against the gale'],
    };
  }
  if (focus === 'emotion') {
    return {
      detail_line: ['resolve hardens behind calm eyes', 'doubt flashes and fades', 'a quiet relief loosens the grip'],
    };
  }
  return {
    detail_line: ['shadows stretch over the courtyard', 'footsteps echo softly ahead', 'the wind shifts along the ridge'],
  };
};

export function buildStoryGrammarRules(styleEffectOrFactors = {}) {
  const factors = normalizeStoryFactors(styleEffectOrFactors);
  const pacingRules = buildPacingRules(factors.pacingDensity);
  const dialogueRules = buildDialogueRules(factors.dialogueDensity);
  const detailRules = buildDetailRules(factors.detailFocus);

  const rules = {
    actor: factors.actors,
    place: factors.places,
    transition: factors.transitions,
    pacing_cue: pacingRules.pacing_cue,
    beat_tempo: pacingRules.beat_tempo,
    opening: pacingRules.opening,
    resolve: pacingRules.resolve,
    dialogue_line: dialogueRules.dialogue_line,
    turn: dialogueRules.turn,
    detail_line: detailRules.detail_line,
    response: ['while %detail_line%'],
    segment: factors.structureSegments,
    beat: ['%opening%; %turn%, %response%. %resolve%.'],
  };

  return {
    rules,
    template: '%beat%',
    factors,
    signature: stableSignature(factors),
  };
}

const resolveParser = (grammar) => {
  if (!grammar) return null;
  if (typeof grammar === 'function') {
    return new grammar();
  }
  if (typeof grammar.parse === 'function' && typeof grammar.addRule === 'function') {
    return grammar;
  }
  if (typeof grammar.Parser === 'function') {
    return new grammar.Parser();
  }
  if (grammar.StoryGrammar && typeof grammar.StoryGrammar.Parser === 'function') {
    return new grammar.StoryGrammar.Parser();
  }
  return null;
};

const applyRulesToParser = (parser, rules) => {
  if (typeof parser.clear === 'function') {
    parser.clear();
  }
  if (typeof parser.addRules === 'function') {
    parser.addRules(rules);
    return;
  }
  for (const [key, values] of Object.entries(rules)) {
    parser.addRule(key, values);
  }
};

export function detectInertGrammarChange(prev, next) {
  if (!prev || !next) return { inert: false };
  const prevSig = prev.signature ?? (prev.factors ? stableSignature(prev.factors) : '');
  const nextSig = next.signature ?? (next.factors ? stableSignature(next.factors) : '');
  if (!prevSig || !nextSig || prevSig === nextSig) return { inert: false };
  const prevBeats = JSON.stringify(prev.beats || []);
  const nextBeats = JSON.stringify(next.beats || []);
  if (prevBeats === nextBeats) {
    return {
      inert: true,
      code: GRAMMAR_ERROR_CODES.PARAM_INERT,
      message: 'Story grammar factors changed but generated beats remained identical.',
    };
  }
  return { inert: false };
}

export function generateStoryBeats(grammar, options = {}) {
  const parser = resolveParser(grammar);
  if (!parser) {
    return {
      ok: false,
      code: GRAMMAR_ERROR_CODES.MISSING_PARSER,
      message: 'StoryGrammar parser or constructor must be injected.',
    };
  }

  const compiled = options.rules
    ? {
        rules: options.rules,
        template: typeof options.template === 'string' && options.template ? options.template : '%beat%',
        factors: options.factors || null,
        signature: options.signature || (options.factors ? stableSignature(options.factors) : ''),
      }
    : buildStoryGrammarRules(options.factors || options.styleEffect || {});

  if (!compiled.rules || typeof compiled.rules !== 'object' || Object.keys(compiled.rules).length === 0) {
    return {
      ok: false,
      code: GRAMMAR_ERROR_CODES.INVALID_RULES,
      message: 'Compiled story grammar rules must be a non-empty object.',
    };
  }

  const intSeed = hashSeed(options.seed);
  const rawCount = Number(options.count);
  const count = Number.isInteger(rawCount) && rawCount > 0 ? Math.min(rawCount, 32) : 4;
  const activeRng = typeof options.rng === 'function' ? options.rng : createSeededRng(intSeed);
  const template = typeof options.template === 'string' && options.template ? options.template : compiled.template;

  applyRulesToParser(parser, compiled.rules);

  const beats = [];
  const hasRandomObj = parser.random && typeof parser.random === 'object' && typeof parser.random.random === 'function';
  const origRandom = hasRandomObj ? parser.random.random : null;
  const origSeed = typeof parser.getRandomSeed === 'function' ? parser.getRandomSeed() : null;

  try {
    if (hasRandomObj) {
      parser.random.random = () => activeRng();
    } else if (typeof parser.setRandomSeed === 'function') {
      parser.setRandomSeed(intSeed);
    }

    for (let i = 0; i < count; i += 1) {
      beats.push(String(parser.parse(template)));
    }
  } finally {
    if (hasRandomObj) {
      parser.random.random = origRandom;
    }
    if (typeof parser.setRandomSeed === 'function' && Number.isInteger(origSeed)) {
      parser.setRandomSeed(origSeed);
    } else if (typeof parser.clearRandomSeed === 'function' && origSeed === null) {
      parser.clearRandomSeed();
    }
  }

  const result = {
    ok: true,
    seed: intSeed,
    count,
    template,
    beats,
    factors: compiled.factors,
    signature: compiled.signature,
  };

  if (options.baseline) {
    const check = detectInertGrammarChange(options.baseline, result);
    if (check.inert) {
      return {
        ...result,
        ok: false,
        code: check.code,
        message: check.message,
      };
    }
  }

  return result;
}

const factorHashHex = (value) => hashSeed(value).toString(16).padStart(8, '0');

const makeFactorId = (kind, slot) => {
  const safeKind = STORY_FACTOR_KINDS.includes(kind) ? kind : 'event';
  const safeSlot = String(slot || 'core').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 32) || 'core';
  return `sf_${safeKind}_${safeSlot}`;
};

const tempoLabelForPacing = (pacing) => {
  if (pacing >= 0.7) return 'rapid';
  if (pacing <= 0.3) return 'slow';
  return 'balanced';
};

export function compileStoryFactors(styleEffectOrFactors = {}, grammar = null, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const compiled = buildStoryGrammarRules(styleEffectOrFactors);
  const f = compiled.factors;
  const intSeed = hashSeed(options.seed ?? 'story-factors-default');
  const rawCount = Number(options.count);
  const count = Number.isInteger(rawCount) && rawCount > 0 ? Math.min(rawCount, 32) : 3;
  const tempo = tempoLabelForPacing(f.pacingDensity);
  const ruleKeys = Object.keys(compiled.rules).sort();
  const sigTag = factorHashHex(compiled.signature);

  const motifWeight = f.detailFocus === 'sensory'
    ? 0.85
    : (f.detailFocus === 'emotion' ? 0.7 : (f.detailFocus === 'action' ? 0.6 : 0.5));
  const arcWeight = clamp01(0.35 + f.pacingDensity * 0.5 + (f.structureSegments.length >= 4 ? 0.1 : 0), 0.5);
  const structWeight = clamp01(0.5 + (f.pacingDensity - 0.5) * 0.3, 0.5);
  const roleWeight = clamp01(0.4 + f.dialogueDensity * 0.4, 0.5);
  const conflictWeight = clamp01(f.pacingDensity * 0.6 + f.dialogueDensity * 0.4, 0.5);

  const factors = Object.freeze([
    Object.freeze({
      id: makeFactorId('structure', 'segments'),
      kind: 'structure',
      params: Object.freeze({
        segments: Object.freeze([...f.structureSegments]),
        template: compiled.template,
        segmentCount: f.structureSegments.length,
        signatureHash: sigTag,
      }),
      preconditions: Object.freeze(['story.fabula_present', 'grammar.rules_compiled']),
      postconditions: Object.freeze(['story.structure_slots_ready', 'syuzhet.order_bounded']),
      styleWeight: structWeight,
    }),
    Object.freeze({
      id: makeFactorId('role', 'cast'),
      kind: 'role',
      params: Object.freeze({
        actors: Object.freeze([...f.actors]),
        places: Object.freeze([...f.places]),
        dialogueDensity: f.dialogueDensity,
        signatureHash: sigTag,
      }),
      preconditions: Object.freeze(['story.actors_available', 'story.places_available']),
      postconditions: Object.freeze(['story.role_focus_weighted', 'dialogue.density_applied']),
      styleWeight: roleWeight,
    }),
    Object.freeze({
      id: makeFactorId('event', 'tempo'),
      kind: 'event',
      params: Object.freeze({
        pacingDensity: f.pacingDensity,
        tempo,
        transitions: Object.freeze([...f.transitions]),
        seed: intSeed,
        beatCount: count,
      }),
      preconditions: Object.freeze(['pacing.normalized', 'seed.deterministic']),
      postconditions: Object.freeze(['event.tempo_applied', 'beats.pacing_reflected']),
      styleWeight: clamp01(f.pacingDensity, 0.5),
    }),
    Object.freeze({
      id: makeFactorId('conflict', 'tension'),
      kind: 'conflict',
      params: Object.freeze({
        pacingDensity: f.pacingDensity,
        dialogueDensity: f.dialogueDensity,
        tempo,
        tensionBand: conflictWeight >= 0.7 ? 'high' : (conflictWeight <= 0.35 ? 'low' : 'medium'),
      }),
      preconditions: Object.freeze(['story.causal_links_valid', 'pacing.normalized']),
      postconditions: Object.freeze(['conflict.intensity_bounded']),
      styleWeight: conflictWeight,
    }),
    Object.freeze({
      id: makeFactorId('motif', 'detail'),
      kind: 'motif',
      params: Object.freeze({
        detailFocus: f.detailFocus,
        ruleKeys: Object.freeze(ruleKeys),
        signatureHash: sigTag,
      }),
      preconditions: Object.freeze(['style.detail_focus_normalized']),
      postconditions: Object.freeze(['motif.imagery_biased']),
      styleWeight: motifWeight,
    }),
    Object.freeze({
      id: makeFactorId('arc', 'curve'),
      kind: 'arc',
      params: Object.freeze({
        pacingDensity: f.pacingDensity,
        segmentCount: f.structureSegments.length,
        curveShape: f.pacingDensity >= 0.7 ? 'steep_rise' : (f.pacingDensity <= 0.3 ? 'slow_burn' : 'balanced_wave'),
        signatureHash: sigTag,
      }),
      preconditions: Object.freeze(['story.structure_slots_ready', 'event.tempo_applied']),
      postconditions: Object.freeze(['arc.curve_encoded', 'story.steering_ready']),
      styleWeight: arcWeight,
    }),
  ]);

  const parser = resolveParser(grammar);
  if (!parser) {
    return Object.freeze({
      ok: true,
      degraded: true,
      degradedCode: GRAMMAR_ERROR_CODES.MISSING_PARSER,
      parserAvailable: false,
      seed: intSeed,
      count,
      template: compiled.template,
      factors,
      beats: Object.freeze([]),
      normalizedFactors: f,
      signature: compiled.signature,
      message: 'StoryGrammar parser not injected; returned structured factors without text beats.',
    });
  }

  const generated = generateStoryBeats(parser, {
    seed: intSeed,
    count,
    rng: typeof options.rng === 'function' ? options.rng : createSeededRng(intSeed),
    rules: compiled.rules,
    template: compiled.template,
    factors: f,
    signature: compiled.signature,
  });

  if (!generated.ok) {
    return Object.freeze({
      ok: true,
      degraded: true,
      degradedCode: generated.code || GRAMMAR_ERROR_CODES.INVALID_RULES,
      parserAvailable: true,
      seed: intSeed,
      count,
      template: compiled.template,
      factors,
      beats: Object.freeze([]),
      normalizedFactors: f,
      signature: compiled.signature,
      message: generated.message || 'StoryGrammar beat preview unavailable; returned structured factors.',
    });
  }

  return Object.freeze({
    ok: true,
    degraded: false,
    parserAvailable: true,
    seed: generated.seed,
    count: generated.count,
    template: generated.template,
    factors,
    beats: Object.freeze([...generated.beats]),
    normalizedFactors: f,
    signature: generated.signature,
  });
}
