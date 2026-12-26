// Headless HTTP end-to-end smoke. Ephemeral port + temp dir: never touches live data/.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const FAKE_KEY = 'smoke-fake-key-0123456789-DO-NOT-LEAK';
const results = [];
let base = '';

async function call(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(base + path, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

function expectStatus(r, status) {
  expect(r.status === status, `expected HTTP ${status}, got ${r.status}: ${r.text.slice(0, 160)}`);
}

function noSecret(r) {
  expect(!r.text.includes(FAKE_KEY), 'secret leaked in response');
}

async function runChecks() {
  let nodeId = '';
  await check('1 GET / -> 200 HTML', async () => {
    const r = await call('GET', '/');
    expectStatus(r, 200);
    expect(String(r.headers.get('content-type')).includes('text/html'), 'not html');
  });
  await check('2 GET /panel_registry.js -> 200 JS', async () => {
    const r = await call('GET', '/panel_registry.js');
    expectStatus(r, 200);
    expect(String(r.headers.get('content-type')).includes('javascript'), 'not js');
  });
  await check('3 GET /api/health -> ok, no secret leak', async () => {
    const r = await call('GET', '/api/health');
    expectStatus(r, 200);
    expect(r.json?.ok === true, 'health ok !== true');
    noSecret(r);
  });
  await check('4 GET /api/world-model/hierarchy', async () => {
    const r = await call('GET', '/api/world-model/hierarchy');
    expectStatus(r, 200);
    const h = r.json?.hierarchy;
    expect(r.json?.ok === true && h, 'missing hierarchy');
    for (const k of ['micro', 'meso', 'macro', 'invariants']) expect(h[k] !== undefined, `missing ${k}`);
    expect(Array.isArray(h.micro.nodes) && h.micro.nodes.length > 0, 'micro.nodes empty');
    nodeId = String(h.micro.nodes[0].id);
  });
  await check('5 POST /api/world-model/predict (policy)', async () => {
    const r = await call('POST', '/api/world-model/predict', {
      text: 'The council issues a harsh new tax', kind: 'policy', ticks: 30, delayTicks: 10, deltaTension: 20,
    });
    expectStatus(r, 200);
    expect(r.json?.ok === true, 'predict not ok');
    expect(Array.isArray(r.json.candidate?.flashpoints), 'no candidate flashpoints');
    expect(Array.isArray(r.json.baseline?.flashpoints), 'no baseline flashpoints');
    expect(r.json.diff && 'tension' in r.json.diff, 'no baseline/candidate diff');
  });
  await check('6 POST /api/world-model/commit stale -> 409', async () => {
    const r = await call('POST', '/api/world-model/commit', { text: 'x', expectedTick: 99999 });
    expectStatus(r, 409);
    expect(r.json?.code === 'STALE_TICK', 'code !== STALE_TICK');
  });
  await check('7 POST /api/world-model/decode blocked cutoff', async () => {
    expect(nodeId, 'no nodeId from hierarchy');
    const r = await call('POST', '/api/world-model/decode', { nodeId, knowledgeCutoff: -1 });
    expectStatus(r, 200);
    expect(r.json?.mode === 'offline_fallback', `mode=${r.json?.mode}`);
    expect(r.json?.proxy?.cutoffBlocked === true, 'cutoffBlocked !== true');
    noSecret(r);
  });
  await check('8 GET /assets/..%2Fpackage.json -> 400', async () => {
    const r = await call('GET', '/assets/..%2Fpackage.json');
    expectStatus(r, 400);
  });
  await check('9 assets audit + gc dryRun', async () => {
    expectStatus(await call('GET', '/api/assets/audit'), 200);
    expectStatus(await call('POST', '/api/assets/gc', { dryRun: true }), 200);
  });
  await check('10 GET /api/ops/diagnostics/export attachment', async () => {
    const r = await call('GET', '/api/ops/diagnostics/export');
    expectStatus(r, 200);
    expect(String(r.headers.get('content-disposition')).startsWith('attachment'), 'not attachment');
    expect(r.json?.ok === true, 'export not ok');
    noSecret(r);
  });
  await check('11 POST /api/ops/backup + GET /api/ops/backups', async () => {
    const b = await call('POST', '/api/ops/backup', {});
    expectStatus(b, 200);
    expect(b.json?.ok === true, 'backup not ok');
    const l = await call('GET', '/api/ops/backups');
    expectStatus(l, 200);
    expect(Array.isArray(l.json?.backups) && l.json.backups.length >= 1, 'no backups listed');
  });
  await check('12 POST /api/studio/action iceberg + nle', async () => {
    expectStatus(await call('POST', '/api/studio/action', { op: 'iceberg_diagnose' }), 200);
    expectStatus(await call('POST', '/api/studio/action', { op: 'nle_export_script', format: 'markdown' }), 200);
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'p1-smoke-'));
process.env.P1_LLM_API_KEY = FAKE_KEY;
delete process.env.P1_LLM_BASE_URL;
let app;
try {
  app = createMondstadtRpgServer({
    configPath: join(tmp, 'config', 'app_config.json'),
    dataPath: join(tmp, 'data', 'user_data.json'),
    dbPath: join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: join(tmp, 'assets'),
  });
  const { port } = await app.start(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  await runChecks();
} catch (error) {
  console.log(`FATAL ${error?.stack ?? error}`);
  results.push({ name: 'fatal', ok: false });
} finally {
  try { await app?.stop(); } catch { /* ignore shutdown errors */ }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const passed = results.filter((r) => r.ok).length;
console.log(`SMOKE ${passed}/${results.length} passed`);
process.exit(results.length === 12 && passed === 12 ? 0 : 1);
