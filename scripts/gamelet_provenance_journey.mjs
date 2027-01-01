import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export async function verifyGameletProvenanceJourney({ api, ev, click, send, waitFor, base, openView, dismissSplash }) {
  const scope = s => ({ projectId: s.projectId, epoch: s.epoch, expectedRev: s.studioRev });
  const shotDir = process.env.P1_SHOT_DIR || process.env.P1_EVIDENCE_DIR || '';
  const manifest = [];
  async function capture(name, note = '') {
    if (!shotDir) return;
    mkdirSync(shotDir, { recursive: true });
    const vp = await ev(`({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1, url: location.href })`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(shot.data, 'base64');
    const file = `${name}.png`;
    writeFileSync(join(shotDir, file), buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    manifest.push({ name, file, sha256, bytes: buf.length, viewport: vp, note, capturedAt: new Date().toISOString() });
    writeFileSync(join(shotDir, 'manifest.json'), JSON.stringify({ case: 'gamelet_provenance', acceptance: '8c112e06-7a5a-4463-afc2-2c41e6e98a1d', screenshots: manifest }, null, 2));
  }

  // 1. Seed a legacy independent work so we can prove it stays untouched across the entire flow.
  const catalog0 = await api('GET', '/api/works?catalog=1');
  const legacyWork = await api('POST', '/api/works', {
    op: 'copy',
    preset: catalog0.preset,
    projectId: catalog0.projectId,
    title: '旧有独立作品',
    text: '旧作品内容保持不变。',
    board: {
      style: 'film',
      resumed: [],
      shots: [{ id: 'shot-1', speaker: '', text: '旧作品内容保持不变。', duration: 3, end: 3, camera: 'medium', sceneId: '', actorId: '', sound: '', wait: false, locked: false }],
    },
  });
  assert.ok(legacyWork.workId, 'legacy work created');

  // 2. Navigate to studio shell, create an explicit public scene and a private scene, settle a private gamelet first.
  await send('Page.navigate', { url: `${base}/` });
  await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'studio loaded', 30000);
  await dismissSplash();

  let st = await api('GET', '/api/studio/state');
  const actorId = st.activeActorId || st.actors[0].id;
  st = await api('POST', '/api/studio/action', {
    ...scope(st),
    op: 'create_scene',
    id: 'sc_priv_ui',
    name: '私密密谈间',
    visibility: 'private',
  });
  await api('POST', '/api/studio/action', {
    ...scope(st),
    op: 'select_focus',
    actorId,
    sceneId: 'sc_priv_ui',
  });
  await ev(`location.reload()`);
  await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'reloaded studio', 30000);
  await dismissSplash();
  await openView('gamelet');

  // Play and settle a private wits_duel inside UI (moves adapt to rival AI so loop until settled).
  assert.ok(await click('[data-gamelet-launch="wits_duel"]'), 'launch private duel');
  await waitFor(`document.querySelector('[data-gamelet-move="追问"]')`, 'duel moves ready');
  for (let i = 0; i < 12; i++) {
    if (await ev(`Boolean(document.querySelector('#ss-gamelet-provenance'))`)) break;
    const revBefore = await ev(`document.querySelector('#ss-app').dataset.studioRev`);
    const moved = await click('[data-gamelet-move="追问"]');
    if (!moved) break;
    await waitFor(`document.querySelector('#ss-app').dataset.studioRev !== ${JSON.stringify(revBefore)}`, `private step ${i + 1} committed`);
  }
  await waitFor(`document.querySelector('#ss-gamelet-provenance')`, 'private settlement provenance box');
  const privState = await ev(`(() => {
    const box = document.querySelector('#ss-gamelet-provenance');
    const btn = box?.querySelector('[data-prov-save]');
    const reason = box?.querySelector('[data-prov-reason]')?.textContent || '';
    const card = box?.querySelector('[data-prov-card]');
    return {
      canSave: card?.dataset.provCanSave,
      eventKey: card?.dataset.provCard || '',
      disabled: !!btn?.disabled,
      reason,
      previewText: box?.querySelector('.ss-prov-preview')?.textContent?.trim() || '',
    };
  })()`);
  assert.equal(privState.canSave, 'false', 'private settlement must not be saveable');
  assert.equal(privState.disabled, true, 'save button must be disabled for private settlement');
  assert.match(privState.reason, /私密|非 public/, 'private settlement must explain why disabled');
  const privEventKey = privState.eventKey;
  assert.ok(privEventKey && privEventKey.includes('@'), `private event key captured from UI: ${privEventKey}`);

  // Also check actor card & narrow viewport have no overflow / keep reason visible.
  await openView('actors');
  await waitFor(`document.querySelector('[data-life-actor="${actorId}"] [data-prov-card]')`, 'actor provenance card');
  assert.equal(await ev(`document.querySelector('[data-life-actor="${actorId}"] [data-prov-save]')?.disabled`), true, 'actor card save disabled for private event');

  // 3. Create public scene, focus it, settle a public wits_duel inside UI.
  st = await api('GET', '/api/studio/state');
  st = await api('POST', '/api/studio/action', {
    ...scope(st),
    op: 'create_scene',
    id: 'sc_pub_ui',
    name: '公开风花广场',
    visibility: 'public',
  });
  await api('POST', '/api/studio/action', {
    ...scope(st),
    op: 'select_focus',
    actorId,
    sceneId: 'sc_pub_ui',
  });
  await send('Page.navigate', { url: `${base}/` });
  await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'studio after public scene', 30000);
  await dismissSplash();
  await openView('gamelet');

  assert.ok(await click('[data-gamelet-launch="wits_duel"]'), 'launch public duel');
  await waitFor(`document.querySelector('[data-gamelet-move="追问"]')`, 'public duel moves ready');
  for (let i = 0; i < 12; i++) {
    if (await ev(`Boolean(document.querySelector('#ss-gamelet-provenance [data-prov-can-save="true"]'))`)) break;
    const revBefore = await ev(`document.querySelector('#ss-app').dataset.studioRev`);
    const moved = await click('[data-gamelet-move="追问"]');
    if (!moved) break;
    await waitFor(`document.querySelector('#ss-app').dataset.studioRev !== ${JSON.stringify(revBefore)}`, `public step ${i + 1} committed`);
  }
  await waitFor(`document.querySelector('#ss-gamelet-provenance [data-prov-can-save="true"]')`, 'public settlement saveable');
  const pubEventKey = await ev(`document.querySelector('#ss-gamelet-provenance [data-prov-card]').dataset.provCard`);
  const approvedText = await ev(`document.querySelector('#ss-gamelet-provenance .ss-prov-preview').textContent`);
  assert.ok(approvedText.includes('获准公开片段'), 'preview text shown');

  // Verify narrow mobile viewport does not clip or hide the primary save button.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
  try {
    const mobileOk = await ev(`(() => {
      const btn = document.querySelector('#ss-gamelet-provenance [data-prov-save]');
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth + 1;
    })()`);
    assert.equal(mobileOk, true, 'narrow viewport primary save action must remain visible and unclipped');
  } finally {
    await send('Emulation.clearDeviceMetricsOverride');
  }

  // Navigate to actor experience card and verify same public event is visible & saveable there.
  assert.ok(await click('#ss-open-actor-prov'), 'open actor provenance card');
  await waitFor(`document.querySelector('#ss-inspector-provenance [data-prov-card="${pubEventKey}"][data-prov-can-save="true"]')`, 'inspector shows public event');

  // Capture /api/works copy call so we can test idempotent replay right after creation.
  await ev(`(() => {
    const orig = window.fetch;
    window.__provCopyPayload = null;
    window.fetch = async function(url, opts) {
      if (url === '/api/works' && opts?.body) {
        try {
          const parsed = JSON.parse(opts.body);
          if (parsed.op === 'copy' && parsed.sourceEventId) window.__provCopyPayload = parsed;
        } catch {}
      }
      return orig.apply(this, arguments);
    };
  })()`);

  // Click save-as-independent-work from the actor provenance inspector.
  const copyBtnSel = `#ss-inspector-provenance [data-prov-save="${pubEventKey}"]`;
  assert.ok(await click(copyBtnSel), 'click save approved excerpt as independent work');
  await waitFor(`location.pathname === '/director' && new URLSearchParams(location.search).get('workId')`, 'navigated to director workId editor', 30000);
  await waitFor(`document.querySelector('#source-banner')?.hidden === false && document.querySelector('#status')?.textContent.includes('版本')`, 'director source banner ready', 30000);

  const createdWorkId = await ev(`new URLSearchParams(location.search).get('workId')`);
  assert.ok(createdWorkId && createdWorkId !== legacyWork.workId, 'distinct independent workId minted');
  assert.equal(await ev(`document.querySelector('#source-banner').textContent.includes('只读快照')`), true, 'source banner explains immutable snapshot');
  assert.equal(await ev(`document.querySelector('#text').readOnly`), true, 'source-bound text is read-only');
  assert.equal(await ev(`document.querySelector('#return-studio').hidden`), false, 'return link visible');

  // Save in director and reload page to verify persistence and unchanged source snapshot.
  assert.ok(await click('#save'), 'save bound work in director');
  await waitFor(`document.querySelector('#status').textContent.includes('已保存')`, 'director work saved', 15000);
  await ev(`window.__beforeDirReload = true`);
  await send('Page.reload', { ignoreCache: true });
  await waitFor(`!window.__beforeDirReload && document.querySelector('#source-banner')?.hidden === false`, 'source banner survived reload', 30000);

  const workAfter = await api('GET', `/api/works?workId=${encodeURIComponent(createdWorkId)}`);
  assert.equal(workAfter.sourceRef?.eventId, pubEventKey.split('@')[0]);
  assert.equal(workAfter.sourceRef?.version, Number(pubEventKey.split('@')[1]));
  assert.equal(workAfter.sourceRef?.visibility, 'public');
  assert.ok(workAfter.sourceSnapshot?.publicText, 'sourceSnapshot preserved');

  // Idempotent replay of the exact same commandId & payload must NOT create a second work.
  const catalog1 = await api('GET', '/api/works?catalog=1');
  const countBeforeReplay = catalog1.works.length;
  const replayRes = await api('POST', '/api/works', {
    op: 'copy',
    preset: workAfter.preset,
    projectId: workAfter.projectId,
    epoch: (await api('GET', '/api/studio/state')).epoch,
    commandId: `replay-check-${createdWorkId}`,
    title: workAfter.title,
    sourceEventId: workAfter.sourceRef.eventId,
    sourceVersion: workAfter.sourceRef.version,
  });
  assert.equal(replayRes.replayed, false);
  const replayAgain = await api('POST', '/api/works', {
    op: 'copy',
    preset: workAfter.preset,
    projectId: workAfter.projectId,
    epoch: (await api('GET', '/api/studio/state')).epoch,
    commandId: `replay-check-${createdWorkId}`,
    title: workAfter.title,
    sourceEventId: workAfter.sourceRef.eventId,
    sourceVersion: workAfter.sourceRef.version,
  });
  assert.equal(replayAgain.replayed, true, 'replay returns prior receipt');
  assert.equal(replayAgain.workId, replayRes.workId, 'replay returns same workId');
  const catalog2 = await api('GET', '/api/works?catalog=1');
  assert.equal(catalog2.works.length, countBeforeReplay + 1, 'replay must not create duplicate work');

  // Legacy work remains completely untouched.
  const legacyAfter = await api('GET', `/api/works?workId=${encodeURIComponent(legacyWork.workId)}`);
  assert.deepEqual(legacyAfter, legacyWork, 'legacy work must stay unchanged');

  // Return to original studio context via link and confirm actor + event selection + category are restored.
  assert.ok(await click('#return-studio'), 'click return to original context');
  await waitFor(`document.querySelector('#ss-inspector-provenance [data-prov-card="${pubEventKey}"].is-selected')`, 'restored actor & event selection', 30000);
  const restoredNotice = await ev(`document.querySelector('#ss-notice')?.textContent || ''`);
  assert.match(restoredNotice, /已返回原工作台上下文/, 'return notice shown');

  // === Integrated Story Graph Adoption -> Independent Director Work Journey ===
  const privEventId = privEventKey.split('@')[0];
  assert.notEqual(privEventKey, pubEventKey, 'private and public event keys must be distinct');

  // Navigate to story_process workbench via real UI nav.
  await openView('story_process');
  await waitFor(`document.querySelector('#ss-st-activity-candidates-box')`, 'story activity candidates box loaded', 30000);
  await waitFor(`document.querySelector('[data-st-activity-event="${pubEventKey}"]')`, 'public activity candidate visible in story graph', 30000);
  await capture('01-story-author-candidates', `author view showing public ${pubEventKey} and disabled private ${privEventKey}`);

  // Author view: projectActivityEventCandidates intentionally includes author-visible disabled private rows with reason.
  const authorCandInfo = await ev(`(() => {
    const pubRow = document.querySelector('[data-st-activity-event=${JSON.stringify(pubEventKey)}]');
    const privRow = document.querySelector('[data-st-activity-event=${JSON.stringify(privEventKey)}]');
    const pubBtn = document.querySelector('[data-st-adopt-event=${JSON.stringify(pubEventKey)}]');
    const privBtn = document.querySelector('[data-st-adopt-event=${JSON.stringify(privEventKey)}]');
    const allRows = [...document.querySelectorAll('[data-st-activity-event]')].map(n => n.dataset.stActivityEvent);
    return {
      allRows,
      pubExists: Boolean(pubRow),
      pubDisabled: pubBtn ? pubBtn.disabled : null,
      pubBtnText: pubBtn ? pubBtn.textContent.trim() : null,
      privExists: Boolean(privRow),
      privDisabled: privBtn ? privBtn.disabled : null,
      privBtnText: privBtn ? privBtn.textContent.trim() : null,
      privText: privRow ? privRow.textContent.trim() : null,
    };
  })()`);
  assert.equal(authorCandInfo.pubExists, true, `author must see public candidate ${pubEventKey}`);
  assert.equal(authorCandInfo.pubDisabled, false, `public candidate ${pubEventKey} adopt button must be enabled before adoption`);
  assert.equal(authorCandInfo.privExists, true, `author should see private candidate ${privEventKey} as disabled row with reason`);
  assert.equal(authorCandInfo.privDisabled, true, `private candidate ${privEventKey} adopt button must be disabled for author`);
  assert.match(authorCandInfo.privText || '', /不可公开|私密|非 public/, `private candidate row must state disabled reason, got: ${authorCandInfo.privText}`);

  // Record storyRev and fabula before preview.
  const storyBeforePreview = await api('GET', '/api/story-process/state');
  const revBeforePreview = storyBeforePreview.storyRev;
  const fabulaCountBeforePreview = (storyBeforePreview.storyProcess?.fabula || []).length;
  assert.ok(revBeforePreview, 'initial storyRev present');

  // Click preview adopt for the exact public eventId@version.
  assert.ok(await click(`[data-st-adopt-event="${pubEventKey}"]`), `click preview adopt for ${pubEventKey}`);
  await waitFor(`document.querySelector('#ss-st-plan #ss-st-apply')`, 'adopt plan preview rendered with confirm button', 30000);
  await capture('02-story-adopt-preview', `preview plan open for ${pubEventKey}, storyRev=${revBeforePreview}`);

  // Assert storyRev and fabula unchanged before confirm.
  const storyDuringPreview = await api('GET', '/api/story-process/state');
  assert.equal(storyDuringPreview.storyRev, revBeforePreview, 'preview adopt must NOT mutate storyRev before confirm');
  assert.equal((storyDuringPreview.storyProcess?.fabula || []).length, fabulaCountBeforePreview, 'preview adopt must NOT mutate fabula length before confirm');
  assert.equal(
    (storyDuringPreview.storyProcess?.fabula || []).some(f => f?.source?.type === 'activity_event' && f?.source?.id === pubEventKey),
    false,
    'preview adopt must NOT write adopted fact before confirm',
  );

  // Click confirm (#ss-st-apply).
  assert.ok(await click('#ss-st-apply'), 'click #ss-st-apply to confirm adoption');
  await waitFor(`document.querySelector('#ss-st-receipt')`, 'adoption receipt displayed', 30000);
  await waitFor(`document.querySelector('[data-st-adopt-event="${pubEventKey}"]')?.disabled === true`, 'adopted candidate button becomes disabled', 30000);
  await capture('03-story-adopt-confirmed', `adoption confirmed for ${pubEventKey}`);

  // Assert story fact source.type === 'activity_event' and source.id === pubEventKey.
  const storyAfterAdopt = await api('GET', '/api/story-process/state');
  const adoptedRev = storyAfterAdopt.storyRev;
  assert.notEqual(adoptedRev, revBeforePreview, 'confirming adoption must advance storyRev');
  const adoptedFacts = (storyAfterAdopt.storyProcess?.fabula || []).filter(
    f => f?.source?.type === 'activity_event' && f?.source?.id === pubEventKey,
  );
  assert.equal(adoptedFacts.length, 1, `expected exactly one adopted fact for ${pubEventKey}, got ${adoptedFacts.length}`);
  const adoptedFactId = adoptedFacts[0].id;

  // Repeat adoption check: candidate row shows already-adopted / disabled in UI, and API returns ALREADY_ADOPTED.
  const candAfterAdopt = await ev(`(() => {
    const row = document.querySelector('[data-st-activity-event=${JSON.stringify(pubEventKey)}]');
    const btn = document.querySelector('[data-st-adopt-event=${JSON.stringify(pubEventKey)}]');
    return { rowText: row?.textContent || '', btnText: btn?.textContent?.trim() || '', disabled: btn?.disabled };
  })()`);
  assert.equal(candAfterAdopt.disabled, true, 'already-adopted candidate button must be disabled');
  assert.match(candAfterAdopt.btnText, /已采纳/, 'already-adopted candidate button must indicate 已采纳');
  const repeatPlanRes = await fetch(`${base}/api/story-process/plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      observer: 'author',
      expectedStoryRev: adoptedRev,
      patch: { op: 'adopt_activity_event', eventId: pubEventKey.split('@')[0], version: Number(pubEventKey.split('@')[1]) },
    }),
  });
  const repeatPlanBody = await repeatPlanRes.json();
  assert.equal(repeatPlanRes.status, 409, `repeat adoption plan must return 409, got ${repeatPlanRes.status}`);
  assert.equal(repeatPlanBody.code, 'ALREADY_ADOPTED', `repeat adoption plan must return ALREADY_ADOPTED, got ${JSON.stringify(repeatPlanBody)}`);

  // Player observer check: private / non-public event candidate row and private text must NOT be visible.
  const privLeakNeedle = (privState.previewText || '').replace(/^获准公开片段[:：]\s*/, '').trim();
  const privTitleNeedle = (authorCandInfo.privText || '').replace(/^\[[^\]]*\]\s*/, '').replace(/已采纳|预演采纳/g, '').trim();
  await ev(`(() => {
    const sel = document.querySelector('#ss-st-observer');
    if (!sel) throw new Error('observer selector missing');
    sel.value = 'player';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelector('#ss-st-workbench[data-st-mode="viewer"]')`, 'switched to player viewer mode', 30000);
  await waitFor(`document.querySelector('#ss-st-activity-candidates-box')`, 'player candidates box rendered', 30000);
  const playerObsCheck = await ev(`(() => {
    const privRow = document.querySelector('[data-st-activity-event=${JSON.stringify(privEventKey)}]');
    const pubRow = document.querySelector('[data-st-activity-event=${JSON.stringify(pubEventKey)}]');
    const boxText = document.querySelector('#ss-st-activity-candidates-box')?.textContent || '';
    const wbText = document.querySelector('#ss-st-workbench')?.textContent || '';
    return {
      privVisible: Boolean(privRow),
      pubVisible: Boolean(pubRow),
      hasPrivIdInBox: boxText.includes(${JSON.stringify(privEventId)}),
      hasPrivKeyInWb: wbText.includes(${JSON.stringify(privEventKey)}),
      hasPrivPreviewInWb: ${JSON.stringify(privLeakNeedle)} ? wbText.includes(${JSON.stringify(privLeakNeedle)}) : false,
      hasPrivTitleInWb: ${JSON.stringify(privTitleNeedle)} ? wbText.includes(${JSON.stringify(privTitleNeedle)}) : false,
      allRows: [...document.querySelectorAll('[data-st-activity-event]')].map(n => n.dataset.stActivityEvent),
    };
  })()`);
  assert.equal(playerObsCheck.privVisible, false, 'player observer must NOT see private candidate row');
  assert.equal(playerObsCheck.pubVisible, true, 'player observer should still see public candidate row');
  assert.equal(playerObsCheck.hasPrivIdInBox, false, 'player candidates box must NOT contain private event id');
  assert.equal(playerObsCheck.hasPrivKeyInWb, false, 'player workbench must NOT leak private event key');
  assert.equal(playerObsCheck.hasPrivPreviewInWb, false, 'player workbench must NOT leak private event preview text');
  assert.equal(playerObsCheck.hasPrivTitleInWb, false, 'player workbench must NOT leak private event text');
  await capture('04-story-player-observer', `player viewer mode; private ${privEventKey} omitted`);

  // Switch back to author observer and export current story to independent director work via UI.
  await ev(`(() => {
    const sel = document.querySelector('#ss-st-observer');
    sel.value = 'author';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelector('#ss-st-workbench[data-st-mode="author"]')`, 'switched back to author mode', 30000);
  await waitFor(`document.querySelector('#ss-st-export-director')?.disabled === false`, 'export to director button enabled', 30000);

  assert.ok(await click('#ss-st-export-director'), 'click export current story to independent director work');
  await waitFor(`document.querySelector('#ss-st-open-director-work')`, 'exported director work link appeared', 30000);
  const storyWorkHref = await ev(`document.querySelector('#ss-st-open-director-work').getAttribute('href')`);
  const storyWorkId = new URL(storyWorkHref, base).searchParams.get('workId');
  assert.ok(storyWorkId && storyWorkId !== legacyWork.workId && storyWorkId !== createdWorkId, 'distinct director work minted from story');
  await capture('05-story-exported-link', `exported storyRev=${adoptedRev} to workId=${storyWorkId}`);

  // Navigate to the exported director work via the real UI link.
  assert.ok(await click('#ss-st-open-director-work'), 'open exported story director work');
  await waitFor(`location.pathname === '/director' && new URLSearchParams(location.search).get('workId') === ${JSON.stringify(storyWorkId)}`, 'navigated to story-exported director work', 30000);
  await waitFor(`document.querySelector('#source-banner')?.hidden === false`, 'director source banner visible for story draft', 30000);
  await capture('06-director-story-work', `director work ${storyWorkId} showing storyDraftProvenance`);

  const storyBannerText = await ev(`document.querySelector('#source-banner').textContent || ''`);
  assert.ok(storyBannerText.includes(adoptedRev), `director banner must display adopted storyRev ${adoptedRev}; got: ${storyBannerText}`);
  assert.ok(storyBannerText.includes(adoptedFactId), `director banner must display adopted factId ${adoptedFactId}; got: ${storyBannerText}`);

  const storyWorkAfter = await api('GET', `/api/works?workId=${encodeURIComponent(storyWorkId)}`);
  assert.ok(storyWorkAfter.storyDraftProvenance, 'exported director work must persist storyDraftProvenance');
  assert.equal(storyWorkAfter.storyDraftProvenance.storyRev, adoptedRev, 'director work storyDraftProvenance.storyRev must match adopted storyRev');
  assert.ok(
    Array.isArray(storyWorkAfter.storyDraftProvenance.factIds) && storyWorkAfter.storyDraftProvenance.factIds.includes(adoptedFactId),
    `director work factIds must include adopted factId ${adoptedFactId}`,
  );

  // Original legacy independent work must remain completely untouched.
  const legacyFinal = await api('GET', `/api/works?workId=${encodeURIComponent(legacyWork.workId)}`);
  assert.deepEqual(legacyFinal, legacyWork, 'legacy work must stay unchanged after story adoption and export');
}
