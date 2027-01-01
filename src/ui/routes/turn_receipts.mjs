import {createHash,randomUUID} from 'node:crypto';

export const runEpoch = ctx => ctx.getKv('rp_run_epoch') || 'initial';
export const rotateEpoch = ctx => ctx.setKv('rp_run_epoch',randomUUID());

export function lookupReceipt(ctx,projectId,headers) {
  const commandId=headers?.['x-p1-receipt'];
  if (!commandId || headers['x-p1-project']!==projectId || headers['x-p1-epoch']!==runEpoch(ctx)) return;
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(commandId)) return;
  const saved=ctx.getKv(JSON.stringify(['turn-receipt-v1',projectId,commandId]));
  return saved?.receipt?.epoch===runEpoch(ctx) ? saved.receipt : null;
}

function digest(body) {
  const data = JSON.stringify(body,(_,v)=>{
    if (!v || typeof v!=='object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));
  });
  return createHash('sha256').update(data).digest('hex');
}

// Persist only the id, request fingerprint and committed turn. The stage reloads the current view on retry.
export function checkTurn(ctx,projectId,body,domain='turn-receipt-v1') {
  const commandId=body.commandId ?? body.requestId;
  if (commandId===undefined) return {};
  if (typeof commandId!=='string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(commandId)) return {error:'INVALID_COMMAND_ID'};
  const epoch=runEpoch(ctx);
  if (body.epoch!==undefined && body.epoch!==epoch) return {error:'STALE_RUN'};
  const key=JSON.stringify([domain,projectId,commandId]);
  const prior=ctx.getKv(key);
  if (prior && prior.receipt.epoch!==epoch) return {error:'STALE_RUN'};
  const fingerprint=digest(body);
  if (prior) return fingerprint===prior.fingerprint ? {prior:prior.receipt} : {error:'COMMAND_CONFLICT'};
  return {key,fingerprint,commandId,epoch,projectId};
}

export function persistReceipt(ctx,command,turn,extra) {
  if (!command?.key) return;
  const {commandId,epoch,projectId,key,fingerprint}=command;
  const receipt={commandId,epoch,projectId,turn};
  const stored=extra===undefined ? {fingerprint,receipt} : {fingerprint,receipt,...extra};
  ctx.db.prepare('INSERT INTO rp_kv(key,value) VALUES(?,?)').run(key,JSON.stringify(stored));
  return receipt;
}
