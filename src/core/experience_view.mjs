import {actorBinding} from './actor_identity.mjs';

// Read a character's own record. Never infer a witness from current location or a matching display name.
export function experienceView(studio, audience){
  const ids=Object.entries(audience?.relationships||{}).filter(([,a])=>a.name===audience.companion);
  if(ids.length!==1)return [];
  const witness=ids[0][0], preset=audience.preset||'windblume';
  if(studio?.preset && studio.preset!==preset)return [];
  const cards=Object.values(studio?.actors||{}).filter(a=>actorBinding(a)===witness);
  if(cards.length!==1)return [];
  const actor=cards[0];
  if(actor.lifePreset && actor.lifePreset!==preset)return [];
  const result=[];
  const notice=actor.life?.notice;
  const delivery=notice && studio.cube?.signalHistory?.find(m=>m.id===notice.signalId && m.kind==='warning' &&
    m.preset===preset && m.received===notice.received && m.from===notice.from && m.source===notice.source);
  if(delivery && delivery.received<=studio.tick){
    result.push({witness,preset,kind:'warning',id:delivery.id,tick:delivery.received,source:delivery.source,
      fact:`收到来自${delivery.source}的预警，尚未证实具体原因`,label:'追问预警来源',action:'那份预警是从哪里传来的？',
      intro:'“刚收到一份预警。消息还得核实。”',reply:`“${delivery.source}传来的。我只收到了消息，没亲眼见到那边的事。”`});
  }
  const duty=actor.life?.dutyResult;
  if(duty?.status==='done' && duty.actorId===`act_${witness}` && duty.tick<=studio.tick){
    result.push({witness,preset,kind:'duty',id:duty.edge,tick:duty.tick,source:duty.label,
      fact:`已经履行${duty.action}，依据是${duty.label}`,label:'问起刚完成的职责',action:'你刚完成的职责是什么？',
      intro:`“今天的${duty.action}已经结束了。”`,reply:`“是${duty.action}。按${duty.label}的要求办的。”`});
  }
  return result.sort((a,b)=>b.tick-a.tick);
}

export function experienceBeat(records,action,plan){
  if(plan.hidden||plan.declined||plan.signatureIntentNow||plan.phase==='refusal')return null;
  const reply=records.find(e=>e.action===action);
  if(reply)return {record:reply,line:reply.reply,choices:[]};
  if(!records.length||!/(最近怎么样|最近发生了什么|最近有什么事|有什么新消息|近况如何)/.test(action))return null;
  return {record:records[0],line:records[0].intro,choices:records.map(({label,action})=>({label,action,delta:{}}))};
}
