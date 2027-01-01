import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BUBBLE_KINDS,
  collectActorBubbles,
  buildTodayView,
} from '../src/core/life_bubbles.mjs';
import { lifeSnapshot, DAY_SLOT_LABELS, slotForLifeTick } from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';

const ALLOWED_OPS = new Set([
  'step', 'localStep', 'soloStep', 'talk', 'request', 'plan',
  'saveTask', 'toggleTask', 'deferTask', 'cancelTask', 'reopenTask', 'deleteTask',
  'recordMemory', 'scheduleDuty', 'cancelDuty',
]);
const KIND_ORDER = new Map(BUBBLE_KINDS.map((k, i) => [k, i]));
const ROOT = resolve(import.meta.dirname, '..');

function makeRichActorSnap() {
  return {
    id: 'venti',
    name: '温迪',
    location: '风花广场',
    sceneId: 'windblume_plaza',
    currentSlot: 'morning',
    activity: '在喷泉旁调弦',
    reason: '按自己的节奏',
    bubble: {
      tone: 'invite',
      speaker: '温迪',
      text: '刚才那一段，我还想和你再练一次。现在有空吗？',
    },
    invitation: {
      id: 'inv_1',
      status: 'open',
      interactionId: 'train_skill',
      label: '再练一段',
    },
    activeTasks: [
      {
        id: 't_ready',
        title: '整理歌谱',
        slot: 'dusk',
        status: 'ready',
        effectiveStatus: 'ready',
        dueNow: false,
      },
      {
        id: 't_due_b',
        title: '给酒馆送诗稿',
        slot: 'morning',
        status: 'due',
        effectiveStatus: 'due',
        dueNow: true,
      },
      {
        id: 't_due_a',
        title: '调试琴弦',
        slot: 'morning',
        status: 'due',
        effectiveStatus: 'due',
        dueNow: true,
      },
    ],
    scheduleTasks: [],
    timeline: [
      { id: 'mem_1', kind: 'memory', text: '在广场听见有人哼唱旧歌谣', visibility: 'public' },
      { id: 'act_1', kind: 'life', text: '整理好诗稿并坐在喷泉边休息', visibility: 'public' },
    ],
    lifeLog: [],
    nextStepPreview: {
      activity: '去风起地散步',
      sourceRef: 'preview:1',
    },
  };
}

test('collectActorBubbles returns ordered multi-kind bubbles with valid action ops', () => {
  const snap = makeRichActorSnap();
  const bubbles = collectActorBubbles(snap, { waiting: '等待你的选择 · 议事请求', maxBubbles: 6 });

  assert.ok(bubbles.length >= 3, 'expected at least 3 bubbles');
  const kinds = new Set(bubbles.map((b) => b.kind));
  assert.ok(kinds.size >= 3, 'expected at least 3 distinct bubble kinds');
  assert.ok(kinds.has('invitation'));
  assert.ok(kinds.has('task'));
  assert.ok(kinds.has('activity'));

  for (let i = 0; i < bubbles.length; i += 1) {
    const b = bubbles[i];
    assert.ok(BUBBLE_KINDS.includes(b.kind), `invalid kind: ${b.kind}`);
    assert.equal(typeof b.id, 'string');
    assert.equal(typeof b.tone, 'string');
    assert.equal(typeof b.speaker, 'string');
    assert.equal(typeof b.text, 'string');
    assert.ok(b.text.length > 0);
    assert.equal(typeof b.sourceRef, 'string');
    assert.ok(Array.isArray(b.actions) && b.actions.length > 0);
    for (const act of b.actions) {
      assert.ok(ALLOWED_OPS.has(act.op), `unexpected op: ${act.op}`);
      assert.equal(typeof act.label, 'string');
      assert.equal(typeof act.payload, 'object');
      assert.ok(act.payload !== null);
    }
    if (i > 0) {
      const prev = bubbles[i - 1];
      const prevRank = KIND_ORDER.get(prev.kind);
      const curRank = KIND_ORDER.get(b.kind);
      assert.ok(prevRank <= curRank, `bad kind order: ${prev.kind} before ${b.kind}`);
      if (prevRank === curRank) {
        assert.ok(prev.id.localeCompare(b.id) <= 0, `bad id order: ${prev.id} before ${b.id}`);
      }
    }
  }

  const taskIds = bubbles.filter((b) => b.kind === 'task').map((b) => b.id);
  assert.deepEqual(taskIds, [
    'task:0_due:t_due_a',
    'task:0_due:t_due_b',
    'task:1_ready:t_ready',
  ]);
});

