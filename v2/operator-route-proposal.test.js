import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority} from "./durable-route-publication.js";
import {validateOperatorRouteProposal,matchesStagedOperatorRouteProposal} from "./operator-route-proposal.js";
import {V2_SQL} from "./database-statements.js";
import {authority,keyId,keyHex,credentialRef,operatorConfig,configBindings,routeId,modelId,account} from "./operator-authority-fixture-data.js";
const hash=v=>createHash("sha256").update(v).digest("hex");
const principal={authenticated:true,actorId:"fixture-operator",scopes:["provider-routes:read","provider-routes:write"]};
const secondRoute="12345678-1234-1234-1234-123456789abd";
const nextGeneration=hash("fixture-next-credential"),nextTransport=hash("fixture-next-transport"),nextKeyId="key_"+"Z".repeat(26);
const nextRef="GATEWAY_V2_PROVIDER_SECRET_"+nextGeneration.toUpperCase();
const opts={authorityId:authority,commitmentKeyId:keyId};
async function load(config,reads){
 const bindings={...configBindings(config,{chunked:true}),
 get [credentialRef](){reads.count++;throw Error("fixture secret cannot be read by proposal");},
 get [nextRef](){reads.count++;throw Error("fixture next secret cannot be read by proposal");}};
 return createWorkerV2AuthoritySource(bindings)(opts);
}
const req=(action,id=routeId,extra={})=>({action,routeId:id,modelId,expectedPublicationRevision:1,expectedBindingRevision:1,...extra});
function advance(c,{structural=false}={}){
 c.publicationRevision++;
 if(structural){
  c.bindingRevision++;
  for(const b of c.bindings){
   for(const m of b.approvedModels)m.revision++;
   for(const r of b.nativeRoutes)r.revision++;
  }
 }
 return c;
}
function addRoute(current){
 const c=advance(structuredClone(current),{structural:true});
 const draft={...structuredClone(c.routes[0]),routeId:secondRoute,bindingId:"fixture-second-binding",priority:2};
 const binding={...structuredClone(c.bindings[0]),bindingId:draft.bindingId,providerId:"fixture-conifer-alt",credentialGeneration:nextGeneration,transportGeneration:nextTransport,
 approvedModels:[{modelId,routeId:secondRoute,revision:1}]};
 binding.nativeRoutes=[{...binding.nativeRoutes[0],routeId:secondRoute,revision:1,provider:binding.providerId,upstreamApiKeyEnv:nextRef,upstreamModel:"fixture-alt-native-model"}];
 const contract=structuredClone(c.contracts[0]);contract.routeId=secondRoute;
 Object.assign(contract.profile,{attestationId:hash("fixture-alt-attestation"),expectedKeyId:nextKeyId,nativeModel:binding.nativeRoutes[0].upstreamModel});
 Object.assign(contract.profile.prepaidOnlyWitness,{credentialGeneration:nextGeneration,expectedKeyId:nextKeyId,nativeModel:binding.nativeRoutes[0].upstreamModel});
 c.routes.push(draft);c.bindings.push(binding);c.contracts.push(contract);return c;
}
function rotate(current){
 const c=advance(structuredClone(current),{structural:true}),b=c.bindings[0],p=c.contracts[0].profile;
 b.credentialGeneration=nextGeneration;b.transportGeneration=nextTransport;b.nativeRoutes[0].upstreamApiKeyEnv=nextRef;
 p.expectedKeyId=nextKeyId;p.attestationId=hash("fixture-rotation-attestation");
 p.prepaidOnlyWitness.credentialGeneration=nextGeneration;p.prepaidOnlyWitness.expectedKeyId=nextKeyId;
 return c;
}
async function durableFixture(source,{stale=false,wrongAuthority=false}={}){
 let head,writeCount=0;const calls=[];
 const cfg={authority,commitmentKeyId:keyId,privateCommitmentKey:Buffer.from(keyHex,"hex")};
 const seed=createDurableRoutePublicationAuthority({...cfg,query:async(s,p)=>{
  assert.equal(s,V2_SQL.publish);writeCount++;
  head={commitmentKeyId:p[1],commitmentKeyCheck:p[2],publicationRevision:p[5],bindingRevision:p[6],snapshotId:p[7],routeWitnesses:p[8]};
  return [{result:"published"}];
 }});
 const input=await source.loadPublishedInput();
 assert.equal((await seed.publish({expectedPublicationRevision:input.publication.revision-1,expectedBindingRevision:input.bindingRevision-1,input})).ok,true);
 assert.equal(writeCount,1);
 const durable=createDurableRoutePublicationAuthority({...cfg,...(wrongAuthority?{authority:hash("wrong-authority")}:{}) ,query:async(s,p)=>{
  calls.push(s);assert.equal(s,V2_SQL.restore);assert.deepEqual(p,[authority]);
  return [{...head,...(stale?{publicationRevision:"999"}:{})}];
 }});
 return {durable,calls,get writes(){return writeCount;}};
}
async function plan({before=operatorConfig(),after,request,stale=false,wrongAuthority=false}){
 const reads={count:0},source=await load(before,reads),candidate=await load(after,reads),fixture=await durableFixture(source,{stale,wrongAuthority});
 const result=await validateOperatorRouteProposal({principal,request,currentSource:source,approvedCandidateSource:candidate,durablePublicationAuthority:fixture.durable});
 assert.equal(reads.count,0);assert.equal(fixture.writes,1);return {result,calls:fixture.calls};
}
test("explicit enabled/priority/weight change, no registry revision or durable write",async()=>{
 const before=operatorConfig(),after=advance(structuredClone(before));after.routes[0].priority=7;after.routes[0].weight=500;
 const {result,calls}=await plan({before,after,request:req("set-policy",routeId,{enabled:true,priority:7,weight:500})});
 assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.nextBindingRevision,1);assert.equal(result.nextPublicationRevision,2);
 assert.notEqual(result.currentSnapshotId,result.nextSnapshotId);assert.deepEqual(calls,[V2_SQL.restore]);
 assert.equal(Object.isFrozen(result),true);assert(!JSON.stringify(result).includes(credentialRef));
});
test("add exact approved sibling of same logical model, then disable one without touching shared scope",async()=>{
 const before=operatorConfig(),after=addRoute(before);
 const {result,calls}=await plan({before,after,request:req("add-approved-route",secondRoute,{enabled:true,priority:2,weight:1})});
 assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.nextBindingRevision,2);assert.deepEqual(calls,[V2_SQL.restore]);
 const disabled=advance(structuredClone(after));disabled.routes[0].enabled=false;
 const r=await plan({before:after,after:disabled,request:{...req("set-policy",routeId,{enabled:false,priority:1,weight:1}),expectedPublicationRevision:2,expectedBindingRevision:2}});
 assert.equal(r.result.ok,true,JSON.stringify(r.result));assert.equal(r.result.nextBindingRevision,2);assert.deepEqual(r.calls,[V2_SQL.restore]);
});
test("credential rotation advances exact credential/transport and route revisions while preserving cap and receipt",async()=>{
 const before=operatorConfig(),after=rotate(before);
 const {result,calls}=await plan({before,after,request:req("rotate-approved-credential")});
 assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.nextBindingRevision,2);assert.deepEqual(calls,[V2_SQL.restore]);
 assert(!JSON.stringify(result).includes(nextKeyId));assert(!JSON.stringify(result).includes(nextRef));
});
test("forbidden principal, malformed typed action, fake source and foreign durable authority refuse before stored data read",async()=>{
 const reads={count:0},source=await load(operatorConfig(),reads),candidate=await load(advance(operatorConfig()),reads),fixture=await durableFixture(source);
 let inspected=0;const hidden={principal:{authenticated:false,actorId:"fixture",scopes:[]},get currentSource(){inspected++;throw Error("must not inspect");}};
 assert.equal((await validateOperatorRouteProposal(hidden)).code,"forbidden");assert.equal(inspected,0);
 const args={principal,currentSource:source,approvedCandidateSource:candidate,durablePublicationAuthority:fixture.durable};
 assert.equal((await validateOperatorRouteProposal({...args,request:{...req("set-policy",routeId,{priority:1,weight:1,enabled:true}),rawCredential:"fixture"}})).code,"invalid_route_mutation");
 assert.equal((await validateOperatorRouteProposal({...args,request:req("rotate-approved-credential"),currentSource:{...source}})).code,"unverified_operator_source");
 const mismatched=await durableFixture(source,{wrongAuthority:true});
 assert.equal((await validateOperatorRouteProposal({...args,request:req("rotate-approved-credential"),durablePublicationAuthority:mismatched.durable})).code,"unverified_operator_source");
 assert.equal(fixture.calls.length,0);assert.equal(mismatched.calls.length,0);assert.equal(reads.count,0);
});
test("out-of-band cap, unrelated route revision/policy, stale durable head and immutable cohort changes fail safely",async()=>{
 const current=operatorConfig();
 const policyReq=req("set-policy",routeId,{enabled:true,priority:2,weight:1});
 const changes=[
  c=>c.contracts[0].profile.maxProviderNano="31",
  c=>c.enrollments[0].credentialHash=hash("other-enrollment"),
  c=>c.requestBounds.profile.models[0].maxMessages=3,
  c=>c.aliases[0].aliases=["different-alias"],
 ];
 for(const change of changes){
  const after=advance(structuredClone(current));after.routes[0].priority=2;change(after);
  const r=await plan({before:current,after,request:policyReq});assert.equal(r.result.ok,false);assert.equal(r.calls.length,0);
 }
 const rotation=rotate(current);rotation.contracts[0].profile.maxProviderNano="31";
 const r=await plan({before:current,after:rotation,request:req("rotate-approved-credential")});assert.equal(r.result.ok,false);assert.equal(r.calls.length,0);
 const add=addRoute(current);add.routes[0].priority=99;
 const a=await plan({before:current,after:add,request:req("add-approved-route",secondRoute,{enabled:true,priority:2,weight:1})});assert.equal(a.result.ok,false);assert.equal(a.calls.length,0);
 const stale=advance(structuredClone(current));stale.routes[0].priority=2;
 const s=await plan({before:current,after:stale,request:policyReq,stale:true});
 assert.equal(s.result.code,"current_publication_unconfirmed");assert.deepEqual(s.calls,[V2_SQL.restore]);
 const invalid=addRoute(current);invalid.bindings[1].providerAccount=hash("different-account");invalid.contracts[1].profile.prepaidOnlyWitness.providerAccount=invalid.bindings[1].providerAccount;
 await assert.rejects(load(invalid,{count:0}),/invalid_operator_authority_config/);
});

