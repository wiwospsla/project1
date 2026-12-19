import { createInterface } from 'node:readline';
import { createMondstadtSession, observeProjection, dispatchCommand } from '../shell/mondstadt_session.mjs';

const helpText = `蒙德统御官驾驶舱 — 风花节演化模拟
用法: node src/cli/mondstadt_play.mjs [选项]

启动选项:
  --max-ticks <n>                      最大演化拍数，正整数，默认 8
  --anonymize                          匿名显示实体
  --disable-contention                 禁用资源争用
  --help, -h                           显示帮助并退出

交互命令:
  why <conceptId>                      查看概念公式、输入与原始参数
  preview <entity> <paramPath> <value>  预览调参对争用烈度的影响
  set <entity> <paramPath> <value>      修改底层参数
  lens <conceptId> <up|down> [step]     上调或下调概念，可指定步长
  vouch <entity> [resourceKey]          为实体背书
  challenge <entity> [resourceKey]      对实体提出质疑
  tick                                 推进一拍，观察碰撞与事件
  undo                                 撤销上一步操作
  restart                              重置世界并重新开始
  help                                 查看命令列表
  q                                    退出，也可输入 quit 或 exit

初次游玩建议: 用 why 查看指标来源，用 preview 预览调参，再用 tick 观察世界变化。`;

function parseArgs(args) {
  const options = { maxTicks: 8, anonymize: false, disableContention: false };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--max-ticks': {
        const raw = args[++i];
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
          throw new Error('--max-ticks 需要一个大于等于 1 的整数。');
        }
        options.maxTicks = n;
        break;
      }
      case '--anonymize':
        options.anonymize = true;
        break;
      case '--disable-contention':
        options.disableContention = true;
        break;
      default:
        throw new Error(`未知选项 ${args[i]}，请使用 --help 查看帮助。`);
    }
  }
  return options;
}

function parseValue(raw) {
  if (raw === 'true' || raw === 'false') return raw === 'true';
  const n = Number(raw);
  return Number.isFinite(n) ? n : raw;
}

