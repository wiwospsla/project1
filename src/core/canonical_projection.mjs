// src/core/canonical_projection.mjs - Single read-only Canonical Projection uniting ALL 5 P1
// representations (OC 24 params + 3 text categories + 8 edge params, ActorCard L0-L3 stocks,
// StoryProcess institutions/opposition/foreshadows/fabula, StoryCube iceberg/bundles/timeline,
// and ExternalEgo point-line-plane graph) WITHOUT three-way mutual overwrite wars.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Design rule (from architecture audit):
//   Every feature declares its canonical owner slice and flows through read-only projections.
//   OC parameter edits go through /api/oc-sim/edit (single writer for oc_mind_graph_state).

import {
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
  OC_TEXT_CATEGORIES,
  normalizeOcNode,
  normalizeOcEdge,
} from './oc_param_schema.mjs';

export const CANONICAL_OWNERSHIP = Object.freeze([
  { domain: 'OC 24参数 / 3文本 / 8边参数', writer: 'oc_mind_graph_state', module: 'oc_mind_engine.mjs' },
  { domain: '动态存量 L0-L3 / 痕迹 / 道路', writer: 'unified_studio_state', module: 'entity_cards.mjs' },
  { domain: '制度 / 对立 / 伏笔 / 底账 / BDI', writer: 'story_process_state', module: 'story_process.mjs' },
  { domain: '冰山 / 5面结合体 / 纯时间轴', writer: 'unified_studio_state.cube', module: 'cube_architecture.mjs' },
  { domain: '外置 Ego 点线面图谱 / 传播日志', writer: 'unified_studio_state.ego', module: 'external_ego.mjs' },
  { domain: '开放世界 RP 回合 / 世界书 / 背包', writer: 'rp_mainline_state', module: 'rp_engine.mjs' },
  { domain: '事件涌现 / 提议 / 对决 / 剧场', writer: 'festival/emergence/director', module: 'gear_bus.mjs' },
  { domain: '资产文件 / SHA-256 去重 / GC', writer: 'asset_meta_map+slots', module: 'asset_pipeline.mjs' },
]);

export function buildCanonicalActorProjection({
  ocGraph = null,
  studioActors = {},
  storyProcess = null,
} = {}) {
  const ocNodes = Array.isArray(ocGraph?.nodes) ? ocGraph.nodes.map(normalizeOcNode) : [];
  const ocEdges = Array.isArray(ocGraph?.edges) ? ocGraph.edges.map(normalizeOcEdge) : [];
  const spChars = storyProcess?.characters || {};
  const actorList = Object.values(studioActors || {});

  const matchOc = (actor) => {
    if (!actor) return null;
    const aid = String(actor.id || '').toLowerCase();
    const nm = String(actor.name || '').trim().toLowerCase();
    // Match by id or name only. No fallback to an arbitrary OC node (would write edits onto the wrong character).
    return ocNodes.find((n) => aid && n.id.toLowerCase() === aid)
      || ocNodes.find((n) => {
        const nl = String(n.label || '').trim().toLowerCase();
        return nm && nl && (nl === nm || nl.includes(nm) || nm.includes(nl));
      })
      || null;
  };

  const actors = actorList.map((a) => {
    const oc = matchOc(a);
    const sp = spChars[String(a.id || '').toLowerCase()]
      || Object.values(spChars).find((c) => c.name === a.name)
      || null;
    return {
      actorId: a.id,
      name: a.name,
      linkedOcId: oc?.id || null,
      exactOcMatch: Boolean(oc),
      linkedOcLabel: oc?.label || null,
      ocParams: oc ? {
        metrics: oc.metrics,
        values: oc.values,
        traits: oc.traits,
        needs: oc.needs,
        thresholds: oc.thresholds,
      } : null,
      ocTexts: oc ? {
        biography: oc.biography,
        beliefs: oc.beliefs,
        voice: oc.voice,
        defense: oc.defense || a.defense || '',
        weakness: oc.weakness || sp?.weakness || '',
        moralNeed: oc.moralNeed || sp?.moralNeed || '',
      } : null,
      stocksSummary: Object.fromEntries(
        Object.entries(a.dynamics?.stocks || {}).map(([k, s]) => [k.split('.')[1] || k, s.value]),
      ),
      storyBdi: sp ? {
        philosophy: sp.philosophy,
        desire: sp.desire,
        intention: sp.intention,
        blindSpot: sp.blindSpot,
        lever: sp.lever,
      } : null,
    };
  });

  return {
    schema: 'p1.canonical_projection.v1',
    paramCategories: OC_PARAM_CATEGORIES,
    edgeParamSchema: OC_EDGE_PARAM_SCHEMA,
    textCategories: OC_TEXT_CATEGORIES,
    ownership: CANONICAL_OWNERSHIP,
    ocNodeCount: ocNodes.length,
    ocEdgeCount: ocEdges.length,
    ocNodes,
    ocEdges,
    actors,
  };
}
