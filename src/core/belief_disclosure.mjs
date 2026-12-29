// Policies belong to the speaker. An omitted audience means the player, never every listener.
export function canTell(actor,text,listenerId=null){
  const rule=actor.beliefs?.disclosure?.find(r=>r.text===text);
  if(!rule)return true;
  return rule.scope==='public'||(rule.scope==='recipient' && !!listenerId && listenerId===rule.recipientId);
}

export function spokenBeliefs(actor,listenerId=null){
  const visible=key=>(actor.beliefs?.[key]||[]).filter(text=>canTell(actor,text,listenerId));
  const beliefs=[...new Set([...visible('knows'),...visible('misreads')])];
  return {beliefs,suspicions:visible('suspects')};
}

import {actorBinding} from './actor_identity.mjs';

export function opinionBeat(studio,audience,action,plan){
  const ids=Object.keys(audience.relationships||{}).filter(id=>audience.relationships[id].name===audience.companion);
  if(ids.length!==1 || plan.hidden || plan.declined || plan.signatureIntentNow || plan.phase==='refusal')return null;
  const cards=Object.values(studio.actors).filter(a=>actorBinding(a)===ids[0]);
  if(cards.length!==1)return null;
  const actor=cards[0];
  if(actor.lifePreset && actor.lifePreset!==studio.preset)return null;
  const {beliefs}=spokenBeliefs(actor);
  const claim=beliefs.at(-1);
  if(!claim)return null;
  if(action==='你是根据什么这样判断的？')return {line:'“这是我自己的判断。要确认，还得核实。”',choices:[]};
  if(!['你怎么看？','说说你的看法','你有什么看法？'].includes(action))return null;
  return {line:`“依我看，${claim}”`,testimony:{actorId:actor.id,text:claim},
    choices:[{label:'追问判断依据',action:'你是根据什么这样判断的？',delta:{}}]};
}
