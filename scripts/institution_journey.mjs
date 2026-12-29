export async function verifyContinuity({api,ev,waitFor,click}){
  const before=(await api('GET','/api/sim/state')).sim;
  const read=()=>ev(`(()=>{
    const box=document.querySelector('#wm-coverage');
    const subjectId=box.dataset.subject;
    const actual=box.open?box.querySelector('#wm-coverage-count').innerText:box.querySelector('summary').innerText;
    return {subjectId,actual,state:JSON.stringify([subjectId,box.open,box.innerText,box.querySelector('select')?.value])};
  })()`);
  const actions=['查看机构承担者','移除当班人员','试派替补','恢复原关系'];
  const perform=async action=>{
    const index=actions.indexOf(action);
    if(index===0)await click('#wm-coverage summary');
    else if(index===1)await click('#wm-coverage [data-coverage="absent"]');
    else if(index===2)await ev(`{const sel=document.querySelector('#wm-coverage select');sel.value='act_flora';
      sel.dispatchEvent(new Event('change',{bubbles:true}))}`);
    else if(index===3)await click('#wm-coverage [data-coverage="reset"]');
    else throw Error('unknown shift change');
    await waitFor(`document.querySelector('#wm-coverage-count')?.offsetWidth`,action);
    const assignment=await ev(`document.querySelector('#wm-coverage [data-duty="巡防"]').innerText`);
    if(!assignment.includes(['琴','缺少明确承担者','芙萝拉','琴'][index]))throw Error('unexpected assignment '+assignment);
  };
  if(process.env.P1_CONTINUITY_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_CONTINUITY_JOURNEY);
    const receipt=await runPlayerJourney({read,perform});
    if(!receipt.ok)throw Error(JSON.stringify(receipt));
  }else for(const [i,action] of actions.entries()){
    await perform(action);
    if((await read()).actual!==`人员覆盖 ${i===1?0:1}/1`)throw Error(action);
  }
  const after=(await api('GET','/api/sim/state')).sim;
  if(JSON.stringify(before)!==JSON.stringify(after))throw Error('shift preview changed the world');
}
