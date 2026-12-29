// src/core/studio_slot_ops.mjs - Plain-Chinese slot & full-9-VM-op authoring actions (zero cut).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import { registerFlow } from './timescale_engine.mjs';
import {
  findSlotRefs,
  updateStockSlot,
  safeRemoveStockSlot,
} from './slot_registry.mjs';

export function applySlotOp(cur, op, body = {}, { actorId, sceneId }) {
  if (op === 'update_stock_slot') {
    const scope = body.scope === 'scene' ? 'scene' : 'actor';
    const ownerId = String(body.ownerId || (scope === 'scene' ? sceneId : actorId));
    const key = String(body.key || '').trim();
    return updateStockSlot(cur, { scope, ownerId, key, patch: body.patch || body });
  }
  if (op === 'remove_stock_slot') {
    const scope = body.scope === 'scene' ? 'scene' : 'actor';
    const ownerId = String(body.ownerId || (scope === 'scene' ? sceneId : actorId));
    const key = String(body.key || '').trim();
    return safeRemoveStockSlot(cur, { scope, ownerId, key, forceCascade: Boolean(body.forceCascade) });
  }
  if (op === 'slot_refs') {
    const uid = String(body.uid || '').trim();
    return { ok: true, refs: findSlotRefs(cur, uid), state: cur };
  }
  if (op === 'update_actor_profile') {
    const aid = String(body.actorId || actorId);
    const a = cur.actors?.[aid];
    if (!a) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const nextA = {
      ...a,
      name: body.name !== undefined ? String(body.name).trim().slice(0, 32) || a.name : a.name,
      defense: body.defense !== undefined ? String(body.defense).trim().slice(0, 120) : a.defense,
      weakness: body.weakness !== undefined ? String(body.weakness).trim().slice(0, 120) : a.weakness,
      moralNeed: body.moralNeed !== undefined ? String(body.moralNeed).trim().slice(0, 120) : a.moralNeed,
      archetype: body.archetype !== undefined ? String(body.archetype).trim().slice(0, 60) : a.archetype,
      beliefs: {
        ...a.beliefs,
        blindSpot: body.blindSpot !== undefined ? String(body.blindSpot).trim().slice(0, 140) : a.beliefs.blindSpot,
      },
    };
    return {
      ok: true,
      state: {
        ...cur,
        actors: { ...cur.actors, [aid]: nextA },
        lastResult: { kind: 'actor_profile_updated', actorId: aid, name: nextA.name },
      },
    };
  }
  if(op==='set_topic_title'){
    const a=cur.actors[body.actorId];
    if(!a?.beliefs?.topicTitles?.some(t=>t.text===body.text)||typeof body.topicTitle!=='string'||body.topicTitle.length>48){
      return {ok:false,code:'INVALID_TOPIC'};
    }
    const title=body.topicTitle.trim();
    const topicTitles=a.beliefs.topicTitles.flatMap(t=>t.text!==body.text?[t]:title?[{...t,title}]:[]);
    const next={...a,beliefs:{...a.beliefs,topicTitles}};
    return {ok:true,state:{...cur,actors:{...cur.actors,[a.id]:next}}};
  }
  if (op === 'add_belief_slot') {
    const aid = String(body.actorId || actorId);
    const a = cur.actors?.[aid];
    if (!a) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const text = String(body.text || '').trim().slice(0, 120);
    if (!text) return { ok: false, code: 'EMPTY_BELIEF_TEXT' };
    const bucket = ['knows', 'suspects', 'misreads'].includes(body.bucket) ? body.bucket : 'knows';
    const list = a.beliefs[bucket].includes(text) ? a.beliefs[bucket] : [...a.beliefs[bucket], text];
    const evidence = String(body.evidenceId || '').trim().slice(0, 96);
    const beliefs = { ...a.beliefs, [bucket]: list };
    if(body.topicTitle!==undefined){
      if(typeof body.topicTitle!=='string'||body.topicTitle.length>48||bucket==='suspects')return {ok:false,code:'INVALID_TOPIC'};
      beliefs.topicTitles=(beliefs.topicTitles||[]).filter(t=>t.text!==text);
      if(body.topicTitle.trim())beliefs.topicTitles.push({text,title:body.topicTitle.trim()});
    }
    if(body.disclosure!==undefined){
      const scope=body.disclosure,recipientId=body.recipientId;
      if(!['public','private','recipient'].includes(scope) || (scope==='recipient' &&
        (typeof recipientId!=='string'||recipientId===aid||!Object.hasOwn(cur.actors,recipientId)))){
        return {ok:false,code:'INVALID_DISCLOSURE'};
      }
      beliefs.disclosure=(beliefs.disclosure||[]).filter(r=>r.text!==text);
      beliefs.disclosure.push({text,scope,recipientId:scope==='recipient'?recipientId:null});
    }
    if (bucket === 'knows' && evidence) {
      const prior = a.beliefs.origins || [];
      if (!prior.some(r => r.text === text && r.evidence === evidence)) beliefs.origins = [...prior, { text, evidence }];
    }
    return {
      ok: true,
      state: {
        ...cur,
        actors: { ...cur.actors, [aid]: { ...a, beliefs } },
        lastResult: { kind: 'belief_added', actorId: aid, bucket },
      },
    };
  }
  if (op === 'add_flow_slot') {
    const scope = body.scope === 'scene' ? 'scene' : 'actor';
    const ownerId = String(body.ownerId || (scope === 'scene' ? sceneId : actorId));
    const dict = scope === 'scene' ? cur.scenes : cur.actors;
    const ent = dict?.[ownerId];
    if (!ent) return { ok: false, code: scope === 'scene' ? 'UNKNOWN_SCENE' : 'UNKNOWN_ACTOR' };
    const fromKey = String(body.fromKey || '').trim();
    const toKey = String(body.toKey || '').trim();
    if (!fromKey || !toKey || fromKey === toKey) return { ok: false, code: 'INVALID_FLOW_ENDPOINTS' };
    const res = registerFlow(ent.dynamics, {
      id: body.id || `fl_${(ent.dynamics.flows || []).length + 1}_${fromKey}_${toKey}`,
      from: `${ownerId}.${fromKey}`,
      to: `${ownerId}.${toKey}`,
      channel: String(body.channel || '当面').slice(0, 20),
      weight: Number.isFinite(Number(body.weight)) ? Number(body.weight) : 0.5,
      delay: Math.max(0, Math.min(20, Math.trunc(Number(body.delay) || 1))),
      fidelity: Number.isFinite(Number(body.fidelity)) ? Math.max(0.05, Math.min(1, Number(body.fidelity))) : 0.85,
      visibility: ['private', 'faction', 'public'].includes(body.visibility) ? body.visibility : 'faction',
      modifierStock: body.modifierKey ? `${ownerId}.${body.modifierKey}` : null,
      modifierGain: Number.isFinite(Number(body.modifierGain)) ? Number(body.modifierGain) : 0.5,
      process: String(body.process || `${fromKey} 牵动 ${toKey}`).slice(0, 120),
    });
    if (!res.ok) return res;
    const nextDict = { ...dict, [ownerId]: { ...ent, dynamics: res.state } };
    return {
      ok: true,
      state: {
        ...cur,
        actors: scope === 'scene' ? cur.actors : nextDict,
        scenes: scope === 'scene' ? nextDict : cur.scenes,
        lastResult: { kind: 'flow_added', ownerId, flowId: res.id },
      },
    };
  }
  if (op === 'toggle_global_switch') {
    const key = String(body.key || '').trim().slice(0, 48);
    if (!key) return { ok: false, code: 'EMPTY_SWITCH_KEY' };
    const val = body.value === undefined ? !cur.switches?.[key] : Boolean(body.value);
    return {
      ok: true,
      state: {
        ...cur,
        switches: { ...(cur.switches || {}), [key]: val },
        lastResult: { kind: 'global_switch_toggled', key, value: val },
      },
    };
  }
  if (op === 'upsert_common_event') {
    const id = String(body.id || `ce_${Object.keys(cur.commonEvents || {}).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    const label = String(body.label || id).trim().slice(0, 48) || id;
    const cmds = Array.isArray(body.commands) ? body.commands : [];
    const nextCommon = { ...(cur.commonEvents || {}), [id]: { id, label, commands: cmds } };
    return {
      ok: true,
      state: {
        ...cur,
        commonEvents: nextCommon,
        lastResult: { kind: 'common_event_saved', id, label },
      },
    };
  }
  return null;
}
