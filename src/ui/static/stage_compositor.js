// stage_compositor.js - Production Canvas2D layered film/RPG compositor.
// Single source of truth: imports evaluateFrameAtTick directly from /core/keyframe_engine.mjs
// so server evaluation and 60fps browser preview NEVER drift.
// Upgrades:
//   - HiDPI devicePixelRatio scaling viaResizeObserver
//   - On-demand idle stop (zero rAF spinning when paused)
//   - LRU image cache (cap 32) with onerror negative caching (zero frame retry storms)
//   - Cross-dissolve blend between adjacent cutscene frames + actor silhouette/portrait layer

import { evaluateFrameAtTick } from '/core/keyframe_engine.mjs';

const IMG_CACHE_MAX = 32;

// Adapt Studio snapshot (array actors/scenes with short stock keys) into core StudioState shape
// expected by keyframe_engine.evaluateFrameAtTick.
function toEngineState(snap) {
  if (!snap) return null;
  const actors = {};
  for (const a of snap.actors || []) {
    const stocks = {};
    for (const [k, s] of Object.entries(a.stocks || {})) stocks[`${a.id}.${k}`] = s;
    actors[a.id] = { id: a.id, name: a.name, defense: a.defense, dynamics: { stocks } };
  }
  const scenes = {};
  for (const sc of snap.scenes || []) {
    const stocks = {};
    for (const [k, s] of Object.entries(sc.stocks || {})) stocks[`${sc.id}.${k}`] = s;
    scenes[sc.id] = { id: sc.id, name: sc.name, dynamics: { stocks } };
  }
  return {
    activeActorId: snap.activeActorId,
    activeSceneId: snap.activeSceneId,
    actors,
    scenes,
    cube: snap.cube,
  };
}

