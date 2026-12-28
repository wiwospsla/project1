import {createRpWorldState} from '../../core/rp_engine.mjs';
import {createDefaultWorldSim} from '../../core/world_sim_plus.mjs';
import {createStoryProcessState} from '../../core/story_process.mjs';

export function activateRuntime(ctx,store,idx,id,projects,seed) {
  const {transaction,getKv,setKv}=ctx;
  let rp,sim,sp,runtime;
  transaction(()=>{
    if (!getKv('rp_mainline_state')) setKv('rp_mainline_state',createRpWorldState());
    if (seed) {
      setKv(`proj_${id}_rp`,seed.rp);
      setKv(`proj_${id}_sim`,seed.sim);
      setKv(`proj_${id}_sp`,seed.sp);
    }
    store.switchTo(idx.activeId || 'default',id);
    store.select({...idx,activeId:id,projects});
    if (!getKv('rp_mainline_state')) {
      setKv('rp_mainline_state',getKv(`proj_${id}_rp`) || createRpWorldState());
      setKv('world_sim_plus_state',getKv(`proj_${id}_sim`) || createDefaultWorldSim());
      setKv('story_process_state',getKv(`proj_${id}_sp`) || createStoryProcessState());
    }
    rp = getKv('rp_mainline_state');
    sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
    sp = getKv('story_process_state') || createStoryProcessState(rp.preset);
    runtime=store.readRuntime(getKv,ctx.freshRpRuntime());
  });
  ctx.syncRpRuntime(runtime);
  return {rp,sim,sp};
}
