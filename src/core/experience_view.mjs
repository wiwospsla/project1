import {spokenBeliefs} from './belief_disclosure.mjs';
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
  const inv=actor.life?.invitation;
  const activity={train_skill:'练习',tend_quiet:'安静坐一会儿'}[inv?.interactionId];
  const now=studio.lifeTick??studio.tick;
  if(inv?.id && inv.actorId===actor.id && inv.partnerId==='player' && typeof activity==='string' &&
    Number.isSafeInteger(inv.agreed) && inv.agreed>=0 && inv.agreed<=now && Number.isSafeInteger(inv.due) && inv.due>inv.agreed){
    const closed=Number.isSafeInteger(inv.answered) && inv.answered<=studio.tick && inv.answered>=inv.agreed;
    const phase=inv.status==='booked'?'booked':closed && inv.status==='cancelled'?'cancelled':
      closed && inv.status==='accepted' && now>=inv.due?'fulfilled':null;
    if(phase){
      const line={booked:`我们约好一起${activity}，尚未赴约。${now>=inv.due?'时间到了，等你确认。':`约在生活第 ${inv.due} 步。`}`,
        cancelled:`我们一起${activity}的约定已取消。`,fulfilled:`我们都已赴约，一起${activity}了。`}[phase];
      result.push({kind:'agreement',phase,witness,preset,id:inv.id,tick:inv.answered??inv.offered,
        actorId:actor.id,due:inv.due,lifeTick:now,
        fact:line,label:'聊聊我们的约定',intro:`“${line}”`});
    }
  }
  const {suspicions}=spokenBeliefs(actor);
  const report=actor.heard?.findLast(r=>r.viaPlayer && r.statementId && r.speaker && r.preset===preset &&
    r.tick<=studio.tick && suspicions.includes(r.text) && !actor.beliefs.knows.includes(r.text));
  if(report)result.push({witness,preset,kind:'report',id:report.statementId,tick:report.tick,source:report.speaker,
    fact:`玩家转述了${report.speaker}的判断“${report.text}”，未经本人核实`,
    intro:`“我听说${report.text}。这事我还没确认。”`,testimony:{actorId:actor.id,text:report.text,reportId:report.statementId}});
  const notice=actor.life?.notice;
  const delivery=notice && studio.cube?.signalHistory?.find(m=>m.id===notice.signalId && m.kind==='warning' &&
    m.preset===preset && m.received===notice.received && m.from===notice.from && m.source===notice.source);
  if(delivery && delivery.received<=studio.tick){
    result.push({witness,preset,kind:'warning',id:delivery.id,tick:delivery.received,source:delivery.source,
      fact:`收到来自${delivery.source}的预警，尚未证实具体原因`,label:'追问预警来源',action:'那份预警是从哪里传来的？',
      intro:notice.checkedAt?'“我在这附近看过了。那边究竟发生了什么，还得再问问。”':'“刚收到一份预警。消息还得核实。”',
      reply:`“${delivery.source}传来的。我只收到了消息，没亲眼见到那边的事。”`});
  }
  const duty=actor.life?.dutyResult;
  if(duty?.status==='done' && duty.actorId===`act_${witness}` && duty.tick<=studio.tick){
    result.push({witness,preset,kind:'duty',id:duty.edge,tick:duty.tick,source:duty.label,
      fact:`已经履行${duty.action}，依据是${duty.label}`,label:'问起刚完成的职责',action:'你刚完成的职责是什么？',
      intro:`“今天的${duty.action}已经结束了。”`,reply:`“是${duty.action}。按${duty.label}的要求办的。”`});
  }
  return result.sort((a,b)=>b.tick-a.tick);
}

function reportBeat(record){
  return {record,line:record.intro,testimony:record.testimony,
    choices:[{label:'追问传话经过',action:'你是根据什么这样判断的？',delta:{}}]};
}

export function planOptions(record){
  if(record.kind!=='agreement'||record.phase!=='booked')return [];
  return [
    {label:'推迟一步',action:'把我们的约定推迟一步吧。',command:'postpone'},
    {label:'取消这次约定',action:'这次就先取消吧。',command:'cancel'},
  ];
}

export function experienceTopics(records){
  const labels={warning:'聊聊收到的预警',duty:'聊聊完成的职责',report:'聊聊听来的消息'};
  return records.flatMap(record=>{
    const label=record.kind==='agreement'?record.label:labels[record.kind];
    if(!label)return [];
    if(record.kind==='report')return [{label,...reportBeat(record)}];
    const choices=record.action && record.reply?[{label:record.label,action:record.action,delta:{}}]:[];
    return [{label,record,line:record.intro,choices}];
  });
}

export function experienceBeat(records,action,plan){
  if(plan.hidden||plan.declined||plan.signatureIntentNow||plan.phase==='refusal')return null;
  const direct=records.filter(e=>e.action && e.reply);
  const reply=direct.find(e=>e.action===action);
  if(reply)return {record:reply,line:reply.reply,choices:[]};
  const heard=records.find(e=>e.kind==='report');
  if(heard && /听说了什么|最近听说|最近有什么消息/.test(action)){
    return reportBeat(heard);
  }
  if(!direct.length||!/(最近怎么样|最近发生了什么|最近有什么事|有什么新消息|近况如何)/.test(action))return null;
  return {record:direct[0],line:direct[0].intro,choices:direct.map(({label,action})=>({label,action,delta:{}}))};
}