test("opaque proposal matches the exact reviewed source objects, never a structurally copied result or another approved profile",async()=>{
 const reads={count:0},before=await load(operatorConfig(),reads),next=addRoute(operatorConfig());
 const first=await load(next,reads),altered=structuredClone(next);altered.contracts[1].profile.maxProviderNano="31";
 const second=await load(altered,reads),fixture=await durableFixture(before);
 const r=await validateOperatorRouteProposal({principal,request:req("add-approved-route",secondRoute,{enabled:true,priority:2,weight:1}),currentSource:before,approvedCandidateSource:first,durablePublicationAuthority:fixture.durable});
 assert.equal(r.ok,true);assert.equal(r.actorId,principal.actorId);
 assert.equal(matchesStagedOperatorRouteProposal(r,before,first),true);
 assert.equal(matchesStagedOperatorRouteProposal({...r},before,first),false);
 assert.equal(matchesStagedOperatorRouteProposal(r,before,second),false);
 // An independently approved cap profile with the same route-generation
 // labels may share a public snapshot ID, but never this exact proposal.
 const otherFixture=await durableFixture(before);
 const other=await validateOperatorRouteProposal({principal,request:req("add-approved-route",secondRoute,{enabled:true,priority:2,weight:1}),currentSource:before,approvedCandidateSource:second,durablePublicationAuthority:otherFixture.durable});
 assert.equal(other.ok,true);assert.equal(other.nextSnapshotId,r.nextSnapshotId);
 assert.equal(matchesStagedOperatorRouteProposal(other,before,first),false);assert.equal(reads.count,0);
});
test("1,000 malformed or unauthorized typed requests fail before private source inspection",async()=>{
 let accessed=0;
 for(let i=0;i<1000;i++){
  const r=req("set-policy",routeId,{enabled:true,priority:1,weight:1});
  const kind=i%5;
  if(kind===0)r.priority=1001+i;
  if(kind===1)r.routeId="invalid-"+i;
  if(kind===2)r.weight=0;
  if(kind===3)r.rawCredential="synthetic-"+i;
  if(kind===4)r.action="unknown-"+i;
  const result=await validateOperatorRouteProposal({principal,request:r,get currentSource(){accessed++;throw Error("private source read");}});
  assert.equal(result.code,"invalid_route_mutation");
 }
 assert.equal(accessed,0);
});