export function createStageCompositor(canvas, { onFrame } = {}) {
  const ctx = canvas.getContext('2d');
  const imgCache = new Map(); // url -> { img, state: 'loading'|'ok'|'err', touched }
  let particles = [];
  let rafId = 0;
  let lastTs = 0;
  let playing = false;
  let playSpeed = 1;
  let playTick = 0;
  let maxTick = 12;
  let studioSnap = null;
  let loop = true;
  let prevDoorCue = false;
  let logicalW = 860;
  let logicalH = 380;
  let resizeObs = null;
  let needsRedraw = true;

  function syncCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(320, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    if (w !== logicalW || h !== logicalH || canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      logicalW = w;
      logicalH = h;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      needsRedraw = true;
    }
  }

  function ensureParticles(count) {
    if (particles.length === count) return;
    particles = Array.from({ length: count }, (_, i) => ({
      x: ((i * 73.13) % 100) / 100,
      y: ((i * 41.77) % 100) / 100,
      s: 0.5 + ((i * 19.3) % 10) / 10,
      spd: 0.14 + ((i * 29.7) % 10) / 28,
    }));
  }

  function pruneCache() {
    if (imgCache.size <= IMG_CACHE_MAX) return;
    const entries = [...imgCache.entries()].sort((a, b) => a[1].touched - b[1].touched);
    for (let i = 0; i < entries.length - IMG_CACHE_MAX; i += 1) {
      imgCache.delete(entries[i][0]);
    }
  }

  function loadImg(url, ts) {
    if (!url) return null;
    const hit = imgCache.get(url);
    if (hit) {
      hit.touched = ts;
      return hit.state === 'ok' ? hit.img : null;
    }
    const rec = { img: new Image(), state: 'loading', touched: ts };
    rec.img.onload = () => { rec.state = 'ok'; requestRender(); };
    rec.img.onerror = () => { rec.state = 'err'; };
    rec.img.src = url;
    imgCache.set(url, rec);
    pruneCache();
    return null;
  }

  function drawCoverImage(im, w, h, alpha = 1) {
    const scale = Math.max(w / im.naturalWidth, h / im.naturalHeight);
    const dw = im.naturalWidth * scale;
    const dh = im.naturalHeight * scale;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(im, (w - dw) / 2, (h - dh) / 2, dw, dh);
    ctx.restore();
  }

  function resolvePrevFrameUrl(engState, t) {
    for (const p of engState?.cube?.timelinePlacements || []) {
      if (t < p.startTick || t >= p.startTick + p.duration) continue;
      const b = p.refKind === 'bundle' ? engState.cube.facetBundles?.[p.refId] : null;
      const frs = b?.artFacet?.frames || [];
      if (frs.length < 2) return { prevUrl: '', blend: 0 };
      const u = Math.max(0, Math.min(0.999, (t - p.startTick) / Math.max(0.5, p.duration)));
      const pos = u * frs.length;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      if (idx > 0 && frac < 0.25 && frs[idx - 1]?.url) {
        return { prevUrl: frs[idx - 1].url, blend: 1 - frac / 0.25 };
      }
    }
    return { prevUrl: '', blend: 0 };
  }

  function renderOnce(ts = 0) {
    const dt = lastTs ? Math.min(0.08, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    if (playing) {
      playTick += dt * playSpeed;
      if (playTick > maxTick) playTick = loop ? 0 : maxTick;
    }

    const w = logicalW;
    const h = logicalH;
    const engState = toEngineState(studioSnap);
    const pluginReg = studioSnap?.pluginRegistry || null;
    const compOn = pluginReg?.plugins?.core_compositor?.enabled !== false;
    const weatherOn = pluginReg?.plugins?.core_weather?.enabled !== false;
    const pComp = pluginReg?.plugins?.core_compositor?.params || {};
    const pWeather = pluginReg?.plugins?.core_weather?.params || {};
    const vigBase = Number.isFinite(Number(pComp.vignetteStrength?.value))
      ? Number(pComp.vignetteStrength.value) : 0.45;
    const shakeOn = pComp.enableShake?.value !== false;
    const weatherModeOv = pWeather.mode?.value || 'auto';
    const density = Math.max(8, Math.min(120, Number(pWeather.density?.value) || 48));

    const frame = evaluateFrameAtTick(engState, playTick);
    const hasDoorCue = frame.activeClips.some((c) => c.form === 'cutscene' || /门|开/.test(c.label || ''));
    const weatherMode = weatherModeOv !== 'auto' ? weatherModeOv : frame.weather.mode;

    ctx.save();
    ctx.clearRect(0, 0, w, h);

    // 1. Backdrop gradient
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, frame.lighting.brightness > 0.72 ? '#1b2c46' : '#0b1220');
    bg.addColorStop(1, '#070b12');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Camera zoom + tension shake
    if (compOn) {
      const shakeAmt = shakeOn ? frame.camera.shake : 0;
      const shx = shakeAmt > 0 && playing ? Math.sin(ts * 0.05) * shakeAmt : 0;
      const shy = shakeAmt > 0 && playing ? Math.cos(ts * 0.065) * shakeAmt * 0.6 : 0;
      ctx.translate(w / 2 + shx, h / 2 + shy);
      ctx.scale(frame.camera.zoom, frame.camera.zoom);
      ctx.translate(-w / 2, -h / 2);
    }

    // 2. Real uploaded keyframe image (with cross-dissolve) OR architectural animated door
    const curImg = loadImg(frame.activeImageUrl, ts);
    if (curImg) {
      const { prevUrl, blend } = resolvePrevFrameUrl(engState, playTick);
      const prevImg = prevUrl ? loadImg(prevUrl, ts) : null;
      if (prevImg && blend > 0.01) {
        drawCoverImage(prevImg, w, h, 0.94);
        drawCoverImage(curImg, w, h, Math.min(0.94, 1 - blend));
      } else {
        drawCoverImage(curImg, w, h, 0.94);
      }
    } else {
      ctx.fillStyle = '#0e1726';
      ctx.fillRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);
      ctx.strokeStyle = 'rgba(148,163,184,0.18)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);

      const dW = w * 0.28;
      const dH = h * 0.68;
      const dX = (w - dW) / 2;
      const dY = h * 0.16;
      const openR = hasDoorCue ? frame.mask.doorOpenRatio : 0.06;
      const gap = dW * 0.48 * openR;

      if (gap > 1 || frame.mask.lightBeamAlpha > 0.01) {
        const beamAlpha = Math.max(0.18, frame.mask.lightBeamAlpha);
        const beam = ctx.createRadialGradient(w / 2, dY + dH * 0.5, 4, w / 2, dY + dH * 0.6, dW * 1.15);
        beam.addColorStop(0, `rgba(186, 230, 253, ${beamAlpha})`);
        beam.addColorStop(0.55, `rgba(56, 189, 248, ${beamAlpha * 0.35})`);
        beam.addColorStop(1, 'rgba(15, 23, 42, 0)');
        ctx.fillStyle = beam;
        ctx.fillRect(dX - dW * 0.6, dY, dW * 2.2, dH * 1.2);
      }
      const leafW = dW * 0.5 * (1 - openR * 0.78);
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(dX, dY, leafW, dH);
      ctx.fillRect(dX + dW - leafW, dY, leafW, dH);
      ctx.strokeStyle = 'rgba(148,163,184,0.4)';
      ctx.strokeRect(dX, dY, leafW, dH);
      ctx.strokeRect(dX + dW - leafW, dY, leafW, dH);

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

    // 3. Foreground actor presence indicator / silhouette (reacts to defenseActive & arousal)
    if (frame.actor) {
      const ax = w * 0.84;
      const ay = h * 0.58;
      ctx.save();
      ctx.globalAlpha = frame.actor.defenseActive ? 0.92 : 0.62;
      ctx.fillStyle = frame.actor.defenseActive ? '#f59e0b' : '#60a5fa';
      ctx.beginPath();
      ctx.arc(ax, ay - 26, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(ax, ay + 12, 22, 28, 0, Math.PI, 0);
      ctx.fill();
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        `${frame.actor.name}${frame.actor.defenseActive ? ' · 防御' : ''}`,
        ax,
        ay + 30,
      );
      ctx.restore();
    }

    // 4. Weather particles
    if (weatherOn) {
      ensureParticles(density);
      for (const pt of particles) {
        if (playing) {
          pt.y = (pt.y + dt * pt.spd * (weatherMode === 'rain' ? 3.2 : 0.65)) % 1;
          if (weatherMode === 'rain') pt.x = (pt.x - dt * 0.14 + 1) % 1;
        }
        const px = pt.x * w;
        const py = pt.y * h;
        if (weatherMode === 'rain') {
          ctx.strokeStyle = `rgba(186, 230, 253, ${0.18 + frame.weather.intensity * 0.25})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px - 6, py + 16 * pt.s);
          ctx.stroke();
        } else if (weatherMode === 'snow') {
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
    }

    ctx.restore();

    // 5. Tint grade + Vignette mask + Fade from black
    ctx.fillStyle = frame.lighting.tint;
    ctx.globalAlpha = 0.22;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 1;
    const vigAlpha = Math.min(0.88, vigBase * 0.55 + frame.lighting.vignette * 0.5);
    const vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.25, w / 2, h / 2, Math.max(w, h) * 0.72);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, `rgba(2, 6, 16, ${vigAlpha})`);
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    if (frame.mask.fadeBlack > 0.01) {
      ctx.fillStyle = `rgba(0,0,0,${frame.mask.fadeBlack})`;
      ctx.fillRect(0, 0, w, h);
    }

    // 6. Telemetry & subtitle bar
    ctx.fillStyle = 'rgba(2, 6, 23, 0.68)';
    ctx.fillRect(10, 10, 290, 24);
    ctx.fillStyle = '#93c5fd';
    ctx.font = '12px sans-serif';
    ctx.fillText(`t=${playTick.toFixed(2)}  缩放=${frame.camera.zoom.toFixed(2)}x  ${weatherMode}`, 18, 26);

    if (frame.activeImageLabel) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.8)';
      ctx.fillRect(w - 196, 10, 186, 24);
      ctx.fillStyle = '#fde68a';
      ctx.fillText(`画面帧：${frame.activeImageLabel}`, w - 188, 26);
    }
    if (frame.subtitle) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.8)';
      ctx.fillRect(w * 0.06, h - 46, w * 0.88, 34);
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.45)';
      ctx.strokeRect(w * 0.06, h - 46, w * 0.88, 34);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '13px sans-serif';
      ctx.fillText(frame.subtitle, w * 0.08, h - 25);
    } else if (frame.scene || frame.actor) {
      ctx.fillStyle = 'rgba(148,163,184,0.72)';
      ctx.font = '12px sans-serif';
      ctx.fillText(`${frame.scene?.name || ''} · ${frame.actor?.name || ''}`, 18, h - 16);
    }

    const enteredDoor = hasDoorCue && !prevDoorCue;
    prevDoorCue = hasDoorCue;
    if (typeof onFrame === 'function') onFrame({ tick: playTick, frame, enteredDoor, playing, weatherMode });
  }

  function loopTick(ts) {
    rafId = 0;
    if (!playing && !needsRedraw) return;
    needsRedraw = false;
    syncCanvasSize();
    renderOnce(ts);
    if (playing) rafId = window.requestAnimationFrame(loopTick);
  }

  function requestRender() {
    needsRedraw = true;
    if (!rafId) rafId = window.requestAnimationFrame(loopTick);
  }

  return {
    start() {
      if (typeof ResizeObserver !== 'undefined' && !resizeObs) {
        resizeObs = new ResizeObserver(() => requestRender());
        resizeObs.observe(canvas);
      }
      syncCanvasSize();
      requestRender();
    },
    stop() {
      playing = false;
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
      if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
    },
    setStudio(snap) { studioSnap = snap; requestRender(); },
    setPlayhead(t) { playTick = Math.max(0, Math.min(maxTick, Number(t) || 0)); requestRender(); },
    setPlaying(on) {
      playing = Boolean(on);
      lastTs = 0;
      if (playing) requestRender();
      else renderOnce(performance.now());
    },
    setSpeed(s) { playSpeed = Math.max(0.25, Math.min(4, Number(s) || 1)); },
    setMaxTick(m) { maxTick = Math.max(4, Number(m) || 12); },
    isPlaying() { return playing; },
    getTick() { return playTick; },
  };
}
