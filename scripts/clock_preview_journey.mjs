export async function verifyClockPreview({api,ev,click,send,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'clock_preview',name:'雨季修堤'});
  const st=await api('GET','/api/studio/state');
  await api('POST','/api/studio/action',{op:'launch_gamelet',type:'progress_clocks',title:'雨季修堤',
    projectId:st.projectId,epoch:st.epoch,expectedRev:st.studioRev,commandId:'clock-preview-launch-1'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('gamelet');
  const row='[data-clock-choice="hold_position"]';
  await waitFor(`document.querySelector('${row} [data-clock-result]')`,'forecast');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('#ss-card-host');
    const subjectId=p.querySelector('[data-participant]').dataset.participant;
    const card=p.querySelector('${row}');
    const actual=card?.querySelector('[data-clock-result]').innerText || p.innerText.match(/已结束/)?.[0];
    return {subjectId,actual,state:JSON.stringify([subjectId,actual,card?.innerText])};
  })()`);
  const perform=async action=>{
    if(action==='稳住三次'){
      for(let n=1;n<=3;n++){
        await click(row+' button');
        await waitFor(`document.querySelector('${row}')?.innerText.includes('${n}→${n+1}/4')`,'pressure '+n);
      }
      if(!await ev(`document.querySelector('[data-clock-choice="flashback"]').innerText.includes('继续行动')`)){
        throw Error('alternative missing');
      }
    }else if(action==='再稳住一次'){
      await click(row+' button');
      await waitFor(`!document.querySelector('${row}') && document.querySelector('#ss-card-host').innerText.includes('已结束')`,'settled');
    }else throw Error(action);
  };
  if(process.env.P1_CLOCK_PREVIEW_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_CLOCK_PREVIEW_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else{await perform('稳住三次');await perform('再稳住一次');}
  const end=await api('GET','/api/studio/state');
  if(!end.activeGamelet.settled||end.activeGamelet.clocks[1].filled!==4||!end.lastResult.traceId)throw Error('settlement mismatch');
}
