// Contract verification: syntax, schema owners, route hygiene, static import routes. Zero deps.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname, relative, posix } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NL = new RegExp('\\r?\\n');
const RAW_SPLIT = new RegExp('\\.split\\(\\s*([\'"])\\\\n\\1\\s*\\)');
const STATIC_IMPORT = new RegExp('(?:from\\s*|import\\s*\\(?\\s*)[\'"][^\'"]*/static/', 'm');
const REL_JS_IMPORT = new RegExp('(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*)[\'"](\\.{1,2}/[^\'"]+\\.js)[\'"]', 'g');
const failures = [];
const counts = {};
const fail = (msg) => failures.push(msg);
const rel = (p) => relative(ROOT, p).split('\\').join('/');

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}
const read = (p) => readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

// 1. syntax (bounded async pool, fail fast on first error)
const files = ['src', 'scripts', 'test'].flatMap((d) => walk(join(ROOT, d), ['.mjs', '.js']));
const SYNTAX_CONCURRENCY = 4;
function checkSyntax(f) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', f], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ ok: false, stderr: String(e?.message ?? e) }));
    child.on('close', (code) => resolve({ ok: code === 0, stderr: err }));
  });
}
let syntaxOk = 0;
let syntaxFail = null;
let cursor = 0;
await new Promise((resolve) => {
  let active = 0;
  const pump = () => {
    if (syntaxFail || cursor >= files.length) { if (active === 0) resolve(); return; }
    while (active < SYNTAX_CONCURRENCY && !syntaxFail && cursor < files.length) {
      const f = files[cursor++];
      active++;
      checkSyntax(f).then((r) => {
        active--;
        if (r.ok) syntaxOk++;
        else if (!syntaxFail) syntaxFail = { file: f, stderr: r.stderr };
        pump();
      });
    }
    if (active === 0) resolve();
  };
  pump();
});
if (syntaxFail) fail(`syntax: ${rel(syntaxFail.file)}\n${(syntaxFail.stderr || '').trim()}`);
counts.syntax = `${syntaxOk}/${files.length}`;

if (!failures.length) {
  // 2. schema owners
  const regUrl = pathToFileURL(join(ROOT, 'src/core/contract_registry.mjs')).href;
  const { SCHEMA_CONTRACTS } = await import(regUrl);
  let ok = 0;
  for (const c of SCHEMA_CONTRACTS) {
    const p = resolve(ROOT, c.owner);
    if (!existsSync(p)) fail(`owner missing: ${c.schema} -> ${c.owner}`);
    else if (!read(p).includes(c.schema)) fail(`schema ${c.schema} not found in owner ${c.owner}`);
    else ok++;
  }
  counts.schemas = `${ok}/${SCHEMA_CONTRACTS.length}`;

  // 3. route hygiene
  const routes = walk(join(ROOT, 'src/ui/routes'), ['.mjs']);
  let rok = 0;
  for (const f of routes) {
    const text = read(f);
    const before = failures.length;
    text.split(NL).forEach((line, i) => {
      if (line.length > 140) fail(`${rel(f)}:${i + 1} exceeds 140 cols (${line.length})`);
    });
    if (RAW_SPLIT.test(text)) fail(`${rel(f)} uses raw newline split`);
    if (STATIC_IMPORT.test(text)) fail(`${rel(f)} imports from src/ui/static/`);
    if (failures.length === before) rok++;
  }
  counts.routes = `${rok}/${routes.length}`;

  // 4. relative .js imports in static modules need a server route
  const server = read(join(ROOT, 'src/ui/mondstadt_rpg_server.mjs'));
  const staticDir = join(ROOT, 'src/ui/static');
  let total = 0;
  let sok = 0;
  for (const f of walk(staticDir, ['.js'])) {
    const dirRel = relative(staticDir, dirname(f)).split('\\').join('/') || '.';
    for (const m of read(f).matchAll(REL_JS_IMPORT)) {
      total++;
      const route = '/' + posix.normalize(posix.join(dirRel, m[1]));
      if (!existsSync(resolve(dirname(f), m[1]))) fail(`${rel(f)} imports missing file ${m[1]}`);
      else if (!server.includes(`'${route}'`) && !server.includes(`"${route}"`)) {
        fail(`${rel(f)} imports ${m[1]} but server has no static route ${route}`);
      } else sok++;
    }
  }
  counts.staticImports = `${sok}/${total}`;
}

for (const [k, v] of Object.entries(counts)) console.log(`${failures.length ? 'info' : 'PASS'} ${k}: ${v}`);
if (failures.length) {
  for (const m of failures) console.error('FAIL ' + m);
  process.exit(1);
}
console.log('verify_contracts: all checks passed');
