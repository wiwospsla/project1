import { createInterface } from 'node:readline';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createShell } from '../shell/sqlite_shell.mjs';
import { createInitialState, step } from '../core/kernel.mjs';
import { buildActionEvents } from '../streams/game.mjs';
import { createThreeStreamState, stepThreeStreams, projectThreeStreams } from '../streams/arbiter.mjs';
import { inferOperators } from '../ir/operator_ir.mjs';
import {
  createReliefScenario, RELIEF_BOOT_EVENTS, makeCommand, makeFreeTextCommand, logicMinutes,
  getAvailableCommands, ACTION_IDS, TOTAL_DECISIONS,
} from '../scenarios/relief_30m.mjs';
import { evaluateTextTrigger } from '../streams/text_trigger.mjs';
import { createHfgSession } from '../shell/hfg_adapter.mjs';
import { loadScenario, ensureSaveSchema, writeScenarioInTx } from '../shell/save_store.mjs';

const PLAYER = 'aran';
const KINDS_OK = 'OK';

const parseArgs = (argv) => {
  const out = { db: resolve('data', 'project1.sqlite'), once: false, scenario: null, mode: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--scenario' && i + 1 < argv.length) {
      out.scenario = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--mode' && i + 1 < argv.length) {
      out.mode = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--db' && i + 1 < argv.length) {
      out.db = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--once') {
      out.once = true;
    }
  }
  return out;
};

const say = (line = '') => process.stdout.write(line + '\n');
const short = (hash) => hash.slice(0, 12);
const fmtRes = (r) => Object.keys(r).sort().map((k) => k + ':' + r[k]).join(' ') || '(无)';

const person = (id) => ({ aran: '阿岚', lin: '妹妹/难民代表', council: '远方议会' }[id] || id);