function format(value) {
  if (value == null) return '无';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function renderCockpit(session) {
  const v = observeProjection('text_cli', session);
  const { concepts, propA, propB } = v.plane;
  console.log(`=== 蒙德统御官驾驶舱 (Tick ${v.tick}/${v.maxTicks} | 参数版本 v${v.paramVersion} | 哈希 ${v.worldHash.slice(0, 8)}) ===`);
  for (const c of Array.isArray(concepts) ? concepts : Object.values(concepts ?? {})) {
    console.log(`- ${c.id} (${c.label}): ${c.tier ?? c.status} [值=${c.value}]`);
  }
  for (const b of v.contentionBubbles ?? []) {
    const resource = b.resourceKey ?? b.resource ?? b.id ?? '资源';
    const actors = b.contenders ?? b.participants ?? b.actors ?? b.entities;
    const intensity = b.intensity ?? b.severity ?? b.pressure;
    console.log(`【争用】${resource} | 烈度=${format(intensity)} | 参与者=${format(actors)}`);
  }
  console.log(`【边界纠偏(A)】可观测=${propA.observable} 越界=${propA.boundaryHits} 投影故障=${propA.projectionFaults}`);
  const growing = propB.growing === null ? '首拍建基线中' : propB.growing;
  console.log(`【自由内生长(B)】内生长=${growing} 独立增长=${propB.independentGrowth} 自主体=${propB.autonomousActors}`);
  console.log('命令: why / preview / set / lens / vouch / challenge / tick / undo / restart / help / q');
}

function runCommand(session, line) {
  const [name, ...args] = line.trim().split(/\s+/);
  const op = name.toLowerCase();
  const [entity, paramPath, raw] = args;
  const send = cmd => {
    const r = dispatchCommand(session, 'text_cli', cmd);
    if (r?.ok === false) throw new Error(r.message ?? r.error ?? r.reason ?? '操作未生效。');
    return r ?? {};
  };
  const usage = () => {
    const hint = helpText.split(/\r?\n/).find(s => s.trimStart().startsWith(`${op} `));
    console.log(`用法: ${hint?.trim() ?? '输入 help 查看命令列表。'}`);
  };
  switch (op) {
    case '':
      return;
    case 'help':
      console.log(helpText);
      return;
    case 'why': {
      if (args.length !== 1) return usage();
      const r = send({ type: 'TRACE_CONCEPT', conceptId: entity });
      console.log(`【下钻溯源】${r.id} (${r.label}) [值=${format(r.value)}]`);
      console.log(`公式: ${r.formula}`);
      console.log(`输入: ${format(r.deps ?? r.inputs)}`);
      console.log(`原始参数: ${format(r.rawParams ?? r.params)}`);
      return;
    }
    case 'preview':
    case 'set': {
      if (args.length !== 3) return usage();
      const value = parseValue(raw);
      const type = op === 'preview' ? 'PREVIEW_PARAM' : 'PATCH_PARAM';
      const r = send({ type, targetEntityId: entity, paramPath, newValue: value });
      if (op === 'preview') {
        const before = r.preview?.before?.concepts?.contentionHeat?.value;
        const after = r.preview?.after?.concepts?.contentionHeat?.value;
        console.log(`【调参预演】不改底层参数: ${entity}.${paramPath} -> ${value} | 争用烈度 ${format(before)} -> ${format(after)}`);
        return;
      }
      console.log(`【实时重投影】${entity}.${paramPath} = ${value} (参数版本 v${r.paramVersion})`);
      break;
    }
    case 'lens': {
      const direction = paramPath?.toLowerCase();
      if (args.length > 3 || !['up', 'down'].includes(direction)) return usage();
      const cmd = { type: 'ADJUST_CONCEPT', conceptId: entity, direction };
      if (raw !== undefined) {
        cmd.step = Number(raw);
        if (!Number.isFinite(cmd.step) || cmd.step <= 0) return usage();
      }
      const r = send(cmd);
      console.log(`【概念调节】写入路径: ${format(r.writtenPaths ?? r.writes ?? r.paths ?? r)}`);
      break;
    }
    case 'vouch':
    case 'challenge': {
      if (!entity || args.length > 2) return usage();
      const kind = op === 'vouch' ? 'VOUCH' : 'CHALLENGE';
      const r = send({ type: 'INTERVENE', kind, targetEntityId: entity, resourceKey: paramPath });
      console.log(`【${op === 'vouch' ? '背书' : '质疑'}】${format(r.message ?? r.result ?? r)}`);
      break;
    }
    case 'tick': {
      if (args.length) return usage();
      const r = send({ type: 'TICK' });
      const collisions = r.tickResult?.collisions?.length ?? r.collisions ?? 0;
      const events = r.tickResult?.events?.length ?? r.events ?? 0;
      console.log(`【推进一拍】碰撞=${format(collisions)} 事件=${format(events)}`);
      break;
    }
    case 'undo': {
      if (args.length) return usage();
      const r = send({ type: 'UNDO' });
      console.log(`【撤销】${format(r.message ?? r.result ?? r)}`);
      break;
    }
    case 'restart':
      if (args.length) return usage();
      send({ type: 'RESTART' });
      console.log('【已重开】蒙德世界已重置。');
      break;
    default:
      console.log('未知命令，请输入 help 查看命令列表。');
      return;
  }
  renderCockpit(session);
  if (op === 'tick' && session.world.tick >= session.maxTicks) {
    console.log(`【终局】蒙德风花节 ${session.maxTicks} 拍演化结束！可输入 restart 重新开始，或 q 退出。`);
  }
}

function main(args) {
  if (args.includes('--help') || args.includes('-h')) return console.log(helpText);
  const { maxTicks, anonymize, disableContention } = parseArgs(args);
  const session = createMondstadtSession({ maxTicks, anonymize, disableContention });
  renderCockpit(session);
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '蒙德> ', crlfDelay: Infinity });
  rl.on('line', line => {
    if (rl.closed) return;
    if (/^(q|quit|exit)$/i.test(line.trim())) return rl.close();
    try {
      runCommand(session, line);
    } catch (err) {
      console.log(`操作失败: ${err.message ?? err}`);
    }
    rl.prompt();
  });
  rl.prompt();
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(`启动失败: ${err.message ?? err}`);
  process.exitCode = 1;
}
