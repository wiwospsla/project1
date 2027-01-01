import {resolveBackbone,planBackbone,applyBackbone} from './backbone_contract.mjs';
import {BACKBONE_MODULE_SPECS,isCompatibleVersion} from './module_runtime.mjs';

export function createStudioBackboneRegistry(providerStates=null){
  const providers={};
  for(const spec of BACKBONE_MODULE_SPECS){
    const runtime=providerStates && typeof providerStates==='object' ? providerStates[spec.id] : null;
    const version=runtime?.version || spec.version;
    const compatible=isCompatibleVersion(version,spec.version);
    const enabled=runtime ? runtime.enabled!==false && compatible : true;
    providers[spec.providerId]={
      id:runtime?.providerId || spec.providerId,
      moduleId:spec.id,
      moduleCode:spec.moduleCode,
      version,
      expectedVersion:spec.version,
      enabled,
      compatible,
      readOnly:spec.readOnly,
      contractLevel:spec.contractLevel,
      reads:[...spec.reads],
      writes:[...spec.writes],
      operations:[...spec.operations],
      observers:[...spec.observers],
    };
  }
  providers['studio.subject']={
    id:'studio.subject',moduleId:'subject',moduleCode:'00',version:'1.0.0',expectedVersion:'1.0.0',
    enabled:true,compatible:true,readOnly:true,contractLevel:'readonly',
    reads:['actors','scenes'],writes:[],operations:['resolve'],observers:['player','author'],
  };
  return {schema:'p1.backbone_registry.v1',providers};
}
export function resolveStudioSubject(state,{actorId,observer='player',purpose='read',providerStates=null}={}){
  const actor=state?.actors?.[actorId];
  const gate=resolveBackbone(createStudioBackboneRegistry(providerStates),{
    providerId:'studio.subject',observer,scope:state?.projectId||'studio',
    ref:{kind:'actor',id:actorId},purpose});
  if(!gate.ok)return gate;
  if(!actor || !Object.hasOwn(state.actors,actorId) || actor.id!==actorId)return {...gate,ok:false,code:'SUBJECT_MISSING'};
  return {...gate,value:{id:actor.id,name:actor.name,archetype:actor.archetype},version:state?.studioRev??0};
}
export function planStudioGamelet(state,input,{observer='player',at=0,seed='',scope=state?.projectId||'studio',providerStates=null}={}){
  const gate=resolveBackbone(createStudioBackboneRegistry(providerStates),{
    providerId:'studio.gamelet',observer,scope,
    ref:{kind:'gamelet',id:state?.activeGamelet?.instanceId||'new'},purpose:'plan'});
  if(!gate.ok)return gate;
  return planBackbone(gate,input,{at,seed,ruleVersion:'1.0.0'});
}
export function applyStudioBackbone({state,plan,commandId,authorization,priorReceipt}={}){
  const receipt=applyBackbone({plan,commandId,targetVersion:state?.studioRev,authorization,priorReceipt});
  if(!receipt.ok||receipt.replayed)return receipt;
  return {...receipt,scope:state?.projectId||'studio',owner:'studio',committed:false};
}
export function projectStudioBackbone(state,{observer='player',actorId=state?.activeActorId,providerStates=null}={}){
  const registry=createStudioBackboneRegistry(providerStates);
  const subject=resolveStudioSubject(state,{actorId,observer,providerStates});
  const input={kind:'preview',input:{activeGamelet:state?.activeGamelet?.instanceId||null}};
  const gamelet=planStudioGamelet(state,input,{observer,at:state?.tick||0,seed:'backbone-preview',providerStates});
  return {schema:'p1.studio_backbone_projection.v1',registrySchema:registry.schema,
    subject,gamelet,readOnly:true,studioRev:state?.studioRev??0,
    providerCount:Object.keys(registry.providers).length};
}
