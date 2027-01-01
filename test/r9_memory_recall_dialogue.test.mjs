import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildMemoryRecallBlock } from '../src/core/memory_index.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

function make50Memories() {
  const entries = [];
  for (let i = 0; i < 50; i += 1) {
    let text = `常规巡逻记录 第${i}号 在城门附近整理风车与信件`;
    let visibility = 'public';
    let isPrivate = false;
    let tags = ['daily'];
    if (i === 7) {
      text = '我们在摘星崖核对过星图，约定下次流星雨再来看';
      tags = ['star', 'promise'];
    } else if (i === 19) {
      text = '她把旧星图借给了我，并说这是秘密约定';
      tags = ['star', 'promise'];
    } else if (i === 33) {
      text = '私密日记：关于星图与约定的真正理由不能告诉别人';
      visibility = 'private';
      isPrivate = true;
      tags = ['secret', 'star'];
    }
    entries.push({
      id: `mem_${i}`,
      tick: i + 1,
      lifeTick: i + 1,
      worldTick: i + 1,
      text,
      kind: isPrivate ? 'private_note' : 'life',
      sceneName: i % 2 === 0 ? '蒙德城' : '摘星崖',
      branch: 'windblume',
      witness: isPrivate ? 'self' : 'amber',
      visibility,
      ...(isPrivate ? { private: true } : {}),
      tags,
    });
  }
  return entries;
}

test('r9 memory recall block: 50 memories recall top-k hits instead of full table', () => {
  const entries = make50Memories();
  const res = buildMemoryRecallBlock(entries, { query: '星图 约定', limit: 5, viewer: 'self' });
  assert.equal(res.ok, true);
  assert.ok(res.matched >= 1);
  assert.ok(res.usedIds.length >= 1 && res.usedIds.length <= 5);
  assert.ok(res.usedIds.length < entries.length);
  assert.ok(res.block.startsWith('【相关记忆】'));
  assert.equal(res.block.includes('常规巡逻记录 第0号'), false);
  assert.equal(res.block.includes('常规巡逻记录 第49号'), false);

  // Determinism & JSON round-trip consistency.
  const again = buildMemoryRecallBlock(entries, { query: '星图 约定', limit: 5, viewer: 'self' });
  assert.deepEqual(again, res);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), res);

  // Hard cap at 8 even when a larger limit is requested.
  const capped = buildMemoryRecallBlock(entries, { query: '常规巡逻记录', limit: 99, viewer: 'self' });
  assert.ok(capped.usedIds.length <= 8);
  assert.equal(capped.truncated, true);
});

test('r9 memory recall block: empty or unrelated query returns empty block (no inject)', () => {
  const entries = make50Memories();
  const emptyRes = buildMemoryRecallBlock(entries, { query: '   ' });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.matched, 0);
  assert.deepEqual(emptyRes.usedIds, []);
  assert.equal(emptyRes.block, '');

  const missRes = buildMemoryRecallBlock(entries, { query: '量子纠缠外星舰队zzqx' });
  assert.equal(missRes.ok, true);
  assert.equal(missRes.matched, 0);
  assert.deepEqual(missRes.usedIds, []);
  assert.equal(missRes.block, '');
});

test('r9 memory recall block: block contains only usedIds texts and obeys maxChars', () => {
  const entries = make50Memories();
  const byId = new Map(entries.map((e) => [e.id, e]));
  const res = buildMemoryRecallBlock(entries, { query: '星图 约定', limit: 5, viewer: 'self' });
  const bodyLines = res.block.split(LINE_SPLIT).slice(1);
  assert.equal(bodyLines.length, res.usedIds.length);
  for (let i = 0; i < res.usedIds.length; i += 1) {
    const entry = byId.get(res.usedIds[i]);
    assert.ok(entry, `unknown usedId ${res.usedIds[i]}`);
    assert.equal(bodyLines[i], `- ${entry.text}`);
  }
  for (const entry of entries) {
    if (res.usedIds.includes(entry.id)) continue;
    assert.equal(res.block.includes(entry.text), false, `unlisted ${entry.id} leaked into block`);
  }

  // Truncation respects maxChars and still maps lines to usedIds.
  const tight = buildMemoryRecallBlock(entries, {
    query: '星图 约定',
    limit: 5,
    viewer: 'self',
    maxChars: 45,
  });
  assert.ok(tight.block.length <= 45);
  assert.equal(tight.truncated, true);
  assert.ok(tight.usedIds.length <= 1);
  if (tight.usedIds.length === 1) {
    assert.equal(tight.block.split(LINE_SPLIT).length, 2);
  }
});

test('r9 memory recall block: viewer filter excludes private entries from block', () => {
  const entries = make50Memories();
  const otherRes = buildMemoryRecallBlock(entries, { query: '星图 真正理由', limit: 5, viewer: 'other' });
  assert.equal(otherRes.usedIds.includes('mem_33'), false);
  assert.equal(otherRes.block.includes('真正理由'), false);

  const selfRes = buildMemoryRecallBlock(entries, { query: '星图 真正理由', limit: 5, viewer: 'self' });
  assert.equal(selfRes.usedIds.includes('mem_33'), true);
  assert.equal(selfRes.block.includes('真正理由'), true);
});

