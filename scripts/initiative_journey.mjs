// 现实玩家路径：新工程里花语花店发延迟 1 刻预警，温迪先按计划训练，下一刻自主核实消息。
export async function verifyInitiative({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'initiative',name:'自主核实'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();
  await waitFor(`document.querySelector('.ss-tree-item')`,'shell');
  await openView('play');
  const origin=await api('GET','/api/subjects');
  const queued=await api('POST','/api/subjects/media',{kind:'scene',id:'floral_whisper',expectedRev:origin.studioRev,
    preset:origin.preset,projectId:origin.projectId,sendWarning:{to:'windblume_plaza',delay:1}});
  if(!queued.ok || queued.sceneSignals?.length!==1 || queued.sceneSignals[0].remaining!==1){
    throw Error(`warning not queued ${queued.code || ''}`);
  }
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
  await click('#orange-speaker');
  await waitFor(`document.querySelector('#life-panel[open] .life-profile strong')`,'receiver');
  const chosen=await ev(`(()=>{
    const s=document.querySelector('#life-panel select[aria-label="切换人物"]');
    const o=[...s.options].find(o=>o.textContent.trim()==='温迪');
    if(!o)return '';
    s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));
    return o.value;
  })()`);
  if(!chosen)throw Error('venti missing');
  await waitFor(`document.querySelector('#life-panel .life-profile h3')?.innerText==='温迪'`,'venti selected');
  const planButton='#life-panel [data-life-plan="train"]';
  await click(planButton);
  await waitFor(`!document.querySelector('${planButton}').disabled
    && document.querySelector('#life-panel .life-profile [data-training="true"]')`,'plan saved');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('#life-panel[open]');
    const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
    const shown=p.querySelector('.life-profile strong').innerText;
    const entry=p.querySelector('.life-entry')?.innerText || '';
    const actual=shown.split(' · ')[0];
    return {subjectId,actual,entry,state:JSON.stringify([subjectId,shown,entry,p.querySelector('.life-clock').innerText])};
  })()`);
  const perform=async action=>{
    await click('#life-step');await waitFor(`!document.querySelector('#life-step').disabled`,action);
    const seen=await read();
    if(seen.subjectId!==chosen)throw Error(`${action}: switched actor ${seen.subjectId}`);
    if(action==='先按计划训练' && seen.actual!=='练习')throw Error(`${action}: ${seen.actual}`);
    if(action==='自主核实消息' && (seen.actual!=='留意周围' || !seen.entry.includes('主动核实'))){
      throw Error(`${action}: ${seen.actual} | ${seen.entry.slice(0,48)}`);
    }
  };
  if(process.env.P1_INITIATIVE_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_INITIATIVE_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else{
    await perform('先按计划训练');
    await perform('自主核实消息');
  }
  if((await api('GET','/api/subjects')).signalHistory.length!==1)throw Error('duplicate warning');
}
