import test from 'node:test';
import assert from 'node:assert/strict';
import { createStageAudio } from '../src/ui/static/stage_audio.js';

test('default status', () => {
  const a = createStageAudio();
  const s = a.getAudioStatus();
  assert.equal(s.ready, false);
  assert.equal(s.activeVoices, 0);
  assert.equal(s.maxVoices, 8);
  assert.equal(s.muted, false);
  assert.equal(s.bgmPlaying, false);
  assert.equal(s.duckingActive, false);
  assert.deepEqual(s.buses, { master: 0.7, bgm: 0.6, sfx: 0.8, ambience: 0.5 });
  assert.deepEqual(s.busMuted, { master: false, bgm: false, sfx: false, ambience: false });
  a.dispose();
});

test('setBusGain clamps and ignores invalid', () => {
  const a = createStageAudio();
  a.setBusGain('sfx', -0.5);
  assert.equal(a.getAudioStatus().buses.sfx, 0);
  a.setBusGain('sfx', 2.5);
  assert.equal(a.getAudioStatus().buses.sfx, 1);
  a.setBusGain('sfx', 0.4);
  a.setBusGain('sfx', NaN);
  assert.equal(a.getAudioStatus().buses.sfx, 0.4);
  a.setBusGain('nope', 0.1);
  assert.equal(Object.hasOwn(a.getAudioStatus().buses, 'nope'), false);
  a.dispose();
});

test('setBusMuted toggles and ignores unknown', () => {
  const a = createStageAudio();
  a.setBusMuted('bgm', true);
  assert.equal(a.getAudioStatus().busMuted.bgm, true);
  a.setBusMuted('bgm', false);
  assert.equal(a.getAudioStatus().busMuted.bgm, false);
  a.setBusMuted('nope', true);
  assert.equal(Object.hasOwn(a.getAudioStatus().busMuted, 'nope'), false);
  a.dispose();
});

test('playDoorCreak ducks without AudioContext; dispose clears', () => {
  const a = createStageAudio();
  a.playDoorCreak();
  assert.equal(a.getAudioStatus().duckingActive, true);
  a.dispose();
  assert.equal(a.getAudioStatus().duckingActive, false);
});

test('playPulse / playTickClick safe and obey muted', () => {
  const a = createStageAudio();
  a.playPulse();
  assert.equal(a.getAudioStatus().duckingActive, true);
  a.dispose();
  a.playTickClick();
  assert.equal(a.getAudioStatus().duckingActive, true);
  a.dispose();
  a.setConfig({ muted: true });
  a.playPulse();
  a.playTickClick();
  a.playDoorCreak();
  assert.equal(a.getAudioStatus().duckingActive, false);
  assert.equal(a.getAudioStatus().muted, true);
  a.dispose();
});

test('master bus scales/mutes Web Audio master gain; bgmBus not double-multiplied', () => {
  const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const mkGain = () => ({ gain: param(), connect() {} });
  const gains = [];
  class FakeCtx {
    constructor() { this.state = 'running'; this.sampleRate = 8; this.destination = {}; this.currentTime = 0; }
    createGain() { const g = mkGain(); gains.push(g); return g; }
    createBuffer(_c, len) { return { getChannelData: () => new Float32Array(len) }; }
    createOscillator() { return { frequency: param(), connect() {}, start() {}, stop() {} }; }
    createBiquadFilter() { return { frequency: param(), Q: param(), connect() {} }; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  const prev = globalThis.window;
  globalThis.window = { AudioContext: FakeCtx };
  try {
    const a = createStageAudio();
    a.setConfig({ volume: 0.5 });
    a.setBusGain('master', 0.4);
    a.playDoorCreak(); // creates ctx; first gain = master, second = bgmBus
    const [master, bgmBus] = gains;
    const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-9, `${x} != ${y}`);
    a.setBusGain('master', 0.4);
    near(master.gain.value, 0.5 * 0.4);
    near(bgmBus.gain.value, 0.6 * 0.35); // ducking active, no master factor
    a.setBusMuted('master', true);
    assert.equal(master.gain.value, 0);
    assert.equal(bgmBus.gain.value, 0);
    a.setBusMuted('master', false);
    near(master.gain.value, 0.2);
    a.dispose();
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
});
