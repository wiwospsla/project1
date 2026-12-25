// stage_compositor.js - Real Canvas2D layered film/RPG compositor & 60fps playback monitor.
// Renders in true Z-order:
//   1. Backdrop (uploaded scene image OR atmospheric gradient) with pan/zoom/shake camera
//   2. Weather particles (rain lines, snow flakes, ambient dust)
//   3. Door/Mask transition geometry (animated double-door silhouette + sweeping cold light beam)
//      OR real uploaded keyframe image cross-dissolve
//   4. Cinematic vignette + color tint grade + fade-from-black
//   5. Live subtitle bar & HUD telemetry overlay (tick, camera zoom, active plugins)

function clamp01(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

function easeInOut(t) {
  const x = clamp01(t);
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

// Client-side mirror of src/core/keyframe_engine.mjs evaluateFrameAtTick so the Canvas monitor
// runs at smooth 60fps with zero server round-trips per frame.
export function sampleRenderFrame(studioState, tick = 0, pluginReg = null) {
  const t = Math.max(0, Number(tick) || 0);
  const cube = studioState?.cube;
  const actor = (studioState?.actors || []).find((a) => a.id === studioState?.activeActorId)
    || studioState?.actors?.[0] || null;
  const scene = (studioState?.scenes || []).find((s) => s.id === studioState?.activeSceneId)
    || studioState?.scenes?.[0] || null;

  const arousal = actor?.stocks?.arousal?.value ?? 20;
  const rumor = scene?.stocks?.rumor?.value ?? 15;
  const light = scene?.stocks?.light?.value ?? 60;
  const alert = scene?.stocks?.alertLevel?.value ?? 20;

  const pComp = pluginReg?.plugins?.core_compositor?.params || {};
  const pWeather = pluginReg?.plugins?.core_weather?.params || {};
  const vigBase = Number.isFinite(Number(pComp.vignetteStrength?.value))
    ? Number(pComp.vignetteStrength.value) : 0.45;
  const shakeEnabled = pComp.enableShake?.value !== false;
  const weatherOverride = pWeather.mode?.value || 'auto';
  const density = Number.isFinite(Number(pWeather.density?.value)) ? Number(pWeather.density.value) : 48;

  const frame = {
    tick: t,
    camera: {
      zoom: 1.0,
      shake: shakeEnabled ? Math.max(0, (arousal - 65) / 35) * 3.5 : 0,
    },
    lighting: {
      brightness: 0.45 + (light / 100) * 0.55,
      vignette: Math.min(0.88, vigBase * 0.65 + (rumor / 100) * 0.25 + (alert / 100) * 0.22),
      tint: arousal >= 65 ? 'rgba(130, 32, 42, 0.22)' : (rumor >= 45 ? 'rgba(20, 48, 86, 0.24)' : 'rgba(15, 25, 42, 0.16)'),
    },
    mask: { doorOpenRatio: 0, lightBeamAlpha: 0, fadeBlack: 0 },
    weather: {
      mode: weatherOverride !== 'auto'
        ? weatherOverride
        : (/雨/.test(scene?.name || '') ? 'rain' : (/雪|北境/.test(scene?.name || '') ? 'snow' : 'dust')),
      intensity: Math.min(1, 0.3 + (rumor + alert) / 220),
      density,
    },
    subtitle: '',
    metaLine: `${scene?.name || '未命名地方'} · ${actor?.name || '未命名角色'}`,
    imageUrl: '',
    imageLabel: '',
    activeClips: [],
    hasDoorCue: false,
  };

  for (const p of cube?.timelinePlacements || []) {
    if (t < p.startTick || t >= p.startTick + p.duration) continue;
    const rawU = clamp01((t - p.startTick) / Math.max(0.5, p.duration));
    const u = easeInOut(rawU);
    const bundle = p.refKind === 'bundle' ? cube?.facetBundles?.[p.refId] : null;
    const ice = p.refKind === 'iceberg'
      ? cube?.icebergNodes?.[p.refId]
      : (bundle?.icebergRef ? cube?.icebergNodes?.[bundle.icebergRef] : null);

    if (rawU < 0.14) frame.mask.fadeBlack = Math.max(frame.mask.fadeBlack, 1 - rawU / 0.14);
    if (bundle?.form === 'cutscene' || /门|开/.test(bundle?.label || '')) {
      frame.hasDoorCue = true;
      frame.mask.doorOpenRatio = Math.max(frame.mask.doorOpenRatio, u);
      frame.mask.lightBeamAlpha = Math.max(frame.mask.lightBeamAlpha, Math.sin(rawU * Math.PI) * 0.78);
      frame.camera.zoom = Math.max(frame.camera.zoom, 1 + u * 0.14);
    }
    if (/压抑|暗|雨|夜/.test(bundle?.artFacet?.maskFilter || '')) {
      frame.lighting.vignette = Math.max(frame.lighting.vignette, 0.72);
      if (frame.weather.mode === 'dust') frame.weather.mode = 'rain';
    }
    const frames = bundle?.artFacet?.frames || [];
    if (frames.length > 0) {
      const fObj = frames[Math.min(frames.length - 1, Math.floor(rawU * frames.length))];
      if (fObj?.url && !frame.imageUrl) frame.imageUrl = fObj.url;
      if (fObj?.label && !frame.imageLabel) frame.imageLabel = fObj.label;
      if (fObj?.state === 'ajar') frame.mask.lightBeamAlpha = Math.max(frame.mask.lightBeamAlpha, 0.65);
      if (fObj?.state === 'open') frame.mask.doorOpenRatio = 1;
    }
    if (!frame.subtitle) frame.subtitle = bundle?.label || ice?.label || p.refId;
    frame.activeClips.push({ id: p.id, label: bundle?.label || p.refId, progress: rawU });
  }
  return frame;
}

export function createStageCompositor(canvas, { onFrame } = {}) {
  const ctx = canvas.getContext('2d');
  const imgCache = new Map();
  let particles = [];
  let rafId = 0;
  let lastTs = 0;
  let playing = false;
  let playSpeed = 1;
  let playTick = 0;
  let maxTick = 8;
  let studioRef = null;
  let loop = true;
  let prevDoorCue = false;

  function ensureParticles(count) {
    if (particles.length === count) return;
    particles = Array.from({ length: count }, (_, i) => ({
      x: ((i * 73.13) % 100) / 100,
      y: ((i * 41.77) % 100) / 100,
      s: 0.5 + ((i * 19.3) % 10) / 10,
      spd: 0.14 + ((i * 29.7) % 10) / 28,
    }));
  }

  function loadImg(url) {
    if (!url) return null;
    const hit = imgCache.get(url);
    if (hit) return hit.complete && hit.naturalWidth > 0 ? hit : null;
    const im = new Image();
    im.src = url;
    imgCache.set(url, im);
    return null;
  }

  function draw(ts = 0) {
    const dt = lastTs ? Math.min(0.08, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    if (playing) {
      playTick += dt * playSpeed;
      if (playTick > maxTick) playTick = loop ? 0 : maxTick;
    }
    const w = canvas.width;
    const h = canvas.height;
    const pluginReg = studioRef?.pluginRegistry || null;
    const compEnabled = pluginReg?.plugins?.core_compositor?.enabled !== false;
    const weatherEnabled = pluginReg?.plugins?.core_weather?.enabled !== false;
    const frame = sampleRenderFrame(studioRef, playTick, pluginReg);

    ctx.save();
    ctx.clearRect(0, 0, w, h);

    // 1. Backdrop gradient
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, frame.lighting.brightness > 0.75 ? '#1b2c46' : '#0b1220');
    bg.addColorStop(1, '#070b12');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Camera zoom + shake transform
    if (compEnabled) {
      const shx = frame.camera.shake > 0 ? Math.sin(ts * 0.05) * frame.camera.shake : 0;
      const shy = frame.camera.shake > 0 ? Math.cos(ts * 0.065) * frame.camera.shake * 0.6 : 0;
      ctx.translate(w / 2 + shx, h / 2 + shy);
      ctx.scale(frame.camera.zoom, frame.camera.zoom);
      ctx.translate(-w / 2, -h / 2);
    }

    // 2. Uploaded keyframe image (if bound) OR stylized door/stage architecture
    const img = loadImg(frame.imageUrl);
    if (img) {
      const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
      const dw = img.naturalWidth * scale;
      const dh = img.naturalHeight * scale;
      ctx.globalAlpha = 0.92;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      ctx.globalAlpha = 1;
    } else {
      // Architectural perspective backdrop (kept visible for scene depth)
      ctx.fillStyle = '#0e1726';
      ctx.fillRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);
      ctx.strokeStyle = 'rgba(148,163,184,0.18)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);

      // Animated double-door + light beam mask when cutscene or door bundle is active
      const dW = w * 0.28;
      const dH = h * 0.68;
      const dX = (w - dW) / 2;
      const dY = h * 0.16;
      const openR = frame.hasDoorCue ? frame.mask.doorOpenRatio : 0.06;
      const gap = dW * 0.48 * openR;

      // Cold light pouring through the doorway gap
      if (gap > 1 || frame.mask.lightBeamAlpha > 0.01) {
        const beamAlpha = Math.max(0.18, frame.mask.lightBeamAlpha);
        const beam = ctx.createRadialGradient(w / 2, dY + dH * 0.5, 4, w / 2, dY + dH * 0.6, dW * 1.15);
        beam.addColorStop(0, `rgba(186, 230, 253, ${beamAlpha})`);
        beam.addColorStop(0.55, `rgba(56, 189, 248, ${beamAlpha * 0.35})`);
        beam.addColorStop(1, 'rgba(15, 23, 42, 0)');
        ctx.fillStyle = beam;
        ctx.fillRect(dX - dW * 0.6, dY, dW * 2.2, dH * 1.2);
      }

      // Door panels sliding apart smoothly
      const leafW = dW * 0.5 * (1 - openR * 0.78);
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(dX, dY, leafW, dH);
      ctx.fillRect(dX + dW - leafW, dY, leafW, dH);
      ctx.strokeStyle = 'rgba(148,163,184,0.4)';
      ctx.strokeRect(dX, dY, leafW, dH);
      ctx.strokeRect(dX + dW - leafW, dY, leafW, dH);

      // Floor beam trapezoid
      if (gap > 2) {
        ctx.fillStyle = `rgba(125, 211, 252, ${Math.min(0.28, frame.mask.lightBeamAlpha * 0.38)})`;
        ctx.beginPath();
        ctx.moveTo(w / 2 - gap / 2, dY + dH);
        ctx.lineTo(w / 2 + gap / 2, dY + dH);
        ctx.lineTo(w / 2 + gap * 2.1, h);
        ctx.lineTo(w / 2 - gap * 2.1, h);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 3. Weather particles
    if (weatherEnabled) {
      ensureParticles(frame.weather.density);
      ctx.save();
      for (const pt of particles) {
        pt.y = (pt.y + dt * pt.spd * (frame.weather.mode === 'rain' ? 3.2 : 0.65)) % 1;
        if (frame.weather.mode === 'rain') pt.x = (pt.x - dt * 0.14 + 1) % 1;
        const px = pt.x * w;
        const py = pt.y * h;
        if (frame.weather.mode === 'rain') {
          ctx.strokeStyle = `rgba(186, 230, 253, ${0.18 + frame.weather.intensity * 0.25})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px - 6, py + 16 * pt.s);
          ctx.stroke();
        } else if (frame.weather.mode === 'snow') {
          ctx.fillStyle = `rgba(226, 232, 240, ${0.35 + pt.s * 0.35})`;
          ctx.beginPath();
          ctx.arc(px + Math.sin(ts * 0.001 + pt.y * 8) * 6, py, 1.5 + pt.s * 1.4, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = `rgba(148, 163, 184, ${0.16 + pt.s * 0.18})`;
          ctx.beginPath();
          ctx.arc(px, py, 1.1 + pt.s, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    ctx.restore();

    // 4. Color tint grade + Vignette mask + Fade from black
    ctx.fillStyle = frame.lighting.tint;
    ctx.fillRect(0, 0, w, h);
    const vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.25, w / 2, h / 2, Math.max(w, h) * 0.72);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, `rgba(2, 6, 16, ${frame.lighting.vignette})`);
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    if (frame.mask.fadeBlack > 0.01) {
      ctx.fillStyle = `rgba(0,0,0,${frame.mask.fadeBlack})`;
      ctx.fillRect(0, 0, w, h);
    }

    // 5. Subtitle & telemetry overlay
    ctx.fillStyle = 'rgba(2, 6, 23, 0.62)';
    ctx.fillRect(10, 10, 290, 24);
    ctx.fillStyle = '#93c5fd';
    ctx.font = '12px sans-serif';
    ctx.fillText(
      `t=${playTick.toFixed(2)}  缩放=${frame.camera.zoom.toFixed(2)}x  ${frame.weather.mode}`,
      18,
      26,
    );
    if (frame.imageLabel) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.fillRect(w - 190, 10, 180, 24);
      ctx.fillStyle = '#fde68a';
      ctx.fillText(`画面帧：${frame.imageLabel}`, w - 182, 26);
    }
    if (frame.subtitle) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.78)';
      ctx.fillRect(w * 0.08, h - 48, w * 0.84, 34);
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.45)';
      ctx.strokeRect(w * 0.08, h - 48, w * 0.84, 34);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '13px sans-serif';
      ctx.fillText(frame.subtitle, w * 0.1, h - 27);
    } else {
      ctx.fillStyle = 'rgba(148,163,184,0.65)';
      ctx.font = '12px sans-serif';
      ctx.fillText(frame.metaLine, 18, h - 16);
    }

    const enteredDoor = frame.hasDoorCue && !prevDoorCue;
    prevDoorCue = frame.hasDoorCue;
    if (typeof onFrame === 'function') onFrame({ tick: playTick, frame, enteredDoor, playing });

    rafId = window.requestAnimationFrame(draw);
  }

  return {
    start() {
      if (!rafId) rafId = window.requestAnimationFrame(draw);
    },
    stop() {
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
    },
    setStudio(snap) { studioRef = snap; },
    setPlayhead(t) { playTick = Math.max(0, Math.min(maxTick, Number(t) || 0)); },
    setPlaying(on) { playing = Boolean(on); },
    setSpeed(s) { playSpeed = Math.max(0.25, Math.min(4, Number(s) || 1)); },
    setMaxTick(m) { maxTick = Math.max(4, Number(m) || 8); },
    isPlaying() { return playing; },
    getTick() { return playTick; },
  };
}
