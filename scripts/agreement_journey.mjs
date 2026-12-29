import {makeBoard} from '../src/core/direction.mjs';

export async function verifyAgreement({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'agreement_view',name:'约定与作品'});
  const stage=async()=>{
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage',30000);
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
    await waitFor(`document.querySelector('#stage-topics')?.offsetWidth`,'topics');
  };
  const life=async actions=>{
    await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth &&
      !document.querySelector('dialog[open]') && !document.querySelector('#btn-orange-send').disabled`,'stage ready '+actions[0]);
    await click('#orange-speaker');
    await waitFor(`document.querySelector('#life-panel[open] select[aria-label="切换人物"]')?.value==='venti'`,'companion '+actions[0]);
    for(const selector of actions){
      await waitFor(`document.querySelector('${selector}')?.offsetWidth && !document.querySelector('${selector}').disabled`,selector);
      await click(selector);
      await waitFor(`!document.querySelector('#life-step').disabled`,selector);
    }
    await click('#life-close');
  };
  await stage();await life(['[data-life-interact="train_skill"]','#life-step','#life-book']);
  const save=await api('POST','/api/rp/save-slot',{slot:1});if(!save.ok)throw Error('save failed');
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('#orange-speaker').innerText.trim();
    const text=document.querySelector('#orange-text').innerText;
    const actual=text.match(/尚未赴约|已赴约|已取消/)?.[0] || '初次见面';
    return {subjectId,actual,state:JSON.stringify([subjectId,actual])};
  })()`);
  let saved,workPath;
  async function adopt(){
    const {state,projectId,preset}=await api('GET','/api/rp/state');
    const line=state.history.at(-1);
    if(line.witness!=='venti'||!line.content.includes('已赴约'))throw Error('wrong speaker');
    const text='预留此镜';
    const copy=await api('POST','/api/works',{op:'copy',projectId,preset,title:'已赴约的世界',text,board:makeBoard(text)});
    if(!copy.workId)throw Error(copy.code);
    workPath='/api/works?workId='+encodeURIComponent(copy.workId);
    await send('Page.navigate',{url:`${base}/director?workId=${encodeURIComponent(copy.workId)}`});
    await waitFor(`document.querySelector('#dialogue')?.value==='预留此镜'`,'copy ready');
    await click('#turn-lines summary');await click('#read-lines');
    await waitFor(`document.querySelector('#line-options button')?.innerText.includes('已赴约')`,'adoptable');
    await ev(`{const old=window.confirm;try{window.confirm=()=>true;document.querySelector('#line-options button').click()}
      finally{window.confirm=old}}`);
    await click('#save');await waitFor(`document.querySelector('#status').textContent.includes('已保存')`,'published');
    saved=await api('GET',workPath);
    if(saved.board.shots[0].text!==line.content||saved.board.shots[0].speaker!==line.speaker)throw Error('adoption mismatch');
  }
  const steps=['问起约定','确认后再问','读档取消后再问'];
  const perform=async action=>{
    const i=steps.indexOf(action);
    if(i===1)await life(['#life-step','#life-attend']);
    if(i===2){
      await adopt();
      const loaded=await api('POST','/api/rp/load-slot',{slot:1});if(!loaded.ok)throw Error(loaded.code);
      await stage();await life(['#life-cancel-plan']);
    }
    await click('#stage-topics');
    await waitFor(`document.querySelector('#stage-topic-list[open]')?.innerText.includes('聊聊我们的约定')`,action);
    await ev(`[...document.querySelectorAll('#stage-topic-list button')].find(b=>b.innerText==='聊聊我们的约定').click()`);
    const phrase=['尚未赴约','已赴约','已取消'][i];
    await waitFor(`document.querySelector('#orange-text').innerText.includes('${phrase}')`,action);
  };
  if(process.env.P1_AGREEMENT_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_AGREEMENT_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else for(const step of steps)await perform(step);
  const after=await api('GET',workPath);
  if(JSON.stringify(after.board)!==JSON.stringify(saved.board)||after.rev!==saved.rev)throw Error('restored life changed the work');
}
