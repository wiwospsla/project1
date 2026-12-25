// src/core/narrative_gear.mjs - Unified externalized narrative craft & causal trace gear bridging
// story_process.mjs (McKee, Story Grid/Coyne, Truby, Egri, Fabula/Syuzhet, Genette, Chekhov,
// Kishotenketsu, Kant/Nietzsche/Weber/North/Scott/Hirschman/Ostrom/Olson) with causal_trace_engine.mjs.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Strictly separates:
//   - Fabula (chronological world truth & Iceberg state)
//   - Syuzhet (presentation order & Timeline placement)
//   - Focalization (Genette: zero / internal actor boundary / external objective lens)
//   - Causal trace residue (observable deltas & cross-mechanism collisions, zero inner-monologue fiction)

import {
  createStoryProcessState,
  compileStorySteeringBlock,
  evaluateSceneMechanics,
  auditStoryProcess,
} from './story_process.mjs';
import { projectActorPov } from './entity_cards.mjs';
import { evaluateCausalStep, appendCausalTraceWriteback } from './causal_trace_engine.mjs';

export { appendCausalTraceWriteback };

export const FOCALIZATION_ZH = Object.freeze({
  zero: '零聚焦（全知上帝视角）',
  internal: '内聚焦（严守角色可达信息集）',
  external: '外聚焦（客观镜头，只呈言行痕迹）',
});

// Resolve canonical StoryProcess state for a StudioState without mutating or losing custom state.
export function resolveStoryProcess(studioState = {}, preset = 'windblume') {
  if (studioState?.storyProcess && studioState.storyProcess.storyGrid) {
    return studioState.storyProcess;
  }
  const inferred = /dsmp|snow|techno|philza|tommy|ranboo/i.test(
    String(studioState?.preset || studioState?.activeSceneId || ''),
  ) ? 'dsmp_s2' : preset;
  return createStoryProcessState(inferred);
}

function matchStoryCharacter(sp, actor) {
  if (!sp?.characters || !actor) return null;
  const direct = sp.characters[String(actor.id || '').toLowerCase()];
  if (direct) return direct;
  const nm = String(actor.name || '').trim().toLowerCase();
  return Object.values(sp.characters).find((c) => {
    const cn = String(c.name || '').trim().toLowerCase();
    return cn === nm || (nm && cn.includes(nm)) || (cn && nm.includes(cn));
  }) || null;
}

