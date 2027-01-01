// stage_compositor.js - Production Canvas2D layered film/RPG compositor.
// Single source of truth: imports keyframe_engine.mjs + render_arbiter.mjs + asset_pool.js.
// Upgrades:
//   - Byte-budgeted ImageBitmap VRAM pool (explicit bitmap.close(), refCount, lookahead prefetch, abort)
//   - Offscreen layer caches (bgCache / gradeCache) driven by dirty signatures (zero redundant redraws)
//   - EMA frame-time adaptive quality governor (auto-reduces particle density & swaps to low-mem budget)
//   - Authoritative external clock injection (AudioContext.currentTime) + background tab dt <= 0.1s clamp
//   - HiDPI devicePixelRatio scaling via ResizeObserver + idle stop when paused

import { evaluateFrameAtTick } from '/core/keyframe_engine.mjs';
import { arbitrateRenderClaims, computeFrameSignature } from '/core/render_arbiter.mjs';
import { createAssetPool } from '/asset_pool.js';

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

function collectLookaheadUrls(studioSnap, tick) {
  const urls = [];
  for (const p of studioSnap?.cube?.timelinePlacements || []) {
    if (p.startTick + p.duration < tick - 0.5 || p.startTick > tick + 3.0) continue;
    const b = p.refKind === 'bundle' ? studioSnap.cube?.facetBundles?.[p.refId] : null;
    for (const fr of b?.artFacet?.frames || []) {
      if (fr?.url && !urls.includes(fr.url)) urls.push(fr.url);
    }
  }
  return urls;
}

