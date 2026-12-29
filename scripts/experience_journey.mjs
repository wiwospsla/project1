export async function verifyMenu(ctx){
  const {api,send,waitFor,base,openView,dismissSplash}=ctx;
  await api('POST','/api/projects/import',{id:'experience_menu',name:'近况选择'});
  const {studioRev:expectedRev,preset,projectId}=await api('GET','/api/subjects');
  await api('POST','/api/subjects/media',{kind:'scene',id:'floral_whisper',expectedRev,preset,projectId,
    sendWarning:{to:'windblume_plaza',delay:1}});
  await api('POST','/api/life',{op:'step'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
  await waitFor(`document.querySelector('#stage-topics')?.offsetWidth`,'topic entry');
  await verifyExperience(ctx,true);
}

export async function verifyExperience({api,ev,click,send,waitFor,base},menu=false){
  await ev(`localStorage.setItem('p1_rp_offline_v1','1')`);
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('#orange-speaker').innerText.trim();
    const choice=document.querySelector('#orange-choices button span:last-child')?.innerText;
    const text=document.querySelector('#orange-text').innerText;
    const actual=text.match(/花语花店/)?.[0]||choice||text;
    return {subjectId,actual,state:JSON.stringify([subjectId,choice,actual])};
  })()`);
  const perform=async action=>{
    if(action==='选择预警话题'){
      await click('#stage-topics');
      await waitFor(`document.querySelector('#stage-topic-list[open]')?.innerText.includes('聊聊收到的预警')`,action);
      if(await ev(`document.querySelector('#stage-topic-list').innerText.includes('花语花店')`))throw Error('source leaked in menu');
      await ev(`[...document.querySelectorAll('#stage-topic-list button')].find(b=>b.innerText==='聊聊收到的预警').click()`);
      await waitFor(`document.querySelector('#orange-choices')?.innerText.includes('追问预警来源')`,action);
      if(await ev(`document.querySelector('#orange-text').innerText.includes('花语花店')`))throw Error('source leaked in intro');
    }else if(action==='询问近况'){
      await ev(`document.querySelector('#orange-input').value='最近怎么样？'`);
      await click('#btn-orange-send');
      await waitFor(`document.querySelector('#orange-choices')?.innerText.includes('追问预警来源')`,action);
    }else if(action==='追问来源'){
      await click('#orange-choices button');
      await waitFor(`document.querySelector('#orange-text')?.innerText.includes('花语花店')`,action);
    }else throw Error(action);
  };
  const driver=menu?process.env.P1_MENU_JOURNEY:process.env.P1_EXPERIENCE_JOURNEY;
  if(driver){
    const {runPlayerJourney}=await import(driver);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else{await perform(menu?'选择预警话题':'询问近况');await perform('追问来源');}
  await verifyAdaptation({api,ev,click,send,waitFor,base},'花语花店','温迪');
}

export async function verifyAdaptation({api,ev,click,send,waitFor,base},fragment,speaker,witness='venti',excluded=[]){
  const history=(await api('GET','/api/rp/state')).state.history;
  const line=history.at(-1);
  if(line.witness!==witness||line.speaker!==speaker||!line.content.includes(fragment))throw Error('wrong witness or speaker');
  const original=await api('GET','/api/board');
  const {projectId,preset}=await api('GET','/api/works?catalog=1');
  const {makeBoard}=await import('../src/core/direction.mjs');
  const text='准备接收对话\n保留原有结尾';
  const board=structuredClone(makeBoard(text));
  board.shots[1].locked=true;
  const copy=await api('POST','/api/works',{op:'copy',projectId,preset,title:'经历改编',text,board});
  if(!copy.workId)throw Error('cannot create isolated work '+copy.code);
  await send('Page.navigate',{url:`${base}/director?workId=${encodeURIComponent(copy.workId)}`});
  await waitFor(`document.querySelector('#status')?.textContent.includes('版本')`,'director',30000);
  await waitFor(`document.querySelectorAll('#cards button').length>=2`,'two shots');
  await click('#turn-lines summary');await click('#read-lines');
  await waitFor(`document.querySelector('#line-options button')?.innerText.includes(${JSON.stringify(fragment)})`,'line available');
  await ev(`{const original=window.confirm;try{window.confirm=()=>true;document.querySelector('#line-options button').click()}
    finally{window.confirm=original}}`);
  if(await ev(`document.querySelector('#dialogue').value`)!==line.content)throw Error('line copy failed');
  await ev(`{const d=document.querySelector('#dialogue');d.value='改编版';d.dispatchEvent(new Event('input',{bubbles:true}))}`);
  await click('#save');
  await waitFor(`document.querySelector('#status').textContent.includes('已保存')`,'saved adaptation');
  const saved=await api('GET','/api/works?workId='+encodeURIComponent(copy.workId));
  const [first,last]=saved.board.shots;
  if(first.text!=='改编版'||first.speaker!==line.speaker)throw Error('adaptation missing');
  if(!last.locked||last.text!==board.shots[1].text||last.id!==board.shots[1].id)throw Error('locked ending changed');
  if(witness==='amber'||excluded.length){
    const {verifyPublicFilm}=await import('./public_film_journey.mjs');
    await verifyPublicFilm({ev,send,waitFor},['编辑器私有标记','未采用舞台记录','准备接收对话',line.content,'河水正在上涨',copy.workId,
      ...excluded,...history.map(h=>h.statementId).filter(Boolean)]);
  }
  if(JSON.stringify(await api('GET','/api/board'))!==JSON.stringify(original))throw Error('changed original board');
  if(JSON.stringify((await api('GET','/api/rp/state')).state.history)!==JSON.stringify(history))throw Error('changed original');
}
