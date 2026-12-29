// Public notices advance with completed global life steps, independently of RP or local clocks.
export function dispatchSignal(state,{from,to,delay,id}) {
  if(!Number.isInteger(delay)||delay<1||delay>30||!id||typeof to!=='string'||typeof from!=='string'||from===to||
     !Object.hasOwn(state.scenes,from)||!Object.hasOwn(state.scenes,to))return {ok:false,code:'INVALID_SIGNAL'};
  const queue=state.cube?.sceneSignals || [];
  if(queue.length>=128)return {ok:false,code:'SIGNAL_LIMIT'};
  if(queue.some(item=>item.id===id))return {ok:false,code:'DUPLICATE_SIGNAL'};
  const signal={id,from,to,preset:state.preset,remaining:delay,sent:state.tick,kind:'warning',source:state.scenes[from].name};
  return {ok:true,signal,state:{...state,cube:{...state.cube,sceneSignals:[...queue,signal]}}};
}

export function advanceSignals(state){
  const arrivals=new Map(), pending=[];
  const queue=state.cube?.sceneSignals;
  if(!queue?.length)return {cube:state.cube,arrivals};
  for(const item of queue){
    if(item.preset!==state.preset||!Object.hasOwn(state.scenes,item.to)||item.kind!=='warning'){
      pending.push(item);continue;
    }
    if(item.remaining>1){pending.push({...item,remaining:item.remaining-1});continue;}
    if(!arrivals.has(item.to))arrivals.set(item.to,[]);
    arrivals.get(item.to).push({...item,remaining:0,received:state.tick+1,lifeReceived:(state.lifeTick??state.tick)+1});
  }
  const history=[...(state.cube.signalHistory||[]),...[...arrivals.values()].flat()].slice(-128);
  return {cube:{...state.cube,sceneSignals:pending,signalHistory:history},arrivals};
}
