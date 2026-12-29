// 现实玩家路径：新工程里陪温迪安静坐一会儿，下一刻他主动邀请，玩家婉拒后各自继续生活。
export async function verifyInvitations({api,ev,send,click,waitFor,base,openView,dismissSplash}){
  await api('POST','/api/projects/import',{id:'invitations',name:'主动邀请'});
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
  await dismissSplash();
  await waitFor(`document.querySelector('.ss-tree-item')`,'shell');
  await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
  await click('#orange-speaker');
  await waitFor(`document.querySelector('#life-panel[open] .life-profile strong')`,'life panel');
  const chosen=await ev(`(()=>{
    const s=document.querySelector('#life-panel select[aria-label="切换人物"]');
    const o=[...s.options].find(o=>o.textContent.trim()==='温迪');
    if(!o)return '';
    s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));
    return o.value;
  })()`);
  if(!chosen)throw Error('venti missing');
  await waitFor(`document.querySelector('#life-panel .life-profile h3')?.innerText==='温迪'`,'venti selected');
  const quiet='#life-panel [data-life-interact="tend_quiet"]';
  await click(quiet);
  await waitFor(`!document.querySelector('${quiet}').disabled
    && document.querySelector('.life-entry')?.innerText.includes('安静陪坐')`,'quiet company saved');
  const read=()=>ev(`(()=>{
    const p=document.querySelector('#life-panel[open]');
    const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
    const progress=p.querySelector('.life-progress')?.innerText || '';
    const clock=p.querySelector('.life-clock').innerText;
    const logs=[...p.querySelectorAll('.life-entry')].map(e=>e.innerText);
    const actual=p.querySelector('#life-invite-status')?.innerText.trim() || '';
    return {subjectId,actual,state:JSON.stringify([subjectId,progress,clock,actual,logs])};
  })()`);
  const perform=async action=>{
    const status=`document.querySelector('#life-invite-status')?.innerText.trim()`;
    if(action==='等对方主动邀请'){
      await click('#life-step');await waitFor(`!document.querySelector('#life-step').disabled`,action);
      await waitFor(`${status}==='邀请你一起'`,action);
    }else if(action==='婉拒邀请'){
      await waitFor(`!!document.querySelector('#life-invite-no')`,action);
      await click('#life-invite-no');
      await waitFor(`${status}==='已婉拒'`,action);
    }else if(action==='继续各自生活'){
      await click('#life-step');await waitFor(`!document.querySelector('#life-step').disabled`,action);
      await waitFor(`${status}==='已婉拒'`,action);
    }else throw Error(`unknown invitation action ${action}`);
    await waitFor(`!document.querySelector('#life-step').disabled`,`${action} settled`);
    const seen=await read();
    if(seen.subjectId!==chosen)throw Error(`${action}: switched actor ${seen.subjectId}`);
  };
  if(process.env.P1_INVITATIONS_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_INVITATIONS_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else{
    await perform('等对方主动邀请');
    await perform('婉拒邀请');
    await perform('继续各自生活');
  }
  const final=await read();
  if(final.actual!=='已婉拒')throw Error(`final invitation state ${final.actual}`);
}