// Build a deterministic Dramatic Beat Contract from external causal collisions + classical frameworks.
export function compileBeatContract(studioState = {}, {
  preset = 'windblume',
  focalization = 'internal',
  eventText = '',
  metaMode = '',
} = {}) {
  const sp = resolveStoryProcess(studioState, preset);
  const actor = studioState?.actors?.[studioState?.activeActorId]
    || Object.values(studioState?.actors || {})[0] || null;
  const scene = studioState?.scenes?.[studioState?.activeSceneId]
    || Object.values(studioState?.scenes || {})[0] || null;

  const pov = actor ? projectActorPov(actor, scene) : { knows: [], suspects: [], misreads: [], visibleSceneTraces: [] };
  const spChar = matchStoryCharacter(sp, actor);
  const mech = evaluateSceneMechanics(sp);
  const audit = auditStoryProcess(sp);
  const foc = ['zero', 'internal', 'external'].includes(focalization) ? focalization : 'internal';

  // External observable state & cross-function collision step (zero anthropomorphic inner-monologue).
  const causalStep = evaluateCausalStep(studioState, {
    eventText: eventText || studioState?.lastResult?.action || '',
    sp,
    metaMode,
    focalization: foc,
  });

  const openGuns = (sp.foreshadows || []).filter((f) => f.status === 'planted');
  const hiddenFacts = (sp.fabula || []).filter((e) => !e.public).map((e) => e.fact);
  const actorBlindSpot = spChar?.blindSpot || actor?.beliefs?.blindSpot || '';
  const ironyGap = hiddenFacts.length > 0 && sp.syuzhetMode === 'dramatic_irony'
    ? `底账事实「${hiddenFacts[0]}」未对焦点角色公开（信息集差=${actorBlindSpot || '未达范围'}）`
    : '';

  const topAnchor = causalStep.collisions.anchors[0] || null;
  const turningEngine = {
    mode: causalStep.metaMode,
    rule: causalStep.modeDirective,
    topAnchorKind: topAnchor?.kind || 'steady_state',
    topAnchorScore: topAnchor?.score || 0,
    isFlatDrift: causalStep.collisions.isFlatDrift,
    escalation: sp.sceneGap?.escalation || '',
  };

  const oppLinks = (sp.webOfOpposition || []).filter((w) => (
    !spChar || w.from === spChar.id || w.to === spChar.id
  ));

  const subtext = topAnchor
    ? `外部碰撞约束：${topAnchor.constraint}`
    : (oppLinks[0] ? `结构张力轴：${oppLinks[0].tension}` : '保持外部动作与可见痕迹一致性');

  const allowedReveals = (pov.visibleSceneTraces || []).slice(-3).map((t) => `${t.text}(新=${Math.round(t.freshness)})`);
  const hardForbidden = [...new Set([
    ...causalStep.hardForbidden,
    ...(foc === 'internal' && actorBlindSpot ? [`严禁越界知晓未达信息集(${actor?.name || '角色'}): ${actorBlindSpot}`] : []),
    ...(sp.authorOverrides || []),
  ])];

  const steeringBlock = compileStorySteeringBlock(sp, { activeActorId: spChar?.id || '' });

  return {
    ok: true,
    schema: 'p1.beat_contract.v1',
    preset: sp.preset,
    focalization: foc,
    focalizationZh: FOCALIZATION_ZH[foc],
    syuzhetMode: sp.syuzhetMode,
    structureMode: mech.structureMode,
    metaMode: causalStep.metaMode,
    premise: sp.premise || '',
    controllingIdea: sp.storyGrid?.controllingIdea || '',
    valueAxis: sp.storyGrid?.valueAxis || null,
    storyGridOk: mech.storyGrid.ok,
    storyGridMissing: mech.storyGrid.missingCommandments,
    turningEngine,
    dramaticIrony: ironyGap,
    subtext,
    causalStep,
    collisionAnchors: causalStep.collisions.anchors,
    inferenceTrace: causalStep.traceSteps,
    weakness: spChar?.weakness || '',
    moralNeed: spChar?.moralNeed || '',
    lever: spChar?.lever || '',
    oppositionLinks: oppLinks,
    openForeshadows: openGuns,
    institutions: sp.institutions || [],
    allowedReveals,
    hardForbidden,
    warnings: audit.warnings,
    steeringBlock,
  };
}

export function formatBeatContractLines(contract) {
  if (!contract || !contract.ok) return '';
  const cs = contract.causalStep;
  const lines = [
    contract.steeringBlock,
    `- 聚焦视角(Genette): ${contract.focalizationZh}`,
    `- 推动引擎(${contract.metaMode}): ${contract.turningEngine?.rule || ''}`,
  ];
  if (cs?.collisions?.anchors?.length) {
    const top = cs.collisions.anchors.slice(0, 2)
      .map((a) => `${a.kind}(${a.score}): ${a.constraint}`).join(' | ');
    lines.push(`- 外部碰撞锚点: ${top}`);
  }
  if (cs?.polarities?.length) {
    lines.push(`- 外部梯度变化: ${cs.polarities.join(' / ')} (范数=${cs.collisions.deltaNorm})`);
  }
  if (contract.dramaticIrony) lines.push(`- 戏剧反讽差: ${contract.dramaticIrony}`);
  if (contract.allowedReveals?.length) lines.push(`- 本拍允许露出痕迹: ${contract.allowedReveals.join('；')}`);
  if (contract.hardForbidden?.length) lines.push(`- 硬禁止红线: ${contract.hardForbidden.join('；')}`);
  if (contract.storyGridMissing?.length) {
    lines.push(`- ⚠ Story Grid 五诫缺项: ${contract.storyGridMissing.join('、')}`);
  }
  return lines.join('\n');
}
