// Local time is opt-in. A scene can depend on pending work through any number of shared people or resources.
export function lifeScope(state) {
  const pending=[state.activeGamelet,...(state.pendingGamelets || [])].filter(g=>g && !g.settled);
  const scenes=Object.values(state.scenes || {});
  const reasons=new Map(), queue=[], byActor=new Map(), links=new Map();
  const all=reason=>({open:[],reason,reasons:Object.fromEntries(scenes.map(s=>[s.id,reason]))});
  if(!pending.length)return all('没有待决活动');
  function hold(place,reason){
    if(reasons.has(place))return;
    reasons.set(place,reason);queue.push(place);
  }
  for(const scene of scenes)for(const id of scene.occupants){
    if(!byActor.has(id))byActor.set(id,new Set());
    byActor.get(id).add(scene.id);
  }
  for(const g of pending){
    if(!g.sceneId || !state.scenes[g.sceneId] || !g.actorId || !state.actors[g.actorId])return all('待决活动的参与者或地点尚未确定');
    hold(g.sceneId,'此地有待决活动');
    for(const place of byActor.get(g.actorId)||[])hold(place,'待决活动参与者在这里');
  }
  const preset=state.preset || 'windblume';
  for(const link of state.cube?.sharedResources || []){
    if(link.preset!==preset)continue;
    const [a,b]=link.scenes;
    for(const [from,to] of [[a,b],[b,a]]){
      if(!links.has(from))links.set(from,[]);
      links.get(from).push(to);
      if(!Object.hasOwn(state.scenes,to))hold(from,'共用资源的另一地点缺失');
    }
  }
  for(const place of queue){
    for(const id of state.scenes[place]?.occupants || []){
      for(const linked of byActor.get(id)||[])hold(linked,'在场人物关联待决地点');
    }
    for(const linked of links.get(place)||[])hold(linked,'共用资源等待决定');
  }
  const rules=state.cube?.influenceEnabled===false?[]:(state.cube?.influences||[])
    .filter(r=>r.enabled!==false && (!r.preset||r.preset===preset));
  for(const sc of scenes){
    if(!sc.occupants.length)hold(sc.id,'此地没有在场人物');
    if(rules.some(r=>!r.sceneIds?.length || r.sceneIds.includes(sc.id)))hold(sc.id,'地点规则需要全局结算');
    for(const id of sc.occupants){
      const a=state.actors[id];
      if(!a || byActor.get(id).size!==1)hold(sc.id,'人物所在地点不明确');
      if(a?.life?.dutyPlan || a?.life?.request?.status==='pending')hold(sc.id,'此地有尚未完成的职责或委托');
    }
    // Never tick only one side of a declared shared resource even outside the pending component.
    if(links.has(sc.id))hold(sc.id,'共用资源需与关联地点同步');
  }
  const open=scenes.filter(sc=>!reasons.has(sc.id)).map(sc=>sc.id);
  return {open,reason:open.length?'':'其他地点仍有规则、职责或待决关联',reasons:Object.fromEntries(reasons)};
}
