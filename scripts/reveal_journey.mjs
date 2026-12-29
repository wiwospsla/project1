export async function verifyReveal(ctx){
  const {api,ev,click,send,waitFor,base,dismissSplash,openView}=ctx;
  await api('POST','/api/projects/import',{id:'reveal',name:'秘密排练'});
  await api('POST','/api/life',{op:'step'});
  const other='最后一场提前三天';
  for(const [topicTitle,text] of [['旧录音','旧录音少了一声换气'],['排练安排',other]]){
    const r=await api('POST','/api/studio/action',{op:'add_belief_slot',actorId:'venti',bucket:'misreads',text,topicTitle});
    if(!r.ok)throw Error(r.code);
  }
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
  await waitFor(`document.querySelector('#stage-topics')?.offsetWidth`,'topics');
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('#orange-speaker').innerText.trim();
    const title=document.querySelector('#stage-topic-list[open] button')?.innerText;
    const text=document.querySelector('#orange-text').innerText;
    const actual=title||text.match(/少了一声换气/)?.[0]||document.querySelector('#stage-topics').innerText;
    return {subjectId,actual,state:JSON.stringify([subjectId,actual,!!title])};
  })()`);
  const perform=async action=>{
    if(action==='打开话题'){
      await click('#stage-topics');await waitFor(`document.querySelector('#stage-topic-list[open] button')`,action);
      const menu=await ev(`document.querySelector('#stage-topic-list').innerText`);
      if(/换气|提前三天/.test(menu)||!menu.includes('排练安排'))throw Error('preview leaked');
    }else if(action==='选中旧录音'){
      await click('#stage-topic-list button');
      await waitFor(`document.querySelector('#orange-text').innerText.includes('少了一声换气')`,action);
    }else throw Error(action);
  };
  if(process.env.P1_REVEAL_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_REVEAL_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else{await perform('打开话题');await perform('选中旧录音');}
  if(JSON.stringify((await api('GET','/api/rp/state')).state.history).includes(other))throw Error('unselected line');
  const {verifyAdaptation}=await import('./experience_journey.mjs');
  await verifyAdaptation(ctx,'少了一声换气','温迪','venti',[other,'排练安排','少了一声换气']);
}