test('r9 memory recall dialogue: rp_routes injects bounded block and trace without full dump', () => {
  const rpSrc = readFileSync(join(ROOT, 'src/ui/routes/rp_routes.mjs'), 'utf8');
  assert.match(rpSrc, /import\s*\{\s*buildMemoryRecallBlock\s*\}\s*from\s*'\.\.\/\.\.\/core\/memory_index\.mjs'/);
  assert.match(rpSrc, /buildMemoryRecallBlock\(/);
  assert.match(rpSrc, /extraParts\s*=\s*\[[\s\S]*?memoryRecall\.block[\s\S]*?\]/);
  assert.match(rpSrc, /scope:\s*'memory-recall'/);
  assert.match(rpSrc, /usedIds:\s*memoryRecall\.usedIds/);
  assert.match(rpSrc, /matched:\s*memoryRecall\.matched/);
  assert.equal(/JSON\.stringify\([^)]*\.life\.timeline\)/.test(rpSrc), false);
  assert.equal(/extraParts[\s\S]{0,120}\.timeline/.test(rpSrc), false);

  const testSrc = readFileSync(join(ROOT, 'test/r9_memory_recall_dialogue.test.mjs'), 'utf8');
  testSrc.split(LINE_SPLIT).forEach((line, i) => {
    assert.ok(line.length <= 140, `r9_memory_recall_dialogue.test.mjs:${i + 1} exceeds 140 cols (${line.length})`);
  });
});

test('r9 memory recall dialogue: rp_routes uses self viewer for own reply', () => {
  const rpSrc = readFileSync(join(ROOT, 'src/ui/routes/rp_routes.mjs'), 'utf8');
  const recallMatch = rpSrc.match(/buildMemoryRecallBlock\([\s\S]*?\}\)/);
  assert.ok(recallMatch, 'buildMemoryRecallBlock call not found in rp_routes.mjs');
  assert.match(recallMatch[0], /viewer:\s*'self'/);
  assert.equal(/viewer:\s*'other'/.test(recallMatch[0]), false);
});

test('r9 memory recall block: private and hidden memories visible only to self viewer', () => {
  const entries = [
    {
      id: 'mem_priv',
      tick: 1,
      lifeTick: 1,
      worldTick: 1,
      text: '私密誓言：暗格钥匙藏在钟楼第三层',
      kind: 'private_note',
      sceneName: '蒙德城',
      branch: 'windblume',
      witness: 'self',
      visibility: 'private',
      private: true,
      tags: ['secret'],
    },
    {
      id: 'mem_hid',
      tick: 2,
      lifeTick: 2,
      worldTick: 2,
      text: '隐藏心事：暗格钥匙其实留给挚友保管',
      kind: 'hidden_note',
      sceneName: '蒙德城',
      branch: 'windblume',
      witness: 'self',
      visibility: 'hidden',
      hidden: true,
      tags: ['secret'],
    },
  ];
  const selfRes = buildMemoryRecallBlock(entries, { query: '暗格钥匙', limit: 5, viewer: 'self' });
  assert.equal(selfRes.usedIds.includes('mem_priv'), true);
  assert.equal(selfRes.usedIds.includes('mem_hid'), true);
  assert.equal(selfRes.block.includes('钟楼第三层'), true);
  assert.equal(selfRes.block.includes('留给挚友保管'), true);

  const otherRes = buildMemoryRecallBlock(entries, { query: '暗格钥匙', limit: 5, viewer: 'other' });
  assert.equal(otherRes.usedIds.includes('mem_priv'), false);
  assert.equal(otherRes.usedIds.includes('mem_hid'), false);
  assert.equal(otherRes.block.includes('钟楼第三层'), false);
  assert.equal(otherRes.block.includes('留给挚友保管'), false);
});

test('r9 memory recall block: excludeKinds and witness filter block unauthorized gamelet entries', () => {
  const entries = [
    {
      id: 'mem_gamelet',
      tick: 1,
      lifeTick: 1,
      worldTick: 1,
      text: '风花诗会决斗（受限对局记录）',
      kind: 'gamelet_result',
      sceneName: '蒙德城',
      branch: 'windblume',
      witness: 'venti',
      visibility: 'private',
      tags: ['gamelet', 'duel'],
    },
    {
      id: 'mem_public_ok',
      tick: 2,
      lifeTick: 2,
      worldTick: 2,
      text: '我们在广场一起聊聊近况和风花诗会',
      kind: 'life',
      sceneName: '蒙德城',
      branch: 'windblume',
      witness: 'venti',
      visibility: 'public',
      tags: ['daily'],
    },
    {
      id: 'mem_wrong_witness',
      tick: 3,
      lifeTick: 3,
      worldTick: 3,
      text: '只有琴知道的风花诗会巡逻安排',
      kind: 'life',
      sceneName: '蒙德城',
      branch: 'windblume',
      witness: 'jean',
      visibility: 'private',
      tags: ['secret'],
    },
  ];
  const res = buildMemoryRecallBlock(entries, {
    query: '风花诗会',
    limit: 5,
    viewer: 'self',
    witness: 'venti',
    excludeKinds: ['gamelet_result'],
  });
  assert.equal(res.usedIds.includes('mem_gamelet'), false);
  assert.equal(res.usedIds.includes('mem_wrong_witness'), false);
  assert.equal(res.usedIds.includes('mem_public_ok'), true);
  assert.equal(res.block.includes('受限对局记录'), false);
  assert.equal(res.block.includes('只有琴知道'), false);

  const rpSrc = readFileSync(join(ROOT, 'src/ui/routes/rp_routes.mjs'), 'utf8');
  assert.match(rpSrc, /excludeKinds:\s*\['gamelet_result'\]/);
  assert.match(rpSrc, /witness:\s*companionId/);
  assert.match(rpSrc, /actorBinding\(a\)\s*===\s*companionId/);
});
