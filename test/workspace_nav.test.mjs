import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNavGroups, findPanel, matchesPanel, LEGACY_DOM_PANELS } from '../src/ui/static/panel_registry.js';
import { renderExtendedCenterPanel } from '../src/ui/static/studio_shell_panels.js';
import { createStudioStore, formatStudioContextSummary } from '../src/ui/static/studio_store.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ids = `oc_lab story_process world_sim rp_mainline constellation festival_stage story_cards asset_upload
  actor_phil text_mapping overlay_diag emergence_lab storylet_stag event_chunks rpgplus_dsl viewer_iso legacy_inspector
  monitor play gamelet world_model terra_atlas actors scenes stocks switches memories ego iceberg rules flows deduce
  bundle art composite pov chat_view dossier_view solo_au plugins plugin_slots assets_audit`.split(/\s+/);

test('四个空间完整保留所有入口，每个入口只出现一次', () => {
  const groups = buildNavGroups();
  assert.deepEqual(groups.map(([title]) => title), ['游玩', '世界', '演出', '推演']);
  assert.deepEqual(groups.flatMap(([, items]) => items.map(([id]) => id)).sort(), [...ids].sort());
  assert.equal(new Set(LEGACY_DOM_PANELS.map(p => p.domId)).size, 17);
  for (const [, items] of groups) {
    assert.ok(items.some(([id]) => findPanel(id).advanced));
    assert.ok(items.some(([id]) => !findPanel(id).advanced));
  }
});

test('跨空间搜索支持旧名、英文编号、折叠工具和多个关键词', () => {
  for (const id of ids) {
    assert.ok(matchesPanel(id, id.toUpperCase()));
    assert.ok(matchesPanel(id, findPanel(id).label));
  }
  assert.ok(matchesPanel('monitor', ' 时间轴 '));
  assert.ok(matchesPanel('story_process', '推演  bDi'));
  assert.ok(matchesPanel('pov', '他以为'));
  assert.ok(!matchesPanel('monitor', '世界 时间轴'));
  assert.ok(!matchesPanel('missing', ''));
});

test('消息和档案空页可以直接前往相关工具', t => {
  let destination;
  const store = { setCat(value) { destination = value; } };
  const original = globalThis.document;
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
  globalThis.document = { createElement(tag) {
    return { tag, attrs: {}, children: [], append(...nodes) { this.children.push(...nodes); },
      setAttribute(name, value) { this.attrs[name] = value; },
      addEventListener(type, callback) { this[type] = callback; } };
  } };
  for (const [cat, target] of [['chat_view', 'memories'], ['dossier_view', 'actors']]) {
    const panel = renderExtendedCenterPanel(cat, { snap: {} }, { store });
    const empty = panel.children.find(node => node.className === 'ss-next');
    empty.children.find(node => node.attrs['data-ss-related'] === target).click();
    assert.equal(destination, target);
  }
});

test('formatStudioContextSummary 复用单一 store 状态并区分预演/已确认写入且不虚报自动保存', () => {
  const empty = formatStudioContextSummary({});
  assert.equal(empty.projectId, '—');
  assert.equal(empty.presetLabel, '未加载');
  assert.equal(empty.rev, '—');
  assert.equal(empty.selectedLabel, '未选中对象');
  assert.equal(empty.dirtyTrackingAvailable, false);
  assert.ok(!empty.writeState.label.includes('已自动保存'));
  assert.ok(!empty.writeState.label.includes('脏状态'));
  assert.equal(empty.contextNoticeText, '尚未加载修订；面板草稿需按各处提示保存');

  const snap = {
    projectId: 'proj_alpha',
    preset: 'windblume',
    studioRev: 12,
    undoCount: 4,
    redoCount: 1,
    actors: [{ id: 'act_jean', name: '琴' }],
    scenes: [{ id: 'sc_plaza', name: '风花广场' }],
  };
  const synced = formatStudioContextSummary({ snap, selected: { kind: 'actor', id: 'act_jean' } });
  assert.equal(synced.projectLabel, 'proj_alpha');
  assert.equal(synced.presetLabel, '风花之刻');
  assert.equal(synced.rev, 'r12');
  assert.equal(synced.selectedLabel, '角色：琴');
  assert.equal(synced.undoCount, 4);
  assert.equal(synced.redoCount, 1);
  assert.equal(synced.writeState.phase, 'synced');
  assert.equal(synced.dirtyTrackingAvailable, false);
  assert.equal(synced.writeState.label, '已载入当前修订');
  assert.ok(!synced.writeState.label.includes('无全局脏状态跟踪'));
  assert.ok(!synced.writeState.label.includes('脏状态'));
  assert.equal(synced.contextNoticeText, '当前修订 r12；面板草稿需按各处提示保存');
  assert.ok(!synced.contextNoticeText.includes('已自动保存'));
  assert.ok(synced.writeState.detail.includes('未启用全局自动保存'));

  const preview = formatStudioContextSummary({
    snap,
    selected: { kind: 'scene', id: 'sc_plaza' },
    lastActivity: { phase: 'preview', op: 'activity_plan', label: '活动预演（未写回）' },
    notice: { text: '只读预演完成', kind: 'info' },
  });
  assert.equal(preview.selectedLabel, '场景：风花广场');
  assert.equal(preview.writeState.phase, 'preview');
  assert.equal(preview.writeState.label, '只读预演（未写回）');
  assert.equal(preview.noticeText, '只读预演完成');
  assert.equal(preview.contextNoticeText, '操作提示见下方');
  assert.ok(!preview.contextNoticeText.includes(preview.noticeText));

  const errNotice = formatStudioContextSummary({
    snap,
    lastActivity: { phase: 'error', op: 'travel_exit', label: '这条路被门锁开关锁住了' },
    notice: { text: '这条路被门锁开关锁住了', kind: 'warn' },
  });
  assert.equal(errNotice.writeState.phase, 'error');
  assert.equal(errNotice.writeState.label, '上次操作未完成');
  assert.equal(errNotice.noticeText, '这条路被门锁开关锁住了');
  assert.equal(errNotice.contextNoticeText, '操作提示见下方');
  assert.ok(!errNotice.contextNoticeText.includes('这条路被门锁开关锁住了'));

  const confirmed = formatStudioContextSummary({
    snap: { ...snap, studioRev: 13 },
    selected: { kind: 'actor', id: 'act_jean' },
    lastActivity: { phase: 'confirmed', op: 'tick_world', label: '已确认写入 r13' },
  });
  assert.equal(confirmed.rev, 'r13');
  assert.equal(confirmed.writeState.phase, 'confirmed');
  assert.equal(confirmed.writeState.label, '已确认写入');
  assert.equal(confirmed.contextNoticeText, '当前修订 r13；面板草稿需按各处提示保存');
});

test('studio_store.dispatch 区分只读预演与确认写入，并在失败时标为未完成', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const baseSnap = {
    ok: true,
    projectId: 'proj_1',
    epoch: 'ep_1',
    preset: 'dsmp_s2',
    studioRev: 5,
    undoCount: 0,
    redoCount: 0,
    actors: [{ id: 'a1', name: '阿岚' }],
    scenes: [],
  };
  let nextResp = { ok: true, status: 200, body: baseSnap };
  globalThis.fetch = async () => ({
    ok: nextResp.ok,
    status: nextResp.status,
    json: async () => nextResp.body,
  });

  const store = createStudioStore();
  await store.refresh();
  assert.equal(store.getState().lastActivity.phase, 'synced');

  // Read-only preview op does not bump rev and sets phase=preview.
  nextResp = { ok: true, status: 200, body: { ...baseSnap, readOnly: true } };
  await store.dispatch({ op: 'dispatch_preview', text: '测试' });
  assert.equal(store.getState().lastActivity.phase, 'preview');

  // Confirmed write sets phase=confirmed.
  nextResp = { ok: true, status: 200, body: { ...baseSnap, studioRev: 6, undoCount: 1 } };
  await store.dispatch({ op: 'tick_world', ticks: 1 });
  assert.equal(store.getState().lastActivity.phase, 'confirmed');
  assert.equal(store.getState().snap.studioRev, 6);

  // Failed op sets phase=error and preserves previous snapshot.
  nextResp = { ok: false, status: 400, body: { ok: false, code: 'EXIT_LOCKED' } };
  await assert.rejects(() => store.dispatch({ op: 'travel_exit' }), /EXIT_LOCKED/);
  assert.equal(store.getState().lastActivity.phase, 'error');
  assert.equal(store.getState().snap.studioRev, 6);
});

test('studio_shell 与 CSS 包含响应式共享上下文状态栏，且不重复展示操作提示、不虚报自动保存', () => {
  const root = resolve(import.meta.dirname, '..');
  const storeSrc = readFileSync(resolve(root, 'src/ui/static/studio_store.js'), 'utf8');
  const shellSrc = readFileSync(resolve(root, 'src/ui/static/studio_shell.js'), 'utf8');
  const cssSrc = readFileSync(resolve(root, 'src/ui/static/studio_shell.css'), 'utf8');
  assert.match(shellSrc, /id:\s*'ss-context-bar'/);
  assert.match(shellSrc, /formatStudioContextSummary/);
  assert.match(shellSrc, /ss-ctx-project/);
  assert.match(shellSrc, /ss-ctx-preset/);
  assert.match(shellSrc, /ss-ctx-rev/);
  assert.match(shellSrc, /ss-ctx-selected/);
  assert.match(shellSrc, /ss-ctx-history/);
  assert.match(shellSrc, /ss-ctx-write-state/);
  assert.match(shellSrc, /ss-ctx-notice/);
  assert.match(shellSrc, /ctx\.contextNoticeText/);
  assert.ok(!shellSrc.includes("ctx.noticeText || '操作提示：暂无新提示"));
  assert.ok(!shellSrc.includes('无全局脏状态跟踪'));
  assert.ok(!storeSrc.includes('无全局脏状态跟踪'));
  assert.match(storeSrc, /操作提示见下方/);
  assert.match(storeSrc, /面板草稿需按各处提示保存/);
  assert.match(storeSrc, /未启用全局自动保存/);
  assert.match(shellSrc, /id:\s*'ss-notice'/);
  assert.match(shellSrc, /noticeBar\.append\(el\('span', \{\}, st\.notice\.text\)\)/);
  assert.match(cssSrc, /\.ss-context-bar\b/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*760px\)[\s\S]*\.ss-context-bar/);
});
