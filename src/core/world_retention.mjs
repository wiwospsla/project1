// A bounded counterfactual. An order expires after the first step. No writes to the live world.
export function previewMandate(sim, input) {
  const node=sim.nodes.find(n=>n.id===input.subjectId && n.kind==='institution' && n.active!==false);
  if(!node) return {ok:false,code:'UNKNOWN_INSTITUTION'};
  const {authorized,duty,stock=8,demand=4,capacity=4}=input;
  if(typeof authorized!=='boolean'||typeof duty!=='boolean'||
    ![stock,demand,capacity].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=1000000)) return {ok:false,code:'INVALID_CONDITIONS'};
  let remaining=stock;
  const steps=[1,2,3].map(day=>{
    const order=day===1;
    const intent=order||duty;
    const permitted=order||authorized;
    const sent=intent&&permitted?Math.min(remaining,demand,capacity):0;
    const decision=!demand?'无需配送':!intent?'等待新调令':!permitted?'请求授权':!remaining?'申请补给':
      !capacity?'等待运力':order?'执行临时调令':'地方继续履约';
    const before=remaining;
    remaining-=sent;
    return {day,order,intent,permitted,decision,before,sent,remaining,shortfall:demand-sent};
  });
  const {blocked=false,late=false}=input;
  if(typeof blocked!=='boolean'||typeof late!=='boolean')return {ok:false,code:'INVALID_ROUTE'};
  const deliveries=projectDelivery(steps,{blocked,late});
  return {ok:true,subjectId:node.id,label:node.label,tick:sim.tick,steps,deliveries};
}

// Each dispatch reaches the checkpoint the following day. An obstruction holds the load there.
// A delayed report is information in transit, never extra cargo or a second dispatch.
export function projectDelivery(steps,{blocked,late}) {
  let inTransit=0,received=0;
  return steps.map(({day,sent,remaining},i)=>{
    const due=steps[i-1]?.sent || 0;
    const arrived=blocked?0:due;
    inTransit+=sent-arrived;
    received+=arrived;
    const first=steps[0].sent;
    const local=!first?'首日未发运':day<2?'首批在途':blocked?'首批在途受阻':'首批已签收';
    const central=!first?'首日未发运':day<2+Number(late)?'等待首批报告':local;
    const response=central==='首批在途受阻'?'协调改道':central==='首批已签收'?'核对分发':
      central==='首日未发运'?'核实发运条件':'查询进度';
    return {day,remaining,inTransit,arrived,received,local,central,response};
  });
}
