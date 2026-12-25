// stage_audio.js - Zero-dependency procedural Web Audio foley & ambience synthesizer.
// Provides real browser audio feedback driven by Scene/Iceberg/Keyframe state:
//   rain / snow wind ambience, iron door creak, alert low pulse, click/chime cues, global mute.
// Strictly honors core_audio_foley plugin enabled/muted/volume params.

export function createStageAudio() {
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let ambienceNode = null;
  let ambienceGain = null;
  let muted = false;
  let volume = 0.35;

  function ensureCtx() {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) {
      ctx = new AudioCtx();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : volume;
      master.connect(ctx.destination);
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

  function setConfig({ muted: m, volume: v } = {}) {
    if (m !== undefined) muted = Boolean(m);
    if (Number.isFinite(Number(v))) volume = Math.max(0, Math.min(1, Number(v)));
    if (master) master.gain.value = muted ? 0 : volume;
    if (muted && ambienceGain) ambienceGain.gain.value = 0;
  }

  function updateAmbience(mode = 'dust', intensity = 0.3) {
    if (muted) return;
    const c = ensureCtx();
    if (!c || !noiseBuf) return;
    if (mode !== 'rain' && mode !== 'snow') {
      if (ambienceGain) ambienceGain.gain.setTargetAtTime(0, c.currentTime, 0.25);
      return;
    }
    if (!ambienceNode) {
      const src = c.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      const filter = c.createBiquadFilter();
      filter.type = mode === 'rain' ? 'bandpass' : 'lowpass';
      filter.frequency.value = mode === 'rain' ? 1400 : 480;
      filter.Q.value = mode === 'rain' ? 0.9 : 1.4;
      ambienceGain = c.createGain();
      ambienceGain.gain.value = 0;
      src.connect(filter);
      filter.connect(ambienceGain);
      ambienceGain.connect(master);
      src.start();
      ambienceNode = { src, filter };
    } else {
      ambienceNode.filter.type = mode === 'rain' ? 'bandpass' : 'lowpass';
      ambienceNode.filter.frequency.setTargetAtTime(mode === 'rain' ? 1400 : 480, c.currentTime, 0.2);
    }
    const target = Math.max(0.02, Math.min(0.18, Number(intensity) * 0.16));
    ambienceGain.gain.setTargetAtTime(target, c.currentTime, 0.2);
  }

  function playDoorCreak() {
    if (muted) return;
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
    g.connect(master);
    osc.start();
    osc.stop(c.currentTime + 0.65);
  }

  function playPulse() {
    if (muted) return;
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
    g.connect(master);
    osc.start();
    osc.stop(c.currentTime + 0.48);
  }

  function playTickClick() {
    if (muted) return;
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
    g.connect(master);
    osc.start();
    osc.stop(c.currentTime + 0.06);
  }

  function dispose() {
    if (ambienceNode?.src) {
      try { ambienceNode.src.stop(); } catch {}
    }
    ambienceNode = null;
    if (ctx) {
      try { ctx.close(); } catch {}
    }
    ctx = null;
  }

  return { setConfig, updateAmbience, playDoorCreak, playPulse, playTickClick, dispose };
}
