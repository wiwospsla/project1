export async function verifyWorldCommit({api,ev,click,waitFor}){
  await click('#ss-wm-queue-clear');
  const proposal='行会支持芙萝拉';
  await ev(`document.querySelector('#ss-wm-text').value=${JSON.stringify(proposal)}`);
  const read=async()=>{
    const subjectId=(await api('GET','/api/projects')).activeId;
    const ui=await ev(`(()=>{
      const actual=document.querySelector('#wm-review-status')?.innerText || '待预演';
      const state=JSON.stringify([document.querySelector('#ss-wm-text').value,actual,document.querySelector('#ss-wm-result').innerText]);
      return {state,actual};
    })()`);
    return {subjectId,...ui};
  };
  const steps=['预览当前干预','同拍改动后尝试合入','重新预览','确认合入'];
  const perform=async action=>{
    const i=steps.indexOf(action);
    if(i<0)throw Error('unknown action');
    let intervened;
    if(i===1)intervened=(await api('POST','/api/sim/inject',{text:'港口封航'})).sim;
    const previous=(await read()).actual;
    await click(i%2?'#ss-wm-commit':'#ss-wm-preview');
    await waitFor(`document.querySelector('#wm-review-status')?.innerText &&
      document.querySelector('#wm-review-status').innerText!==${JSON.stringify(previous)}`,action);
    const snapshot=(await api('GET','/api/sim/state')).sim;
    if(i===1 && (JSON.stringify(intervened)!==JSON.stringify(snapshot) ||
        await ev(`document.querySelector('#ss-wm-text').value`)!==proposal))throw Error('stale write or lost draft');
    if(i===3 && !snapshot.nodes.some(n=>n.summary===proposal))throw Error('commit missing');
  };
  if(process.env.P1_COMMIT_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_COMMIT_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else for(const action of steps)await perform(action);
}
