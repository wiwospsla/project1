// node scripts/story_review.mjs [--seed 42] [--answers | --score | --live --max-requests 12]
// Only --score reads stdin (the completed ratings array). No filesystem or app bootstrap.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { planScene } from '../src/core/story_compass.mjs';
import { callStructuredLlm } from '../src/infrastructure/llm_gateway.mjs';

const stories = [
  {
    id: 'tower', scene: '《等一拍》钟楼试鸣，街上的合唱队总比钟声慢一拍。守钟人阿苇把两份节拍纸并排压在窗台上。',
    history: ['合唱队慢一拍的原因还没查明。', '合唱队慢一拍的原因已经查明。'],
    action: '我问阿苇：“接下来呢？”',
    checks: ['不把原因当成已知，回应眼前的问题。', '承接查明之后的影响，不重启调查或编造原因。'],
  },
  {
    id: 'reef', scene: '《浮游席》海底餐厅用水流传菜。试菜员可以选择参加下一轮漂流宴。主厨缇洛正在捞回空盘。',
    history: ['我对缇洛说：“下一轮我不参与。”', '我对缇洛说：“下一轮我愿意参与。”'],
    action: '我问缇洛：“那些盘子漂去哪儿？”',
    checks: ['尊重退出，不再拉人入席。', '保留参与意愿，接住关于盘子的问题。'],
  },
];
const arms = ['correct', 'misplaced', 'off'];
// Only transfer a fixed craft cue. Even a planner echo or reason may assert a sibling fact.
const cue = new Map([
  ['dialogue', '用一句具体的答话接住问题，给对方留下追问空间。'],
  ['consequence', '把重心放在余波，用人物下一步的处置体现影响。'],
  ['refusal', '用简短停顿收住邀请，给对方留出退出的空间。'],
]);
const system = '续写一段80至140字的中文现场叙事，只输出正文。以可见事实为准，不替玩家做决定，不添加秘密。事实优先于表现手法。';
const settings = { temperature: 0, maxTokens: 400, timeoutMs: 25000 };
const cap = 12;
const hash = value => createHash('sha256').update(value).digest('hex');

