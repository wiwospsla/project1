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
  const {isolated=false}=input;
  if(typeof isolated!=='boolean')return {ok:false,code:'INVALID_ACCESS'};
  const groups=[{id:'river',need:Math.ceil(demand/2),reachable:true},{id:'hill',need:Math.floor(demand/2),reachable:!isolated}];
  const distribution=allocateBatch(deliveries[1].arrived,groups);
  const gap=distribution.groups.find(g=>g.missing);
  const known=deliveries[1].central!=='等待首批报告';
  const decision=!demand?'无需配送':!known?'等待分区核查':!deliveries[1].arrived?'核查发运和道路':
    !gap?'各区已领足':gap.id==='hill'?'高地仍有缺口':'河岸仍有缺口';
  const access={...distribution,decision,totalOnly:deliveries[1].arrived>=demand,known};
  const {rescue=false,localCapacity=2}=input;
  if(typeof rescue!=='boolean'||!Number.isSafeInteger(localCapacity)||localCapacity<0||localCapacity>1000000){
    return {ok:false,code:'INVALID_RESPONSE'};
  }
  const response=respondToGaps(distribution,{rescue,localCapacity,reportDay:late?3:2,day:3});
  return {ok:true,subjectId:node.id,label:node.label,tick:sim.tick,steps,deliveries,access,response};
}

// A separate last-mile team redistributes only the unclaimed portion of the original shipment.
export function respondToGaps(distribution,{rescue,localCapacity,reportDay,day}) {
  const canSend=rescue && day>reportDay;
  const budget=canSend?Math.min(distribution.left,localCapacity):0;
  const extra=allocateBatch(budget,distribution.groups.map(g=>({id:g.id,need:g.missing,reachable:true})));
  const groups=distribution.groups.map((g,i)=>{
    const added=extra.groups[i].issued;
    return {...g,added,issued:g.issued+added,missing:g.missing-added};
  });
  return {groups,added:extra.issued,left:distribution.left-extra.issued,issued:distribution.issued+extra.issued,
    waiting:rescue && distribution.left>0 && !canSend,reportDay,day};
}

// Allocate whole units in explicit priority order. Inaccessible allocations stay at the depot.
export function allocateBatch(quantity,groups) {
  const ids=new Set();
  let left=quantity;
  if(!Number.isSafeInteger(quantity)||quantity<0||!Array.isArray(groups))throw Error('INVALID_BATCH');
  const allocation=groups.map(({id,need,reachable})=>{
    if(typeof id!=='string'||!id||ids.has(id)||!Number.isSafeInteger(need)||need<0||typeof reachable!=='boolean'){
      throw Error('INVALID_GROUP');
    }
    ids.add(id);
    const issued=reachable?Math.min(need,left):0;
    left-=issued;
    return {id,need,reachable,issued,missing:need-issued};
  });
  return {groups:allocation,left,issued:quantity-left};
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
