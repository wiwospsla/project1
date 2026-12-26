// stage_audio.js - Production Web Audio foley, ambience & local audio file rail.
// Guarantees:
//   - Per-cue cooldown (180ms) prevents harsh rapid-fire clipping while scrubbing
//   - Global polyphony cap (8 concurrent voices) evicts oldest voice gracefully
//   - Single authoritative AudioContext.currentTime clock for A/V lock
//   - Supports real user-uploaded local audio files (mp3/ogg/wav) via URL playback

const MIN_CUE_COOLDOWN_MS = 180;
const MAX_ACTIVE_VOICES = 8;

export function createStageAudio() {
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let ambienceNode = null;
  let ambienceGain = null;
  let bgmEl = null;
  let bgmUrl = '';
  let muted = false;
  let volume = 0.35;
  let activeVoices = []; // Array<{ stopAt, node }>
  const buses = { master: 0.7, bgm: 0.6, sfx: 0.8, ambience: 0.5 };
  const busMuted = { master: false, bgm: false, sfx: false, ambience: false };
  const ducking = { active: false, depth: 0.35, holdMs: 320 };
  let duckTimer = null;
  let bgmBus = null;
  let sfxBus = null;
  let ambienceBus = null;
  const lastCueTs = new Map();

  function ensureCtx() {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) {
      ctx = new AudioCtx();
      master = ctx.createGain();
      master.gain.value = muted || busMuted.master ? 0 : volume * buses.master;
      master.connect(ctx.destination);
      bgmBus = ctx.createGain();
      sfxBus = ctx.createGain();
      ambienceBus = ctx.createGain();
      for (const b of [bgmBus, sfxBus, ambienceBus]) b.connect(master);
      applyBusGains();
      const len = ctx.sampleRate * 2;
      noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i += 1) data[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  // bgmBus feeds master (which already applies volume * buses.master).
  function bgmBusGain() {
    if (muted || busMuted.master || busMuted.bgm) return 0;
    return buses.bgm * (ducking.active ? ducking.depth : 1);
  }

  // bgmEl bypasses the Web Audio graph, so apply volume and master explicitly.
  function effectiveBgmGain() {
    return bgmBusGain() * volume * buses.master;
  }

  function applyBusGains() {
    if (master) master.gain.value = muted || busMuted.master ? 0 : volume * buses.master;
    if (bgmBus) bgmBus.gain.value = bgmBusGain();
    if (sfxBus) sfxBus.gain.value = busMuted.sfx ? 0 : buses.sfx;
    if (ambienceBus) ambienceBus.gain.value = busMuted.ambience ? 0 : buses.ambience;
    if (bgmEl) bgmEl.volume = effectiveBgmGain();
  }

  function setBusGain(busName, value) {
    if (!Object.prototype.hasOwnProperty.call(buses, busName)) return;
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    buses[busName] = Math.max(0, Math.min(1, v));
    applyBusGains();
  }

  function setBusMuted(busName, flag) {
    if (!Object.prototype.hasOwnProperty.call(busMuted, busName)) return;
    busMuted[busName] = Boolean(flag);
    applyBusGains();
  }

  function clearDuckTimer() {
    if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
  }

  function triggerDuck(depth = 0.35, holdMs = 320) {
    if (muted || busMuted.master) return;
    const d = Number(depth);
    const h = Number(holdMs);
    ducking.depth = Number.isFinite(d) ? Math.max(0, Math.min(1, d)) : 0.35;
    ducking.holdMs = Number.isFinite(h) ? Math.max(0, h) : 320;
    ducking.active = true;
    applyBusGains();
    clearDuckTimer();
    duckTimer = setTimeout(() => {
      duckTimer = null;
      ducking.active = false;
      applyBusGains();
    }, ducking.holdMs);
    if (duckTimer && typeof duckTimer.unref === 'function') duckTimer.unref();
  }

  function canPlayCue(key) {
    if (muted) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const prev = lastCueTs.get(key) ?? -1e9;
    if (now - prev < MIN_CUE_COOLDOWN_MS) return false;
    lastCueTs.set(key, now);
    return true;
  }

  function registerVoice(node, durationSec) {
    const t = ctx ? ctx.currentTime : 0;
    activeVoices = activeVoices.filter((v) => v.stopAt > t);
    while (activeVoices.length >= MAX_ACTIVE_VOICES) {
      const oldest = activeVoices.shift();
      try { oldest.node.stop(); } catch {}
    }
    activeVoices.push({ node, stopAt: t + durationSec });
  }

  function getClockSeconds() {
    if (ctx && ctx.state === 'running') return ctx.currentTime;
    return typeof performance !== 'undefined' ? performance.now() / 1000 : 0;
  }

  function setConfig({ muted: m, volume: v } = {}) {
    if (m !== undefined) muted = Boolean(m);
    if (Number.isFinite(Number(v))) volume = Math.max(0, Math.min(1, Number(v)));
    applyBusGains();
    if (muted && ambienceGain) ambienceGain.gain.value = 0;
  }

  function updateAmbience(mode = 'dust', intensity = 0.3) {
    if (muted || !ctx || ctx.state !== 'running') return;
    if (!noiseBuf) return;
    if (mode !== 'rain' && mode !== 'snow') {
      if (ambienceGain) ambienceGain.gain.setTargetAtTime(0, ctx.currentTime, 0.25);
      return;
    }
    if (!ambienceNode) {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = mode === 'rain' ? 'bandpass' : 'lowpass';
      filter.frequency.value = mode === 'rain' ? 1400 : 480;
      filter.Q.value = mode === 'rain' ? 0.9 : 1.4;
      ambienceGain = ctx.createGain();
      ambienceGain.gain.value = 0;
      src.connect(filter);
      filter.connect(ambienceGain);
      ambienceGain.connect(ambienceBus || master);
      src.start();
      ambienceNode = { src, filter };
    } else {
      ambienceNode.filter.type = mode === 'rain' ? 'bandpass' : 'lowpass';
      ambienceNode.filter.frequency.setTargetAtTime(mode === 'rain' ? 1400 : 480, ctx.currentTime, 0.2);
    }
    const target = Math.max(0.02, Math.min(0.18, Number(intensity) * 0.16));
    ambienceGain.gain.setTargetAtTime(target, ctx.currentTime, 0.2);
  }

  // Local uploaded audio file rail (BGM / custom SFX URLs)
  let crossfading = false;
  let fadeTimers = [];

  function clearFadeTimer(t) {
    clearInterval(t);
    fadeTimers = fadeTimers.filter((x) => x !== t);
  }

  // Step an <audio> element's volume from its current value to targetFn() over ms; onDone runs at the end.
  function fadeEl(el, targetFn, ms, onDone) {
    const steps = Math.max(1, Math.round(ms / 30));
    const from = Number(el.volume) || 0;
    let i = 0;
    const t = setInterval(() => {
      i += 1;
      const k = Math.min(1, i / steps);
      try { el.volume = Math.max(0, Math.min(1, from + (targetFn() - from) * k)); } catch { /* ignore */ }
      if (k >= 1) { clearFadeTimer(t); if (onDone) onDone(); }
    }, 30);
    t.unref?.();
    fadeTimers.push(t);
    return t;
  }

  function fadeOutAndPause(el, ms) {
    if (!el) return;
    if (ms <= 0) { try { el.pause(); } catch { /* ignore */ } return; }
    fadeEl(el, () => 0, ms, () => {
      try { el.pause(); } catch { /* ignore */ }
      if (fadeTimers.length === 0) crossfading = false;
    });
  }

  function setBgmUrl(url = '', playing = false, { fadeMs = 600 } = {}) {
    if (typeof Audio === 'undefined') return;
    const clean = String(url || '').trim();
    const ms = Math.max(0, Number(fadeMs) || 0);
    if (!clean) {
      if (bgmEl) { crossfading = ms > 0; fadeOutAndPause(bgmEl, ms); bgmEl = null; bgmUrl = ''; }
      return;
    }
    if (clean !== bgmUrl) {
      const old = bgmEl;
      if (old) { crossfading = ms > 0; fadeOutAndPause(old, ms); }
      bgmEl = new Audio(clean);
      bgmEl.loop = true;
      bgmEl.volume = ms > 0 ? 0 : effectiveBgmGain();
      bgmUrl = clean;
      if (playing && !muted) {
        bgmEl.play().catch(() => {});
        if (ms > 0) {
          const cur = bgmEl;
          fadeEl(cur, () => effectiveBgmGain(), ms, () => { if (fadeTimers.length === 0) crossfading = false; });
        }
      } else bgmEl.pause();
      return;
    }
    if (playing && !muted) bgmEl.play().catch(() => {});
    else bgmEl.pause();
  }

  // Smooth scene-exit fade of the current BGM (keeps the element so it can resume).
  function playFadeOut(ms = 400) {
    if (!bgmEl) return;
    crossfading = true;
    fadeOutAndPause(bgmEl, Math.max(0, Number(ms) || 0));
  }

  function playDoorCreak() {
    if (!canPlayCue('door')) return;
    triggerDuck(0.35, 360);
    const c = ensureCtx();
    if (!c) return;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(160, c.currentTime);
    osc.frequency.exponentialRampToValueAtTime(72, c.currentTime + 0.55);
    const flt = c.createBiquadFilter();
    flt.type = 'bandpass';
    flt.frequency.value = 340;
    flt.Q.value = 6;
    g.gain.setValueAtTime(0.001, c.currentTime);
    g.gain.linearRampToValueAtTime(0.24, c.currentTime + 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.62);
    osc.connect(flt);
    flt.connect(g);
    g.connect(sfxBus || master);
    registerVoice(osc, 0.65);
    osc.start();
    osc.stop(c.currentTime + 0.65);
  }

  function playPulse() {
    if (!canPlayCue('pulse')) return;
    triggerDuck(0.4, 300);
    const c = ensureCtx();
    if (!c) return;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(92, c.currentTime);
    osc.frequency.exponentialRampToValueAtTime(48, c.currentTime + 0.4);
    g.gain.setValueAtTime(0.001, c.currentTime);
    g.gain.linearRampToValueAtTime(0.32, c.currentTime + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.45);
    osc.connect(g);
    g.connect(sfxBus || master);
    registerVoice(osc, 0.48);
    osc.start();
    osc.stop(c.currentTime + 0.48);
  }

  function playTickClick() {
    if (!canPlayCue('click')) return;
    triggerDuck(0.8, 120);
    const c = ensureCtx();
    if (!c) return;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(520, c.currentTime);
    osc.frequency.exponentialRampToValueAtTime(260, c.currentTime + 0.045);
    g.gain.setValueAtTime(0.14, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.055);
    osc.connect(g);
    g.connect(sfxBus || master);
    registerVoice(osc, 0.06);
    osc.start();
    osc.stop(c.currentTime + 0.06);
  }

  function dispose() {
    clearDuckTimer();
    ducking.active = false;
    for (const t of fadeTimers) clearInterval(t);
    fadeTimers = [];
    crossfading = false;
    if (bgmEl) { bgmEl.pause(); bgmEl = null; }
    for (const v of activeVoices) { try { v.node.stop(); } catch {} }
    activeVoices = [];
    if (ambienceNode?.src) { try { ambienceNode.src.stop(); } catch {} }
    ambienceNode = null;
    if (ctx) { try { ctx.close(); } catch {} }
    ctx = null;
    master = null;
    bgmBus = null;
    sfxBus = null;
    ambienceBus = null;
  }

  function getStats() {
    const t = ctx ? ctx.currentTime : 0;
    const live = activeVoices.filter((v) => v.stopAt > t).length;
    return { activeVoices: live, maxVoices: MAX_ACTIVE_VOICES, cooldownMs: MIN_CUE_COOLDOWN_MS, hasBgm: Boolean(bgmUrl) };
  }

  function getAudioStatus() {
    const t = ctx ? ctx.currentTime : 0;
    const live = activeVoices.filter((v) => v.stopAt > t).length;
    return {
      ready: Boolean(ctx), clockSec: getClockSeconds(), activeVoices: live, maxVoices: MAX_ACTIVE_VOICES,
      muted, bgmPlaying: Boolean(bgmEl && !bgmEl.paused), buses: { ...buses }, busMuted: { ...busMuted },
      duckingActive: ducking.active, crossfading,
    };
  }

  return {
    setBusGain, setBusMuted, triggerDuck, getAudioStatus,
    setConfig, updateAmbience, setBgmUrl, playFadeOut, getClockSeconds,
    playDoorCreak, playPulse, playTickClick, getStats, dispose,
  };
}
