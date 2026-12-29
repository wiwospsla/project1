// Policies belong to the speaker. An omitted audience means the player, never every listener.
export function canTell(actor,text,listenerId=null){
  const rule=actor.beliefs?.disclosure?.find(r=>r.text===text);
  if(!rule)return true;
  return rule.scope==='public'||(rule.scope==='recipient' && !!listenerId && listenerId===rule.recipientId);
}

// No entry means ordinary speech. A damaged entry must never fall back to its hidden text.
function titleFor(actor,text){
  const entries=actor.beliefs?.topicTitles;
  if(entries===undefined)return undefined;
  if(!Array.isArray(entries))return null;
  const matching=entries.filter(t=>t?.text===text);
  if(!matching.length)return undefined;
  const title=matching[0].title;
  return matching.length===1 && typeof title==='string' && title.trim() ? title.trim() : null;
}

export function spokenBeliefs(actor,listenerId=null,{includeTopics=false}={}){
  const visible=key=>(actor.beliefs?.[key]||[]).filter(text=>{
    const title=titleFor(actor,text);
    return canTell(actor,text,listenerId) && (title===undefined || (includeTopics && title!==null));
  });
  const beliefs=[...new Set([...visible('knows'),...visible('misreads')])];
  return {beliefs,suspicions:visible('suspects')};
}

import {actorBinding} from './actor_identity.mjs';

export function publicOpinions(studio,audience,includeTopics=false){
  const ids=Object.keys(audience.relationships||{}).filter(id=>audience.relationships[id].name===audience.companion);
  if(ids.length!==1 || (studio.preset && studio.preset!==(audience.preset||'windblume')))return [];
  const cards=Object.values(studio.actors).filter(a=>actorBinding(a)===ids[0]);
  if(cards.length!==1 || (cards[0].lifePreset && cards[0].lifePreset!==studio.preset))return [];
  const actor=cards[0];
  return spokenBeliefs(actor,null,{includeTopics}).beliefs.map(text=>({
    label:`聊聊「${titleFor(actor,text)||text}」`,line:`“依我看，${text}”`,
    testimony:{actorId:actor.id,text},choices:[{label:'追问判断依据',action:'你是根据什么这样判断的？',delta:{}}]}));
}

export function opinionBeat(studio,audience,action,plan){
  if(plan.hidden || plan.declined || plan.signatureIntentNow || plan.phase==='refusal')return null;
  const latest=publicOpinions(studio,audience).at(-1);
  if(!latest)return null;
  if(action==='你是根据什么这样判断的？')return {line:'“这是我自己的判断。要确认，还得核实。”',choices:[]};
  if(!['你怎么看？','说说你的看法','你有什么看法？'].includes(action))return null;
  return latest;
}
