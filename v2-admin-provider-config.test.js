import test from "node:test";
import assert from "node:assert/strict";
import { proposeProviderRouteDraft, readProviderRouteDraft } from "./v2/admin-provider-config.js";

const protocol = "openai-chat";
const modelId = "logical-model";
const caps = {version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:1024,stream:true,tools:true,toolChoice:false,parallelTools:false,imageInput:false,cache:["openai-prompt-key"]};
const rate = {input:300000,output:1200000,cacheRead:6000,cacheWrite:0};
const uuid = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const ids = {"binding-a":uuid(1),"binding-b":uuid(2),"binding-c":uuid(3)};
const binding = (providerId, bindingId, ready = true) => ({
  providerId, protocol, approvedModels:[{modelId,routeId:ids[bindingId],revision:8}], contextWindow:8192,v2Capabilities:{...caps,cache:[...caps.cache]},
  configuredRateMicroUsdPerMillion:{...rate}, ready,
  // Sensitive runtime properties are never inspected or emitted.
  upstreamApiKeyEnv: "UNEXPOSED_FIXTURE_ENV", upstreamBaseURL: "https://provider.example/UNEXPOSED_FIXTURE_PATH", credential:"UNEXPOSED_FIXTURE_SECRET",
});
const route = (bindingId, override = {}) => ({
  routeId:ids[bindingId],modelId,bindingId,protocol,enabled:true,priority:100,weight:1,
  v2Capabilities:{...caps,cache:[...caps.cache]},configuredRateMicroUsdPerMillion:{...rate},...override,
});
function fixture() {
  return {
    principal:{authenticated:true,actorId:"operator-1",scopes:["provider-routes:read","provider-routes:write"]},
    snapshot:{revision:4,routes:[route("binding-a")]},
    bindingRevision:7,
    bindings:new Map([["binding-a",binding("provider-A","binding-a")],["binding-b",binding("provider-B","binding-b")],["binding-c",binding("provider-C","binding-c",false)]]),
    request:{expectedRevision:4,expectedBindingRevision:7,routes:[route("binding-a",{priority:10,weight:20}),route("binding-b",{priority:20,weight:2})]},
  };
}
test("redacted read and multi-provider proposal are immutable, deterministic, revision fenced", () => {
  const f = fixture(); const before = JSON.stringify(f.snapshot);
  const read = readProviderRouteDraft(f);
  assert.equal(read.ok,true); assert.equal(read.bindingRevision,7); assert.equal(read.routes[0].providerId,"provider-A");
  assert.equal(read.routes[0].ready,true); assert.equal(read.routes[0].routeRevision,8); assert.equal(read.bindings.length,3); assert.equal(read.bindings[2].ready,false);
  const result = proposeProviderRouteDraft(f);
  assert.equal(result.changed,true); assert.equal(result.snapshot.revision,5);
  assert.equal(result.snapshot.routes.length,2); assert.equal(result.audit.changedRouteIds.length,2);
  assert.equal(result.audit.actorId,"operator-1"); assert.equal(result.expectedBindingRevision,7);
  assert.equal(JSON.stringify(f.snapshot),before);
  assert.equal(JSON.stringify([read,result]).includes("UNEXPOSED_FIXTURE"),false);
  f.request.routes.reverse();
  assert.deepEqual(proposeProviderRouteDraft(f),result);
  f.request.routes[0].v2Capabilities.tools=false;
  assert.equal(result.snapshot.routes.every(r=>r.v2Capabilities.tools),true);
});
test("write authority is separate from metrics/inference/read-only and body cannot confer authority",()=>{
  for(const principal of [
    null, {authenticated:false,actorId:"operator-1",scopes:["provider-routes:read","provider-routes:write"]},
    {authenticated:true,actorId:"operator-1",scopes:["metrics:read"]},
    {authenticated:true,actorId:"operator-1",scopes:["inference"]},
    {authenticated:true,actorId:"operator-1",scopes:["provider-routes:read"]},
    {authenticated:true,actorId:"operator-1",scopes:["provider-routes:write"]},
  ]) {
    const f=fixture(); f.principal=principal;
    assert.equal(proposeProviderRouteDraft(f).status,403);
  }
  const f=fixture();f.request.principal=f.principal;
  assert.equal(proposeProviderRouteDraft(f).status,400);
});
test("reject unsafe unknown fields, aliases, duplicate routes, rates, bounds and claims without echo",()=>{
  const mutations=[
    r=>r.upstreamApiKeyEnv="UNEXPOSED_FIXTURE_SECRET", r=>r.upstreamBaseURL="https://other.example",
    r=>r.routeId="UNEXPOSED_FIXTURE_SECRET", r=>r.routeId=uuid(999), r=>r.routeId=ids["binding-b"], r=>r.bindingId="GATEWAY_API_KEYS",
    r=>r.enabled="false",r=>r.priority=-1,r=>r.priority=1.1,r=>r.weight=0,r=>r.weight=1001,
    r=>r.v2Capabilities.cache=["openai-retention-24h"],r=>r.v2Capabilities.stream="true",r=>r.v2Capabilities.newClaim=true,
    r=>r.v2Capabilities.imageInput=true,r=>r.v2Capabilities.toolChoice=true,r=>r.v2Capabilities.maxOutputTokens=1025,r=>r.v2Capabilities.adapterId="native-openai-responses-v1",
    r=>r.modelId="another-model",r=>r.protocol="gemini-generate",r=>r.modelId="logical-model:free",
    r=>r.configuredRateMicroUsdPerMillion.input=-1,r=>r.configuredRateMicroUsdPerMillion.output=0,
    r=>r.configuredRateMicroUsdPerMillion.cacheRead=NaN,r=>r.configuredRateMicroUsdPerMillion.cacheWrite=Infinity,
  ];
  for(const mutate of mutations) {
    const f=fixture();mutate(f.request.routes[0]); assert.deepEqual(proposeProviderRouteDraft(f),{ok:false,status:400,code:"invalid_route_configuration"});
  }
  const f=fixture();f.request.routes.push(route("binding-a"));assert.equal(proposeProviderRouteDraft(f).status,400);
  f.request.routes=Array(257).fill(route("binding-a"));assert.equal(proposeProviderRouteDraft(f).status,400);
});
test("stale revisions fail without plan, unchanged proposals are no-op, all disabled is valid",()=>{
  const f=fixture();f.request.expectedBindingRevision=6;assert.equal(proposeProviderRouteDraft(f).status,409);
  f.request.expectedBindingRevision=7;f.request.expectedRevision=3;assert.equal(proposeProviderRouteDraft(f).status,409);
  f.request.expectedRevision=4;f.request.routes=f.snapshot.routes;
  assert.deepEqual(proposeProviderRouteDraft(f),{ok:true,status:200,changed:false,revision:4});
  f.request.routes=[route("binding-a",{enabled:false}),route("binding-b",{enabled:false})];
  assert.equal(proposeProviderRouteDraft(f).snapshot.routes.every(r=>!r.enabled),true);
});
test("unready provider cannot enable, but existing unavailable provider can be disabled safely",()=>{
  const f=fixture();f.request.routes=[route("binding-c")];assert.equal(proposeProviderRouteDraft(f).status,400);
  f.snapshot.routes=[route("binding-c")];assert.equal(readProviderRouteDraft(f).routes[0].ready,false);
  f.request.routes=[route("binding-c",{enabled:false})];assert.equal(proposeProviderRouteDraft(f).ok,true);
});
test("reject malformed authority and accessors without evaluating request properties",()=>{
  const f=fixture();f.snapshot.revision=-1;assert.equal(proposeProviderRouteDraft(f).status,503);
  const g=fixture();Object.defineProperty(g.request.routes[0],"bindingId",{get(){throw new Error("must not execute")}});
  assert.equal(proposeProviderRouteDraft(g).status,400);
});