test('collectActorBubbles is deterministic and JSON round-trip stable', () => {
  const snap = makeRichActorSnap();
  const a = collectActorBubbles(snap, { waiting: '有尚未处理的博弈' });
  const b = collectActorBubbles(snap, { waiting: '有尚未处理的博弈' });
  assert.deepEqual(a, b);
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
  assert.equal(a.length, 5);
});

test('collectActorBubbles falls back to idle bubble when actor has no active signals', () => {
  const bubbles = collectActorBubbles({
    id: 'flora',
    name: '芙萝拉',
    location: '花店',
    activity: '自由活动',
    bubble: { tone: 'idle', speaker: '芙萝拉', text: '在花店安静地待着。' },
  });
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].kind, 'idle');
  assert.equal(bubbles[0].actions[0].op, 'soloStep');
});

test('buildTodayView aggregates counts consistently with entries and slot labels', () => {
  const rich = makeRichActorSnap();
  const idle = {
    id: 'flora',
    name: '芙萝拉',
    location: '花店',
    currentSlot: 'afternoon',
    activity: '打理花束',
    activeTasks: [],
  };
  const today = buildTodayView([rich, idle], {
    lifeTick: 2,
    slotForLifeTick,
    slotLabels: DAY_SLOT_LABELS,
  });
  assert.equal(today.slot, 'afternoon');
  assert.equal(today.slotLabel, '午后');
  assert.equal(today.counts.actors, 2);
  assert.equal(today.counts.actors, today.entries.length);
  const sumDue = today.entries.reduce((acc, e) => acc + e.dueTasks, 0);
  const sumBubbles = today.entries.reduce((acc, e) => acc + e.bubbleCount, 0);
  assert.equal(today.counts.dueTasks, sumDue);
  assert.equal(today.counts.dueTasks, 2);
  assert.equal(today.counts.bubbles, sumBubbles);
  assert.equal(today.entries[0].actorId, 'venti');
  assert.equal(today.entries[0].topBubble.kind, 'invitation');
  assert.deepEqual(JSON.parse(JSON.stringify(today)), today);
});

test('lifeSnapshot preserves bubble and appends bubbles and today', () => {
  const actorBase = createActorCard({ id: 'venti', name: '温迪', archetype: '吟游诗人' });
  const actor = {
    ...actorBase,
    lifePreset: 'windblume',
    life: {
      branch: 'windblume',
      activity: '在喷泉旁练习换弦',
      reason: '按自己的节奏',
      scheduleTasks: [
        {
          id: 'task_1',
          slot: 'morning',
          title: '核对曲谱',
          action: 'work',
          status: 'ready',
          done: false,
          branch: 'windblume',
          createdAtTick: 1,
        },
      ],
      timeline: [],
      log: [],
      invitation: {
        id: 'inv_snap',
        status: 'open',
        interactionId: 'train_skill',
        label: '一起练习',
        branch: 'windblume',
        preset: 'windblume',
      },
    },
  };
  const sceneBase = createSceneCard({ id: 'plaza', name: '风花广场' });
  const scene = { ...sceneBase, lifePreset: 'windblume', occupants: ['venti'] };
  const base = createEmptyStudioState();
  const state = {
    ...base,
    preset: 'windblume',
    tick: 1,
    worldTick: 1,
    lifeTick: 1,
    actors: { venti: actor },
    scenes: { plaza: scene },
  };
  const snap = lifeSnapshot(state, { preset: 'windblume', relationships: {} }, null);
  assert.ok(snap.today && typeof snap.today === 'object');
  assert.equal(snap.today.slot, 'morning');
  assert.equal(snap.today.slotLabel, DAY_SLOT_LABELS.morning);
  assert.equal(snap.actors.length, 1);
  const v = snap.actors[0];
  assert.ok(v.bubble && typeof v.bubble.text === 'string');
  assert.equal(v.bubble.tone, 'invite');
  assert.ok(Array.isArray(v.bubbles) && v.bubbles.length >= 2);
  assert.equal(v.bubbles[0].kind, 'invitation');
  assert.equal(snap.today.counts.actors, 1);
  assert.equal(snap.today.counts.dueTasks, 1);
  assert.equal(snap.today.counts.bubbles, v.bubbles.length);
  assert.deepEqual(JSON.parse(JSON.stringify(snap.today)), snap.today);
  assert.deepEqual(JSON.parse(JSON.stringify(v.bubbles)), v.bubbles);
});

test('new and test files stay within 140 columns per line', () => {
  const splitRe = new RegExp('\\r?\\n');
  for (const rel of ['src/core/life_bubbles.mjs', 'test/r9_life_bubbles.test.mjs']) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    src.split(splitRe).forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
