import {actorBinding} from './actor_identity.mjs';
import {spokenBeliefs} from './belief_disclosure.mjs';

const ask='你是根据什么这样判断的？';
const inspect='我想核对这条说法的来源。';
const share='把刚才的说法作为待核实消息转告在场者。';
const stop='这条消息先留在我们之间。';
const choice=(label,action)=>({label,action,delta:{}});

// Continue only a statement that the current speaker actually made in this branch.
export function testimony(studio,rp,action,plan){
  const last=rp.history?.at(-1), prior=last?.testimony;
  if(!prior || last.obsolete || last.role!=='narrator' || last.turn!==rp.turn || last.scene!==rp.scene ||
     !last.choices?.some(c=>c.action===action) || ![ask,inspect,share,stop].includes(action))return null;
  if(plan.hidden || plan.declined || plan.signatureIntentNow || plan.phase==='refusal')return null;
  const cards=Object.values(studio.actors).filter(a=>actorBinding(a)===last.witness);
  const actor=cards[0], scene=studio.scenes[rp.scene];
  if(cards.length!==1 || actor.id!==prior.actorId || last.speaker!==rp.companion || rp.relationships[last.witness]?.name!==rp.companion ||
    (actor.lifePreset && actor.lifePreset!==studio.preset))return null;
  const visible=spokenBeliefs(actor,null,{includeTopics:true});
  if(prior.reportId){
    const report=actor.heard?.find(r=>r.statementId===prior.reportId && r.text===prior.text && r.viaPlayer &&
      r.speaker && r.preset===studio.preset && r.tick<=studio.tick && !actor.beliefs.knows.includes(r.text));
    if(!report || !visible.suspicions.includes(prior.text) || action!==ask)return null;
    return {line:`“是你转告我的。你说这是${report.speaker}的判断，我还没亲眼确认。”`,choices:[]};
  }
  if(!visible.beliefs.includes(prior.text))return null;
  if(action===stop)return {line:'“好，就说到这里。”',choices:[]};
  const choices=[choice('转告在场者',share),choice('暂不转告',stop)];
  if(action===ask)return {line:'“这是我自己的判断。要确认，还得核实。”',choices:[choice('核对来源',inspect),...choices],testimony:prior};
  const text=prior.text;
  const roots=new Set((actor.heard||[]).filter(r=>r.text===text).map(r=>r.originId||r.sourceId));
  for(const r of actor.beliefs.origins||[])if(r.text===text && r.evidence)roots.add(`doc:${r.evidence}`);
  if(action===inspect){
    const line=roots.size?`“能追到 ${roots.size} 个不同出处。它们是否独立，还要查证。”`:'“我没有能出示的出处，先别当成事实。”';
    return {line,choices,testimony:prior};
  }
  if(!scene?.occupants.includes(actor.id) || (scene.lifePreset && scene.lifePreset!==studio.preset)){
    return {line:'“我们先见面再谈吧。”',choices:[]};
  }
  if(!roots.size)roots.add(actor.id);
  const actors={...studio.actors};let count=0;
  for(const id of new Set(scene.occupants)){
    const to=actors[id];
    if(!to?.beliefs || id===actor.id || (to.lifePreset && to.lifePreset!==studio.preset) || to.beliefs.knows.includes(text))continue;
    if(Object.values(studio.scenes).filter(s=>s.occupants.includes(id)).length!==1)continue;
    const heard=to.heard||[], seen=new Set(heard.filter(r=>r.text===text).map(r=>r.originId||r.sourceId));
    const extra=[...roots].filter(k=>k && k!==id && !seen.has(k)).map(originId=>({originId,sourceId:actor.id,text,
      sceneId:scene.id,tick:studio.tick+1,viaPlayer:true,statementId:last.statementId,speaker:last.speaker,preset:studio.preset}));
    if(!extra.length)continue;
    actors[id]={...to,heard:[...heard,...extra],beliefs:{...to.beliefs,suspects:[...new Set([...to.beliefs.suspects,text])]}};
    count++;
  }
  return {actors,asNarrator:true,line:count?`已转告 ${count} 人，注明是${last.speaker}的说法，仍待核实。`:'现场无人需要补记这条消息。',choices:[]};
}
