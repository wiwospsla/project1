// 独立人物馆实时陪伴：新工程里新建人物入场，一起训练后开启实时相处，真实时钟里收到邀约并接受，最后关闭时钟。
export async function verifyGalleryLive({api,ev,click,send,waitFor,base}){
  const stamp=Date.now().toString(36);
  const imported=await api('POST','/api/projects/import',{id:`gallery_live_${stamp}`,name:'实时陪伴'});
  if(!imported.ok)throw Error(`import project: ${imported.code||imported.message||'refused'}`);
  const first=await api('GET','/api/gallery');
  if(!first.preset||!Array.isArray(first.actors))throw Error('gallery view missing');
  await api('POST','/api/life',{op:'configure',enabled:false,intervalMs:10000,preset:first.preset,projectId:first.projectId});
  const made=await api('POST','/api/gallery',{op:'create',name:`实时陪伴${stamp}`,preset:first.preset,projectId:first.projectId});
  const actorId=made.createdId;
  if(!actorId)throw Error(`gallery create: ${made.code||made.message||'no id'}`);
  await send('Page.navigate',{url:`${base}/oc-gallery?actorId=${actorId}`});
  await waitFor(`document.querySelector('#oc-settle') && document.querySelector('#oc-live')`,'gallery entry',30000);
  if(!await click('#oc-settle'))throw Error('missing #oc-settle');
  await waitFor(`!document.querySelector('#oc-settle') && document.querySelector('#oc-live .oc-live-status')`,'settled',30000);
  const note='#oc-note', text='一起练的时候我一直想着这句话';
  const status=`(document.querySelector('#oc-live .oc-live-status')?.textContent||'').trim()`;
  const bar=`(document.querySelector('#oc-live small')?.textContent||'').trim()`;
  const idle=`document.querySelector('.oc-layout')?.inert===false`;
  const at=value=>`${status}===${JSON.stringify(value)} && ${idle}`;
  const read=()=>ev(`(()=>{
    const live=document.querySelector('#oc-live'),input=document.querySelector('${note}');
    const subject=document.querySelector('#oc-gallery [data-oc-actor][aria-pressed="true"]');
    const actual=${status},growth=(live?.querySelector('.oc-growth')?.textContent||'').trim(),meter=${bar};
    const draft=input?input.value:null;
    return {subjectId:subject?.dataset.ocActor||'',actual,growth,meter,draft,focused:document.activeElement===input,
      state:JSON.stringify([subject?.dataset.ocActor||'',actual,growth,meter,draft])};
  })()`);
  const type=async value=>{
    const kept=await ev(`(()=>{const input=document.querySelector('${note}');if(!input)return false;
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(value)});
      input.dispatchEvent(new Event('input',{bubbles:true}));
      return document.activeElement===input;})()`);
    if(!kept)throw Error('note draft focus lost');
  };
  const practice=growth=>Number((String(growth).match(/练习\s*(\d+)/)||[])[1]??NaN);
  const perform=async action=>{
    const seen=await read();
    if(seen.subjectId!==actorId)throw Error(`${action}: gallery subject ${seen.subjectId}`);
    if(action==='一起训练'){
      if(!await click('[data-oc-interact="train_skill"]'))throw Error('missing train_skill');
      await waitFor(at('专项培养训练'),'train_skill',20000);
    }else if(action==='开启实时相处'){
      if(!await click('#oc-clock'))throw Error('missing #oc-clock');
      await waitFor(`${idle} && ${bar}.includes('实时中')`,'life clock on',20000);
      await type(text);
      await waitFor(`${status}==='邀请你一起' && !!document.querySelector('#oc-accept')`,'real invite',22000);
      const kept=await read();
      if(!kept.focused||kept.draft!==text)throw Error(`draft or focus lost ${JSON.stringify(kept)}`);
    }else if(action==='接受邀请'){
      const before=await read();
      if(before.draft)await type('');
      if(!await click('#oc-accept'))throw Error('missing #oc-accept');
      await waitFor(at('已一起完成'),'accepted invite',20000);
      const after=await read();
      if(after.subjectId!==actorId||!(practice(after.growth)>practice(before.growth)))
        throw Error(`accept failed ${JSON.stringify([before,after])}`);
    }else throw Error(`unknown gallery action ${action}`);
  };
  const steps=['一起训练','开启实时相处','接受邀请'];
  if(process.env.P1_GALLERY_LIVE_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_GALLERY_LIVE_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const action of steps)await perform(action);
  if(!await click('#oc-clock'))throw Error('missing #oc-clock to pause');
  await waitFor(`${idle} && ${bar}.includes('已暂停')`,'clock paused',20000);
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,mobile:true,deviceScaleFactor:1});
  try{
    await waitFor(`window.innerWidth===375`,'mobile layout');
    if(await ev(`['#oc-gallery','#oc-gallery article','#oc-live'].some(s=>{
      const n=document.querySelector(s);return n.scrollWidth>n.clientWidth+1})`))throw Error('mobile overflow');
  }finally{await send('Emulation.clearDeviceMetricsOverride');}
  const end=await api('GET','/api/gallery');
  const actor=(end.actors||[]).find(a=>a.id===actorId);
  if(end.projectId!==first.projectId)throw Error(`project switched ${end.projectId}`);
  if(end.clock?.enabled!==false)throw Error(`clock still enabled ${JSON.stringify(end.clock)}`);
  if(!actor||actor.archived||!(actor.practice>=4))throw Error(`actor record lost ${JSON.stringify(actor?.practice)}`);
  if(actor.invitation?.status!=='accepted')throw Error(`invitation ${actor.invitation?.status}`);
  if(!(actor.lifeLog||[]).some(l=>String(l.text).startsWith('接受邀请')))throw Error('accepted log missing');
}
