// Phase D: diagnostics ring, redaction, bundle shape, and live /api/ops/diagnostics* routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiagnostics } from '../src/infrastructure/diagnostics.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const FAKE_KEY = 'sk-' + 'DIAG-test-99999';
const FAKE_BEARER = 'Bearer ' + 'abc.DEF-123456';

test('ring buffer is capped and keeps newest entries', () => {
  const d = createDiagnostics({ maxEntries: 5 });
  for (let i = 0; i < 12; i++) d.record({ level: 'info', scope: 't', code: `C${i}`, message: `m${i}` });
  const rows = d.list({ limit: 100 });
  assert.equal(rows.length, 5);
  assert.equal(rows[0].code, 'C11');
  assert.equal(rows[4].code, 'C7');
  d.clear();
  assert.equal(d.list({}).length, 0);
});

test('list filters by level', () => {
  const d = createDiagnostics();
  d.record({ level: 'info', message: 'a' });
  d.record({ level: 'error', message: 'b' });
  assert.equal(d.list({ level: 'error' }).length, 1);
});

test('secrets are redacted and long messages truncated', () => {
  const d = createDiagnostics();
  d.record({ level: 'error', scope: FAKE_KEY, message: `fail ${FAKE_KEY} ${FAKE_BEARER} ${'x'.repeat(2000)}` });
  const bundle = d.exportBundle({ meta: { note: FAKE_KEY, nested: { k: FAKE_BEARER } } });
  const text = JSON.stringify(bundle);
  assert.ok(!text.includes('DIAG-test-99999'));
  assert.ok(!text.includes('abc.DEF-123456'));
  assert.ok(bundle.entries[0].message.length <= 300);
});

test('exportBundle has expected shape', () => {
  const d = createDiagnostics();
  d.record({ level: 'warn', scope: 'http', traceId: 'tr-1', code: 'X', message: 'hi', latencyMs: 12.4 });
  const b = d.exportBundle({ meta: { v: 1 } });
  assert.equal(b.kind, 'p1-diagnostics-bundle');
  assert.equal(typeof b.uptimeSec, 'number');
  assert.equal(b.counts.warn, 1);
  assert.equal(b.entries[0].latencyMs, 12);
  assert.deepEqual(b.meta, { v: 1 });
});

test('live /api/ops/diagnostics and /export return 200 with no secret leak', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-diag-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    // Trigger a recorded error: invalid JSON body. The secret-like text sits in a header, never echoed.
    const bad = await fetch(`${base}/api/text-mapping`, {
      method: 'POST', body: '{not json', headers: { 'x-trace-id': 'trace-' + FAKE_KEY },
    });
    assert.equal(bad.status, 400);

    const res = await fetch(`${base}/api/ops/diagnostics`);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.ok(j.counts.total >= 1);
    assert.equal(j.entries[0].code, 'INVALID_JSON');
    assert.ok(!JSON.stringify(j).includes('DIAG-test-99999'));

    const ex = await fetch(`${base}/api/ops/diagnostics/export`);
    assert.equal(ex.status, 200);
    assert.match(ex.headers.get('content-disposition') || '', /^attachment/);
    const raw = await ex.text();
    assert.ok(!raw.includes('DIAG-test-99999'));
    const bundle = JSON.parse(raw);
    assert.equal(typeof bundle.version, 'string');
    assert.equal(typeof bundle.uptimeSec, 'number');
    assert.ok(Array.isArray(bundle.entries) && bundle.counts.total >= 1);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