test("1000 deterministic mixed admin proposals preserve both fences and reject unauthorized fields",()=>{
  for(let i=0;i<1000;i++){
    const f=fixture();
    f.request.routes=[route("binding-a",{enabled:i%2===0,priority:i,weight:i+1}),route("binding-b",{enabled:i%3===0,priority:1000-i,weight:1000-i})];
    const saved=structuredClone(f.snapshot);
    const result=proposeProviderRouteDraft(f);
    assert.equal(result.ok,true);
    assert.equal(result.expectedRevision,4);assert.equal(result.expectedBindingRevision,7);
    assert.equal(result.audit.afterRevision,5);assert.equal(result.audit.changedRouteIds.length,2);
    assert.deepEqual(f.snapshot,saved);
    f.request.routes.reverse();assert.deepEqual(proposeProviderRouteDraft(f),result);
    f.request.routes[0].headers={Authorization:"DO_NOT_ECHO"};
    assert.equal(proposeProviderRouteDraft(f).status,400);
    f.request.expectedRevision=5;assert.equal(proposeProviderRouteDraft(f).status,409);
    f.principal.scopes=["provider-routes:read"];assert.equal(proposeProviderRouteDraft(f).status,403);
  }
});

test("authority cannot confuse a route UUID across provider bindings or revisions",()=>{
  const f=fixture(); f.bindings.get("binding-b").approvedModels[0].routeId=ids["binding-a"];
  assert.equal(readProviderRouteDraft(f).status,503);
  assert.equal(proposeProviderRouteDraft(f).status,503);
  const g=fixture();g.bindings.get("binding-a").approvedModels[0].revision=0;
  assert.equal(readProviderRouteDraft(g).status,503);
});

test("canonical native capabilities only narrow trusted adapter declaration and cache modes",()=>{
  const f=fixture(); f.request.routes[0].v2Capabilities.cache=[];
  f.request.routes[0].v2Capabilities.maxOutputTokens=512;
  f.request.routes[0].v2Capabilities.tools=false;
  const result=proposeProviderRouteDraft(f);assert.equal(result.ok,true);
  const route=result.snapshot.routes.find(r=>r.bindingId==="binding-a");
  assert.equal(route.v2Capabilities.maxOutputTokens,512);
  assert.deepEqual(route.v2Capabilities.cache,[]);
  assert.equal(route.v2Capabilities.adapterId,"native-openai-chat-v1");
  const read=readProviderRouteDraft(f);
  assert.equal(read.bindings[0].contextWindow,8192);
  assert.deepEqual(read.bindings[0].v2Capabilities.cache,["openai-prompt-key"]);
  f.request.routes[0].v2Capabilities.cache=["openai-retention-24h"];
  assert.equal(proposeProviderRouteDraft(f).status,400);
});
