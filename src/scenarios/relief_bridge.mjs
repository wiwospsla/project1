import { isPlainObject } from '../core/adt.mjs';
import { createThreeStreamState } from '../streams/arbiter.mjs';
import { evaluateTextTrigger } from '../streams/text_trigger.mjs';
import { logicMinutes } from './relief_30m.mjs';

const PEER = 'aran|lin';
const nat = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

// Overlay the scenario's real debt / resentment onto the three-stream state. Values are assigned, not added, so
// calling the bridge twice with the same scenario yields the same state and never double-counts.
const mergeStreams = (scenario, streams) => {
  const base = isPlainObject(streams) ? streams : createThreeStreamState();
  const rel = { trust: 0, interest: 0, secret: 0, owe: 0, gratitude: 0, ...(base.author.relations[PEER] || {}) };
  return {
    ...base,
    author: {
      ...base.author,
      debts: { ...base.author.debts, aran: nat(scenario.debt) },
      relations: { ...base.author.relations, [PEER]: { ...rel, resentment: nat(scenario.resentment) } },
    },
  };
};

// Bridges a relief30m scenario state to the one three-stream state and the one clock (worldState.worldTick).
// Nothing in the scenario (stock, debt, resentment, auditTriggered, worldState) is changed or deducted here.
export const bridgeReliefToStreams = (scenarioState, streamState, textOrCmd) => {
  if (!isPlainObject(scenarioState) || !isPlainObject(scenarioState.worldState)) return { tag: 'ERR', code: 'BAD_SCENARIO', detail: null };
  const text = typeof textOrCmd === 'string' ? textOrCmd : isPlainObject(textOrCmd) ? textOrCmd.text : '';
  const streams = mergeStreams(scenarioState, streamState);
  const clock = { worldTick: scenarioState.worldState.worldTick, minutes: logicMinutes(scenarioState) };
  const externalOverlay = {
    resourceLeft: nat(scenarioState.stock),
    debt: nat(scenarioState.debt),
    resentment: nat(scenarioState.resentment),
    auditTriggered: scenarioState.auditTriggered === true,
  };
  const evaluated = evaluateTextTrigger({ text, worldState: scenarioState.worldState, streamState: streams, externalOverlay });
  if (evaluated.tag !== 'OK') return { ...evaluated, streamState: streams, clock };
  return { tag: 'OK', value: { ...evaluated.value, streamState: streams, clock, scenarioState } };
};
