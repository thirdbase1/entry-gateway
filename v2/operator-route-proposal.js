// Dormant typed operator *validation*, not a public endpoint or publisher.
// The two sources are independently validated, server-owned private configs.
// No credential resolution, provider I/O, enrollment, budget or dispatch.
import {isReviewedWorkerAuthoritySource} from "./worker-authority-source.js";
import {matchesDurableRoutePublicationAuthority} from "./durable-route-publication.js";
import {createTrustedRoutePublicationAuthority} from "./trusted-route-table.js";
const fail=code=>Object.freeze({ok:false,code});
const PROPOSALS=new WeakMap();
// Snapshot IDs alone do not bind every private attestation/cap. Preserve
// the exact two trusted source objects for a future same-process consumer.
// This is not durable publication or dispatch authority.
export function matchesStagedOperatorRouteProposal(proposal,currentSource,approvedCandidateSource){
 const pair=PROPOSALS.get(proposal);
 return !!pair&&pair.current===currentSource&&pair.candidate===approvedCandidateSource;
}
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const label=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(v)&&!/:free$/i.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const own=(v,k)=>Object.getOwnPropertyDescriptor(v??{},k)?.value;
function exact(v,fields){
 if(!v||Object.getPrototypeOf(v)!==Object.prototype||Reflect.ownKeys(v).length!==fields.length||
 fields.some(k=>!Object.hasOwn(Object.getOwnPropertyDescriptor(v,k)??{},"value")))return null;
 return Object.freeze(Object.fromEntries(fields.map(k=>[k,own(v,k)])));
}
function authorize(v){
 const p=exact(v,["authenticated","actorId","scopes"]);if(!p||p.authenticated!==true||!label(p.actorId)||
 !Array.isArray(p.scopes)||Object.getPrototypeOf(p.scopes)!==Array.prototype||p.scopes.length>16||
 Reflect.ownKeys(p.scopes).length!==p.scopes.length+1)return null;
 const scopes=[];
 for(let i=0;i<p.scopes.length;i++){const d=Object.getOwnPropertyDescriptor(p.scopes,String(i));if(!d||!Object.hasOwn(d,"value")||typeof d.value!=="string")return null;scopes.push(d.value);}
 return scopes.includes("provider-routes:read")&&scopes.includes("provider-routes:write")?Object.freeze({...p,scopes:Object.freeze(scopes)}):null;
}
const baseFields=["action","routeId","modelId","expectedPublicationRevision","expectedBindingRevision"];
function parseRequest(raw){
 const action=own(raw,"action");
 const fields=action==="set-policy"||action==="add-approved-route"?[...baseFields,"enabled","priority","weight"]:
 action==="rotate-approved-credential"?baseFields:null;
 const r=fields&&exact(raw,fields);
 if(!r||!uuid(r.routeId)||!label(r.modelId)||!integer(r.expectedPublicationRevision,1,Number.MAX_SAFE_INTEGER-1)||
 !integer(r.expectedBindingRevision,1,Number.MAX_SAFE_INTEGER))return null;
 if(action!=="rotate-approved-credential"&&(typeof r.enabled!=="boolean"||!integer(r.priority,0,1000)||!integer(r.weight,1,1000)))return null;
 return r;
}
const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const same=(a,b)=>stable(a)===stable(b);
const omit=(v,keys)=>Object.fromEntries(Object.entries(v).filter(([k])=>!keys.includes(k)));
function routeMap(input){
 const contracts=new Map(input.operatorPolicy.contracts.map(c=>[c.routeId,c]));
 const out=new Map();
 for(const draft of input.publication.routes){
  const b=input.bindings.get(draft.bindingId);
  const approved=b.approvedModels.find(m=>m.routeId===draft.routeId&&m.modelId===draft.modelId);
  const native=b.nativeRoutes.get(draft.routeId);
  out.set(draft.routeId,{draft,revision:approved.revision,binding:omit(b,["approvedModels","nativeRoutes"]),native:omit(native,["revision"]),contract:contracts.get(draft.routeId)??null});
 }
 return out;
}
const sameExceptRevision=(a,b)=>same(omit(a,["revision"]),omit(b,["revision"]));
const samePolicy=(d,r)=>d.enabled===r.enabled&&d.priority===r.priority&&d.weight===r.weight;
const basePolicy=["enabled","priority","weight"];
const coniferContract=c=>c?.contractId==="conifer-named-prepaid-v1"&&c.profile?.chargePolicy==="provider-pass-through";
function validRotation(before,after){
 if(!before.contract||!after.contract||!coniferContract(before.contract)||!coniferContract(after.contract)||
 !same(before.draft,after.draft)||!same(omit(before.binding,["credentialGeneration","transportGeneration"]),omit(after.binding,["credentialGeneration","transportGeneration"]))||
 before.binding.credentialGeneration===after.binding.credentialGeneration||before.binding.transportGeneration===after.binding.transportGeneration||
 !same(omit(before.native,["upstreamApiKeyEnv"]),omit(after.native,["upstreamApiKeyEnv"]))||
 before.native.upstreamApiKeyEnv===after.native.upstreamApiKeyEnv)return false;
 const a=before.contract.profile,b=after.contract.profile;
 // A newly independently attested credential can change only its exact ID
 // and generation. The transport generation must also advance because
 // the opaque credential reference is part of the exact transport identity;
 // endpoint, model, tariff, receipt policy and cap remain unchanged.
 if(a.expectedKeyId===b.expectedKeyId||a.attestationId===b.attestationId||
 !same(omit(a,["expectedKeyId","attestationId","prepaidOnlyWitness"]),omit(b,["expectedKeyId","attestationId","prepaidOnlyWitness"]))||
 !same(omit(a.prepaidOnlyWitness,["expectedKeyId","credentialGeneration"]),omit(b.prepaidOnlyWitness,["expectedKeyId","credentialGeneration"])))return false;
 return true;
}
function validateDelta(before,next,r){
 if(!same(before.operatorPolicy.enrollments,next.operatorPolicy.enrollments)||
 !same(before.operatorPolicy.requestBounds,next.operatorPolicy.requestBounds)||
 !same([...before.aliasesByModel].sort(),[...next.aliasesByModel].sort()))return false;
 const a=routeMap(before),b=routeMap(next),targetA=a.get(r.routeId),targetB=b.get(r.routeId);
 if(!targetB||targetB.draft.modelId!==r.modelId)return false;
 const structural=r.action!=="set-policy";
 if(next.bindingRevision!==before.bindingRevision+(structural?1:0))return false;
 if(r.action==="add-approved-route"){
  if(targetA||b.size!==a.size+1||!Array.from(a.values()).some(v=>v.draft.modelId===r.modelId)||
  targetB.revision!==1||!samePolicy(targetB.draft,r)||!coniferContract(targetB.contract))return false;
 }else if(!targetA||targetA.draft.modelId!==r.modelId||a.size!==b.size)return false;
 for(const [id,old] of a){
  const changed=b.get(id);if(!changed)return false;
  // The compiler commits the whole private operator policy into every route
  // witness. A contract addition/rotation must bump ALL retained route
  // revisions, not silently reissue an old witness with changed policy.
  if(changed.revision!==old.revision+(structural?1:0))return false;
  if(id!==r.routeId){if(!sameExceptRevision(old,changed))return false;continue;}
  if(r.action==="set-policy"){
   if(!samePolicy(changed.draft,r)||samePolicy(old.draft,r)||
    !same(omit(old.draft,basePolicy),omit(changed.draft,basePolicy))||
    !same(omit(old,["draft","revision"]),omit(changed,["draft","revision"])))return false;
  }else if(r.action==="rotate-approved-credential"&&!validRotation(old,changed))return false;
 }
 return true;
}
/** Explicit trusted private operator flow. Only validates one typed mutation
 * against the positively restored current durable head. No durable writes.
 * Returned data is redacted; a later independently authorized publish must
 * revalidate the exact private candidate through the existing durable CAS. */
