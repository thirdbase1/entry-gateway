import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseLogicalModelCatalog } from "./logical-model-catalog.js";
import { readProviderRouteDraft, proposeProviderRouteDraft } from "./admin-provider-config.js";
import { selectCompatibleProviderRoutes, prepareCapabilityBoundRequest } from "./provider-capability-contract.js";
import { createProviderHealthPolicy, createRouteHealth, decideProviderAttempt } from "./provider-health.js";
const hash=(domain,value)=>createHash("sha256").update(JSON.stringify([domain,value])).digest("hex");
const uuid=i=>"12345678-1234-1234-1234-"+String(i).padStart(12,"0");
const model="logical",protocol="openai-chat",principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const capabilities={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const fixture=()=> {
 const bindings=new Map(), privateBindings=new Map(), routes=[];
 for(const i of [1,2,3]){
  const bindingId="binding-"+i,providerId="provider-"+i,routeId=uuid(i);
  bindings.set(bindingId,{providerId,protocol,approvedModels:[{modelId:model,routeId,revision:1}],contextWindow:100,v2Capabilities:{...capabilities},configuredRateMicroUsdPerMillion:{...rates},ready:true});
  privateBindings.set(bindingId,{generation:hash("fixture-generation",i),account:hash("fixture-account",i===3?2:i),routeId,revision:1,providerId,native:{upstreamBaseURL:"https://fixture-"+i+".invalid/v1",upstreamModel:"native-"+i,upstreamApiKeyEnv:"FIXTURE_ENV_"+i}});
  routes.push({routeId,modelId:model,bindingId,protocol,enabled:true,priority:i,weight:1,v2Capabilities:{...capabilities},configuredRateMicroUsdPerMillion:{...rates}});
 }
 return {bindings,privateBindings,routes,bindingRevision:7,snapshot:{revision:4,routes:[]}};
};
// A hypothetical publisher for this test only. It uses actual admin validation
// and actual strict catalog parsing, with explicit artificial private binding
// facts. No environment lookup, persistence, secret, real admin or transport.
function publishedFixture(f) {
 const proposal=proposeProviderRouteDraft({principal,bindings:f.bindings,snapshot:f.snapshot,bindingRevision:f.bindingRevision,request:{expectedRevision:f.snapshot.revision,expectedBindingRevision:f.bindingRevision,routes:f.routes}});
 assert.equal(proposal.ok,true);assert.equal(proposal.changed,true);
 const published=proposal.snapshot;
 const card=readProviderRouteDraft({principal,snapshot:published,bindings:f.bindings,bindingRevision:f.bindingRevision});
 assert.equal(card.ok,true);
 assert.ok(!JSON.stringify(card).includes("FIXTURE_ENV_"));
 const privateExact=new Map();
 const routes=card.routes.map(r=>{
  const binding=f.privateBindings.get(r.bindingId);
  assert.ok(binding&&binding.routeId===r.routeId&&binding.revision===r.routeRevision&&binding.providerId===r.providerId);
  assert.match(binding.account,/^[0-9a-f]{64}$/);assert.match(binding.generation,/^[0-9a-f]{64}$/);
  privateExact.set(r.routeId,structuredClone(binding));
  const c=r.configuredRateMicroUsdPerMillion;
  return {routeId:r.routeId,revision:r.routeRevision,provider:r.providerId,protocol:r.protocol,priority:r.priority,weight:r.weight,enabled:r.enabled,v2Capabilities:r.v2Capabilities,context_window:f.bindings.get(r.bindingId).contextWindow,cost:{input:c.input/1e6,output:c.output/1e6,cache_read:c.cacheRead/1e6,cache_write:c.cacheWrite/1e6},...binding.native};
 });
 const catalog=parseLogicalModelCatalog({version:1,models:[{id:model,aliases:["alias"],routes}]});
 return {catalog,privateExact,snapshotId:hash("fixture-snapshot",[published.revision,f.bindingRevision,routes.map(r=>[r.routeId,r.revision]), [...privateExact.values()].map(b=>[b.account,b.generation])]),bindingRevision:f.bindingRevision};
}
const body={model:"alias",messages:[{role:"user",content:"fixture"}],max_tokens:10,stream:true};
function boundRoutes(p) {
 const selected=selectCompatibleProviderRoutes({registry:p.catalog,model:"alias",protocol,body,inputTokenUpperBound:20,maxOutputTokens:10,atMs:0});
 assert.equal(selected.ok,true);
 return selected.candidates.map(c=>{
   const native=prepareCapabilityBoundRequest(c,body);
   assert.equal(native.ok,true);
   const binding=p.privateExact.get(c.route.evidenceRouteId);
   const e=c.tariff.evidence;
   const accountingRoute=hash("fixture-route",e.route_identity);
   const revision=hash("fixture-revision",[e.revision,p.bindingRevision,binding.generation,c.adapterId]);
   const tariff=hash("fixture-tariff",e.tariff_identity);
   const healthKey=hash("fixture-health",[accountingRoute,revision,binding.account]);
   return {candidate:c,native,route:accountingRoute,revision,tariff,providerAccount:binding.account,healthKey,authorityId:binding.generation};
 });
}
test("actual admin proposal → canonical strict catalog → native capability selection uses one route UUID, exact tariff, and independent binding facts",()=>{
 const f=fixture(),p=publishedFixture(f),r=boundRoutes(p);
 assert.deepEqual(r.map(x=>x.candidate.route.evidenceRouteId),[uuid(1),uuid(2),uuid(3)]);
 assert.deepEqual(r.map(x=>x.native.body.model),["native-1","native-2","native-3"]);
 assert.notEqual(r[0].providerAccount,r[1].providerAccount);
 assert.equal(r[1].providerAccount,r[2].providerAccount); // shared cap, not a route cap
 assert.notEqual(r[1].healthKey,r[2].healthKey);
 const candidates=r.map(x=>({snapshotId:p.snapshotId,modelId:model,protocol,eligible:true,budgetAuthorized:true,configuredFree:false,routeKey:x.healthKey,routeRevision:x.candidate.route.evidenceRevision,routeAuthorityId:x.authorityId,health:createRouteHealth(x.healthKey,x.authorityId)}));
 assert.equal(decideProviderAttempt({requestKey:"fixture-request",snapshotId:p.snapshotId,modelId:model,protocol,freeOnly:false,nowMs:0,deadlineMs:100,maxAttempts:3,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:true,clientConnected:true,downstream:"uncommitted",toolEffects:"none",candidates,history:[]},createProviderHealthPolicy()).routeKey,r[0].healthKey);
 f.privateBindings.get("binding-1").generation=hash("fixture-generation","rotated");
 const next=boundRoutes(publishedFixture(f));
 assert.equal(next[0].route,r[0].route);assert.notEqual(next[0].revision,r[0].revision);assert.notEqual(next[0].healthKey,r[0].healthKey);
});
test("invalid profile or price rejected by actual admin proposal; stale exact private binding cannot publish",()=>{
 for(const alter of [r=>r.v2Capabilities.tools=true,r=>r.configuredRateMicroUsdPerMillion.input=0]){
  const f=fixture();alter(f.routes[0]);
  assert.equal(proposeProviderRouteDraft({principal,bindings:f.bindings,snapshot:f.snapshot,bindingRevision:f.bindingRevision,request:{expectedRevision:4,expectedBindingRevision:7,routes:f.routes}}).ok,false);
 }
 const f=fixture();f.privateBindings.get("binding-1").revision=2;
 assert.throws(()=>publishedFixture(f));
});
