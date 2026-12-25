// src/core/narrative_gear.mjs - Unified classical narratology & dramatic craft gear bridging
// story_process.mjs (McKee, Story Grid/Coyne, Truby, Egri, Fabula/Syuzhet, Genette, Chekhov,
// Kishotenketsu, Kant/Nietzsche/Weber/North/Scott/Hirschman/Ostrom/Olson) into Studio's live RP loop.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Strictly separates:
//   - Fabula (chronological world truth & Iceberg state)
//   - Syuzhet (presentation order & Timeline placement)
//   - Focalization (Genette: zero / internal actor blind spot / external objective lens)

import {
  createStoryProcessState,
  compileStorySteeringBlock,
  evaluateSceneMechanics,
  auditStoryProcess,
} from './story_process.mjs';
import { projectActorPov } from './entity_cards.mjs';

export const FOCALIZATION_ZH = Object.freeze({
  zero: '零聚焦（全知上帝视角）',
  internal: '内聚焦（严守角色认知盲区）',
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

// Match an ActorCard to its corresponding StoryProcess character record (by id or name).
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

// Build a deterministic Dramatic Beat Contract grounded in classical narrative theory.
export function compileBeatContract(studioState = {}, {
  preset = 'windblume',
  focalization = 'internal',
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

  // Chekhov's Gun: keep un-paid-off foreshadows explicitly visible to the writer/LLM.
  const openGuns = (sp.foreshadows || []).filter((f) => f.status === 'planted');
  // Dramatic Irony: gap between non-public Fabula truths and what the focused actor actually knows.
  const hiddenFacts = (sp.fabula || []).filter((e) => !e.public).map((e) => e.fact);
  const actorBlindSpot = spChar?.blindSpot || actor?.beliefs?.blindSpot || '';
  const ironyGap = hiddenFacts.length > 0 && sp.syuzhetMode === 'dramatic_irony'
    ? `观众/底账已知「${hiddenFacts[0]}」，而焦点角色盲区是「${actorBlindSpot || '未完全知情'}」`
    : '';

  // Structure mode decides how the beat turns (McKee Gap vs Kishotenketsu Ten/juxtaposition).
  const isKisho = mech.structureMode === 'kishotenketsu';
  const turningEngine = isKisho
    ? {
      mode: 'kishotenketsu',
      rule: '起承转合：以无关意象/新视角并置形成「转（Ten）」，再于余韵中再整合，不强造撕逼冲突。',
    }
    : {
      mode: 'conflict',
      rule: `期望⊥现实裂隙(McKee Gap)：${sp.sceneGap?.expected || '预期顺利'} → 实际：${sp.sceneGap?.actual || '遭遇阻力'}`,
      escalation: sp.sceneGap?.escalation || '',
    };

  // Truby Web of Opposition entries tied to the active character.
  const oppLinks = (sp.webOfOpposition || []).filter((w) => (
    !spChar || w.from === spChar.id || w.to === spChar.id
  ));

  // Subtext derived from focalized defense + active blind spot (never fake emotion adjectives).
  const defending = Boolean(actor?.dynamics?.switches?.[`${actor?.id}_defending`]);
  const subtext = defending
    ? `表面遵循「${actor?.defense || '克制'}」，潜台词在护住「${spChar?.weakness || '核心软肋'}」并试探对方底线`
    : (oppLinks[0]
      ? `台面正常交流，暗线摩擦在于「${oppLinks[0].tension}」`
      : '保留留白，让未说出口的顾虑借动作与痕迹渗出');

  const allowedReveals = (pov.visibleSceneTraces || []).slice(-3).map((t) => `${t.text}(新=${Math.round(t.freshness)})`);
  const hardForbidden = [
    ...(foc === 'internal' && actorBlindSpot ? [`严禁让 ${actor?.name || '角色'} 无故说出或知晓盲区：${actorBlindSpot}`] : []),
    ...(sp.authorOverrides || []),
  ];

  // Canonical StoryProcess steering block (Egri premise, Story Grid, Truby, institutions).
  const steeringBlock = compileStorySteeringBlock(sp, { activeActorId: spChar?.id || '' });

  return {
    ok: true,
    schema: 'p1.beat_contract.v1',
    preset: sp.preset,
    focalization: foc,
    focalizationZh: FOCALIZATION_ZH[foc],
    syuzhetMode: sp.syuzhetMode,
    structureMode: mech.structureMode,
    premise: sp.premise || '',
    controllingIdea: sp.storyGrid?.controllingIdea || '',
    valueAxis: sp.storyGrid?.valueAxis || null,
    storyGridOk: mech.storyGrid.ok,
    storyGridMissing: mech.storyGrid.missingCommandments,
    turningEngine,
    dramaticIrony: ironyGap,
    subtext,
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

// Format a compact human/LLM-ready constraint block from a BeatContract.
export function formatBeatContractLines(contract) {
  if (!contract || !contract.ok) return '';
  const lines = [
    contract.steeringBlock,
    `- 聚焦视角(Genette): ${contract.focalizationZh}`,
    `- 推动引擎: ${contract.turningEngine?.rule || ''}`,
  ];
  if (contract.dramaticIrony) lines.push(`- 戏剧反讽差: ${contract.dramaticIrony}`);
  if (contract.subtext) lines.push(`- 潜台词张力: ${contract.subtext}`);
  if (contract.allowedReveals?.length) lines.push(`- 本拍允许露出痕迹: ${contract.allowedReveals.join('；')}`);
  if (contract.hardForbidden?.length) lines.push(`- 硬禁止红线: ${contract.hardForbidden.join('；')}`);
  if (contract.storyGridMissing?.length) {
    lines.push(`- ⚠ Story Grid 五诫缺项: ${contract.storyGridMissing.join('、')}`);
  }
  return lines.join('\n');
}
