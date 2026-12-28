import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNavGroups, findPanel, matchesPanel, LEGACY_DOM_PANELS } from '../src/ui/static/panel_registry.js';
import { renderExtendedCenterPanel } from '../src/ui/static/studio_shell_panels.js';

const ids = `oc_lab story_process world_sim rp_mainline constellation festival_stage story_cards asset_upload
  actor_phil text_mapping overlay_diag emergence_lab storylet_stag event_chunks rpgplus_dsl viewer_iso legacy_inspector
  monitor play gamelet world_model actors scenes stocks switches memories ego iceberg rules flows deduce bundle art
  composite pov chat_view dossier_view solo_au plugins plugin_slots assets_audit`.split(/\s+/);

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
