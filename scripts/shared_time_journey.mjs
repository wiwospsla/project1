export async function verifySharedTime({api,ev,click,waitFor}) {
  const read=()=>ev(`(()=>{
    const panel=document.querySelector('#life-panel[open]');
    const subjectId=panel.querySelector('select[aria-label="切换人物"]').value;
    const actual=panel.querySelector('.life-local-reason').innerText;
    return {subjectId,actual,state:JSON.stringify([subjectId,actual,panel.querySelector('.life-clock').innerText])};
  })()`);
  const before=await api('GET','/api/studio/state');
  const perform=async action=>{
    const enabled=action==='关联待决资源';
    if(!enabled && action!=='解除依赖')throw Error('unknown dependency action');
    await click('#life-close');
    await click('.ss-topbar [data-ss-subjects]');
    const scope='#subject-panel[open] #subject-detail[data-id="windblume_plaza"] .sp-resource';
    await waitFor(`document.querySelector('${scope} summary')`, 'active scene resources');
    if(!await ev(`document.querySelector('${scope}').open`))await click(scope+' summary');
    if(enabled){
      await ev(`{const box=document.querySelector('${scope}');box.querySelector('select').value='sc_1';
        box.querySelector('input').value='渡船'}`);
    }
    await click(scope+` [data-action="${enabled?'link-resource':'unlink-resource'}"]`);
    await waitFor(`!!document.querySelector('${scope} [data-action="unlink-resource"]')===${enabled}`,action);
    await click('#subject-panel [data-action="close"]');
    await click('#orange-speaker');
    await waitFor(`document.querySelector('#life-panel[open] .life-local-reason')?.offsetWidth`, 'life reopened');
    if(await ev(`document.querySelector('#life-local-step').hidden`)!==enabled)throw Error('local control mismatch');
  };
  if(process.env.P1_DEPENDENCIES_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_DEPENDENCIES_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else{
    await perform('关联待决资源');
    if((await read()).actual!=='共用资源等待决定')throw Error('expected resource hold');
    await perform('解除依赖');
    if((await read()).actual!=='可单独推进')throw Error('unexpected hold');
  }
  await click('#life-local-step');
  await waitFor(`document.querySelector('.life-entry')?.innerText.includes('本地第 2 步')`, 'resumed local step');
  const after=await api('GET','/api/studio/state');
  if(after.tick!==before.tick || JSON.stringify(after.activeGamelet)!==JSON.stringify(before.activeGamelet))throw Error('pending game changed');
}
