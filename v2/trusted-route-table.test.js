import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { compileTrustedRouteTable,createTrustedRoutePublicationAuthority,matchesCompiledPublicationWitness } from "./trusted-route-table.js";
import { createOrchestrationHarness } from "./orchestration-harness.js";
import { proposeProviderRouteDraft } from "./admin-provider-config.js";
import { createProviderHealthPolicy, createRouteHealth, decideProviderAttempt, claimProviderHealthAttempt, settleProviderHealthAttempt } from "./provider-health.js";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const uuid=i=>"12345678-1234-1234-1234-"+String(i).padStart(12,"0");
const model="logical",protocol="openai-chat",principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const caps={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rate={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const body={model:"alias",messages:[{role:"user",content:"fixture"}],max_tokens:10,stream:true};
function fixture() {
 const bindings=new Map(), routes=[];
 for(const i of [1,2,3]){
  const bindingId="binding-"+i,providerId="provider-"+i,routeId=uuid(i);
  const raw={routeId,revision:1,provider:providerId,protocol,upstreamBaseURL:"https://fixture-"+i+".invalid/v1",upstreamModel:"native-"+i,upstreamApiKeyEnv:"FIXTURE_ENV_"+i,context_window:100,v2Capabilities:structuredClone(caps),cost:{input:1,output:2,cache_read:0,cache_write:0}};
  bindings.set(bindingId,{providerId,protocol,approvedModels:[{modelId:model,routeId,revision:1}],contextWindow:100,v2Capabilities:structuredClone(caps),configuredRateMicroUsdPerMillion:{...rate},ready:true,
    providerAccount:hash(i===3?"account-2":"account-"+i),credentialGeneration:hash("generation-"+i),transportGeneration:hash("transport-"+i),nativeRoutes:new Map([[routeId,raw]])});
  routes.push({routeId,modelId:model,bindingId,protocol,enabled:true,priority:i,weight:1,v2Capabilities:structuredClone(caps),configuredRateMicroUsdPerMillion:{...rate}});
 }
 const bindingRevision=7;
 const proposal=proposeProviderRouteDraft({principal,bindings,snapshot:{revision:4,routes:[]},bindingRevision,request:{expectedRevision:4,expectedBindingRevision:7,routes}});
 assert.equal(proposal.ok,true);assert.equal(proposal.changed,true);
 return {principal,publication:{...proposal.snapshot,bindingRevision},bindings,bindingRevision,aliasesByModel:new Map([[model,["alias"]]])};
}
const compileFixture=(f,authority=createTrustedRoutePublicationAuthority())=>{const issued=authority.publish(f);return issued.ok?compileTrustedRouteTable({principal:f.principal,publicationWitness:issued.publicationWitness}):issued;};
const select=t=>t.select({model:"alias",protocol,body,inputTokenUpperBound:20,maxOutputTokens:10,atMs:0});
test("actual proposal + canonical catalog compiler yields opaque exact native candidates and accounting/health identities",()=>{
 const f=fixture();
 // Undeclared private fields are not cloned/read by the compiler.
 Object.defineProperty(f.bindings.get("binding-1"),"unreadSecret",{get(){throw Error("must not inspect");}});
 const t=compileFixture(f);
 assert.equal(t.ok,true);
 const result=select(t);
 assert.equal(result.ok,true);
 assert.equal(result.candidates.length,3);
 assert.equal(JSON.stringify(result).includes("FIXTURE_ENV_"),false);
 assert.equal(JSON.stringify(t).includes("upstream"),false);
 assert.equal(JSON.stringify(result).includes("providerAccount"),false);
 const ids=result.candidates.map(c=>t.inspect(c)), prepared=result.candidates.map(c=>t.prepare(c,body));
 assert.deepEqual(prepared.map(p=>p.native.body.model),["native-1","native-2","native-3"]);
 assert.deepEqual(prepared.map(p=>p.credentialRef),["FIXTURE_ENV_1","FIXTURE_ENV_2","FIXTURE_ENV_3"]);
 assert.equal(ids[1].providerAccount,ids[2].providerAccount);
 assert.notEqual(ids[1].healthKey,ids[2].healthKey);
 for(const id of ids)for(const key of ["route","revision","tariff","healthKey","providerAccount","credentialGeneration"])assert.match(id[key],/^[0-9a-f]{64}$/);
 assert.equal(t.inspect({}),null);
 assert.equal(t.prepare({},body).code,"unbound_provider_candidate");
 assert.equal(t.prepare(result.candidates[0],{...body,max_tokens:11}).code,"request-binding-mismatch");
 assert.equal(compileFixture(f).prepare(result.candidates[0],body).code,"unbound_provider_candidate");
 const policy=createProviderHealthPolicy(),candidates=ids.map(id=>({routeKey:id.healthKey,routeAuthorityId:id.credentialGeneration,routeRevision:id.routeRevision,snapshotId:id.snapshotId,modelId:id.modelId,protocol:id.protocol,eligible:true,budgetAuthorized:true,configuredFree:id.configuredFree,health:createRouteHealth(id.healthKey,id.credentialGeneration)}));
 const decision=decideProviderAttempt({requestKey:"fixture-request",snapshotId:t.snapshotId,modelId:model,protocol,freeOnly:false,nowMs:0,deadlineMs:100,maxAttempts:3,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:true,clientConnected:true,downstream:"uncommitted",toolEffects:"none",candidates,history:[]},policy);
 assert.equal(decision.routeKey,ids[0].healthKey);
});
test("trusted config copied immutably and opaque credential generation/account rebind changes exact authority",()=>{
 const f=fixture(),t=compileFixture(f),before=t.inspect(select(t).candidates[0]);
 const binding=f.bindings.get("binding-1");
 binding.credentialGeneration=hash("replacement");
 binding.nativeRoutes.get(uuid(1)).upstreamModel="replacement-native";
 const next=compileFixture(f),after=next.inspect(select(next).candidates[0]);
 assert.equal(next.ok,true);
 assert.equal(before.route,after.route);
 assert.notEqual(before.revision,after.revision);
 assert.notEqual(before.healthKey,after.healthKey);
 assert.notEqual(t.snapshotId,next.snapshotId);
 assert.equal(t.prepare(select(t).candidates[0],body).native.body.model,"native-1");
 assert.equal(next.prepare(select(next).candidates[0],body).native.body.model,"replacement-native");
 binding.providerAccount=hash("different-account");
 const rebind=compileFixture(f),reb= rebind.inspect(select(rebind).candidates[0]);
 assert.notEqual(after.providerAccount,reb.providerAccount);
 assert.notEqual(after.revision,reb.revision);
 assert.notEqual(after.healthKey,reb.healthKey);
});
test("stale binding, wrong scope, invalid private route/price or missing generation cannot enroll",()=>{
 const cases=[
  [f=>f.bindingRevision++,"stale_or_invalid_publication"],
  [f=>f.principal={authenticated:false},"forbidden"],
  [f=>f.bindings.get("binding-1").nativeRoutes.get(uuid(1)).revision++,"unbound_private_route"],
  [f=>f.bindings.get("binding-1").credentialGeneration="FIXTURE_ENV_1","unbound_private_route"],
  [f=>delete f.bindings.get("binding-1").providerAccount,"unbound_private_route"],
  [f=>f.bindings.get("binding-1").ready=false,"unbound_private_route"],
  [f=>f.bindings.get("binding-1").nativeRoutes.get(uuid(1)).cost.input=2,"unbound_tariff"],
  [f=>f.bindings.get("binding-1").nativeRoutes.get(uuid(1)).cost.context_over_1k={output:3},"unbound_tariff"],
  [f=>f.bindings.get("binding-1").nativeRoutes.get(uuid(1)).billingMultiplier=2,"unbound_tariff"],
  [f=>f.bindings.get("binding-1").nativeRoutes.get(uuid(1)).v2Capabilities.stream=false,"unbound_private_route"],
  [f=>f.publication.routes[0].v2Capabilities.tools=true,"invalid_published_routes"],
  [f=>f.aliasesByModel.set("not-enrolled",["alias"]),"unknown_alias_model"],
 ];
 for(const [mutate,code] of cases){
  const f=fixture();mutate(f);const result=compileFixture(f);
  assert.deepEqual(result,{ok:false,code});
  assert.ok(!JSON.stringify(result).includes("FIXTURE_ENV_"));
 }
});
test("disabled route never selected; explicit free request never broadens to paid",()=>{
 const f=fixture();
 f.publication.routes[0].enabled=false;
 const t=compileFixture(f);
 assert.equal(t.ok,true);assert.equal(select(t).candidates.length,2);
 assert.equal(t.select({model:"alias:free",protocol,body:{...body,model:"alias:free"},inputTokenUpperBound:20,maxOutputTokens:10,atMs:0}).ok,false);
});

test("explicit free-only catalog selection carries only configured free route identity",()=>{
 const f=fixture(),binding=f.bindings.get("binding-2"),native=binding.nativeRoutes.get(uuid(2));
 const zero={input:0,output:0,cacheRead:0,cacheWrite:0};
 binding.configuredRateMicroUsdPerMillion=zero;
 f.publication.routes[1].configuredRateMicroUsdPerMillion={...zero};
 native.cost={input:0,output:0,cache_read:0,cache_write:0};native.upstreamModel="native-free:free";
 const t=compileFixture(f);
 const result=t.select({model:"alias:free",protocol,body:{...body,model:"alias:free"},inputTokenUpperBound:20,maxOutputTokens:10,atMs:0});
 assert.equal(result.ok,true);assert.equal(result.candidates.length,1);
 assert.equal(t.inspect(result.candidates[0]).configuredFree,true);
 assert.equal(t.prepare(result.candidates[0],{...body,model:"alias:free"}).native.body.model,"native-free:free");
});
test("health local preclaim exclusion preserves exact compiled route intent without inventing upstream failure",()=>{
 const t=compileFixture(fixture()), ids=select(t).candidates.map(c=>t.inspect(c));
 const candidates=ids.map(id=>({routeKey:id.healthKey,routeAuthorityId:id.credentialGeneration,routeRevision:id.routeRevision,snapshotId:id.snapshotId,modelId:id.modelId,protocol:id.protocol,eligible:true,budgetAuthorized:true,configuredFree:id.configuredFree,health:createRouteHealth(id.healthKey,id.credentialGeneration)}));
 const common={requestKey:"fixture-request",snapshotId:t.snapshotId,modelId:model,protocol,freeOnly:false,nowMs:0,deadlineMs:100,maxAttempts:3,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:true,clientConnected:true,downstream:"uncommitted",toolEffects:"none",candidates,history:[]};
 const first=candidates[0];first.budgetAuthorized=false;
 const prior={requestKey:common.requestKey,snapshotId:common.snapshotId,modelId:model,protocol,freeOnly:false,routeKey:first.routeKey,routeRevision:first.routeRevision,routeAuthorityId:first.routeAuthorityId,outcome:"local_excluded",localExclusionReason:"provider_budget",dispatchProofKind:"pre_admission_excluded",dispatchProofId:"fixture-preclaim-proof",grantState:"never_granted",dispatchState:"verified_not_dispatched",attemptReleased:true,charge:"verified_none",providerEffects:"verified_none",downstream:"uncommitted",toolEffects:"none"};
 const next=decideProviderAttempt({...common,history:[prior]},createProviderHealthPolicy());
 assert.equal(next.kind,"candidate");assert.equal(next.routeKey,ids[1].healthKey);
 const denied=decideProviderAttempt({...common,fallbackAllowed:false,history:[prior]},createProviderHealthPolicy());
 assert.equal(denied.kind,"stop");
});

test("compiled handles drive actual health and bounded accounting through synthetic preclaim exclusions, no duplicate spend or hidden fallback",async()=>{
 const t=compileFixture(fixture()), handles=select(t).candidates, ids=handles.map(h=>t.inspect(h));
 const policy=createProviderHealthPolicy();
 const candidates=ids.map(id=>({routeKey:id.healthKey,routeAuthorityId:id.credentialGeneration,routeRevision:id.routeRevision,snapshotId:id.snapshotId,modelId:id.modelId,protocol:id.protocol,eligible:true,budgetAuthorized:true,configuredFree:id.configuredFree,health:createRouteHealth(id.healthKey,id.credentialGeneration)}));
 const common={requestKey:"fixture-request-0001",snapshotId:t.snapshotId,modelId:model,protocol,freeOnly:false,nowMs:0,deadlineMs:100,maxAttempts:3,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:true,clientConnected:true,downstream:"uncommitted",toolEffects:"none",candidates};
 const history=[],rows=new Map(),dispatches=[],settlements=[],leases=new Map(),receipts=new WeakSet();
 const store={
  async claim(x){
   const i=ids.findIndex(id=>id.route===x.quote.route);
   assert.ok(i>=0);const id=ids[i],candidate=candidates[i];
   assert.equal(x.quote.providerAccount,id.providerAccount);assert.equal(x.quote.revision,id.revision);assert.equal(x.quote.tariff,id.tariff);
   const decision=decideProviderAttempt({...common,history},policy);
   assert.equal(decision.kind,"candidate");assert.equal(decision.routeKey,id.healthKey);
   const h=claimProviderHealthAttempt(candidate.health,0,policy);
   assert.equal(h.kind,"claimed");candidate.health=h.state;leases.set(id.route,h.lease);
   if(i<2){
    const reason=i===0?"provider_availability":"provider_budget";
    // Fake store models ONLY the exact pre-insert SQL refusal proven by
    // the independent disposable PostgreSQL orchestration test.
    candidate.budgetAuthorized=false;
    candidate.health=settleProviderHealthAttempt(candidate.health,h.lease,{kind:"local_excluded",attemptReleased:true},0,policy);
    history.push({requestKey:common.requestKey,snapshotId:t.snapshotId,modelId:model,protocol,freeOnly:false,routeKey:id.healthKey,routeRevision:id.routeRevision,routeAuthorityId:id.credentialGeneration,outcome:"local_excluded",localExclusionReason:reason,dispatchProofKind:"pre_admission_excluded",dispatchProofId:hash(x.operationHash),grantState:"never_granted",dispatchState:"verified_not_dispatched",attemptReleased:true,charge:"verified_none",providerEffects:"verified_none",downstream:"uncommitted",toolEffects:"none"});
    return reason;
   }
   rows.set(x.operationHash,{...x,granted:false});return x.attempt;
  },
  async grantDispatch(x){const row=rows.get(x.operationHash);if(!row||row.attempt!==x.attempt||row.granted)return "not_reserved";row.granted=true;return x.attempt;},
  async lookup(x){return rows.get(x.operationHash)??null;},
  async settle(x){const row=rows.get(x.operationHash);if(!row?.granted||x.state==="refused_before_dispatch"||row.settled)return "unresolved";row.settled=true;settlements.push(x);return "settled";},
 };
 const contracts=ids.map((id,i)=>({authority:"fixture-"+i,route:id.route,revision:id.revision,tariff:id.tariff,providerAccount:id.providerAccount,model:id.modelId,protocol:id.protocol,
  quote:q=>({requestDigest:hash(q),maxProviderNano:"10",maxChargeNano:"20"}),
  async dispatch(q,ctx){const prepared=t.prepare(handles[i],q);assert.equal(prepared.ok,true);assert.equal(prepared.native.body.model,"native-"+(i+1));dispatches.push(i);const receipt={authority:"fixture-"+i,attempt:ctx.attempt,quoteDigest:ctx.quote.quoteDigest,operationHash:ctx.operationHash,receiptId:ctx.attempt,state:"succeeded",providerNano:"3",chargeNano:"5"};receipts.add(receipt);return {receipt,value:"fixture"};},
  verify:async raw=>receipts.has(raw)?raw:null,
  cleanupComplete:async()=>{if(i===2&&settlements.length===1)candidates[i].health=settleProviderHealthAttempt(candidates[i].health,leases.get(id.route),{kind:"success",attemptReleased:true},0,policy);return true;},
 }));
 const h=createOrchestrationHarness({contracts,accountingStore:store,now:()=>0});
 const options={scope:hash("fixture-scope"),operationId:"fixture-operation-compiled",request:body,model,protocol,explicitRoutes:ids.map(x=>x.route),mode:"paid",fallbackAllowed:true,deadline:100,sink:{commit(){throw Error("unexpected stream");}}};
 const result=await h.run(options);
 assert.equal(result.status,"succeeded");assert.deepEqual(result.attempts.map(a=>a.status),["provider_availability","provider_budget","settled"]);assert.deepEqual(dispatches,[2]);assert.equal(rows.size,1);assert.equal(settlements.length,1);assert.ok(candidates.every(c=>c.health.pending.length===0&&c.health.failures===0));
 assert.equal((await h.run(options)).status,"duplicate");assert.deepEqual(dispatches,[2]);
});

test("publication accessors cannot be laundered by cloning; unauthorized scope never inspects private config",()=>{
 const f=fixture();let reads=0;
 Object.defineProperty(f.publication.routes[0],"priority",{enumerable:true,get(){reads++;return 1;}});
 assert.equal(createTrustedRoutePublicationAuthority().publish(f).ok,false);
 assert.equal(reads,0);
 const nativeGetter=fixture();Object.defineProperty(nativeGetter.bindings.get("binding-1").nativeRoutes.get(uuid(1)),"upstreamModel",{enumerable:true,get(){reads++;return "mutated";}});
 assert.equal(createTrustedRoutePublicationAuthority().publish(nativeGetter).ok,false);assert.equal(reads,0);
 const g=fixture();Object.defineProperty(g.bindings.get("binding-1"),"providerId",{enumerable:true,get(){reads++;throw Error("private getter");}});
 assert.equal(createTrustedRoutePublicationAuthority().publish(g).ok,false);assert.equal(reads,0);
 g.principal={authenticated:false};
 assert.deepEqual(createTrustedRoutePublicationAuthority().publish(g),{ok:false,code:"forbidden"});assert.equal(reads,0);
 const input={principal:{authenticated:false}};
 Object.defineProperty(input,"publication",{get(){reads++;throw Error("private getter");}});
 assert.deepEqual(createTrustedRoutePublicationAuthority().publish(input),{ok:false,code:"forbidden"});assert.equal(reads,0);
 const readOnly=fixture();readOnly.principal={...principal,scopes:["provider-routes:read"]};
 assert.deepEqual(createTrustedRoutePublicationAuthority().publish(readOnly),{ok:false,code:"forbidden"});
});
test("issued witness rejects same-revision transport drift and stale/ABA generations; already compiled snapshot stays pinned",()=>{
 const authority=createTrustedRoutePublicationAuthority(), f=fixture(),first=authority.publish(f);
 assert.equal(first.ok,true);assert.equal(authority.publish(f).publicationWitness,first.publicationWitness);
 assert.equal(JSON.stringify(first).includes("FIXTURE_ENV_"),false);assert.equal(JSON.stringify(first).includes("fixture-1.invalid"),false);
 const old=compileTrustedRouteTable({principal,publicationWitness:first.publicationWitness});
 assert.equal(old.ok,true);
 assert.equal(compileTrustedRouteTable({principal,publicationWitness:{}}).code,"unissued_publication_witness");
 assert.equal(compileTrustedRouteTable({...f}).code,"unissued_publication_witness");
 const readOnly={...principal,scopes:["provider-routes:read"]};
 assert.equal(compileTrustedRouteTable({principal:readOnly,publicationWitness:first.publicationWitness}).ok,true);
 const binding=f.bindings.get("binding-1"),native=binding.nativeRoutes.get(uuid(1)),oldGeneration=binding.transportGeneration,oldCredential=binding.credentialGeneration;
 native.upstreamModel="drifted-native";
 assert.deepEqual(authority.publish(f),{ok:false,code:"route_revision_conflict"});
 f.publication.revision++;f.bindingRevision++;f.publication.bindingRevision=f.bindingRevision;
 assert.deepEqual(authority.publish(f),{ok:false,code:"route_revision_conflict"});
 native.revision++;binding.approvedModels[0].revision++;
 assert.deepEqual(authority.publish(f),{ok:false,code:"transport_generation_conflict"});
 binding.transportGeneration=hash("transport-next");binding.credentialGeneration=hash("credential-next");
 const second=authority.publish(f);assert.equal(second.ok,true);assert.notEqual(first.snapshotId,second.snapshotId);
 assert.equal(compileTrustedRouteTable({principal,publicationWitness:first.publicationWitness}).code,"unissued_publication_witness");
 assert.equal(old.prepare(select(old).candidates[0],body).native.body.model,"native-1");
 const fresh=compileTrustedRouteTable({principal,publicationWitness:second.publicationWitness});
 assert.equal(fresh.prepare(select(fresh).candidates[0],body).native.body.model,"drifted-native");
 f.publication.revision++;f.bindingRevision++;f.publication.bindingRevision=f.bindingRevision;
 native.revision++;binding.approvedModels[0].revision++;binding.transportGeneration=oldGeneration;
 assert.deepEqual(authority.publish(f),{ok:false,code:"transport_generation_conflict"});
 binding.transportGeneration=hash("transport-third");binding.credentialGeneration=oldCredential;
 assert.deepEqual(authority.publish(f),{ok:false,code:"credential_generation_conflict"});
 binding.credentialGeneration=hash("credential-third");
 assert.equal(authority.publish(f).ok,true);
});

test("dormant weighted ordering uses only exact issued selection and preserves strict priority",()=>{
 const f=fixture();
 Object.assign(f.publication.routes[0],{priority:1,weight:1});
 Object.assign(f.publication.routes[1],{priority:1,weight:3});
 Object.assign(f.publication.routes[2],{priority:2,weight:1000});
 const t=compileFixture(f),selected=select(t),seed=hash("trusted-synthetic-seed");
 assert.equal(t.ok,true);assert.equal(selected.ok,true);
 const order=t.orderCandidates(selected,seed);
 assert.equal(order.ok,true);
 assert.equal(Object.isFrozen(order.candidates),true);
 assert.equal(new Set(order.candidates).size,3);
 assert.ok(order.candidates.every(h=>selected.candidates.includes(h)));
 assert.equal(t.inspect(order.candidates[2]).routeId,uuid(3));
 assert.deepEqual(t.orderCandidates(selected,seed),order);
 assert.equal(t.orderCandidates({...selected},seed).code,"invalid_weighted_selection");
 assert.equal(t.orderCandidates({candidates:[selected.candidates[0],selected.candidates[0]]},seed).code,"invalid_weighted_selection");
 assert.equal(t.orderCandidates(selected,"client-input").code,"invalid_weighted_selection");
 assert.equal(compileFixture(f).orderCandidates(selected,seed).code,"invalid_weighted_selection");
 // The underlying compatibility selection still has legacy order;
 // ordering is never applied automatically or used to authorize retries.
 assert.deepEqual(selected.candidates.map(h=>t.inspect(h).routeId),[uuid(1),uuid(2),uuid(3)]);
 const permuted=structuredClone(f);permuted.publication.routes.reverse();
 const other=compileFixture(permuted),otherSelected=select(other);
 assert.equal(other.ok,true);
 const ids=(table,result)=>result.candidates.map(h=>table.inspect(h).routeId);
 for(let i=0;i<128;i++){
  const seed=hash(["fixture",i]);
  assert.deepEqual(ids(t,t.orderCandidates(selected,seed)),ids(other,other.orderCandidates(otherSelected,seed)));
 }
 let second=0;
 for(let i=0;i<2000;i++){
  const result=t.orderCandidates(selected,hash(["distribution",i]));
  assert.equal(result.ok,true);
  if(t.inspect(result.candidates[0]).routeId===uuid(2))second++;
 }
 assert.ok(second>=1400&&second<=1600,`weighted fixture first picks: ${second}`);
});

test("dormant weight ordering cannot restore excluded routes or tolerate invalid policy weight",()=>{
 const f=fixture();f.publication.routes[0].enabled=false;
 const t=compileFixture(f),selected=select(t);
 const ordered=t.orderCandidates(selected,hash("fixture"));
 assert.equal(ordered.ok,true);
 assert.equal(ordered.candidates.length,2);
 assert.ok(ordered.candidates.every(h=>t.inspect(h).routeId!==uuid(1)));
 for(const weight of [0,-1,1.5,NaN,1001]){
  const bad=fixture();bad.publication.routes[0].weight=weight;
  assert.equal(compileFixture(bad).ok,false);
 }
});

test("dormant compiler matcher preserves exact issued witness and rejects copies or replaced witness",()=>{
 const f=fixture(),issuer=createTrustedRoutePublicationAuthority(),old=issuer.publish(f);
 assert.equal(old.ok,true);
 const table=compileTrustedRouteTable({principal,publicationWitness:old.publicationWitness});
 assert.equal(table.ok,true);
 assert.equal(matchesCompiledPublicationWitness(table,old.publicationWitness),true);
 assert.equal(matchesCompiledPublicationWitness({...table},old.publicationWitness),false);
 assert.equal(matchesCompiledPublicationWitness(table,{...old.publicationWitness}),false);
 const foreign=createTrustedRoutePublicationAuthority().publish(f);
 assert.equal(foreign.ok,true);assert.equal(foreign.snapshotId,old.snapshotId);
 assert.equal(matchesCompiledPublicationWitness(table,foreign.publicationWitness),false);
 const next=structuredClone(f);next.publication.revision++;
 const advanced=issuer.publish(next);assert.equal(advanced.ok,true);
 assert.equal(matchesCompiledPublicationWitness(table,old.publicationWitness),false);
 assert.equal(matchesCompiledPublicationWitness(table,advanced.publicationWitness),false);
 assert.equal(compileTrustedRouteTable({principal,publicationWitness:old.publicationWitness}).ok,false);
 // Existing compiled tables are immutable pinned snapshots; this new
 // dormant matcher does not invalidate or change their selection logic.
 assert.equal(select(table).ok,true);
 const newTable=compileTrustedRouteTable({principal,publicationWitness:advanced.publicationWitness});
 assert.equal(matchesCompiledPublicationWitness(newTable,advanced.publicationWitness),true);
});
