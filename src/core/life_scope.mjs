// Local time is opt-in. Never infer that a missing gamelet participant is safe to advance.
export function lifeScope(state) {
  const pending=[state.activeGamelet,...(state.pendingGamelets || [])].filter(g=>g && !g.settled);
  const frozen=new Set(),actors=new Set();
  const scenes=Object.values(state.scenes || {});
  const blocked=reason=>({open:[],reason});
  if(!pending.length)return blocked('没有待决活动');
  for(const g of pending){
    if(!g.sceneId || !state.scenes[g.sceneId] || !g.actorId || !state.actors[g.actorId])return blocked('待决活动的参与者或地点尚未确定');
    frozen.add(g.sceneId);actors.add(g.actorId);
  }
  // Shared occupants join two areas, including a participant moved after the encounter began.
  const byActor=new Map();
  for(const scene of scenes)for(const id of scene.occupants){
    if(!byActor.has(id))byActor.set(id,[]);
    byActor.get(id).push(scene.id);
  }
  for(const id of actors)for(const place of byActor.get(id)||[])frozen.add(place);
  for(const place of frozen){
    for(const id of state.scenes[place].occupants)for(const linked of byActor.get(id)||[])frozen.add(linked);
  }
  // Local ticks cannot evaluate global policies or external obligations safely.
  const rules=state.cube?.influenceEnabled===false?[]:(state.cube?.influences||[]).filter(r=>r.enabled!==false);
  const open=scenes.filter(sc=>!frozen.has(sc.id) && sc.occupants.length &&
    !rules.some(r=>!r.sceneIds?.length || r.sceneIds.includes(sc.id)) && sc.occupants.every(id=>{
      const a=state.actors[id];
      return a && byActor.get(id).length===1 && !a.life?.dutyPlan && a.life?.request?.status!=='pending';
    })).map(sc=>sc.id);
  return {open,reason:open.length?'':'其他地点仍有规则、职责或待决关联'};
}
