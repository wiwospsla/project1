export async function verifyBackup({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  const marker='备份中的手记917';
  await api('POST','/api/projects/import',{id:'backup_scope',name:'备份范围'});
  await api('POST','/api/life',{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:marker});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage',30000);
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('assets_audit');
  await waitFor(`document.querySelector('#ss-btn-export-proj')`,'backup');
  const read=()=>ev(`(()=>{
    const box=document.querySelector('#ss-backup[open]'), trigger=document.querySelector('#ss-btn-export-proj');
    const actual=(box?.querySelector('h3')||trigger).innerText;
    return {subjectId:trigger.id,actual,state:JSON.stringify([actual,!!box,!!box?.querySelector('textarea')?.value])};
  })()`);
  const steps=['查看范围','生成备份','关闭备份'];
  let copy;
  const perform=async action=>{
    const i=steps.indexOf(action);
    await click(['#ss-btn-export-proj','#ss-backup-create','#ss-backup-close'][i]);
    if(i===0){
      await waitFor(`document.querySelector('#ss-backup[open]')?.innerText.includes('生活手记')`,'privacy');
      if(await ev(`!!document.querySelector('#ss-backup textarea').value`))throw Error('premature export');
    }else if(i===1){
      await waitFor(`document.querySelector('#ss-backup h3')?.innerText==='已生成备份'`,'export ready');
      copy=await ev(`document.querySelector('#ss-backup textarea').value`);
      if(!JSON.parse(copy).studioState.actors.venti.life.log.at(-1).text.includes(marker))throw Error('missing journal');
    }else{
      await waitFor(`!document.querySelector('#ss-backup')`,'backup cleared');
      if(await ev(`[...document.querySelectorAll('textarea')].some(t=>t.value.includes('${marker}'))`))throw Error('residual note');
    }
  };
  if(process.env.P1_BACKUP_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_BACKUP_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const step of steps)await perform(step);
  const before=await api('GET','/api/studio/state');
  await api('POST','/api/projects/import',{id:'other_backup',name:'另一工程'});
  const current=await api('GET','/api/studio/state');
  if(!before.projectId||before.projectId===current.projectId)throw Error('no project change');
  for(const op of ['export_project_bundle','import_project_bundle']){
    const r=await fetch(`${base}/api/studio/action`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({op,projectId:before.projectId,expectedRev:current.studioRev,bundle:JSON.parse(copy)})});
    if(r.status!==409||(await r.json()).code!=='STALE_PROJECT')throw Error('old project accepted '+op);
  }
  await click('#ss-btn-export-proj');await click('#ss-backup-create');
  await waitFor(`document.querySelector('#ss-backup h3')?.innerText.includes('未能生成')`,'reject stale export');
  if(await ev(`!!document.querySelector('#ss-backup textarea').value`))throw Error('stale data');
  await click('#ss-backup-close');
  await api('POST','/api/studio/action',{op:'import_project_bundle',bundle:JSON.parse(copy)});
  const actor=(await api('GET','/api/life')).actors.find(a=>a.id==='venti');
  if(!actor.lifeLog.at(-1).text.includes(marker))throw Error('restore failed');
}
