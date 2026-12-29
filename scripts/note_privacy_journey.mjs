export async function verifyNotePrivacy({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'notes',name:'手记范围'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage',30000);
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
  await click('#orange-speaker');
  await waitFor(`document.querySelector('#life-panel[open] select[aria-label="切换人物"]')?.value==='venti'`,'venti');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('#life-panel[open]');
    const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
    const entry=p.querySelector('.life-entry p')?.innerText||'';
    const checked=p.querySelector('#life-publish-note').checked;
    return {subjectId,actual:entry.split(' · ')[1]||'空白',state:JSON.stringify([subjectId,entry,checked]),checked};
  })()`);
  const steps=['记入手记','公开一次','继续互动'];
  const marks=['留在手记甲','公开告示乙','留在手记丙'];
  const perform=async action=>{
    const i=steps.indexOf(action);if(i<0)throw Error(action);
    await ev(`{const n=document.querySelector('#life-panel textarea');n.value=${JSON.stringify(marks[i])};
      n.dispatchEvent(new Event('input',{bubbles:true}))}`);
    if(i===1)await click('#life-publish-note');
    await click('[data-life-interact="tend_quiet"]');
    await waitFor(`document.querySelector('.life-entry p')?.innerText.includes(${JSON.stringify(marks[i])})`,action);
    const seen=await read();
    if(seen.checked||seen.subjectId!=='venti'||seen.actual!==(i===1?'现场可见':'仅记手记'))throw Error(action);
  };
  if(process.env.P1_NOTE_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_NOTE_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const action of steps)await perform(action);
  const traces=(await api('GET','/api/studio/state')).scenes.flatMap(s=>s.traces||[]).map(t=>t.text);
  if(traces.includes(marks[0])||traces.includes(marks[2])||!traces.includes(marks[1]))throw Error('wrong scene notes');
  await click('#life-close');
}
