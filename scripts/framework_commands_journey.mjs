import assert from 'node:assert/strict';
export async function verifyFrameworkCommands({api,ev,click,send,waitFor,base,openView,dismissSplash}) {
  const studio=()=>api('GET','/api/studio/state');
  await api('POST','/api/projects/import',{id:'command_test',name:'命令回执'});
  const open=async()=>{
    await ev('window.oldCommandDocument=true');
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`!window.oldCommandDocument && document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`,'studio',30000);
    await dismissSplash();await openView('gamelet');
    await waitFor(`document.querySelector('#ss-cap-status')?.dataset.subjectId`,'target');
  };
  await open();
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('#ss-cap-status').dataset.subjectId;
    const text=document.querySelector('#ss-card-host').innerText;
    const actual=text.includes('第1拍')?'第1拍':text.includes('进行中')?'进行中':'';
    return {subjectId,actual,state:JSON.stringify([actual,document.querySelector('#ss-app').dataset.studioRev,performance.timeOrigin])};
  })()`);
  let initial, after, request;
  async function perform(action){
    if(action==='在工作台启动对局'){
      assert.ok(await click('[data-gamelet-launch="wits_duel"]'));
      await waitFor(`document.querySelector('[data-gamelet-move="追问"]')`,'duel');
      initial=await studio();assert.equal(initial.activeGamelet.round,0);
    }else if(action==='提交第一步'){
      await ev(`(()=>{const original=window.fetch;window.attempts=[];
        window.fetch=async function(url,opts){
          if(url!=='/api/studio/action'||!opts?.body||JSON.parse(opts.body).op!=='backbone_apply_gamelet')return original(url,opts);
          window.attempts.push(opts.body);const response=await original(url,opts);
          if(window.attempts.length===1 && response.ok){await response.text();throw new TypeError('lost reply');}
          window.fetch=original;return response;
        };})()`);
      await click('[data-gamelet-move="追问"]');
      await waitFor(`document.querySelector('#ss-card-host').innerText.includes('第1拍')`,'retry');
      const attempts=await ev('window.attempts');assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);
      request=JSON.parse(attempts[0]);assert.ok(request.commandId);assert.equal(request.instanceId,initial.activeGamelet.instanceId);
      after=await studio();assert.equal(after.studioRev,initial.studioRev+1);assert.equal(after.undoCount,initial.undoCount+1);
    }else if(action==='重发原命令并刷新'){
      assert.equal((await api('POST','/api/studio/action',request)).replayed,true);
      await open();const restored=await studio();
      for(const k of ['activeGamelet','actors','studioRev','undoCount','pendingGamelets'])assert.deepEqual(restored[k],after[k],k);
      assert.equal(restored.activeGamelet.round,1);
    }else throw Error('unknown command journey action');
  }
  if(process.env.P1_COMMANDS_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_COMMANDS_JOURNEY);
    const proof=await runPlayerJourney({read,perform});assert.ok(proof.ok,JSON.stringify(proof));
  }else for(const action of ['在工作台启动对局','提交第一步','重发原命令并刷新'])await perform(action);
}
