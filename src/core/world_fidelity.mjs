// Audit only the requested, viewer-authorized answer. Never send hidden reference values to the caller.
// A match describes one snapshot, not a proof of adequacy for other actions or times.
export function compareProjection({full,compact,fields}) {
  if(!Array.isArray(fields)||!fields.length)throw Error('MISSING_QUERY');
  const issues=[];
  for(const key of fields){
    const valid=v=>v!=null && (['boolean','string'].includes(typeof v)||Number.isFinite(v));
    if(!Object.hasOwn(full,key)||!valid(full[key]))issues.push({key,reason:'unknown'});
    else if(!Object.hasOwn(compact,key)||!valid(compact[key]))issues.push({key,reason:'missing'});
    else if(full[key]!==compact[key])issues.push({key,reason:'different'});
  }
  const status=issues.some(i=>i.reason==='unknown')?'unresolved':issues.length?'expand':'match';
  return {status,issues};
}

// A depot total answers a logistics question. It need not answer a distribution question.
export function distributionFidelity(access){
  const compact={fulfilled:access.totalOnly};
  const full=access.known?{fulfilled:access.groups.every(g=>g.missing===0)}:{};
  return compareProjection({full,compact,fields:['fulfilled']});
}

// Re-run the same rule query on an actual projection; matching names alone never stand in for identity.
export function normFidelity(rule,projection,resolve){
  const nodes=projection?.nodes?.filter(n=>n.id===rule.subjectId && n.kind==='institution') || [];
  const reduced=nodes.length===1 ? resolve({nodes},rule.subjectId,rule.action) : null;
  const facts=r=>r?.ok && r.status!=='unknown' ? {status:r.status,source:r.subjectId} : {};
  return compareProjection({full:facts(rule),compact:facts(reduced),fields:['status','source']});
}