export async function validateOperatorRouteProposal(input={}){
 const principal=authorize(own(input,"principal"));
 if(!principal)return fail("forbidden");
 const request=parseRequest(own(input,"request"));
 if(!request)return fail("invalid_route_mutation");
 const current=own(input,"currentSource"),candidate=own(input,"approvedCandidateSource"),durable=own(input,"durablePublicationAuthority");
 if(!isReviewedWorkerAuthoritySource(current)||!isReviewedWorkerAuthoritySource(candidate)||
 !matchesDurableRoutePublicationAuthority(durable,current.authorityId,current.commitmentKeyId))return fail("unverified_operator_source");
 try{
  if(current.authorityId!==candidate.authorityId||current.commitmentKeyId!==candidate.commitmentKeyId||
   !same(current.cohort,candidate.cohort))return fail("operator_cohort_changed");
  const before=await current.loadPublishedInput(),next=await candidate.loadPublishedInput();
  // Bind the proposal to the operator's exact reviewed expected version.
  if(before.publication.revision!==request.expectedPublicationRevision||before.bindingRevision!==request.expectedBindingRevision||
   next.publication.revision!==before.publication.revision+1)return fail("stale_route_mutation");
  if(!validateDelta(before,next,request))return fail("unapproved_route_mutation");
  const issuer=createTrustedRoutePublicationAuthority();
  const old=issuer.publish({...before,principal});if(!old.ok)return fail("invalid_current_publication");
  const proposed=issuer.publish({...next,principal});if(!proposed.ok)return fail("invalid_candidate_publication");
  // The existing durable authority verifies current HMAC/immutable route
  // commitments. A missing, conflicting or ambiguous head grants nothing.
  const restored=await durable.restore({...before,principal});
  if(!restored.ok||restored.snapshotId!==old.snapshotId||restored.publicationRevision!==old.publicationRevision||
   restored.bindingRevision!==old.bindingRevision)return fail("current_publication_unconfirmed");
  const result=Object.freeze({ok:true,actorId:principal.actorId,action:request.action,routeId:request.routeId,modelId:request.modelId,
   expectedPublicationRevision:before.publication.revision,expectedBindingRevision:before.bindingRevision,
   nextPublicationRevision:next.publication.revision,nextBindingRevision:next.bindingRevision,
   currentSnapshotId:old.snapshotId,nextSnapshotId:proposed.snapshotId});
  PROPOSALS.set(result,{current,candidate});return result;
 }catch{return fail("route_mutation_unconfirmed");}
}
