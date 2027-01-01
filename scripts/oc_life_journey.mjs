import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  chromium = null;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-oc-life-e2e-'));
const dbPath = path.join(tmpDir, 'test.sqlite');
const dataPath = path.join(tmpDir, 'user_data.json');
const assetsDir = path.join(tmpDir, 'assets');

async function startServer() {
  const srv = createMondstadtRpgServer({ dbPath, dataPath, assetsDir });
  const { port } = await srv.start(0);
  return { srv, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(srv) {
  await srv.stop();
}

async function jsonReq(baseUrl, method, url, body) {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function runHttpFallback(baseUrlRef) {
  const g0 = await jsonReq(baseUrlRef.url, 'GET', '/api/gallery');
  assert.equal(g0.status, 200);
  const created = await jsonReq(baseUrlRef.url, 'POST', '/api/gallery', {
    op: 'create', name: '阿岚', role: '独立画师', preset: g0.data.preset, projectId: g0.data.projectId,
  });
  assert.equal(created.status, 200);
  const actorId = created.data.createdId;
  assert.ok(actorId);

  const task = await jsonReq(baseUrlRef.url, 'POST', '/api/life', {
    op: 'saveTask', actorId, slot: 'morning', title: '整理群青颜料', action: 'work', note: '按冷暖色分类',
  });
  assert.equal(task.status, 200);

  const task2 = await jsonReq(baseUrlRef.url, 'POST', '/api/life', {
    op: 'saveTask', actorId, slot: 'night', title: '清理画笔', action: 'observe', note: '保持不变',
  });
  assert.equal(task2.status, 200);

  await jsonReq(baseUrlRef.url, 'POST', '/api/life', {
    op: 'setProviders', worldDisabled: true, storyDisabled: true,
  });

  const mem = await jsonReq(baseUrlRef.url, 'POST', '/api/life', {
    op: 'recordMemory', actorId, text: '起点记忆：第一盒水彩', branch: 'solo_branch', witness: 'self',
  });
  assert.equal(mem.status, 200);

  for (let i = 0; i < 26; i++) {
    const step = await jsonReq(baseUrlRef.url, 'POST', '/api/life', { op: 'soloStep', actorId });
    assert.equal(step.status, 200);
  }

  // Record the actor's active branch after the steps (recordMemory set actor.life.branch = 'solo_branch')
  // and verify editing a task preserves its existing branch and note when body.branch/body.note are omitted.
  const beforeEdit = await jsonReq(baseUrlRef.url, 'GET', '/api/life');
  assert.equal(beforeEdit.status, 200);
  const actorBeforeEdit = beforeEdit.data.actors.find((a) => a.id === actorId);
  assert.ok(actorBeforeEdit);
  assert.equal(actorBeforeEdit.branch, 'solo_branch');
  assert.equal(actorBeforeEdit.scheduleTasks.length, 2);
  const task1Before = structuredClone(actorBeforeEdit.scheduleTasks[0]);
  const task2Before = structuredClone(actorBeforeEdit.scheduleTasks[1]);
  assert.equal(task1Before.branch, 'windblume');
  assert.equal(task1Before.note, '按冷暖色分类');
  const timelineCountBeforeEdit = actorBeforeEdit.timeline.length;
  const revBeforeEdit = beforeEdit.data.studioRev;
  const editLifeTick = beforeEdit.data.lifeTick;
  const editWorldTick = beforeEdit.data.worldTick;

  // Cancel path: no write performed -> API state unchanged
  const afterCancel = await jsonReq(baseUrlRef.url, 'GET', '/api/life');
  assert.equal(afterCancel.status, 200);
  assert.equal(afterCancel.data.studioRev, revBeforeEdit);
  assert.deepEqual(afterCancel.data.actors.find((a) => a.id === actorId).scheduleTasks, [task1Before, task2Before]);
  assert.equal(afterCancel.data.actors.find((a) => a.id === actorId).timeline.length, timelineCountBeforeEdit);

  // Edit path: omit both branch and note to verify partial edit retains existing task.branch and task.note
  const edited = await jsonReq(baseUrlRef.url, 'POST', '/api/life', {
    op: 'saveTask',
    actorId,
    taskId: task1Before.id,
    slot: 'dusk',
    title: '重排群青色卡',
    action: 'train',
  });
  assert.equal(edited.status, 200);

  return {
    actorId,
    task1Before,
    task2Before,
    timelineCountBeforeEdit,
    editLifeTick,
    editWorldTick,
  };
}

async function run() {
  let { srv, baseUrl } = await startServer();
  const baseUrlRef = { url: baseUrl };

  try {
    if (!chromium) {
      const { actorId, task1Before, task2Before, timelineCountBeforeEdit, editLifeTick, editWorldTick } = await runHttpFallback(baseUrlRef);
      await stopServer(srv);
      ({ srv, baseUrl } = await startServer());
      const after = await jsonReq(baseUrl, 'GET', `/api/life?actorId=${encodeURIComponent(actorId)}&q=${encodeURIComponent('第一盒水彩')}`);
      assert.equal(after.status, 200);
      assert.equal(after.data.fallbackMode, 'standalone_life');
      assert.equal(after.data.lifeTick, 26);
      assert.equal(after.data.worldTick, 0);
      assert.equal(after.data.timelineResults.length, 1);
      const actorAfter = after.data.actors.find((a) => a.id === actorId);
      assert.ok(actorAfter.timelineTotal >= 28);

      // Verify edited task persisted across server restart with metadata preserved & unrelated task untouched
      assert.equal(actorAfter.branch, 'solo_branch');
      assert.equal(actorAfter.scheduleTasks.length, 2);
      const task1After = actorAfter.scheduleTasks.find((t) => t.id === task1Before.id);
      const task2After = actorAfter.scheduleTasks.find((t) => t.id === task2Before.id);
      assert.ok(task1After);
      assert.equal(task1After.id, task1Before.id);
      assert.equal(task1After.createdAtTick, task1Before.createdAtTick);
      assert.equal(task1After.done, task1Before.done);
      assert.equal(task1After.note, '按冷暖色分类');
      assert.equal(task1After.branch, 'windblume');
      assert.equal(task1After.slot, 'dusk');
      assert.equal(task1After.title, '重排群青色卡');
      assert.equal(task1After.action, 'train');
      assert.deepEqual(task2After, task2Before);

      // Verify exactly one timeline record created for the edit with matching taskId and ticks
      assert.equal(actorAfter.timeline.length, timelineCountBeforeEdit + 1);
      const editQuery = await jsonReq(baseUrl, 'GET', `/api/life?actorId=${encodeURIComponent(actorId)}&q=${encodeURIComponent('重排群青色卡')}`);
      assert.equal(editQuery.status, 200);
      assert.equal(editQuery.data.timelineResults.length, 1);
      const editMark = editQuery.data.timelineResults[0];
      assert.equal(editMark.kind, 'task');
      assert.equal(editMark.taskId, task1Before.id);
      assert.equal(editMark.branch, 'windblume');
      assert.equal(editMark.lifeTick, editLifeTick);
      assert.equal(editMark.worldTick, editWorldTick);
      assert.match(editMark.text, /更新日程 · 重排群青色卡（按冷暖色分类）/);

      // Verify lifecycle ops (defer/cancel/reopen) via HTTP API and non-execution of deferred/cancelled tasks
      const tlBeforeLc = actorAfter.timeline.length;
      const deferRes = await jsonReq(baseUrl, 'POST', '/api/life', {
        op: 'deferTask', actorId, taskId: task1After.id, deferredUntilTick: null, witness: 'self',
      });
      assert.equal(deferRes.status, 200);
      const cancelRes = await jsonReq(baseUrl, 'POST', '/api/life', {
        op: 'cancelTask', actorId, taskId: task2After.id, witness: 'self',
      });
      assert.equal(cancelRes.status, 200);
      const stepRes = await jsonReq(baseUrl, 'POST', '/api/life', { op: 'soloStep', actorId });
      assert.equal(stepRes.status, 200);
      const reopenRes = await jsonReq(baseUrl, 'POST', '/api/life', {
        op: 'reopenTask', actorId, taskId: task2After.id, witness: 'self',
      });
      assert.equal(reopenRes.status, 200);
      const afterLc = await jsonReq(baseUrl, 'GET', `/api/life?actorId=${encodeURIComponent(actorId)}`);
      assert.equal(afterLc.status, 200);
      const actorLc = afterLc.data.actors.find((a) => a.id === actorId);
      assert.equal(actorLc.timeline.length, tlBeforeLc + 4);
      assert.equal(actorLc.scheduleTasks.find((t) => t.id === task1After.id).effectiveStatus, 'deferred');
      assert.equal(actorLc.scheduleTasks.find((t) => t.id === task2After.id).status, 'ready');
      assert.equal(actorLc.timeline.at(-2).taskId, null);

      console.log(JSON.stringify({ ok: true, mode: 'http_fallback_no_playwright', actorId, lifeTick: after.data.lifeTick, worldTick: after.data.worldTick, editedTaskId: task1After.id, editLifeTick, editWorldTick }));
      return;
    }

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await context.newPage();

      // 1. Standalone OC Gallery: create an independent OC with no RPG/world setup
      await page.goto(`${baseUrl}/oc-gallery`, { waitUntil: 'networkidle' });
      await page.waitForSelector('#oc-new');
      await page.click('#oc-new');
      await page.fill('#oc-name', '阿岚');
      await page.fill('#oc-role', '独立画师');
      await page.click('#oc-create');
      await page.waitForSelector('[data-oc-tab="today"]');
      const createdId = await page.evaluate(() => document.querySelector('.oc-card[aria-pressed="true"]')?.dataset?.ocActor || '');
      assert.ok(createdId, 'created OC should be selected in shelf');

      // 2. Search shelf to find the newly created OC
      await page.fill('#oc-search', '阿岚');
      assert.equal(await page.locator('.oc-card').count(), 1);

      // 3. Switch to today tab, add two editable schedule tasks, test inline edit/cancel UX, disable providers, and step independently
      await page.click('[data-oc-tab="today"]');
      await page.waitForSelector('#oc-task-title');
      await page.fill('#oc-task-title', '整理群青颜料');
      await page.click('#oc-task-add');
      await page.waitForSelector('.oc-task-item');
      assert.match(await page.textContent('#oc-task-list'), /整理群青颜料/);

      await page.fill('#oc-task-title', '清理画笔');
      await page.selectOption('#oc-task-slot', 'night');
      await page.selectOption('#oc-task-action', 'observe');
      await page.click('#oc-task-add');
      await page.waitForFunction(() => document.querySelectorAll('.oc-task-item').length === 2);

      // Capture baseline API state before testing inline cancel & save
      const beforeUiEdit = await page.evaluate(async (actorId) => {
        const res = await fetch('/api/life', { cache: 'no-store' });
        const data = await res.json();
        const actor = data.actors.find((a) => a.id === actorId);
        return {
          studioRev: data.studioRev,
          lifeTick: data.lifeTick,
          worldTick: data.worldTick,
          task1: actor.scheduleTasks[0],
          task2: actor.scheduleTasks[1],
          timelineLen: actor.timeline.length,
        };
      }, createdId);

      // Cancel inline edit: change fields, click .oc-task-cancel-btn, verify UI reverts & API state unchanged
      const task1Row = page.locator(`.oc-task-item[data-task-id="${beforeUiEdit.task1.id}"]`);
      await task1Row.locator('.oc-task-edit-btn').click();
      await task1Row.locator('.oc-task-edit-slot').waitFor();
      await task1Row.locator('.oc-task-edit-slot').selectOption('night');
      await task1Row.locator('.oc-task-edit-title').fill('应被取消的标题');
      await task1Row.locator('.oc-task-edit-action').selectOption('rest');
      await task1Row.locator('.oc-task-cancel-btn').click();
      await task1Row.locator('.oc-task-edit-btn').waitFor();
      assert.match(await task1Row.textContent(), /整理群青颜料/);
      assert.doesNotMatch(await task1Row.textContent(), /应被取消的标题/);

      const afterUiCancel = await page.evaluate(async (actorId) => {
        const res = await fetch('/api/life', { cache: 'no-store' });
        const data = await res.json();
        const actor = data.actors.find((a) => a.id === actorId);
        return {
          studioRev: data.studioRev,
          tasks: actor.scheduleTasks,
          timelineLen: actor.timeline.length,
        };
      }, createdId);
      assert.equal(afterUiCancel.studioRev, beforeUiEdit.studioRev);
      assert.deepEqual(afterUiCancel.tasks, [beforeUiEdit.task1, beforeUiEdit.task2]);
      assert.equal(afterUiCancel.timelineLen, beforeUiEdit.timelineLen);

      // Save inline edit: update slot/title/action and verify metadata preserved, unrelated task untouched, timeline mark added
      // First record a memory on a different branch so actor.life.branch diverges from task1's branch (windblume)
      await page.evaluate(async (actorId) => {
        await fetch('/api/life', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'recordMemory', actorId, text: '分支漂移：独处速写', branch: 'solo_branch', witness: 'self' }),
        });
      }, createdId);
      const beforeUiSaveTimelineLen = beforeUiEdit.timelineLen + 1;

      await task1Row.locator('.oc-task-edit-btn').click();
      await task1Row.locator('.oc-task-edit-slot').selectOption('dusk');
      await task1Row.locator('.oc-task-edit-title').fill('重排群青色卡');
      await task1Row.locator('.oc-task-edit-action').selectOption('train');
      await task1Row.locator('.oc-task-save-btn').click();
      await task1Row.locator('.oc-task-edit-btn').waitFor();
      assert.match(await task1Row.textContent(), /重排群青色卡/);

      const afterUiSave = await page.evaluate(async (actorId) => {
        const res = await fetch('/api/life', { cache: 'no-store' });
        const data = await res.json();
        const actor = data.actors.find((a) => a.id === actorId);
        return {
          branch: actor.branch,
          task1: actor.scheduleTasks.find((t) => t.id === actor.scheduleTasks[0].id),
          task2: actor.scheduleTasks.find((t) => t.id === actor.scheduleTasks[1].id),
          timeline: actor.timeline,
        };
      }, createdId);
      assert.equal(afterUiSave.branch, 'solo_branch');
      assert.equal(afterUiSave.task1.id, beforeUiEdit.task1.id);
      assert.equal(afterUiSave.task1.createdAtTick, beforeUiEdit.task1.createdAtTick);
      assert.equal(afterUiSave.task1.done, beforeUiEdit.task1.done);
      assert.equal(afterUiSave.task1.note, beforeUiEdit.task1.note);
      assert.equal(afterUiSave.task1.branch, beforeUiEdit.task1.branch);
      assert.equal(afterUiSave.task1.slot, 'dusk');
      assert.equal(afterUiSave.task1.title, '重排群青色卡');
      assert.equal(afterUiSave.task1.action, 'train');
      assert.deepEqual(afterUiSave.task2, beforeUiEdit.task2);
      assert.equal(afterUiSave.timeline.length, beforeUiSaveTimelineLen + 1);
      const uiEditMark = afterUiSave.timeline.at(-1);
      assert.equal(uiEditMark.kind, 'task');
      assert.equal(uiEditMark.taskId, beforeUiEdit.task1.id);
      assert.equal(uiEditMark.branch, beforeUiEdit.task1.branch);
      assert.equal(uiEditMark.lifeTick, beforeUiEdit.lifeTick);
      assert.equal(uiEditMark.worldTick, beforeUiEdit.worldTick);
      assert.match(uiEditMark.text, /更新日程 · 重排群青色卡/);

      await page.evaluate(async () => {
        await fetch('/api/life', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'setProviders', worldDisabled: true, storyDisabled: true }),
        });
      });

      await page.click('#oc-solo-step');
      await page.waitForTimeout(150);
      await page.click('#oc-solo-step');
      await page.waitForTimeout(200);
      const liveText = await page.textContent('#oc-live');
      assert.match(liveText, /生活第\s*[2-9]\d*\s*步/);
      assert.match(liveText, /世界第\s*0\s*拍/);
      assert.equal(await page.isVisible('#oc-fallback-banner'), true);
      assert.ok((await page.textContent('.oc-bubble'))?.trim());

      // 4. Draft preservation and edited task persistence across reload
      await page.fill('#oc-note', '草稿：明天去买画纸');
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('#oc-note');
      assert.equal(await page.inputValue('#oc-note'), '草稿：明天去买画纸');
      assert.match(await page.textContent('#oc-task-list'), /重排群青色卡/);
      assert.match(await page.textContent('#oc-task-list'), /清理画笔/);

      // 5. Push >24 timeline events with a unique early memory
      await page.evaluate(async (actorId) => {
        await fetch('/api/life', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'recordMemory', actorId, text: '起点记忆：第一盒水彩' }),
        });
        for (let i = 0; i < 25; i++) {
          await fetch('/api/life', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: 'soloStep', actorId }),
          });
        }
      }, createdId);

      // 6. Restart server completely and verify persistence + history separation + searchable >24 timeline
      await stopServer(srv);
      ({ srv, baseUrl } = await startServer());

      await page.goto(`${baseUrl}/oc-gallery?actorId=${encodeURIComponent(createdId)}`, { waitUntil: 'networkidle' });
      await page.waitForSelector('#oc-task-history');
      const historyText = await page.textContent('#oc-task-history');
      assert.match(historyText, /重排群青色卡/);
      assert.match(historyText, /清理画笔/);
      assert.match(historyText, /已完成/);
      assert.doesNotMatch(await page.textContent('#oc-task-list'), /重排群青色卡/);
      assert.doesNotMatch(await page.textContent('#oc-task-list'), /清理画笔/);

      // Reopen one completed task from history -> returns to active list, then cancel it -> returns to history
      const reopenRow = page.locator(`#oc-task-history .oc-task-item[data-task-id="${beforeUiEdit.task1.id}"]`);
      await reopenRow.locator('.oc-task-reopen-btn').click();
      await page.locator(`#oc-task-list .oc-task-item[data-task-id="${beforeUiEdit.task1.id}"]`).waitFor();
      assert.match(await page.textContent('#oc-task-list'), /重排群青色卡/);
      const activeReopened = page.locator(`#oc-task-list .oc-task-item[data-task-id="${beforeUiEdit.task1.id}"]`);
      await activeReopened.locator('.oc-task-defer-btn').click();
      await page.locator(`#oc-task-list .oc-task-item[data-task-id="${beforeUiEdit.task1.id}"][data-task-status="deferred"]`).waitFor();
      assert.match(await activeReopened.textContent(), /已延后/);
      await activeReopened.locator('.oc-task-cancel-task-btn').click();
      await page.locator(`#oc-task-history .oc-task-item[data-task-id="${beforeUiEdit.task1.id}"][data-task-status="cancelled"]`).waitFor();
      assert.match(await page.textContent('#oc-task-history'), /已取消/);

      await page.click('[data-oc-tab="journal"]');
      await page.waitForSelector('#oc-tl-search');
      const summaryText = await page.textContent('#oc-tl-summary');
      assert.match(summaryText, /共|全部/);
      await page.fill('#oc-tl-search', '第一盒水彩');
      await page.waitForTimeout(100);
      assert.match(await page.textContent('#oc-tl-list'), /第一盒水彩/);
      await page.fill('#oc-tl-search', '更新日程 · 重排群青色卡');
      await page.waitForTimeout(100);
      assert.match(await page.textContent('#oc-tl-list'), /更新日程 · 重排群青色卡/);
      await page.fill('#oc-tl-search', '延后日程 · 重排群青色卡');
      await page.waitForTimeout(100);
      assert.match(await page.textContent('#oc-tl-list'), /延后日程 · 重排群青色卡/);
      await page.fill('#oc-tl-search', '取消日程 · 重排群青色卡');
      await page.waitForTimeout(100);
      assert.match(await page.textContent('#oc-tl-list'), /取消日程 · 重排群青色卡/);

      // 7. Re-enable providers and confirm shared shell exposes optional OC gallery link
      await page.evaluate(async () => {
        await fetch('/api/life', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'setProviders', worldDisabled: false, storyDisabled: false }),
        });
      });
      await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
      await page.waitForSelector('#ss-left');
      assert.ok((await page.locator('[data-shell-oc-entry], a[href*="/oc-gallery"]').count()) > 0);

      console.log(JSON.stringify({ ok: true, mode: 'playwright', createdId, summaryText }));
    } finally {
      await browser.close();
    }
  } finally {
    await stopServer(srv);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
