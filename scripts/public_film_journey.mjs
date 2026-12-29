export async function verifyPublicFilm({ev,send,waitFor},excluded){
  await ev(`(()=>{
    const click=HTMLAnchorElement.prototype.click,confirm=window.confirm;
    document.querySelector('#stage').dataset.private='编辑器私有标记';
    document.querySelector('#seek').title='未采用舞台记录';
    window.confirm=()=>true;
    HTMLAnchorElement.prototype.click=function(){window.release=this.href;HTMLAnchorElement.prototype.click=click;};
    try{document.querySelector('#share').click()}finally{window.confirm=confirm}
  })()`);
  await waitFor(`!!window.release`,'download generated');
  const leaked=await ev(`fetch(window.release).then(r=>r.text()).then(html=>${JSON.stringify(excluded)}.some(s=>html.includes(s)))`);
  if(leaked)throw Error('discarded or private data in export');
  const read=()=>ev(`(()=>{
    const frame=document.querySelector('#release');
    const doc=frame?.contentDocument;
    const actual=doc?.querySelector('#line')?.innerText || document.querySelector('#notice').innerText;
    return {subjectId:window.release,state:JSON.stringify([actual,doc?.querySelector('#slate')?.innerText]),actual};
  })()`);
  const perform=async action=>{
    if(action==='断网打开成品'){
      await ev(`{const frame=document.createElement('iframe');frame.id='release';frame.src=window.release;
        document.body.append(frame);frame.scrollIntoView({block:'center'})}`);
      await waitFor(`document.querySelector('#release').contentDocument?.querySelector('#line')?.innerText==='改编版'`,action);
    }else if(action==='定位锁定结尾'){
      await ev(`{const seek=document.querySelector('#release').contentDocument.querySelector('#seek');seek.value=seek.max;
        seek.dispatchEvent(new Event('input',{bubbles:true}))}`);
      await waitFor(`document.querySelector('#release').contentDocument.querySelector('#line').innerText==='保留原有结尾'`,action);
    }else throw Error('unknown playback operation');
  };
  await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  try{
    if(process.env.P1_FILM_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_FILM_JOURNEY);
      const r=await runPlayerJourney({read,perform});if(!r.ok)throw Error(JSON.stringify(r));
    }else{await perform('断网打开成品');await perform('定位锁定结尾');}
  }finally{
    await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
  }
}
