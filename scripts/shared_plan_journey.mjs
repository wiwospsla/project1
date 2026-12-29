export async function verifySharedPlan({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'choir_plan',name:'合唱队约练'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage',30000);
  await dismissSplash();
  await waitFor(`document.querySelector('.ss-tree-item')`,'studio');
  await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
  await click('#orange-speaker');
  const panel='#life-panel[open]';
  await waitFor(`document.querySelector('${panel} select[aria-label="切换人物"]')?.value==='venti'`,'companion');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('${panel}');
    const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
    const actual=p.querySelector('#life-invite-status')?.innerText||'';
    const entry=p.querySelector('.life-entry')?.innerText||'';
    const ready=!!p.querySelector('#life-attend');
    return {subjectId,actual,ready,entry,state:JSON.stringify([subjectId,actual,ready,entry,p.querySelector('.life-progress').innerText])};
  })()`);
  async function act(selector){
    const old=(await read()).state;
    if(!await click(selector))throw Error(`missing ${selector}`);
    await waitFor(`document.querySelector('${panel} #life-step')?.disabled===false`,selector);
    const next=await read();
    if(next.subjectId!=='venti'||old===next.state)throw Error(`no companion update ${selector}`);
    return next;
  }
  await act('[data-life-interact="train_skill"]');
  if((await act('#life-step')).actual!=='邀请你一起')throw Error('missing offer');
  const steps=['约好下次一起练','改期','等到约定时间','确认赴约'];
  const perform=async action=>{
    const i=steps.indexOf(action);
    if(i<0)throw Error('unknown plan action');
    if(i===2 && (await act('#life-step')).ready)throw Error('original date still actionable');
    const next=await act(['#life-book','#life-postpone','#life-step','#life-attend'][i]);
    if(next.actual!==['已约好','已改期','可以赴约','已接受'][i] || next.ready!==(i===2))throw Error(`${action}: ${next.actual}`);
    if(i===3 && !next.entry.includes('接受邀请'))throw Error('missing joint activity');
  };
  if(process.env.P1_SHARED_PLAN_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_SHARED_PLAN_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const action of steps)await perform(action);
  await click('#life-close');
}
