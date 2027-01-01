import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ALLOWED_OPS,
  collectActorBubbles,
} from '../src/core/life_bubbles.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const SPLIT_RE = new RegExp('\\r?\\n');

function makeInviteActor(invitation) {
  return {
    id: 'venti',
    name: '温迪',
    location: '风花广场',
    activity: '调弦',
    invitation,
    activeTasks: [],
    scheduleTasks: [],
    timeline: [],
    lifeLog: [],
  };
}

test('ALLOWED_OPS includes answerInvite', () => {
  assert.ok(ALLOWED_OPS instanceof Set);
  assert.ok(ALLOWED_OPS.has('answerInvite'));
});

test('open invitation emits accept and decline answerInvite actions with inviteId', () => {
  const snap = makeInviteActor({
    id: 'inv_r10_1',
    status: 'open',
    interactionId: 'train_skill',
    label: '再练一段',
  });
  const bubbles = collectActorBubbles(snap);
  const invBubble = bubbles.find((b) => b.kind === 'invitation');
  assert.ok(invBubble, 'expected invitation bubble');

  const answers = invBubble.actions.filter((a) => a.op === 'answerInvite');
  assert.equal(answers.length, 2, 'expected accept and decline answerInvite actions');

  const acceptAct = answers.find((a) => a.payload.accept === true);
  const declineAct = answers.find((a) => a.payload.accept === false);
  assert.ok(acceptAct, 'expected accept action');
  assert.ok(declineAct, 'expected decline action');
  assert.deepEqual(acceptAct.payload, { actorId: 'venti', inviteId: 'inv_r10_1', accept: true });
  assert.deepEqual(declineAct.payload, { actorId: 'venti', inviteId: 'inv_r10_1', accept: false });

  assert.ok(invBubble.actions.some((a) => a.op === 'talk'));
  assert.ok(invBubble.actions.some((a) => a.op === 'plan'));
});

test('open invitation without id does not fabricate answerInvite actions', () => {
  const snap = makeInviteActor({
    status: 'open',
    label: '陪坐一会儿',
  });
  const bubbles = collectActorBubbles(snap);
  const invBubble = bubbles.find((b) => b.kind === 'invitation');
  assert.ok(invBubble, 'expected invitation bubble');
  const answers = invBubble.actions.filter((a) => a.op === 'answerInvite');
  assert.equal(answers.length, 0, 'must not fabricate inviteId when missing');
});

test('all emitted bubble action ops are in ALLOWED_OPS', () => {
  const snap = {
    id: 'jean',
    name: '琴',
    location: '骑士团总部',
    activity: '审阅公文',
    invitation: {
      id: 'inv_jean_1',
      status: 'open',
      interactionId: 'tend_quiet',
      label: '喝杯茶',
    },
    activeTasks: [
      { id: 't1', title: '巡查城门', status: 'due', effectiveStatus: 'due', dueNow: true },
    ],
    timeline: [
      { id: 'm1', kind: 'memory', text: '收到一份安柏的巡逻报告', visibility: 'public' },
      { id: 'a1', kind: 'life', text: '整理桌上的文件', visibility: 'public' },
    ],
  };
  const bubbles = collectActorBubbles(snap, { waiting: '等待你的决定', maxBubbles: 10 });
  assert.ok(bubbles.length >= 3);
  for (const b of bubbles) {
    assert.ok(Array.isArray(b.actions));
    for (const act of b.actions) {
      assert.ok(ALLOWED_OPS.has(act.op), `op not in ALLOWED_OPS: ${act.op}`);
      assert.ok(act.payload && typeof act.payload === 'object');
    }
  }
});

test('life_panel.js renders bubble actions with data attributes and today block', () => {
  const src = readFileSync(resolve(ROOT, 'src/ui/static/life_panel.js'), 'utf8');
  assert.ok(src.includes('data-bubble-kind'), 'missing data-bubble-kind');
  assert.ok(src.includes('data-bubble-op'), 'missing data-bubble-op');
  assert.ok(src.includes('data-bubble-actor'), 'missing data-bubble-actor');
  assert.match(src, /request\(\{\s*\.\.\.action\.payload,\s*op:\s*action\.op\s*\}\)/);
  assert.ok(src.includes('state.today'), 'missing state.today rendering');
  assert.ok(src.includes('slotLabel'), 'missing slotLabel in today rendering');
  assert.ok(src.includes('dueTasks'), 'missing dueTasks count in today rendering');
  assert.ok(src.includes('counts.actors'), 'missing actors count in today rendering');
  assert.ok(src.includes('counts.bubbles'), 'missing bubbles count in today rendering');
  assert.ok(src.includes('今日生活'), 'missing 今日生活 label');
});

test('new test file stays within 140 columns per line', () => {
  const src = readFileSync(resolve(ROOT, 'test/r9_life_bubble_ui.test.mjs'), 'utf8');
  src.split(SPLIT_RE).forEach((line, idx) => {
    assert.ok(line.length <= 140, `r9_life_bubble_ui.test.mjs:${idx + 1} exceeds 140 cols (${line.length})`);
  });
});
