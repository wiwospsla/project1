import {verifyAdaptation} from './experience_journey.mjs';

export async function verifyStagePlans(ctx){
  const {api,ev,click,send,waitFor,base,openView,dismissSplash}=ctx;
  await api('POST','/api/projects/import',{id:'stage_plans',name:'舞台上的约定'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
  await click('#orange-speaker');
  for(const id of ['[data-life-interact="tend_quiet"]','#life-step','#life-book','#life-close']){
    await waitFor(`document.querySelector('${id}')?.offsetWidth && !document.querySelector('${id}').disabled`,id);
    await click(id);
  }
  const current=async()=>(await api('GET','/api/life')).actors.find(a=>a.id==='venti').invitation;
  const booked=await current();if(booked.status!=='booked')throw Error('not booked');
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('#orange-speaker').innerText.trim();
    const text=document.querySelector('#orange-text').innerText;
    const choice=document.querySelector('#orange-choices button span:last-child')?.innerText;
    const actual=text.match(/已经改期|已取消/)?.[0]||choice||text;
    return {subjectId,actual,state:JSON.stringify([subjectId,text,choice])};
  })()`);
  const ready=()=>waitFor(`document.querySelector('#btn-orange-send')?.disabled===false`,'turn available');
  const ask=async()=>{
    await ready();await click('#stage-topics');
    await waitFor(`document.querySelector('#stage-topic-list[open]')?.innerText.includes('聊聊我们的约定')`,'topic');
    await ev(`[...document.querySelectorAll('#stage-topic-list button')].find(e=>e.innerText==='聊聊我们的约定').click()`);
    await waitFor(`document.querySelector('#orange-choices').innerText.includes('推迟一步') &&
      document.querySelector('#orange-text').innerText.trim().endsWith('。”')`,'full agreement and options');
  };
  const steps=['问起原约定','选择改期','再谈后取消'];
  const perform=async action=>{
    const i=steps.indexOf(action);if(i===0)return ask();
    if(i===2)await ask();
    const label=i===1?'推迟一步':'取消这次约定';
    await ready();
    await ev(`[...document.querySelectorAll('#orange-choices button')].find(e=>e.innerText.includes('${label}')).click()`);
    await waitFor(`document.querySelector('#orange-text').innerText.includes('${i===1?'已经改期':'已取消'}') &&
      document.querySelector('#orange-text').innerText.trim().endsWith('。”')`,action);
    const inv=await current();
    if(inv.id!==booked.id||inv.due!==booked.due+1||inv.status!==(i===1?'booked':'cancelled'))throw Error('life mismatch');
  };
  if(process.env.P1_STAGE_PLANS_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_STAGE_PLANS_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const action of steps)await perform(action);
  await verifyAdaptation(ctx,'已取消','温迪');
}
