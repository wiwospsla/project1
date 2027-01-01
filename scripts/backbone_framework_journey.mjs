import assert from 'node:assert/strict';

export async function verifyBackboneFramework({api,ev,click,send,waitFor,base,openView,dismissSplash}) {
  await api('POST','/api/projects/import',{id:'backbone_test',name:'渡口协商'});
  await ev('window.oldBackbone=true');
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`!window.oldBackbone && document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`,'studio',30000);
  await dismissSplash();await openView('gamelet');
  assert.ok(await click('[data-gamelet-launch="progress_clocks"]'));
  await waitFor(`document.querySelector('[data-clock-choice="hold_position"] button:enabled')`,'clock');
  const studio=()=>api('GET','/api/studio/state');
  const before=await studio(), board=await api('GET','/api/board');
  const actor=before.backbone.subject.value.id;
  assert.equal(before.activeGamelet.actorId,actor);
  const snapshot=s=>[s.studioRev,s.undoCount,s.activeGamelet,s.actors,s.scenes,s.pendingGamelets];
  const read=async()=>{
    const dom=await ev(`(()=>{
      const status=document.querySelector('#ss-cap-status');
      return {id:status.dataset.subjectId,detail:status.innerText,
        preview:!!status.querySelector('[data-detached-move]'),disabled:!!document.querySelector('[data-gamelet-move]:disabled')};
    })()`);
    const state=await studio();
    assert.equal(dom.id,actor);assert.equal(state.backbone.subject.value.id,actor);
    const first=state.activeGamelet.clocks[1].filled===1 && state.studioRev===before.studioRev+1 && state.undoCount===before.undoCount+1;
    const actual=first?'只提交一次':dom.preview && dom.disabled?'可预演':dom.detail.includes('可用操作')?'可解析':'';
    return {subjectId:dom.id,actual,state:JSON.stringify([dom,state.studioRev,state.activeGamelet.instanceId,state.undoCount])};
  };
  async function perform(action){
    if(action==='解析主体与能力')assert.ok(await click('#ss-capabilities'));
    else if(action==='隔离预演方案'){
      assert.ok(await click('#ss-detach-preview'));
      assert.deepEqual(snapshot(await studio()),snapshot(before));
    }else if(action==='提交一次命令并重放'){
      assert.ok(await click('#ss-restore-preview'));
      await ev(`(()=>{const original=window.fetch;window.planned=[];
        window.fetch=async function(url,opts){
          const body=url==='/api/studio/action' && opts?.body && JSON.parse(opts.body);
          if(!body?.op?.startsWith('backbone_'))return original(url,opts);
          const res=await original(url,opts);window.planned.push([body,await res.clone().json()]);
          if(body.op==='backbone_apply_gamelet')window.fetch=original;
          return res;
        };})()`);
      assert.ok(await click('[data-clock-choice="hold_position"] button'));
      await waitFor(`window.planned.length===2 && document.querySelector('#ss-app').dataset.studioRev==='${before.studioRev+1}'`,'commit');
      const [[query,proposal],[body,result]]=await ev('window.planned');
      assert.equal(query.op,'backbone_plan_gamelet');assert.equal(body.op,'backbone_apply_gamelet');
      assert.equal(proposal.planId,body.planId);assert.equal(proposal.preview.position,'controlled');
      assert.equal(result.replayed,false);assert.equal(result.receipt.commandId,body.commandId);
      const first=await studio();
      const repeat=await api('POST','/api/studio/action',body);
      assert.equal(repeat.replayed,true);assert.deepEqual(repeat.receipt,result.receipt);
      assert.deepEqual(snapshot(await studio()),snapshot(first));
      assert.deepEqual(await api('GET','/api/board'),board);
    }else throw Error(action);
  }
  if(process.env.P1_BACKBONE_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_BACKBONE_JOURNEY);
    const proof=await runPlayerJourney({read,perform});assert.ok(proof.ok,JSON.stringify(proof));
  }else for(const [action,label] of [['解析主体与能力','可解析'],['隔离预演方案','可预演'],['提交一次命令并重放','只提交一次']]){
    await perform(action);assert.equal((await read()).actual,label);
  }
}