function makeOffscreen(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function createStageCompositor(canvas, { onFrame, getClockSeconds, debugOverlay = false } = {}) {
  const ctx = canvas.getContext('2d');
  const pool = createAssetPool();
  let bgCache = null;
  let bgSig = '';
  let gradeCache = null;
  let gradeSig = '';
  let particles = [];
  let rafId = 0;
  let lastClockSec = 0;
  let playing = false;
  let playSpeed = 1;
  let playTick = 0;
  let maxTick = 12;
  let studioSnap = null;
  let loop = true;
  let prevDoorCue = false;
  let logicalW = 860;
  let logicalH = 245;
  let dpr = 1;
  let resizeObs = null;
  let needsRedraw = true;

  // EMA frame-time adaptive quality governor
  let emaFrameMs = 8;
  let qualityTier = 'high'; // high | balanced | low

  function readClock() {
    if (typeof getClockSeconds === 'function') return getClockSeconds();
    return typeof performance !== 'undefined' ? performance.now() / 1000 : 0;
  }

  function syncCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    dpr = Math.min(qualityTier === 'low' ? 1 : 2, window.devicePixelRatio || 1);
    const w = Math.max(320, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    if (w !== logicalW || h !== logicalH || canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      logicalW = w;
      logicalH = h;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bgSig = '';
      gradeSig = '';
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

  function drawCover(targetCtx, src, w, h, alpha = 1) {
    const sw = src.width || src.naturalWidth || w;
    const sh = src.height || src.naturalHeight || h;
    const scale = Math.max(w / Math.max(1, sw), h / Math.max(1, sh));
    const dw = sw * scale;
    const dh = sh * scale;
    targetCtx.save();
    targetCtx.globalAlpha = alpha;
    targetCtx.drawImage(src, (w - dw) / 2, (h - dh) / 2, dw, dh);
    targetCtx.restore();
  }

  function drawMissingPlaceholder(targetCtx, url, w, h) {
    targetCtx.fillStyle = '#18141c';
    targetCtx.fillRect(0, 0, w, h);
    targetCtx.strokeStyle = 'rgba(248, 113, 113, 0.35)';
    targetCtx.lineWidth = 1;
    for (let x = -h; x < w + h; x += 24) {
      targetCtx.beginPath();
      targetCtx.moveTo(x, 0);
      targetCtx.lineTo(x + h, h);
      targetCtx.stroke();
    }
    targetCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    targetCtx.fillRect(w * 0.18, h * 0.38, w * 0.64, 54);
    targetCtx.fillStyle = '#fca5a5';
    targetCtx.font = '12px sans-serif';
    targetCtx.textAlign = 'center';
    targetCtx.fillText(`素材缺失或损坏：${String(url).split('/').pop()}（请在美术区补图）`, w / 2, h * 0.38 + 31);
    targetCtx.textAlign = 'left';
  }

  function ensureBgCache(w, h, brightness) {
    const sig = computeFrameSignature({ width: w, height: h, brightness: Math.round(brightness * 20) / 20 });
    if (bgCache && bgSig === sig) return bgCache;
    bgCache = bgCache || makeOffscreen(w, h);
    if (!bgCache) return null;
    bgCache.width = w;
    bgCache.height = h;
    const bctx = bgCache.getContext('2d');
    const bg = bctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, brightness > 0.72 ? '#1b2c46' : '#0b1220');
    bg.addColorStop(1, '#070b12');
    bctx.fillStyle = bg;
    bctx.fillRect(0, 0, w, h);
    bctx.fillStyle = '#0e1726';
    bctx.fillRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);
    bctx.strokeStyle = 'rgba(148,163,184,0.18)';
    bctx.lineWidth = 1.5;
    bctx.strokeRect(w * 0.12, h * 0.08, w * 0.76, h * 0.84);
    bgSig = sig;
    return bgCache;
  }

  function ensureGradeCache(w, h, tint, vigAlpha) {
    const sig = computeFrameSignature({ width: w, height: h, tint, vignette: Math.round(vigAlpha * 50) / 50 });
    if (gradeCache && gradeSig === sig) return gradeCache;
    gradeCache = gradeCache || makeOffscreen(w, h);
    if (!gradeCache) return null;
    gradeCache.width = w;
    gradeCache.height = h;
    const gctx = gradeCache.getContext('2d');
    gctx.clearRect(0, 0, w, h);
    gctx.fillStyle = tint;
    gctx.globalAlpha = 0.22;
    gctx.fillRect(0, 0, w, h);
    gctx.globalAlpha = 1;
    const vig = gctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.25, w / 2, h / 2, Math.max(w, h) * 0.72);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, `rgba(2, 6, 16, ${vigAlpha})`);
    gctx.fillStyle = vig;
    gctx.fillRect(0, 0, w, h);
    gradeSig = sig;
    return gradeCache;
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
    const startMs = typeof performance !== 'undefined' ? performance.now() : 0;
    const nowSec = readClock();
    // Strict dt clamp (<= 0.1s) prevents background tab resume from leaping across 10 cues.
    const dt = lastClockSec ? Math.min(0.1, Math.max(0, nowSec - lastClockSec)) : 0.016;
    lastClockSec = nowSec;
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
    const rawDensity = Math.max(8, Math.min(120, Number(pWeather.density?.value) || 48));
    const density = qualityTier === 'low' ? Math.max(8, Math.round(rawDensity * 0.4))
      : (qualityTier === 'balanced' ? Math.round(rawDensity * 0.7) : rawDensity);

    const frame = evaluateFrameAtTick(engState, playTick);
    // Build arbiter claims from overlapping active clips so competing backdrops never flicker.
    const claims = [];
    for (const p of studioSnap?.cube?.timelinePlacements || []) {
      if (playTick < p.startTick || playTick >= p.startTick + p.duration) continue;
      const b = p.refKind === 'bundle' ? studioSnap.cube?.facetBundles?.[p.refId] : null;
      const frs = b?.artFacet?.frames || [];
      const u = Math.max(0, Math.min(0.999, (playTick - p.startTick) / Math.max(0.5, p.duration)));
      const url = frs.length > 0 ? frs[Math.min(frs.length - 1, Math.floor(u * frs.length))]?.url : '';
      if (url) claims.push({ slot: 'backdrop', sourceId: p.id, trackId: p.trackId, startTick: p.startTick, url });
    }
    const arb = arbitrateRenderClaims(claims);
    const chosenUrl = arb.winners.backdrop?.url || frame.activeImageUrl;
    const hasDoorCue = frame.activeClips.some((c) => c.form === 'cutscene' || /门|开/.test(c.label || ''));
    const weatherMode = weatherModeOv !== 'auto' ? weatherModeOv : frame.weather.mode;

    // Lookahead prefetch & pin active frame URLs so VRAM eviction never drops visible textures
    const lookUrls = collectLookaheadUrls(studioSnap, playTick);
    pool.prefetch(lookUrls, () => requestRender());
    const { prevUrl, blend } = resolvePrevFrameUrl(engState, playTick);
    pool.pinFrameUrls([chosenUrl, prevUrl].filter(Boolean));

    ctx.save();
    ctx.clearRect(0, 0, w, h);

    // 1. Cached offscreen backdrop
    const cachedBg = ensureBgCache(w, h, frame.lighting.brightness);
    if (cachedBg) ctx.drawImage(cachedBg, 0, 0);

    if (compOn) {
      const shakeAmt = shakeOn ? frame.camera.shake : 0;
      const shx = shakeAmt > 0 && playing ? Math.sin(ts * 0.05) * shakeAmt : 0;
      const shy = shakeAmt > 0 && playing ? Math.cos(ts * 0.065) * shakeAmt * 0.6 : 0;
      ctx.translate(w / 2 + shx, h / 2 + shy);
      ctx.scale(frame.camera.zoom, frame.camera.zoom);
      ctx.translate(-w / 2, -h / 2);
    }

    // 2. Active bitmap frame (cross-dissolve or missing placeholder) OR architectural double-door
    const imgStatus = chosenUrl ? pool.getStatus(chosenUrl) : 'none';
    const curBmp = chosenUrl ? pool.get(chosenUrl, () => requestRender()) : null;
    if (chosenUrl && (imgStatus === 'missing' || imgStatus === 'err')) {
      drawMissingPlaceholder(ctx, chosenUrl, w, h);
    } else if (curBmp) {
      const prevBmp = prevUrl ? pool.get(prevUrl, () => requestRender()) : null;
      if (prevBmp && blend > 0.01) {
        drawCover(ctx, prevBmp, w, h, 0.94);
        drawCover(ctx, curBmp, w, h, Math.min(0.94, 1 - blend));
      } else {
        drawCover(ctx, curBmp, w, h, 0.94);
      }
    } else {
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

    // 3. Foreground actor silhouette / presence layer (elevated above subtitle bar)
    if (frame.actor) {
      const ax = w * 0.84;
      const ay = h * 0.54;
      ctx.save();
      ctx.globalAlpha = frame.actor.defenseActive ? 0.92 : 0.68;
      ctx.fillStyle = frame.actor.defenseActive ? '#f59e0b' : '#60a5fa';
      ctx.beginPath();
      ctx.arc(ax, ay - 22, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(ax, ay + 12, 20, 24, 0, Math.PI, 0);
      ctx.fill();
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${frame.actor.name}${frame.actor.defenseActive ? ' · 防御' : ''}`, ax, ay + 28);
      ctx.restore();
    }

    // 4. Weather particles (density governed by EMA adaptive tier)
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

    // 5. Cached offscreen tint + vignette grade
    const vigAlpha = Math.min(0.88, vigBase * 0.55 + frame.lighting.vignette * 0.5);
    const cachedGrade = ensureGradeCache(w, h, frame.lighting.tint, vigAlpha);
    if (cachedGrade) ctx.drawImage(cachedGrade, 0, 0);
    if (frame.mask.fadeBlack > 0.01) {
      ctx.fillStyle = `rgba(0,0,0,${frame.mask.fadeBlack})`;
      ctx.fillRect(0, 0, w, h);
    }

    // 6. Telemetry (hidden by default; opt-in debugOverlay), conflict badge & subtitle bar
    const poolStats = pool.getStats();
    if (debugOverlay) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
      ctx.fillRect(10, 10, 340, 24);
      ctx.fillStyle = qualityTier === 'low' ? '#fde68a' : '#93c5fd';
      ctx.font = '11px sans-serif';
      ctx.fillText(
        `t=${playTick.toFixed(2)} ${frame.camera.zoom.toFixed(2)}x ${weatherMode} · VRAM ${poolStats.usedMB}/${poolStats.maxMB}MB · ${qualityTier}`,
        18,
        26,
      );
    }
    if (arb.conflicts.length > 0) {
      ctx.fillStyle = 'rgba(217, 119, 6, 0.85)';
      ctx.fillRect(10, 38, 168, 20);
      ctx.fillStyle = '#fff';
      ctx.fillText(`图层争抢 ${arb.conflicts.length} 处（已仲裁）`, 18, 52);
    }
    if (frame.activeImageLabel) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.8)';
      ctx.fillRect(w - 196, 10, 186, 24);
      ctx.fillStyle = '#fde68a';
      ctx.fillText(`画面帧：${frame.activeImageLabel}`, w - 188, 26);
    }
    if (frame.subtitle) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.8)';
      ctx.fillRect(w * 0.06, h - 42, w * 0.88, 32);
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.45)';
      ctx.strokeRect(w * 0.06, h - 42, w * 0.88, 32);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '13px sans-serif';
      ctx.fillText(frame.subtitle, w * 0.08, h - 22);
    }

    // Update EMA frame duration & adaptive quality governor
    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : 0) - startMs;
    emaFrameMs = emaFrameMs * 0.85 + elapsedMs * 0.15;
    if (emaFrameMs > 28 && qualityTier !== 'low') {
      qualityTier = 'low';
      pool.setLowMemoryMode(true);
    } else if (emaFrameMs > 18 && qualityTier === 'high') {
      qualityTier = 'balanced';
    } else if (emaFrameMs < 10 && qualityTier !== 'high') {
      qualityTier = 'high';
      pool.setLowMemoryMode(false);
    }

    const enteredDoor = hasDoorCue && !prevDoorCue;
    prevDoorCue = hasDoorCue;
    if (typeof onFrame === 'function') {
      onFrame({ tick: playTick, frame, enteredDoor, playing, weatherMode, qualityTier, poolStats, conflicts: arb.conflicts });
    }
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
      pool.dispose();
    },
    setStudio(snap) { studioSnap = snap; requestRender(); },
    setPlayhead(t) { playTick = Math.max(0, Math.min(maxTick, Number(t) || 0)); requestRender(); },
    setPlaying(on) {
      playing = Boolean(on);
      lastClockSec = 0;
      if (playing) requestRender();
      else renderOnce(performance.now());
    },
    setSpeed(s) { playSpeed = Math.max(0.25, Math.min(4, Number(s) || 1)); },
    setMaxTick(m) { maxTick = Math.max(4, Number(m) || 12); },
    isPlaying() { return playing; },
    getTick() { return playTick; },
    getStats() { return { qualityTier, emaFrameMs: Math.round(emaFrameMs * 10) / 10, pool: pool.getStats() }; },
  };
}
