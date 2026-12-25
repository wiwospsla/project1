// src/core/keyframe_engine.mjs - Continuous playhead keyframe & easing interpolation engine.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Turns discrete timelinePlacements + artFacet frames into smooth movie/RPG-grade interpolated
// render commands at ANY fractional tick (e.g. t=1.35) for the Canvas2D Stage Compositor.

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const round3 = (v) => Math.round(v * 1000) / 1000;

export const EASINGS = Object.freeze({
  linear: (t) => clamp01(t),
  easeIn: (t) => { const x = clamp01(t); return x * x; },
  easeOut: (t) => { const x = clamp01(t); return 1 - (1 - x) * (1 - x); },
  easeInOut: (t) => {
    const x = clamp01(t);
    return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  },
  step: (t) => (clamp01(t) >= 1 ? 1 : 0),
});

export function lerp(a, b, t, easing = 'easeInOut') {
  const fn = EASINGS[easing] || EASINGS.linear;
  const k = fn(t);
  return round3((Number(a) || 0) + ((Number(b) || 0) - (Number(a) || 0)) * k);
}

// Derive smooth camera/mask/weather/lighting parameters for the Canvas2D compositor at tick t.
export function evaluateFrameAtTick(studioState, tick = 0) {
  const t = Math.max(0, Number(tick) || 0);
  const cube = studioState?.cube;
  const actor = studioState?.actors?.[studioState?.activeActorId]
    || Object.values(studioState?.actors || {})[0] || null;
  const scene = studioState?.scenes?.[studioState?.activeSceneId]
    || Object.values(studioState?.scenes || {})[0] || null;

  const arousal = actor?.dynamics?.stocks?.[`${actor?.id}.arousal`]?.value ?? 20;
  const rumor = scene?.dynamics?.stocks?.[`${scene?.id}.rumor`]?.value ?? 15;
  const light = scene?.dynamics?.stocks?.[`${scene?.id}.light`]?.value ?? 60;
  const alert = scene?.dynamics?.stocks?.[`${scene?.id}.alertLevel`]?.value ?? 20;

  // Baseline atmospheric frame driven directly by live ActorCard + SceneCard stocks.
  const frame = {
    tick: round3(t),
    camera: { zoom: 1.0, panX: 0, panY: 0, shake: round3(Math.max(0, (arousal - 65) / 35) * 3.5) },
    lighting: {
      brightness: round3(0.45 + (light / 100) * 0.55),
      vignette: round3(Math.min(0.85, 0.22 + (rumor / 100) * 0.35 + (alert / 100) * 0.28)),
      tint: arousal >= 65 ? '#5c2128' : (rumor >= 50 ? '#1b2d47' : '#132033'),
    },
    mask: {
      doorOpenRatio: 0, // 0=closed, 0.5=ajar light beam, 1=fully open
      lightBeamAlpha: 0,
      fadeBlack: 0,
      flashWhite: 0,
    },
    weather: {
      mode: /雨/.test(scene?.name || '') ? 'rain' : (/雪|北境/.test(scene?.name || '') ? 'snow' : 'dust'),
      intensity: round3(Math.min(1, 0.25 + (rumor + alert) / 220)),
    },
    activeClips: [],
    subtitle: '',
    activeImageUrl: '',
    activeImageLabel: '',
    introEffect: '',
    outroEffect: '',
    actor: actor ? { id: actor.id, name: actor.name, defenseActive: arousal >= 65, arousal } : null,
    scene: scene ? { id: scene.id, name: scene.name, rumor, alert, light } : null,
  };

  if (!cube || !Array.isArray(cube.timelinePlacements)) return frame;

  // Evaluate all active placements at fractional tick t with smooth keyframe interpolation.
  for (const p of cube.timelinePlacements) {
    if (t < p.startTick || t >= p.startTick + p.duration) continue;
    const rawU = clamp01((t - p.startTick) / Math.max(0.5, p.duration));
    const u = EASINGS.easeInOut(rawU);
    const bundle = p.refKind === 'bundle' ? cube.facetBundles?.[p.refId] : null;
    const ice = p.refKind === 'iceberg'
      ? cube.icebergNodes?.[p.refId]
      : (bundle?.icebergRef ? cube.icebergNodes?.[bundle.icebergRef] : null);

    // Smooth intro fade-in (first 12%), capped so frame t=0 stays faintly legible (never pitch black).
    if (rawU < 0.12) frame.mask.fadeBlack = Math.max(frame.mask.fadeBlack, round3((1 - rawU / 0.12) * 0.45));
    if (bundle?.form === 'cutscene' || /门|开/.test(bundle?.label || '')) {
      frame.mask.doorOpenRatio = Math.max(frame.mask.doorOpenRatio, round3(u));
      frame.mask.lightBeamAlpha = Math.max(
        frame.mask.lightBeamAlpha,
        round3(Math.sin(rawU * Math.PI) * 0.72),
      );
      frame.camera.zoom = Math.max(frame.camera.zoom, lerp(1.0, 1.14, rawU, 'easeOut'));
    }
    if (/压抑|暗|雨|夜/.test(bundle?.artFacet?.maskFilter || '')) {
      frame.lighting.vignette = Math.max(frame.lighting.vignette, 0.7);
      if (frame.weather.mode === 'dust') frame.weather.mode = 'rain';
    }
    if (bundle?.artFacet?.frames?.length > 0) {
      const frs = bundle.artFacet.frames;
      const idx = Math.min(frs.length - 1, Math.floor(rawU * frs.length));
      const fObj = frs[idx];
      if (fObj?.url && !frame.activeImageUrl) frame.activeImageUrl = fObj.url;
      if (fObj?.label && !frame.activeImageLabel) frame.activeImageLabel = fObj.label;
      if (fObj?.state === 'ajar') frame.mask.lightBeamAlpha = Math.max(frame.mask.lightBeamAlpha, 0.65);
      if (fObj?.state === 'open') frame.mask.doorOpenRatio = 1;
      if (fObj?.state === 'closed') frame.mask.doorOpenRatio = Math.min(frame.mask.doorOpenRatio, 0.08);
    }
    if (!frame.subtitle) frame.subtitle = bundle?.label || ice?.label || p.refId;
    if (!frame.introEffect && bundle?.artFacet?.intro) frame.introEffect = bundle.artFacet.intro;
    if (!frame.outroEffect && bundle?.artFacet?.outro) frame.outroEffect = bundle.artFacet.outro;

    frame.activeClips.push({
      id: p.id,
      refId: p.refId,
      label: bundle?.label || ice?.label || p.refId,
      form: bundle?.form || null,
      progress: round3(rawU),
      waterLevel: ice?.waterLevel || null,
    });
  }

  return frame;
}
