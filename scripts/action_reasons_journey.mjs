// 现实玩家路径：新工程里给琴安排巡防再托她打听，下一步先兑现委托（巡防安排保留），再下一步履行职责。
const decision='#life-panel .life-profile .life-decision strong';
const reasons={'先兑现委托':'委托已兑现','继续履行职责':'职责已履行'};

export async function verifyActionReasons({api,ev,click,waitFor,base,send,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'action_reasons',name:'行动理由'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();
  await waitFor(`document.querySelector('.ss-tree-item')`,'shell');
  await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life');
  await click('#orange-speaker');
  await waitFor(`document.querySelector('#life-panel[open] .life-profile h3')`,'life profile');
  const chosen=await ev(`(()=>{
    const s=document.querySelector('#life-panel select[aria-label="切换人物"]');
    const o=[...s.options].find(o=>o.value==='jean');
    if(!o)return '';
    s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));
    return o.value;
  })()`);
  if(chosen!=='jean')throw Error('jean missing');
  await waitFor(`document.querySelector('#life-panel select[aria-label="切换人物"]').value==='jean'
    && document.querySelector('#life-panel .life-profile h3')?.textContent.trim()`,'jean life');
  const jean=await ev(`document.querySelector('#life-panel .life-profile h3').textContent.trim()`);
  await waitFor(`!!document.querySelector('#life-panel .life-duty summary')`,'jean patrol duty');
  await click('#life-panel .life-duty summary');
  await waitFor(`document.querySelector('#life-panel .life-duty')?.open`,'duty source');
  await click('#life-duty-plan');
  await waitFor(`!!document.querySelector('#life-duty-cancel')
    && document.querySelector('#life-panel .life-duty-status')?.textContent.includes('巡防已安排')`,'patrol queued');
  await click('#life-request');
  await waitFor(`document.querySelector('#life-panel .life-profile')?.textContent.includes('正在打听')`,
    'investigation requested');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('#life-panel[open]');
    const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
    const name=p.querySelector('.life-profile h3')?.textContent.trim() || '';
    const actual=p.querySelector('.life-decision strong')?.textContent.trim() || '';
    const entry=p.querySelector('.life-entry')?.textContent || '';
    const status=p.querySelector('.life-duty-status')?.textContent.trim() || '';
    const queued=!!document.querySelector('#life-duty-cancel') && !document.querySelector('#life-duty-plan');
    return {subjectId,name,actual,entry,status,queued,state:JSON.stringify([subjectId,name,actual,entry,status,queued])};
  })()`);
  const perform=async action=>{
    const want=Object.hasOwn(reasons,action)?reasons[action]:'';
    if(!want)throw Error(`unknown reason action ${action}`);
    await click('#life-step');
    await waitFor(`!document.querySelector('#life-step').disabled`,action);
    await waitFor(`document.querySelector('${decision}')?.textContent.trim()===${JSON.stringify(want)}`,`${action} reason`);
    const seen=await read();
    if(seen.subjectId!=='jean' || seen.name!==jean)throw Error(`${action}: switched actor ${seen.subjectId}/${seen.name}`);
    if(seen.actual!==want)throw Error(`${action}: ${seen.actual}`);
    const holds=want==='委托已兑现';
    if(seen.queued!==holds)throw Error(`${action}: duty ${holds?'lost':'still queued'}`);
    if(!seen.entry.includes(holds?'委托回报':'已完成巡防'))throw Error(`${action}: ${seen.entry.slice(0,48)}`);
    if(!seen.status.includes(holds?'巡防已安排':'已完成巡防'))throw Error(`${action}: ${seen.status}`);
  };
  if(process.env.P1_REASONS_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_REASONS_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else{
    await perform('先兑现委托');
    await perform('继续履行职责');
  }
  await click('#life-step');
  await waitFor(`!document.querySelector('#life-step').disabled && !document.querySelector('${decision}')`,'no stale result');
  const logs=await ev(`Array.from(document.querySelectorAll('#life-panel .life-entry'),e=>e.textContent)`);
  for(const text of ['委托回报','已完成巡防'])if(logs.filter(s=>s.includes(text)).length!==1)throw Error('history mismatch '+text);
}