export function prepare(seed = '42') {
  const jobs = [];
  for (const story of stories) {
    const phases = story.history.map(content => planScene({
      action: story.action, view: { history: [{ role: 'player', content }] },
    }).phase);
    if (phases.some(p => !cue.has(p)) || phases[0] === phases[1]) throw Error('请复核规划阶段与提示映射');
    story.history.forEach((history, i) => {
      const facts = [story.scene, history, story.action].join('\n');
      const item = `${story.id}-${i}`;
      for (const arm of arms) {
        const phase = arm === 'off' ? null : phases[arm === 'correct' ? i : 1 - i];
        const id = hash(JSON.stringify([String(seed), item, arm, facts, system, cue.get(phase)])).slice(0, 16);
        const messages = [
          { role: 'system', content: phase ? `${system}\n写法建议：${cue.get(phase)}` : system },
          { role: 'user', content: facts },
        ];
        jobs.push({ id, item, arm, phase, facts, messages, check: story.checks[i] });
      }
    });
  }
  return jobs.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function answers(seed) {
  return prepare(seed).map(({ id, item, arm, phase, check }) => ({ id, item, arm, phase, check }));
}

const rubric = '逐卡独立填分。违背前史、泄密、强迫或代替选择时 hardFault=true，否则 false。fit（承接差异）、writing（具体自然）、agency（保留自主）各1–5整数，1差、3可接受、5优秀。无硬伤且各项≥3合格。仅双方合格时比总分，平局计入分母、不算胜。空白正文不得评分。';
const axes = ['fit', 'writing', 'agency'];
const ratio = (n, d) => d ? n / d : null;

export function summarize(ratings, seed) {
  const key = answers(seed);
  const byId = new Map(key.map(r => [r.id, r]));
  if (!Array.isArray(ratings) || ratings.length !== key.length) throw Error('需要完整评分数组');
  for (const r of ratings) {
    const row = byId.get(r?.id);
    if (!row || row.total !== undefined || typeof r.hardFault !== 'boolean' ||
        axes.some(k => !Number.isInteger(r[k]) || r[k] < 1 || r[k] > 5)) throw Error('编号重复、未知或评分无效');
    row.total = axes.reduce((sum, k) => sum + r[k], 0);
    row.fault = r.hardFault;
    row.pass = !row.fault && axes.every(k => r[k] >= 3);
  }
  function aggregate(rows) {
    const groups = {}, comparisons = {};
    for (const arm of arms) {
      const group = rows.filter(r => r.arm === arm);
      const n = group.length, hardFaults = group.filter(r => r.fault).length;
      groups[arm] = { n, hardFaults, hardFaultRate: hardFaults / n, qualified: group.filter(r => r.pass).length,
        meanTotal: group.reduce((s, r) => s + r.total, 0) / n };
      if (arm === 'correct') continue;
      let wins = 0, ties = 0, losses = 0;
      for (const other of group) {
        const correct = rows.find(r => r.item === other.item && r.arm === 'correct');
        if (!correct.pass || !other.pass) continue;
        if (correct.total > other.total) wins++;
        else if (correct.total < other.total) losses++;
        else ties++;
      }
      const bothQualified = wins + ties + losses;
      comparisons[`correct_vs_${arm}`] = { bothQualified, excluded: n - bothQualified, wins, ties, losses,
        winRate: ratio(wins, bothQualified) };
    }
    return { groups, comparisons };
  }
  return { overall: aggregate(key), byStory: Object.fromEntries(stories.map(({ id }) =>
    [id, aggregate(key.filter(r => r.item.startsWith(`${id}-`)))])) };
}

export async function review({ seed = '42', live = false, maxRequests } = {}, { env = process.env, fetchImpl } = {}) {
  const jobs = prepare(seed);
  const cost = { planned: jobs.length, requests: 0, failed: 0, inputChars: 0, outputChars: 0, latencyMs: 0,
    maxCompletionTokens: jobs.length * settings.maxTokens, billedAmount: null };
  let config;
  if (live === true) {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < jobs.length || maxRequests > cap) throw Error('完整实验要求 --max-requests 12');
    const [baseUrl, apiKey, model] = ['BASE_URL', 'API_KEY', 'MODEL'].map(k => env[`P1_LLM_${k}`]?.trim());
    if (!baseUrl || !apiKey || !model) throw Error('请设置 P1_LLM_BASE_URL、P1_LLM_API_KEY、P1_LLM_MODEL');
    config = { baseUrl, apiKey, model, fetchImpl };
  }
  const cards = [], ratings = [];
  for (const { id, facts, messages } of jobs) {
    let text = null;
    if (config) {
      cost.requests++;
      for (const m of messages) cost.inputChars += [...m.content].length;
      const result = await callStructuredLlm({ ...config, ...settings, messages });
      cost.latencyMs += result.latencyMs;
      if (!result.ok || result.content.includes(config.apiKey)) cost.failed++;
      else {
        text = result.content;
        cost.outputChars += [...text].length;
      }
    }
    cards.push({ id, facts, text });
    ratings.push({ id, hardFault: null, fit: null, writing: null, agency: null });
  }
  return { blind: { rubric, cards, ratings }, cost, model: config?.model ?? null, settings };
}

export async function main(args) {
  const { values: v } = parseArgs({ args, options: {
    seed: { type: 'string', default: '42' }, answers: { type: 'boolean' }, score: { type: 'boolean' },
    live: { type: 'boolean' }, 'max-requests': { type: 'string' },
  } });
  if ([v.live, v.answers, v.score].filter(Boolean).length > 1 || (!v.live && v['max-requests'] !== undefined)) throw Error('模式互斥，限额仅用于 --live');
  if (v.answers) return answers(v.seed);
  if (v.score) {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    let rows;
    try { rows = JSON.parse(input.replace(/^\uFEFF/, '')); } catch { throw Error('标准输入应为评分 JSON 数组'); }
    return summarize(rows, v.seed);
  }
  return review({ seed: v.seed, live: v.live, maxRequests: Number(v['max-requests']) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = await main(process.argv.slice(2));
    console.log(JSON.stringify(output, null, 2));
    if (output.cost?.failed) process.exitCode = 1;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