const SCENARIO = [
  { type: 'REGISTER_ORIGIN', spec: { id: 'aran', kind: 'CHARACTER', resources: { food: 8, trust: 5000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'lin', kind: 'CHARACTER', resources: { food: 2, trust: 6000 } } },
  {
    type: 'REGISTER_ORIGIN',
    spec: {
      id: 'council',
      kind: 'INSTITUTION',
      resources: { trust: 4000 },
      obligations: [{ id: 'audit-grant', dueTick: 2, targetId: 'aran', payload: { note: 'supply-audit' } }],
    },
  },
  { type: 'FOLD_ORIGIN', originId: 'council' },
  { type: 'ADD_HYPEREDGE', edge: { id: 'pact-relief', members: ['aran', 'lin', 'council'], kind: 'PROMISE' } },
];

const bootstrap = (shell) => {
  if (shell.getSeq() > 0) return;
  SCENARIO.forEach((ev, i) => shell.dispatch({ ...ev, eventId: 'init-' + (i + 1) }));
};

const snapshot = (shell) => {
  const aran = shell.getReadOnlyViews({ perspectiveId: PLAYER });
  const council = shell.getReadOnlyViews({ perspectiveId: 'council' });
  return { v: aran, councilFacts: council.game.knownFacts.map((f) => f.factId) };
};

const KIND_NAME = {
  SECRET_AID: '秘密拨款',
  PUBLIC_AUDIT: '公开留存审计',
  PEACEFUL_APPEAL: '向议会求援',
  PRESSURE_LEVERAGE: '用信息差施压',
  SHOWDOWN: '摊牌/撕毁旧约',
  WAIT: '等待',
};
const REASON = { RESENTMENT_TOO_HIGH: '怨恨过深', FOOD_TOO_LOW: '物资不足', NO_INFO_GAP: '没有信息差', DEBT_TOO_LOW: '债务未到' };

// Session-only shadow: the world replayed from the ledger plus the three-stream state. Read-only projection input.
const session = { world: createInitialState(), streams: createThreeStreamState() };

const replayWorld = (shell) => {
  const db = shell.openReadOnlyDb();
  let w = createInitialState();
  for (const row of db.prepare('SELECT event_json FROM events ORDER BY seq').all()) w = step(w, JSON.parse(row.event_json))[0];
  return w;
};

const showStreams = () => {
  const v = projectThreeStreams(session.world, session.streams, PLAYER);
  const rel = v.authorView.relations.map((r) => `${person(r.withId)}怨恨 ${r.resentment}`).join('、') || '暂无';
  say(`【人心暗流】情绪债务 ${v.authorView.debt}/10000；关系张力: ${rel}；未兑现承诺 ${v.authorView.unfulfilled} 个`);
  const front = v.gameView.frontier.map((f) => `${KIND_NAME[f.kind]}(代价${f.cost})`).join('、') || '(无)';
  const unlocked = v.gameView.unlocked.map((k) => KIND_NAME[k]).join('、');
  say(`【博弈前沿】互不被压倒的可行行动: ${front}${unlocked ? '；已解锁: ' + unlocked : ''}`);
  const gone = v.gameView.blocked.filter((b) => b.blockedReason === 'RESENTMENT_TOO_HIGH');
  if (gone.length > 0) say('  被封禁: ' + gone.map((b) => `${KIND_NAME[b.kind]}(${REASON[b.blockedReason]})`).join('、'));
  const flight = v.simView.inFlight.map((d) => `你的秘密拨款后果将在 tick ${d.arriveTick} 抵达远方`).join('；') || '无';
  const cold = v.simView.coldPromises.map((c) => `${person(c.originId)}的承诺 tick ${c.dueTick}`).join('；') || '无';
  say(`【世界光锥】社会暗流压力 ${v.simView.pressure}/10000；传播中: ${flight}；冷区待唤醒: ${cold}`);
};

const showWorld = (shell) => {
  const { v } = snapshot(shell);
  say('—— 当前局面 ——');
  say(`时钟: tick ${v.game.worldTick}   状态哈希: ${short(v.game.stateHash)}`);
  for (const s of v.world.states) say(`资源 ${person(s.id)}: ${fmtRes(s.resources)}`);
  say(`热区: ${v.sim.activeOrigins.map(person).join('、') || '(无)'}   冷区: ${v.sim.coldOrigins.map(person).join('、') || '(无)'}`);
  const facts = v.game.knownFacts.map((f) => f.predicate + '=' + JSON.stringify(f.value));
  say(`阿岚已知事实: ${facts.join('；') || '(暂无)'}`);
  const pending = v.sim.wakeQueue.map((w) => `${person(w.originId)}的承诺在 tick ${w.dueTick} 到期`);
  say(`待唤醒: ${pending.join('；') || '(无)'}`);
  showStreams();
};

const showMenu = () => {
  say('你可以:');
  say('  1  秘密拨 2 份物资给难民代表（议会 2 个时钟后才会知道）');
  say('  2  公开按制度留存物资并记录审计事实（议会立刻知道，但难民压力加重）');
  say('  3  推进 2 个时钟周期，等待远方议会的承诺到期');
  say('  q  退出');
};

const runEvents = (shell, events) => {
  const results = [];
  for (const ev of events) {
    const r = shell.dispatch(ev);
    results.push(r);
    if (r.adt.tag !== KINDS_OK) break;
  }
  return results;
};

const KIND_OF = { 1: 'SECRET_AID', 2: 'PUBLIC_AUDIT', 3: 'WAIT' };

const ACTIONS = {
  1: (seq) => ({
    did: '你把 2 份物资悄悄拨给了难民代表，并留下一条只有你和妹妹知道的记录。',
    events: buildActionEvents(KIND_OF[1], seq, PLAYER).events,
    why: '物资转移是 MUTATE_RESOURCE 事件；议会的可见延迟是 2 tick，所以在时钟走到那里之前它看不到这条事实。',
  }),
  2: (seq) => ({
    did: '你公开按制度留存物资，并向议会报告了审计记录；难民代表的信任因此下降。',
    events: buildActionEvents(KIND_OF[2], seq, PLAYER).events,
    why: '审计事实对议会的可见延迟为 0，所以它立刻知道；代价是难民代表信任被扣除 500。',
  }),
  3: (seq) => ({
    did: '你让时间向前走了 2 个时钟周期。',
    events: buildActionEvents(KIND_OF[3], seq, PLAYER).events,
    why: '时钟推进时，到期且未触发的承诺会被唤醒；处于冷区的原点先解冻再触发，并记入因果日志。',
  }),
};

const describeEffects = (results) => {
  const lines = [];
  for (const r of results) {
    for (const e of r.effects) {
      if (e.type === 'RESOURCE_CHANGED') lines.push(`${person(e.originId)} 的 ${e.key}: ${e.from} → ${e.to}`);
      else if (e.type === 'FACT_RECORDED') lines.push(`新增事实 ${e.factId}`);
      else if (e.type === 'TICK_ADVANCED') lines.push(`时钟 tick ${e.from} → ${e.to}`);
      else if (e.type === 'ORIGIN_WOKEN') lines.push(`冷区唤醒: ${person(e.originId)} 在 tick ${e.atTick} 被唤醒`);
      else if (e.type === 'OBLIGATION_FIRED') lines.push(`承诺到期触发: ${person(e.originId)} 的 ${e.obligationId}（原定 tick ${e.dueTick}）`);
    }
  }
  return lines;
};

const play = (shell, choice) => {
  const before = snapshot(shell);
  const seq = shell.getSeq() + 1;
  const action = ACTIONS[choice](seq);
  const results = runEvents(shell, action.events);
  const failed = results.find((r) => r.adt.tag !== KINDS_OK);
  const after = snapshot(shell);
  const sr = stepThreeStreams(session.world, session.streams, { kind: KIND_OF[choice], actorId: PLAYER }, { seq });
  if (sr.adt.tag === KINDS_OK) {
    session.world = sr.worldState;
    session.streams = sr.streamState;
  }
  if (session.world.seq !== shell.getSeq()) session.world = replayWorld(shell);
  say();
  say(`【你做了什么】${action.did}`);
  const changes = describeEffects(results);
  const newToCouncil = after.councilFacts.filter((f) => !before.councilFacts.includes(f));
  if (newToCouncil.length > 0) changes.push(`议会现已获知: ${newToCouncil.join('、')}`);
  if (failed) changes.push(`行动没有完全成功: ${failed.adt.code}（世界保持在失败前的状态）`);
  const hash = short(after.v.game.stateHash);
  say(`【世界发生了什么】${changes.join('；') || '没有变化'}（状态哈希 ${hash}，账本 seq ${shell.getSeq()}）`);
  say(`【为什么】${failed ? '内核拒绝了违反规则的事件（例如物资不足），所以没有写入账本。' : action.why}`);
  say('【下一步你能做什么】输入 1 / 2 / 3 继续行动，或输入 q 退出。');
  say();
  showWorld(shell);
};

const NAMES = ['私拨', '妥协', '公开', '拒绝', '拖延', '协商'];

const showRelief = (s) => {
  say(`【逻辑时间】${logicMinutes(s)}/30 分钟  决策 ${s.decisions}/${TOTAL_DECISIONS}`);
  say(`库存 ${s.stock}  妹妹信任 ${s.linTrust}  议会信任 ${s.councilTrust}`);
  const actions = getAvailableCommands(s).map(({ actionId }) => NAMES[ACTION_IDS.indexOf(actionId)]);
  const audit = s.auditTriggered ? '核查已触发' : '核查未触发';
  const grant = s.grantFrozen ? '冻结' : '未冻结';
  say(`【三流】人心债务 ${s.debt}，怨恨 ${s.resentment}。可行动作 ${actions.join('、') || '无'}。${audit}，拨款${grant}`);
};

const showProfile = (s) => {
  const r = inferOperators('PERSON', s.observations);
  if (r.tag !== 'OK') return;
  say('—— 逆向三学剖析 ——');
  for (const [d, list] of Object.entries(r.value.byDiscipline)) {
    const top = list[0];
    say(`${d}: ${top ? `${top.label}（支持 ${top.supportCount} / 反例 ${top.counterCount}）` : '(证据不足)'}`);
  }
};

const SAVE_ID = 'relief30m';

// Ledger events and the scenario save commit in ONE transaction on the shell's own connection.
const persistAtomic = (shell, events, s) => {
  const r = shell.dispatchBatchWithTx(events, (db) => {
    ensureSaveSchema(db);
    return writeScenarioInTx(db, {
      saveId: SAVE_ID, scenarioName: 'relief30m', scenarioState: s, hotLimit: 3, clock: () => Date.now(),
    });
  });
  if (r.adt.tag !== KINDS_OK) throw new Error('原子写入失败: ' + (r.adt.code || r.adt.reason) + (r.adt.detail ? ' ' + r.adt.detail : ''));
};

const runRelief = async (args) => {
  const resumed = existsSync(args.db);
  let s = createReliefScenario();
  if (resumed) {
    const loaded = loadScenario(args.db, SAVE_ID);
    if (loaded.tag !== 'OK') {
      process.stderr.write('读档失败: ' + loaded.code + (loaded.detail ? ' (' + loaded.detail + ')' : '') + '\n');
      process.exitCode = 1;
      return;
    }
    s = loaded.value.scenarioState;
    say('【隔日读档摘要】' + loaded.value.resumeSummary.summaryText);
  } else {
    mkdirSync(dirname(args.db), { recursive: true });
  }
  const shell = createShell({ dbPath: args.db });
  try {
    if (!resumed) {
      if (shell.getSeq() > 0) throw new Error('数据库已有记录，请用 --db 指定一个新的文件');
      persistAtomic(shell, RELIEF_BOOT_EVENTS, s);
    }
    const hfg = createHfgSession();
    say('=== 救济机构 30 分钟危机（6 幕 12 决策）===');
    say('编号: ' + NAMES.map((n, i) => `${i + 1} ${n}`).join('  ') + '；也可直接输入一句话，q 退出');
    showRelief(s);
    if (s.ending !== null) {
      say(`【终局】${s.ending}`);
      showProfile(s);
      say(`账本 seq ${shell.getSeq()}，状态哈希 ${short(shell.getStateHash())}`);
      say('再见。');
      return;
    }
    const rl = createInterface({ input: process.stdin, terminal: false });
    for await (const raw of rl) {
      const line = raw.trim();
      if (line === 'q') break;
      if (line === '') continue;
      const n = /^[1-6]$/.test(line) ? Number(line) : 0;
      const cmd = n > 0 ? makeCommand(s, ACTION_IDS[n - 1]) : makeFreeTextCommand(s, line);
      const r = await hfg.step(s, cmd);
      if (r.tag !== 'OK') {
        say(`【无法执行】${r.code || r.reason}`);
        continue;
      }
      if (r.value.unparsed) {
        say('【没听懂】可选: ' + r.value.options.map((c) => c.actionId).join(' / '));
        continue;
      }
      persistAtomic(shell, r.value.events, r.value.scenarioState);
      s = r.value.scenarioState;
      say(`【你做了什么】${NAMES[ACTION_IDS.indexOf(r.value.action)]}（${r.value.mode}${r.value.degraded ? '，离线' : ''}）`);
      showRelief(s);
      if (s.ending !== null) {
        say(`【终局】${s.ending}`);
        showProfile(s);
        break;
      }
    }
    rl.close();
    say(`账本 seq ${shell.getSeq()}，状态哈希 ${short(shell.getStateHash())}`);
    say('再见。');
  } finally {
    shell.close();
  }
};

const STREAM_NAME = { author: '故事流', game: '游戏流', simulation: '生活流' };
const spanText = (list) => list.map((r) => `${r.text}[${r.span.start},${r.span.end})`).join('、') || '(无)';

const printParsed = (p, params) => {
  say('【六层逻辑解析】');
  say(`  1 指称: ${spanText(p.referents)}`);
  say(`  2 谓词: ${p.predicates.map((x) => x.verb + (x.object ? '→' + x.object : '')).join('、') || '(无)'}`);
  const rule = p.logic.exceptionRule;
  say(`  3 逻辑: 默认 ${p.logic.defaultBehavior || '(无)'}；例外 ${rule ? rule.polarity + ' ← ' + rule.trigger.clauseText : '(无)'}`);
  say(`  4 时间: 周期 ${p.temporal.period || '-'}；窗口 ${p.temporal.window || '-'}；截止 ${p.temporal.deadlineTick ?? '-'}`);
  const e = p.epistemic;
  say(`  5 认知: 须本人亲口 ${e.requiresDirectFirsthand}；第三方转述 ${e.thirdPartyPolicy.status}，终止默认 ${e.thirdPartyPolicy.terminatesDefault}`);
  say(`  6 未知空位: ${params.unknowns.join('、') || '(无)'}`);
};

const printTriggers = (v) => {
  say('【三流触发方案】');
  for (const st of ['author', 'game', 'simulation']) {
    const own = v.proposals.filter((p) => p.stream === st);
    const won = own.filter((p) => v.arbitration.accepted.some((a) => a.id === p.id)).length;
    say(`  ${STREAM_NAME[st]}: ${own.map((p) => p.triggerId).join('、') || '(无)'}（仲裁接受 ${won}/${own.length}）`);
  }
};

const printPreview = (v) => {
  say('【预演对比与下一手变化】');
  for (const r of v.routes) say(`  路线 ${r.id}: 下一手 ${r.actions.join('、')}`);
  const lines = v.deltaActions.map((d) => `${d.dim}:${d.kind}(${d.change})`);
  say(`  下一手新增/变化 ${v.deltaActions.length} 项: ${lines.join('、') || '(无)'}`);
  say(`  预演隔离: 世界与三流状态哈希${v.isolation.intact ? '未变' : '被改动'}`);
};

const runTextTrigger = async () => {
  const world = createReliefScenario().worldState;
  const streams = createThreeStreamState();
  say('=== 文本触发模式：输入一段自然语言，q 退出 ===');
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const raw of rl) {
    const line = raw.trim();
    if (line === 'q') break;
    if (line === '') continue;
    const r = evaluateTextTrigger({ text: line, worldState: world, streamState: streams });
    if (r.tag === 'SKIP') {
      say('【超域输入】未触发任何流，世界未改动。请澄清:');
      for (const q of r.clarifyQuestions) say('  - ' + q);
    } else if (r.tag === 'ERR') {
      say(`【无法解析】${r.code}${r.detail ? ' ' + JSON.stringify(r.detail) : ''}；世界未改动。`);
    } else {
      printParsed(r.value.parsed, r.value.params);
      printTriggers(r.value);
      printPreview(r.value);
    }
  }
  rl.close();
  say('再见。');
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'text-trigger') return runTextTrigger();
  if (args.mode !== null) throw new Error('未知模式: ' + args.mode);
  if (args.scenario === 'relief30m') return runRelief(args);
  if (args.scenario !== null) throw new Error('未知场景: ' + args.scenario);
  mkdirSync(dirname(args.db), { recursive: true });
  const shell = createShell({ dbPath: args.db });
  try {
    bootstrap(shell);
    session.world = replayWorld(shell);
    say('=== 救济机构 30 分钟危机 ===');
    say('你是救济机构负责人阿岚。仓库里的物资不够，妹妹带着难民在等，远方议会的核查即将到期。');
    say();
    showWorld(shell);
    say();
    showMenu();
    const rl = createInterface({ input: process.stdin, terminal: false });
    say('请输入 1 / 2 / 3，或 q 退出:');
    for await (const raw of rl) {
      const line = raw.trim();
      if (line === 'q') break;
      if (line === '1' || line === '2' || line === '3') {
        play(shell, Number(line));
        if (args.once) break;
      } else if (line !== '') {
        say(`无法识别的输入 "${line}"。请输入 1、2、3，或 q 退出。`);
      }
      say('请输入 1 / 2 / 3，或 q 退出:');
    }
    rl.close();
    say('再见。');
  } finally {
    shell.close();
  }
};

main().catch((e) => {
  process.stderr.write(String((e && e.message) || e) + '\n');
  process.exitCode = 1;
});
