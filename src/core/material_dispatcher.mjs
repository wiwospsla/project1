// src/core/material_dispatcher.mjs - Splits raw TXT + asset names into a 6-column preview draft.
// Strictly non-destructive: produces an editable preview first; only applyDispatchDraft() mutates state.
// Zero-dependency pure ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Strictly separates: Iceberg (background common factor) vs FacetBundle (5 swappable facets) vs
// Pure Timeline placement (startTick/duration/trackId only — zero logic on axis).

import {
  upsertIcebergNode,
  upsertFacetBundle,
  placeOnTimeline,
  upsertComposite,
} from './cube_architecture.mjs';
import { createActorCard, createSceneCard } from './entity_cards.mjs';

const splitLinesSafe = (txt) => String(txt || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\x0a/);

function uniqueNames(matches = [], max = 6) {
  const out = [];
  for (const raw of matches) {
    const clean = String(raw || '').trim().replace(/[「」『』《》【】\[\]()（）,，。；;：:]/g, '');
    if (!clean || clean.length < 1 || clean.length > 16) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function guessFormFromText(txt = '') {
  if (/开门|关门|过场|动画|推门|转场/.test(txt)) return 'cutscene';
  if (/潜入|倒计时|追查|赶在|排查/.test(txt)) return 'progress_clocks';
  if (/对峙|质问|谈判|辩论|摊牌|公堂/.test(txt)) return 'wits_duel';
  if (/试探|沉默|安慰|重逢|拉扯|旧事/.test(txt)) return 'beat_tension';
  if (/打架|殴打|拦截|交锋|拔剑|决斗|厮杀/.test(txt)) return 'tactical_duel';
  return 'dialogue';
}

function parseAssetList(assetsText = '') {
  const rawList = Array.isArray(assetsText)
    ? assetsText
    : splitLinesSafe(assetsText).flatMap((l) => l.split(/[,，]/));
  return rawList
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((name, idx) => {
      const state = /关|closed|封/.test(name) ? 'closed'
        : (/半开|缝|ajar/.test(name) ? 'ajar'
          : (/开|open|敞/.test(name) ? 'open'
            : (/破|碎|裂|损|dmg|wet|湿/.test(name) ? 'damaged' : `frame_${idx + 1}`)));
      return { name, state, label: name.replace(/\.(png|jpe?g|webp|gif)$/i, '') };
    });
}

// Step 1: Analyze raw TXT + asset names into an editable 6-column preview draft (zero side effects!).
export function buildDispatchDraft({ text = '', assets = '' } = {}) {
  const raw = String(text || '').trim();
  const assetFrames = parseAssetList(assets);
  if (!raw && assetFrames.length === 0) {
    return { ok: false, code: 'EMPTY_MATERIAL' };
  }

  const lines = splitLinesSafe(raw).map((l) => l.trim()).filter(Boolean);
  const roleHits = uniqueNames([
    ...[...raw.matchAll(/(?:角色|人物|主角|配角)[:：]\s*([^\r\n。；;]+)/g)]
      .flatMap((m) => m[1].split(/[、,，\s/]+/)),
    ...[...raw.matchAll(/[「『]([^「」『』]{1,8})[」』]/g)].map((m) => m[1]),
  ], 6);
  const placeHits = uniqueNames([
    ...[...raw.matchAll(/(?:地方|地点|场景|房间)[:：]\s*([^\r\n。；;]+)/g)]
      .flatMap((m) => m[1].split(/[、,，\s/]+/)),
  ], 4);

  const actorDrafts = (roleHits.length > 0 ? roleHits : (raw ? ['主角草稿'] : [])).map((name, i) => ({
    id: `oc_d_${i + 1}`,
    name,
    selected: true,
    defense: /冷硬|嘴硬|克制/.test(raw) ? '先沉默核对事实，再给有限回应' : '先观察试探，保留回旋空间',
  }));
  const sceneDrafts = (placeHits.length > 0 ? placeHits : (raw ? ['主场景草稿'] : [])).map((name, i) => ({
    id: `sc_d_${i + 1}`,
    name,
    selected: true,
  }));

  // Iceberg candidates: hidden/locked/rumor/pending threads that simmer underwater.
  const iceLines = lines.filter((l) => /暗线|秘密|潜伏|锁|封|谣言|隐瞒|旧怨|门|密信|伏笔/.test(l));
  const icebergDrafts = (iceLines.length > 0 ? iceLines : (raw ? [lines[0]] : [])).slice(0, 3).map((ln, i) => ({
    id: `ice_d_${i + 1}`,
    label: ln.slice(0, 26),
    domain: /门|锁|封/.test(ln) ? '门禁/通路' : (/谣言|密信|秘密/.test(ln) ? '情报/风声' : '暗线'),
    selected: true,
    emergence: 20,
    ratePerTick: /谣言|急|逼近|倒计时/.test(ln) ? 12 : 6,
    surfaceAt: 40,
    emergeAt: 75,
    passiveFactors: [
      ...(/门|锁/.test(ln) ? [{ target: 'exit.locked', delta: 1 }] : []),
      ...(/谣言|密信|秘密|风声/.test(ln) ? [{ target: 'scene.rumor', delta: 3 }] : []),
      ...(!/门|锁|谣言|密信|秘密|风声/.test(ln) ? [{ target: 'scene.rumor', delta: 2 }] : []),
    ],
  }));

  // FacetBundles: compose 5 swappable facets (trigger, art, effect, icebergRef, form).
  const eventOnly = lines.filter((l) => !/^(?:角色|人物|主角|配角|地方|地点|场景|房间)[:：]/.test(l));
  const eventLines = eventOnly.length > 0 ? eventOnly.slice(0, 4) : (lines.length > 0 ? lines.slice(0, 4) : ['新素材事件']);
  const bundleDrafts = eventLines.map((ln, i) => {
    const form = guessFormFromText(ln);
    const linkedIce = icebergDrafts[Math.min(i, icebergDrafts.length - 1)]?.id || null;
    const isCutscene = form === 'cutscene';
    const hasCutscene = eventLines.some((l) => guessFormFromText(l) === 'cutscene');
    const frames = (isCutscene || (!hasCutscene && i === 0)) && assetFrames.length > 0
      ? assetFrames
      : (assetFrames[i] && !hasCutscene ? [assetFrames[i]] : []);
    return {
      id: `bnd_d_${i + 1}`,
      label: ln.slice(0, 24),
      category: form === 'cutscene' ? '过场' : (form === 'dialogue' ? '对话' : '冲突'),
      selected: true,
      triggerFacet: {
        mode: /自动|立刻/.test(ln) ? 'autorun' : (/靠近|推门|进入/.test(ln) ? 'touch' : 'action'),
        summary: /钥匙|密信|暗号/.test(ln) ? '持有对应线索或物件时允许发生' : '角色在场且条件满足时触发',
      },
      artFacet: {
        label: frames.length > 0 ? `${frames[0].label}序列` : '待补画面',
        intro: /雨|夜|冷/.test(ln) ? '环境声先入·淡入' : '渐显进入',
        outro: /痕|裂|湿|余/.test(ln) ? '留痕定格' : '沉回余波',
        frames,
        maskFilter: /压抑|暗|雨|夜/.test(ln) ? '暗角压迫' : '',
      },
      effectFacet: {
        summary: /门|开/.test(ln) ? '解锁通路并惊动在场人' : (/信|谣|秘密/.test(ln) ? '更新认知并推高传闻' : '按多维向量记录变化'),
        commands: /门|开/.test(ln)
          ? [{ op: 'set_switch', key: `door_open_${i + 1}`, value: true }]
          : [{ op: 'add_trace', text: `${ln.slice(0, 14)}留痕`, kind: 'clue' }],
      },
      icebergRef: linkedIce,
      form,
    };
  });

  // Pure timeline placement drafts (ONLY coords — zero logic!).
  const timelineDrafts = bundleDrafts.map((b, i) => ({
    id: `pl_d_${i + 1}`,
    refKind: 'bundle',
    refId: b.id,
    trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event',
    startTick: i * 2,
    duration: b.form === 'cutscene' ? 3 : 2,
    lane: 0,
    selected: true,
  }));

  // Composite suggestion if multiple bundles were extracted.
  const compositeDrafts = bundleDrafts.length >= 2
    ? [{
      id: 'cmp_d_1',
      label: `${sceneDrafts[0]?.name || '新篇章'} · 复合群组`,
      memberIds: bundleDrafts.map((b) => b.id),
      castSlots: actorDrafts.slice(0, 2).map((a, idx) => ({
        slotId: `cast_${idx + 1}`,
        roleHint: idx === 0 ? '主要当事人' : '关联在场人',
        needTag: '',
      })),
      form: bundleDrafts[0]?.form || 'dialogue',
      selected: true,
    }]
    : [];

  return {
    ok: true,
    schema: 'p1.dispatch_draft.v1',
    sourceChars: raw.length,
    assetCount: assetFrames.length,
    columns: {
      actors: actorDrafts,
      scenes: sceneDrafts,
      icebergs: icebergDrafts,
      bundles: bundleDrafts,
      timeline: timelineDrafts,
      composites: compositeDrafts,
    },
    estimatedCastCount: Math.max(1, actorDrafts.length),
    summary: `识别 ${actorDrafts.length} 个角色、${sceneDrafts.length} 个地方、`
      + `${icebergDrafts.length} 条冰山暗线、${bundleDrafts.length} 个多侧面结合体、`
      + `${assetFrames.length} 张素材图`,
  };
}

// Step 2: Apply ONLY checked/confirmed draft rows into StudioState + StoryCube (non-destructive merge).
export function applyDispatchDraft(studioState, draft) {
  if (!draft || draft.schema !== 'p1.dispatch_draft.v1' || !draft.columns) {
    return { ok: false, code: 'INVALID_DISPATCH_DRAFT' };
  }
  const cols = draft.columns;
  const nextActors = { ...(studioState.actors || {}) };
  const nextScenes = { ...(studioState.scenes || {}) };
  let cube = studioState.cube;
  let addedCount = 0;

  for (const a of cols.actors || []) {
    if (a.selected === false) continue;
    const id = String(a.id || `oc_d_${Object.keys(nextActors).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    if (!nextActors[id]) {
      nextActors[id] = createActorCard({ id, name: a.name || id, defense: a.defense || '先沉默再核对' });
      addedCount += 1;
    }
  }
  for (const sc of cols.scenes || []) {
    if (sc.selected === false) continue;
    const id = String(sc.id || `sc_d_${Object.keys(nextScenes).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    if (!nextScenes[id]) {
      nextScenes[id] = createSceneCard({ id, name: sc.name || id });
      addedCount += 1;
    }
  }
  for (const ice of cols.icebergs || []) {
    if (ice.selected === false) continue;
    cube = upsertIcebergNode(cube, ice).cube;
    addedCount += 1;
  }
  for (const b of cols.bundles || []) {
    if (b.selected === false) continue;
    cube = upsertFacetBundle(cube, b).cube;
    addedCount += 1;
  }
  for (const pl of cols.timeline || []) {
    if (pl.selected === false) continue;
    if (cube.facetBundles?.[pl.refId] || cube.icebergNodes?.[pl.refId]) {
      cube = placeOnTimeline(cube, pl).cube;
      addedCount += 1;
    }
  }
  for (const cmp of cols.composites || []) {
    if (cmp.selected === false) continue;
    cube = upsertComposite(cube, cmp).cube;
    addedCount += 1;
  }

  return {
    ok: true,
    addedCount,
    state: {
      ...studioState,
      actors: nextActors,
      scenes: nextScenes,
      cube,
      lastResult: { kind: 'material_dispatched', addedCount },
    },
  };
}
