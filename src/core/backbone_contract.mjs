// P1 public backbone: every provider exposes resolve -> plan -> apply.
// Pure and serializable; persistence and authorization stay with domain owners.
import {createHash} from 'node:crypto';
const clone=value=>value===undefined?undefined:structuredClone(value);
const stable=value=>JSON.stringify(value,(_,v)=>{
  if(!v||typeof v!=='object'||Array.isArray(v))return v;
  return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));
});
const digest=value=>createHash('sha256').update(stable(value)).digest('hex');
const validId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,96}$/.test(id);
export function createBackboneRegistry(providers=[]){
  return {schema:'p1.backbone_registry.v1',
    providers:Object.fromEntries(providers.map(p=>[p.id,{...p}]))};
}
export function registerBackboneProvider(registry,provider){
  if(!provider||!validId(provider.id)||!/^\d+\.\d+\.\d+$/.test(provider.version||''))return {ok:false,code:'INVALID_PROVIDER'};
  const providers={...(registry?.providers||{}),[provider.id]:{...provider,readOnly:provider.readOnly!==false}};
  return {ok:true,registry:{...registry,providers}};
}
export function resolveBackbone(registry,{providerId,observer='player',scope,ref,purpose='read'}={}){
  const p=registry?.providers?.[providerId];
  if(!p)return {ok:false,code:'PROVIDER_MISSING',providerId,observer,scope,ref,purpose};
  if(p.enabled===false)return {ok:false,code:'PROVIDER_DISABLED',providerId,observer,scope,ref,purpose,version:p.version};
  if(p.observers?.length&&!p.observers.includes(observer)){
    return {ok:false,code:'NOT_VISIBLE',providerId,observer,scope,ref,purpose,version:p.version};
  }
  return {ok:true,providerId,version:p.version,observer,scope,ref,purpose,
    reads:[...(p.reads||[])],writes:[...(p.writes||[])],operations:[...(p.operations||[])]};
}
export function planBackbone(resolved,input,{ruleVersion='1.0.0',at=0,seed=''}={}){
  if(!resolved?.ok)return {ok:false,code:'UNRESOLVED'};
  const plan={schema:'p1.backbone_plan.v1',providerId:resolved.providerId,
    providerVersion:resolved.version,scope:resolved.scope,ref:clone(resolved.ref),
    ruleVersion,at,seed,input:clone(input)};
  const planId=digest(plan);
  return {ok:true,plan:{...plan,planId},planId,effects:[],costs:[],waitFor:null};
}
export function applyBackbone({plan,commandId,targetVersion,authorization,priorReceipt}={}){
  if(!plan?.planId||!validId(commandId))return {ok:false,code:'INVALID_COMMAND'};
  if(priorReceipt){
    const same=priorReceipt.planId===plan.planId&&priorReceipt.commandId===commandId;
    return same?{ok:true,replayed:true,receipt:clone(priorReceipt)}:{ok:false,code:'COMMAND_CONFLICT'};
  }
  if(targetVersion===undefined||targetVersion===null)return {ok:false,code:'TARGET_VERSION_REQUIRED'};
  if(!authorization)return {ok:false,code:'AUTHORIZATION_REQUIRED'};
  const receipt={schema:'p1.backbone_receipt.v1',commandId,planId:plan.planId,
    targetVersion,providerId:plan.providerId,committed:false};
  return {ok:true,replayed:false,receipt};
}
export function backboneSnapshot(registry,requests=[]){return requests.map(request=>resolveBackbone(registry,request));}
