import assert from 'node:assert/strict';

export async function verifyFrameworkComposition({api,ev,click,send,waitFor,base,openView}) {
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`document.querySelector('[data-ss-cat="gamelet"]')`,'studio ready',30000);
  await openView('gamelet');
  const studio=()=>api('GET','/api/studio/state');
  const before=await studio();
  assert.ok(await click('[data-gamelet-launch="progress_clocks"]'));
  await waitFor(`document.querySelector('[data-clock-choice]') && document.querySelector('#ss-cap-status')?.dataset.subjectId`, 'clock');
  const original=await studio();
  assert.ok(original.studioRev>before.studioRev);
  assert.equal(original.activeGamelet.type,'progress_clocks');
  const board=await api('GET','/api/board');
  const read=()=>ev(`(()=>{
    const status=document.querySelector('#ss-cap-status');
    const subjectId=status.dataset.subjectId;
    const text=status.innerText;
    const actual=text.match(/可用操作|独立运行|已联动/)?.[0]||'';
    const buttons=[...document.querySelectorAll('[data-gamelet-move],[data-gamelet-launch],[data-resume-encounter]')];
    return {subjectId,actual,state:JSON.stringify([text,buttons.map(b=>b.disabled)])};
  })()`);
  const steps=new Map([['查看当前主体的能力',['#ss-capabilities','可用操作']],['预览断开联动',['#ss-detach-preview','独立运行']],
    ['恢复联动',['#ss-restore-preview','已联动']]]);
  async function perform(action){
    const [selector,expected]=steps.get(action);
    assert.ok(await click(selector));
    const value=await read();
    assert.equal(value.actual,expected);
    assert.equal(value.subjectId,original.activeGamelet.actorId);
    const detached=expected==='独立运行';
    const [,disabled]=JSON.parse(value.state);
    assert.ok(disabled.length>0 && disabled.every(v=>v===detached));
    if(detached)assert.ok(await ev(`!!document.querySelector('[data-detached-move]')`));
    const current=await studio();
    for(const field of ['studioRev','activeGamelet','pendingGamelets','actors','scenes','tick','pluginRegistry']){
      assert.deepEqual(current[field],original[field],field);
    }
    assert.deepEqual(await api('GET','/api/board'),board);
  }
  if(process.env.P1_FRAMEWORK_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_FRAMEWORK_JOURNEY);
    const result=await runPlayerJourney({read,perform});
    assert.ok(result.ok,JSON.stringify(result));
  }else for(const action of steps.keys())await perform(action);
}
