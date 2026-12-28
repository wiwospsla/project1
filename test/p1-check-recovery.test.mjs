import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { findPage, waitSocket, sendCdp } from '../scripts/browser_deadlines.mjs';
import { resumePlan } from '../scripts/check_progress.mjs';

test('an unresponsive browser endpoint times out and only failed verification remains pending', async t => {
  const server = createServer(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const steps = { tests: {exit:0}, contracts: {exit:0}, smoke: {exit:0}, browser: {exit:null} };
  await assert.rejects(findPage(server.address().port, {exitCode:null}, 100), /startup timeout/);
  assert.deepEqual(resumePlan({version:'v',steps}, 'v').pending, ['browser']);
  steps.browser.exit = 1;
  assert.equal(resumePlan({version:'v',steps}, 'v').next, 'browser');
  await assert.rejects(findPage(0, {exitCode:1}), /Edge exited/);
});

test('failed socket and commands release pending callbacks, later requests can succeed', async () => {
  let closed = false;
  const ws = {close() { closed = true; }, send() {}};
  await assert.rejects(waitSocket(ws, 20), /connection timeout/);
  assert.ok(closed);
  const pending = new Map();
  await assert.rejects(sendCdp(ws, pending, 1, 'Runtime.evaluate', {}, 20), /command timeout: Runtime.evaluate/);
  assert.equal(pending.size, 0);
  const next = sendCdp(ws, pending, 2, 'Page.enable', {});
  pending.get(2).resolve('ready');
  assert.equal(await next, 'ready');
  assert.equal(pending.size, 0);
});
