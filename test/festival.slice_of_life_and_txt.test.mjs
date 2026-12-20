// RED test: P1 Stage 3 - Slice-of-Life O(1) Q10000 lazy-decay daily simulator,
// Story spine -> Game-Theory trigger tree, and One-click casual TXT draft sandbox (zero pollution, strict UTF-8, byte-span verified).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDailyRhythmState,
  readDailyAttribute,
  applyDailyEvent,
  advanceStoryOrGame,
  parseCasualTxtToDraft,
} from '../src/core/slice_of_life.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('P1-S3-Z3 O(1) Q10000 lazy decay never drifts, never loops per minute, never mutates on read', () => {
  const s = createDailyRhythmState({ t0: 0 });
  const before = JSON.stringify(s);
  // Start vitality at 9000, baseline 5000, decay rate 2 per minute -> reaches 5000 at t=2000
  const s2 = applyDailyEvent(s, { attr: 'vitality', value: 9000, t: 0 });
  assert.equal(readDailyAttribute(s2, 'vitality', 0), 9000);
  assert.equal(readDailyAttribute(s2, 'vitality', 500), 8000);
  assert.equal(readDailyAttribute(s2, 'vitality', 2000), 5000);
  // Huge time jump O(1) stays clamped cleanly at baseline 5000!
  assert.equal(readDailyAttribute(s2, 'vitality', 1000000000), 5000);
  // Pure read never mutates input state
  assert.equal(JSON.stringify(s), before);
});

test('P1-S3-STORY-GAME spine stays DAILY on calm input, enters GAME extensive-form tree only on explicit guard', () => {
  const calm = advanceStoryOrGame({ hasConflict: false, slot: 'morning', trustBelief: 0.6 });
  assert.equal(calm.mode, 'DAILY');
  assert.ok(calm.ambientLine && calm.ambientLine.length > 0);

  const conflict = advanceStoryOrGame({ hasConflict: true, slot: 'dusk', trustBelief: 0.6, inviteId: 'inv_dusk_bard' });
  assert.equal(conflict.mode, 'GAME');
  assert.equal(conflict.tree.treeId, 'windblume_dusk_choice');
  assert.ok(Array.isArray(conflict.tree.moves) && conflict.tree.moves.length >= 2);
  assert.ok(conflict.tree.payoffs && typeof conflict.tree.payoffs.keep_promise === 'object');
});

test('P1-S3-Z4 casual TXT draft sandbox extracts verifiable spans, keeps unknown lines raw, rejects NUL/oversize', () => {
  const txt = [
    '删除存档',
    '黄昏：温迪想在广场弹一首新风之歌',
    '传闻：花店老板准备了额外风之花',
    '神秘人可能来了',
  ].join('\n');
  const draft = parseCasualTxtToDraft(txt);
  assert.equal(draft.ok, true);
  assert.equal(draft.schema, 'p1.txt_draft.v1');
  // Destructive/ambiguous lines MUST stay raw, never hallucinated into entities!
  assert.ok(draft.rawLines.some((l) => l.quote === '删除存档'));
  assert.ok(draft.rawLines.some((l) => l.quote === '神秘人可能来了'));
  // Recognizable structured lines produce exact quote spans pointing back into original UTF-8 text
  assert.ok(draft.proposals.some((p) => p.slot === 'dusk' && p.quote.includes('温迪')));
  assert.ok(draft.proposals.some((p) => p.kind === 'rumor' && p.quote.includes('花店')));

  // NUL byte rejected fail-closed
  const bad = parseCasualTxtToDraft('hello\0world');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_NUL_BYTE');
});

test('P1-S3-HTTP /api/festival/daily and /api/festival/txt-draft/{preview,confirm} work without polluting before confirm', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-s3-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const s0 = await (await fetch(`${base}/api/festival/state`)).json();
    const h0 = s0.worldHash;

    // Preview casual TXT MUST NOT mutate main festival worldHash!
    const prev = await (await fetch(`${base}/api/festival/txt-draft/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '晨光：琴邀请大家到广场校对诗签\n随便吐槽一句不影响主档' }),
    })).json();
    assert.equal(prev.ok, true);
    assert.equal(prev.proposals.length, 1);
    assert.equal(prev.rawLines.length, 1);
    const sAfterPrev = await (await fetch(`${base}/api/festival/state`)).json();
    assert.equal(sAfterPrev.worldHash, h0, 'preview must never mutate main save');

    // Confirm imports ONLY the verified proposal as an independent invite chunk!
    const conf = await (await fetch(`${base}/api/festival/txt-draft/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proposal: prev.proposals[0] }),
    })).json();
    assert.equal(conf.ok, true);
    assert.ok(conf.view.visibleInvites.some((i) => i.title.includes('琴')));

    // Daily rhythm endpoint works
    const daily = await (await fetch(`${base}/api/festival/daily?t=120`)).json();
    assert.equal(daily.ok, true);
    assert.equal(typeof daily.snapshot.vitality, 'number');
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
