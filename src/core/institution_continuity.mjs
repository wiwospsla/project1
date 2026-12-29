import {resolveDuty,resolveNorm} from './world_norms.mjs';

// Maximum matching for a single shift. Reassign an earlier choice if it blocks a more constrained action.
function assign(rows){
  const staff=new Map();
  function place(row,seen){
    for(const id of row.candidates){
      if(seen.has(id))continue;
      seen.add(id);
      if(!staff.has(id)||place(staff.get(id),seen)){
        staff.set(id,row);return true;
      }
    }
    return false;
  }
  for(const row of rows)place(row,new Set());
  for(const [id,row] of staff)row.assigned=id;
  return staff.size;
}

export function institutionContinuity(sim,{subjectId,absent=[],deputy=null,cut=[]}={}){
  if(sim.partial || !Array.isArray(sim.edges)||!Array.isArray(sim.nodes))return {ok:false,code:'INCOMPLETE_WORLD'};
  const nodes=new Map(sim.nodes.map(n=>[n.id,n]));
  if(nodes.size!==sim.nodes.length)return {ok:false,code:'AMBIGUOUS_IDENTITY'};
  const org=nodes.get(subjectId);
  if(org?.kind!=='institution'||org.active===false)return {ok:false,code:'UNKNOWN_INSTITUTION'};
  const people=sim.nodes.filter(n=>n.kind==='actor' && n.active!==false).map(({id,label})=>({id,label}));
  const person=id=>people.some(p=>p.id===id);
  const incoming=sim.edges.filter(e=>e.kind==='supports' && e.active!==false && e.to===subjectId && nodes.get(e.from)?.active!==false
    && nodes.has(e.from));
  if(!Array.isArray(absent)||!absent.every(person)||!Array.isArray(cut)||!cut.every(id=>incoming.some(e=>e.id===id)) ||
      (deputy!==null && (!person(deputy)||absent.includes(deputy))))return {ok:false,code:'INVALID_SCENARIO'};
  const actions=[...new Set((org.deontic||[]).filter(r=>r.startsWith('obliged:')).map(r=>r.slice(8).trim()).filter(Boolean))];
  const members=people.filter(p=>sim.edges.some(e=>e.active!==false && e.from===subjectId && e.kind==='governs' && e.to===p.id));
  if(deputy && members.some(p=>p.id===deputy))return {ok:false,code:'ALREADY_GOVERNED'};
  const trial=deputy?{...sim,edges:[...sim.edges,{id:'trial',from:subjectId,to:deputy,kind:'governs'}]}:sim;
  const rows=actions.map(action=>{
    const rule=resolveNorm(sim,subjectId,action);
    const candidates=people.filter(p=>!absent.includes(p.id)&&resolveDuty(trial,p.id,action)?.institution===subjectId).map(p=>p.id);
    return {action,status:rule.status,candidates,assigned:null};
  });
  const covered=assign(rows);
  const support=incoming.map(e=>({id:e.id,label:nodes.get(e.from).label,available:!cut.includes(e.id)&&!absent.includes(e.from)}));
  return {ok:true,subjectId,label:org.label,people,members,rows,covered,support,absent,deputy,cut};
}
