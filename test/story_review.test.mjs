import test from 'node:test';
import assert from 'node:assert/strict';
import { answers, main, prepare, review, summarize } from '../scripts/story_review.mjs';

const env = { P1_LLM_BASE_URL: 'https://example.invalid', P1_LLM_API_KEY: 'test-only-key', P1_LLM_MODEL: 'mock' };

test('默认离线，不读配置，题卡与答案分离，种子可重放', async () => {
  const result = await review({}, { env: new Proxy({}, { get: () => assert.fail('配置访问') }) });
  assert.deepEqual(result, await main([]));
  assert.equal(result.cost.requests, 0);
  assert.equal(result.blind.cards.length, 12);
  const ids = result.blind.cards.map(c => c.id);
  assert.equal(new Set(ids).size, 12);
  assert.deepEqual(ids, (await main(['--answers'])).map(a => a.id));
  assert.notDeepEqual(ids, answers('other').map(a => a.id));
  assert.doesNotMatch(JSON.stringify(result), /correct|misplaced|steering|phase|写法建议|check/);
  for (const c of result.blind.cards) assert.deepEqual(c, { id: c.id, facts: c.facts, text: null });
});

test('每题只变一行前史，错置仅交换抽象方向，三组事实完全相同', () => {
  const jobs = prepare();
  for (const [story, phases] of Object.entries({ tower: ['dialogue', 'consequence'], reef: ['refusal', 'dialogue'] })) {
    for (const i of [0, 1]) {
      const rows = jobs.filter(j => j.item === `${story}-${i}`);
      const other = jobs.find(j => j.item === `${story}-${1-i}` && j.arm === 'correct');
      const { correct, misplaced, off } = Object.fromEntries(rows.map(j => [j.arm, j]));
      assert.equal(rows.length, 3);
      assert.equal(correct.phase, phases[i]);
      assert.equal(misplaced.phase, phases[1-i]);
      assert.equal(off.phase, null);
      assert.deepEqual(misplaced.messages[0], other.messages[0]);
      assert.doesNotMatch(off.messages[0].content, /写法建议/);
      const [scene, history, action] = other.facts.split(/\r?\n/);
      for (const row of rows) {
        assert.equal(row.messages.length, 2);
        assert.equal(row.messages[1].content, correct.facts);
        assert.deepEqual(row.facts.split(/\r?\n/).filter((_, k) => k !== 1), [scene, action]);
        assert.ok(!JSON.stringify(row.messages).includes(history));
        assert.doesNotMatch(row.messages[0].content, /阿苇|缇洛|盘子|钟楼|已经查明|还没查明|参与/);
      }
    }
  }
});

test('缺少显式开关、完整预算或配置时不发送', async () => {
  let calls = 0;
  const deps = { env, fetchImpl: () => calls++ };
  await review({ maxRequests: 12 }, deps);
  for (const maxRequests of [undefined, 0, 11, 13, Infinity]) {
    await assert.rejects(review({ live: true, maxRequests }, deps), /max-requests/);
  }
  await assert.rejects(review({ live: true, maxRequests: 12 }, { ...deps, env: {} }), /P1_LLM/);
  await assert.rejects(main(['--live', '--answers']), /互斥/);
  assert.equal(calls, 0);
});

test('用假 fetch 走原网关，失败不重试，计成本且不输出密钥', async () => {
  const requests = [];
  const result = await review({ live: true, maxRequests: 12 }, { env, fetchImpl: async (url, opts) => {
    requests.push({ url, body: JSON.parse(opts.body) });
    if (requests.length === 1) throw Error(env.P1_LLM_API_KEY);
    const content = requests.length === 2 ? env.P1_LLM_API_KEY : '正文';
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  } });
  assert.deepEqual(requests, prepare().map(j => ({ url: 'https://example.invalid/v1/chat/completions',
    body: { model: 'mock', messages: j.messages, max_tokens: 400, temperature: 0 } })));
  assert.equal(result.cost.requests, 12);
  assert.equal(result.cost.failed, 2);
  assert.equal(result.cost.outputChars, 20);
  assert.ok(result.cost.inputChars > 0);
  assert.equal(result.blind.cards.filter(c => c.text === null).length, 2);
  assert.ok(!JSON.stringify(result).includes(env.P1_LLM_API_KEY));
});

const ratings = () => answers().map(({ id, item, arm }) => ({ id, hardFault: arm === 'off',
  fit: arm === 'correct' ? 4 : ({ 'tower-0': 3, 'tower-1': 4, 'reef-0': 5, 'reef-1': 2 })[item], writing: 3, agency: 3 }));

test('按同题配对，硬伤和单项不合格剔除，平局保留，零分母不报胜率', () => {
  const { overall, byStory } = summarize(ratings().reverse());
  assert.equal(overall.groups.off.hardFaultRate, 1);
  assert.equal(overall.groups.misplaced.qualified, 3);
  assert.deepEqual(overall.comparisons.correct_vs_misplaced,
    { bothQualified: 3, excluded: 1, wins: 1, ties: 1, losses: 1, winRate: 1 / 3 });
  assert.equal(overall.comparisons.correct_vs_off.winRate, null);
  assert.equal(byStory.tower.comparisons.correct_vs_misplaced.winRate, 0.5);
});

test('拒收空白、缺项、重复、错种子和非法分数', () => {
  const rows = ratings();
  assert.throws(() => summarize(rows.slice(1)));
  assert.throws(() => summarize(rows, 'other'));
  for (const patch of [{ id: rows[1].id }, { fit: null }, { writing: 6 }, { agency: 2.5 }, { hardFault: 0 }]) {
    assert.throws(() => summarize([{ ...rows[0], ...patch }, ...rows.slice(1)]));
  }
});
