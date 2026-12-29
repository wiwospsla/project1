// Local checkpoint for isolated P1 verification. No live service or player data needed.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {readScope,scopeBrief} from './scope_review.mjs';

const checks = {
  // Keep wall-clock benchmarks isolated from other test workers on the same machine.
  tests: ['--test', '--test-concurrency=1', 'test/*.test.mjs'],
  contracts: ['scripts/verify_contracts.mjs'],
  smoke: ['scripts/smoke_e2e.mjs'],
  browser: ['scripts/e2e_ui.mjs'],
};

export function fingerprint(root) {
  const hash = createHash('sha256').update(process.version).update(process.platform);
  const visit = rel => {
    const dir = join(root, rel);
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(rel, e.name);
      if (e.isDirectory()) visit(child);
      else if (e.isFile()) hash.update(JSON.stringify(child)).update(createHash('sha256').update(readFileSync(join(root, child))).digest());
    }
  };
  for (const rel of ['src', 'scripts', 'test']) visit(rel);
  return hash.update(readFileSync(join(root, 'package.json'))).digest('hex');
}

export function resumePlan(record, version) {
  const stale = record?.version !== version;
  const pending = Object.keys(checks).filter(name => stale || record?.steps?.[name]?.exit !== 0);
  return { stale, pending, next: pending[0] || null };
}

function main(mode) {
  const root = resolve(import.meta.dirname, '..');
  const scope=readScope(root);
  if(mode==='scope'){console.log(scopeBrief(scope));return;}
  if(scope.review && mode!=='status')console.error(scopeBrief(scope));
  const git = spawnSync('git', ['rev-parse', '--git-path', 'p1-checks'], { cwd: root, encoding: 'utf8' });
  if (git.status !== 0) throw new Error('无法确定本地验收目录');
  const dir = resolve(root, git.stdout.trim());
  const path = join(dir, 'progress.json');
  const prior = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const version = fingerprint(root);
  for (const [name, step] of Object.entries(prior?.steps || {})) {
    if (!Object.hasOwn(checks, name) || step?.exit !== 0) continue;
    const log = join(dir, `${name}.log`);
    if (!existsSync(log) || createHash('sha256').update(readFileSync(log)).digest('hex') !== step.logHash) {
      step.exit = null;
      step.invalidLog = true;
    }
  }
  const plan = resumePlan(prior, version);
  if (mode === 'status') {
    console.log(JSON.stringify({ version, ...plan, scope, lastRun: prior, roadmap: 'docs/P1_MIGRATION.md' }, null, 2));
    return;
  }
  if (mode === 'task') {
    const [, , , projectId, taskId, acceptanceId] = process.argv;
    if (![projectId, taskId, acceptanceId].every(x => /^[a-z0-9_-]{1,96}$/i.test(x || ''))) throw new Error('任务标识无效');
    if (plan.next) throw new Error(`先完成全量验收：${plan.next}`);
    const file = `test/${taskId}.test.mjs`;
    if (!existsSync(join(root, file))) throw new Error(`缺少独立验收：${file}`);
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
      cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 8388608,
    });
    const output = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
    const passed = Number(output.match(/^# pass (\d+)$/m)?.[1]);
    const ok = result.status === 0 && passed > 0 && !/^# (skipped|todo|cancelled|fail) [1-9]/m.test(output)
      && fingerprint(root) === version;
    const log = `task-${acceptanceId}.log`;
    writeFileSync(join(dir, log), output);
    const receipt = { projectId, taskId, acceptanceId, version, file, passed, ok, log,
      logHash: createHash('sha256').update(output).digest('hex') };
    const target = join(dir, `task-${acceptanceId}.json`);
    writeFileSync(`${target}.${process.pid}.tmp`, JSON.stringify(receipt));
    renameSync(`${target}.${process.pid}.tmp`, target);
    console.log(receipt);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!['run', 'resume'].includes(mode)) throw new Error('使用 status、run、resume 或 task');
  mkdirSync(dir, { recursive: true });
  const record = mode === 'resume' && !plan.stale ? prior : { version, steps: {} };
  const persist = () => {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2));
    renameSync(tmp, path);
  };
  for (const name of resumePlan(record, version).pending) {
    const step = { start: new Date().toISOString(), exit: null };
    record.steps[name] = step;
    persist();
    const r = spawnSync(process.execPath, checks[name], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      timeout: name === 'browser' ? 300000 : 600000,
      env: { ...process.env, P1_E2E_REQUIRE: '1', P1_SHOT_DIR: dir } });
    const output = [r.stdout, r.stderr, r.error?.message].filter(Boolean).join('\n');
    if(name==='browser'){
      const running=new Set(),times=[];
      for(const [,event,view,ms] of output.matchAll(/^UI_(START|END) (\w+)(?: (\d+))?/gm)){
        if(event==='START')running.add(view);
        else {running.delete(view);times.push({view,ms:Number(ms)});}
      }
      step.slowest=times.sort((a,b)=>b.ms-a.ms).slice(0,5);
      step.incomplete=[...running];
      console.log('UI slowest (ms)',step.slowest.map(t=>`${t.view}=${t.ms}`).join(' '),'incomplete',step.incomplete);
    }
    step.log = `${name}.log`;
    writeFileSync(join(dir, step.log), output);
    step.logHash = createHash('sha256').update(output).digest('hex');
    step.exit = r.status ?? 1;
    step.end = new Date().toISOString();
    step.summary = output.split(/\r?\n/).filter(line => /✖|ℹ (tests|fail)|^SMOKE|^E2E_UI|^verify_contracts/.test(line)).slice(-12);
    if (fingerprint(root) !== version) {
      step.exit = 2;
      step.changedDuringRun = true;
    }
    persist();
    console.log(name, step.exit, step.summary);
    if (step.exit !== 0) { process.exitCode = step.exit; break; }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2] || 'status');
