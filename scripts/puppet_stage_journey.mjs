// Headless Edge CDP pixel-diff journey for standalone /director/puppet (zero deps).
// Uses temp dirs + ephemeral ports; never touches live data/ or ports 53292-53295.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  console.log('FAIL msedge.exe not found');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'p1-puppet-journey-'));
  const consoleErrors = [];
  const pageExceptions = [];
  let app = null;
  let proc = null;
  let ws = null;
  let seq = 0;
  const pending = new Map();
  let exitCode = 1;

  const send = (method, params = {}, timeout = 30000) =>
    sendCdp(ws, pending, ++seq, method, params, timeout);

  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new Error(`eval error: ${msg}`);
    }
    return r.result.value;
  };

  const waitFor = async (expr, label, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = await ev(`Boolean(${expr})`).catch(() => false);
      if (hit) return;
      await sleep(150);
    }
    throw new Error(`timeout waiting for: ${label}`);
  };

  try {
    app = createMondstadtRpgServer({
      port: 0,
      configDir: join(tmp, 'config'),
      configPath: join(tmp, 'config', 'app_config.json'),
      dataPath: join(tmp, 'data', 'user_data.json'),
      dbPath: join(tmp, 'data', 'rp_store.sqlite'),
      assetsDir: join(tmp, 'assets'),
    });
    const started = await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${started.port}`;

    // 2. Plan & apply a puppet rig via HTTP.
    const planRes = await api(base, 'POST', '/api/subject/puppet/rig/plan', {
      puppetId: 'journey_p1',
      baseRef: '/awei.png',
      topRef: '/awei.png',
      baseSize: { width: 256, height: 256 },
      topSize: { width: 256, height: 256 },
      cols: 4,
      rows: 4,
    });
    if (planRes.status !== 200 || !planRes.data?.plan) {
      throw new Error(`rig/plan failed: status=${planRes.status} body=${JSON.stringify(planRes.data)}`);
    }

    const applyRes = await api(base, 'POST', '/api/subject/puppet/rig/apply', {
      plan: planRes.data.plan,
      commandId: 'cmd_puppet_journey_1',
    });
    if (
      applyRes.status !== 200 ||
      applyRes.data?.ok !== true ||
      applyRes.data?.replayed !== false
    ) {
      throw new Error(`rig/apply failed: status=${applyRes.status} body=${JSON.stringify(applyRes.data)}`);
    }

    const stateBefore = await api(base, 'GET', '/api/studio/state');
    if (stateBefore.status !== 200 || typeof stateBefore.data?.studioRev !== 'number') {
      throw new Error(`studio/state before failed: status=${stateBefore.status}`);
    }
    const revBefore = stateBefore.data.studioRev;

    // Launch headless Edge over raw CDP.
    const cdpPort = await freePort();
    proc = spawn(
      edge,
      [
        '--headless=new',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${join(tmp, 'profile')}`,
        '--no-first-run',
        '--disable-gpu',
        '--window-size=1280,900',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const target = await findPage(cdpPort, proc);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await waitSocket(ws);
    ws.onclose = () => {
      for (const cb of pending.values()) cb.reject(new Error('CDP closed'));
    };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) {
        const p = pending.get(d.id);
        pending.delete(d.id);
        if (d.error) p.reject(new Error(d.error.message));
        else p.resolve(d.result);
      } else if (d.method === 'Runtime.exceptionThrown') {
        const ex = d.params.exceptionDetails;
        pageExceptions.push(ex.exception?.description || ex.text || 'unknown exception');
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
        const msg = (d.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleErrors.push(msg || 'console.error');
      } else if (d.method === 'Log.entryAdded' && d.params.entry?.level === 'error') {
        consoleErrors.push(d.params.entry.text || 'log.error');
      }
    };

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');

    // 3. Open standalone puppet stage page.
    const url = `${base}/director/puppet?puppetId=journey_p1`;
    await send('Page.navigate', { url });
    await waitFor(
      'window.p1PuppetStage && window.p1PuppetStage.getStats().renderCount >= 2 ' +
        '&& window.p1PuppetStage.getImageErrors().length === 0 ' +
        '&& String(window.p1PuppetStage.getStats().status).includes("已载入木偶")',
      'puppet stage loaded with image',
      20000,
    );
    // Allow one animation frame for canvas draw to settle.
    await sleep(200);

    // 4. Take pixel snapshot A and assert canvas is non-blank.
    const snapAInfo = await ev(`(() => {
      const c = document.getElementById('puppet-stage');
      if (!c) return { ok: false, reason: 'missing #puppet-stage' };
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      window.__snapA = Array.from(d);
      const total = c.width * c.height;
      let nonBg = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (Math.abs(d[i] - 20) > 8 || Math.abs(d[i + 1] - 25) > 8 || Math.abs(d[i + 2] - 34) > 8) {
          nonBg += 1;
        }
      }
      return { ok: true, width: c.width, height: c.height, nonBgRatio: nonBg / total };
    })()`);
    if (!snapAInfo?.ok) throw new Error(`snapshot A failed: ${snapAInfo?.reason}`);
    if (!(snapAInfo.nonBgRatio > 0.01)) {
      throw new Error(`canvas appears blank: nonBgRatio=${snapAInfo.nonBgRatio.toFixed(4)}`);
    }

    const getBoneHandle = async (boneName, poseMap) => {
      const arg = JSON.stringify({ boneName, poseMap: poseMap || null });
      const handle = await ev(`(() => {
        const { boneName, poseMap } = ${arg};
        const c = document.getElementById('puppet-stage');
        c.scrollIntoView({ block: 'center', inline: 'center' });
        const r = c.getBoundingClientRect();
        const rig = window.p1PuppetStage.getRig();
        const b = rig.skeleton.bones.find((x) => x.name === boneName);
        if (!b) return { ok: false, reason: boneName + ' not found' };
        const srcPose = poseMap || rig.pose || {};
        const p = srcPose[boneName] || { dx: 0, dy: 0, rot: 0 };
        const hx = (b.x || 0) + (p.dx || 0);
        const hy = (b.y || 0) + (p.dy || 0);
        const rad = (((b.rotation || 0) + (p.rot || 0)) * Math.PI) / 180;
        const tx = hx + (b.length || 0) * Math.cos(rad);
        const ty = hy + (b.length || 0) * Math.sin(rad);
        const cx = c.width / 2 + tx;
        const cy = c.height / 2 - ty;
        return {
          ok: true,
          clientX: r.left + cx * (r.width / c.width),
          clientY: r.top + cy * (r.height / c.height),
          cx,
          cy,
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        };
      })()`);
      if (!handle?.ok) throw new Error(`handle lookup failed for ${boneName}: ${handle?.reason}`);
      return handle;
    };

    const dragAndHold = async (startX, startY, dx, dy, steps = 6) => {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: startX,
        y: startY,
        button: 'none',
      });
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: startX,
        y: startY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      for (let i = 1; i <= steps; i += 1) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: startX + (dx * i) / steps,
          y: startY + (dy * i) / steps,
          button: 'left',
          buttons: 1,
        });
        await sleep(30);
      }
      return { endX: startX + dx, endY: startY + dy };
    };

    // 5. Compute bone_top (unobstructed top layer) tail handle coordinates.
    const topHandle = await getBoneHandle('bone_top', null);

    // 6. Drag bone_top tail handle by (+60px, -30px) in 6 steps; hold before release.
    const topEnd = await dragAndHold(topHandle.clientX, topHandle.clientY, 60, -30, 6);

    // 7. Read-only check mid-drag: preview must not write studioRev.
    const statePreview = await api(base, 'GET', '/api/studio/state');
    if (statePreview.status !== 200 || typeof statePreview.data?.studioRev !== 'number') {
      throw new Error(`studio/state preview failed: status=${statePreview.status}`);
    }
    const revPreview = statePreview.data.studioRev;
    if (revPreview !== revBefore) {
      throw new Error(`preview mutated studioRev: before=${revBefore} preview=${revPreview}`);
    }

    // 8. Release mouse and wait for apply status + pixel diff A vs B.
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: topEnd.endX,
      y: topEnd.endY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });

    await waitFor(
      'String(window.p1PuppetStage.getStats().status).includes("已保存姿态")',
      'pose saved status after bone_top mouseReleased',
      10000,
    );

    const diff = await ev(`(() => {
      const c = document.getElementById('puppet-stage');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const a = window.__snapA;
      const total = c.width * c.height;
      let changed = 0;
      let contentPixelsA = 0;
      let contentChanged = 0;
      for (let i = 0; i < d.length; i += 4) {
        const isContentA =
          Math.abs(a[i] - 20) > 8 ||
          Math.abs(a[i + 1] - 25) > 8 ||
          Math.abs(a[i + 2] - 34) > 8;
        const isChanged =
          Math.abs(d[i] - a[i]) > 8 ||
          Math.abs(d[i + 1] - a[i + 1]) > 8 ||
          Math.abs(d[i + 2] - a[i + 2]) > 8 ||
          Math.abs(d[i + 3] - a[i + 3]) > 8;
        if (isChanged) changed += 1;
        if (isContentA) {
          contentPixelsA += 1;
          if (isChanged) contentChanged += 1;
        }
      }
      const contentRatio = contentPixelsA > 0 ? contentChanged / contentPixelsA : 0;
      const canvasRatio = total > 0 ? changed / total : 0;
      return {
        changed,
        total,
        contentChanged,
        contentPixelsA,
        contentRatio,
        canvasRatio,
      };
    })()`);

    // 9. Verify persisted bone_top pose and studioRev increment.
    const rigAfterTop = await api(base, 'GET', '/api/subject/puppet/rig?puppetId=journey_p1');
    if (rigAfterTop.status !== 200 || !rigAfterTop.data?.rig) {
      throw new Error(`rig GET after bone_top failed: status=${rigAfterTop.status}`);
    }
    const topPoseAfter1 = rigAfterTop.data.rig?.pose?.bone_top || { dx: 0, dy: 0, rot: 0 };
    if (!topPoseAfter1.dx && !topPoseAfter1.dy) {
      throw new Error(
        `bone_top pose not updated: pose=${JSON.stringify(rigAfterTop.data.rig?.pose)} ` +
          `contentRatio=${diff.contentRatio.toFixed(3)} ` +
          `(${diff.contentChanged}/${diff.contentPixelsA}) ` +
          `canvasRatio=${diff.canvasRatio.toFixed(3)} (${diff.changed}/${diff.total})`,
      );
    }

    const stateAfter = await api(base, 'GET', '/api/studio/state');
    if (stateAfter.status !== 200 || typeof stateAfter.data?.studioRev !== 'number') {
      throw new Error(`studio/state after failed: status=${stateAfter.status}`);
    }
    const revApplied = stateAfter.data.studioRev;
    if (revApplied !== revBefore + 1) {
      throw new Error(`unexpected studioRev after apply: before=${revBefore} applied=${revApplied}`);
    }

    // Check content pixel diff ratio threshold >= 0.20 (canvasRatio is reference only).
    if (!(diff.contentRatio >= 0.20)) {
      throw new Error(
        `content pixel diff ratio below 0.20: contentRatio=${diff.contentRatio.toFixed(3)} ` +
          `(${diff.contentChanged}/${diff.contentPixelsA}) ` +
          `canvasRatio=${diff.canvasRatio.toFixed(3)} (${diff.changed}/${diff.total}) ` +
          `pose=${JSON.stringify(topPoseAfter1)}`,
      );
    }

    // 10. Step 2: prove bone_base is independently selectable without breaking bone_top.
    const latestRig = await api(base, 'GET', '/api/subject/puppet/rig?puppetId=journey_p1');
    if (latestRig.status !== 200 || !latestRig.data?.rig) {
      throw new Error(`rig GET before bone_base drag failed: status=${latestRig.status}`);
    }
    const baseHandle = await getBoneHandle('bone_base', latestRig.data.rig.pose);
    const baseEnd = await dragAndHold(baseHandle.clientX, baseHandle.clientY, 20, 10, 6);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: baseEnd.endX,
      y: baseEnd.endY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });

    const waitRevEnd = Date.now() + 10000;
    let revAfterBase = revApplied;
    while (Date.now() < waitRevEnd) {
      const s = await api(base, 'GET', '/api/studio/state');
      if (s.status === 200 && typeof s.data?.studioRev === 'number') {
        revAfterBase = s.data.studioRev;
        if (revAfterBase >= revApplied + 1) break;
      }
      await sleep(150);
    }
    if (revAfterBase !== revApplied + 1) {
      throw new Error(
        `bone_base drag did not increment studioRev: expected=${revApplied + 1} got=${revAfterBase}`,
      );
    }

    const rigAfterBase = await api(base, 'GET', '/api/subject/puppet/rig?puppetId=journey_p1');
    if (rigAfterBase.status !== 200 || !rigAfterBase.data?.rig) {
      throw new Error(`rig GET after bone_base failed: status=${rigAfterBase.status}`);
    }
    const basePoseAfter2 = rigAfterBase.data.rig?.pose?.bone_base || { dx: 0, dy: 0, rot: 0 };
    const topPoseAfter2 = rigAfterBase.data.rig?.pose?.bone_top || { dx: 0, dy: 0, rot: 0 };
    if (!basePoseAfter2.dx && !basePoseAfter2.dy) {
      throw new Error(
        `bone_base pose not updated: pose=${JSON.stringify(rigAfterBase.data.rig?.pose)}`,
      );
    }
    if (topPoseAfter2.dx !== topPoseAfter1.dx || topPoseAfter2.dy !== topPoseAfter1.dy) {
      throw new Error(
        `bone_base drag altered bone_top: before=${JSON.stringify(topPoseAfter1)} ` +
          `after=${JSON.stringify(topPoseAfter2)}`,
      );
    }

    // 11. Assert no console errors or page exceptions.
    if (consoleErrors.length > 0 || pageExceptions.length > 0) {
      const detail = { consoleErrors, pageExceptions };
      throw new Error(`browser errors detected: ${JSON.stringify(detail)}`);
    }

    console.log(
      `PUPPET_JOURNEY_PASS contentRatio=${diff.contentRatio.toFixed(3)} ` +
        `canvasRatio=${diff.canvasRatio.toFixed(3)} ` +
        `revBefore=${revBefore} revPreview=${revPreview} revApplied=${revApplied}`,
    );
    exitCode = 0;
  } catch (err) {
    console.log(`FAIL ${err?.message || err}`);
    exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    await sleep(300);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* profile may be locked */ }
  }
  process.exit(exitCode);
}

main();
