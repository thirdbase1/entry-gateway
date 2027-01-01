// This synthetic integration fixture exercises actual native runtime logic.
// No socket, HTTP listener, DB, real provider, actual key, or external fetch.
// Fake query/receipt acknowledgments test control flow only, not real billing.
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createV2NativeRuntime} from "./native-runtime.js";
import {createDurableRoutePublicationAuthority} from "./durable-route-publication.js";
import {V2_SQL} from "./database-statements.js";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const scope=hash("synthetic scope"),authority=hash("synthetic authority"),keyId=hash("synthetic key id"),secret=Buffer.alloc(32,17),account=hash("synthetic account");
const bearer="synthetic-offline-inference-key";
const protocol="openai-chat",model="fixture";
const body={model,messages:[{role:"user",content:"fixture"}],max_tokens:10};
const caps={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rate={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const uuid=i=>"12345678-1234-1234-1234-"+String(i).padStart(12,"0");
function input(){
 const bindings=new Map(),routes=[];
 for(const i of [1,2]){
  const bindingId="binding-"+i,providerId="fixture-"+i,routeId=uuid(i);
  const native={routeId,revision:1,provider:providerId,protocol,upstreamBaseURL:"https://fixture-"+i+".invalid/v1",upstreamModel:"native-"+i,upstreamApiKeyEnv:"FIXTURE_ENV_"+i,context_window:100,v2Capabilities:structuredClone(caps),cost:{input:1,output:2,cache_read:0,cache_write:0}};
  bindings.set(bindingId,{providerId,protocol,approvedModels:[{modelId:model,routeId,revision:1}],contextWindow:100,v2Capabilities:structuredClone(caps),configuredRateMicroUsdPerMillion:{...rate},ready:true,providerAccount:account,credentialGeneration:hash("credential-"+i),transportGeneration:hash("transport-"+i),nativeRoutes:new Map([[routeId,native]])});
  routes.push({routeId,modelId:model,bindingId,protocol,enabled:true,priority:1,weight:i===1?1:1000,v2Capabilities:structuredClone(caps),configuredRateMicroUsdPerMillion:{...rate}});
 }
 return {principal:{authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]},publication:{revision:1,bindingRevision:1,routes},bindings,bindingRevision:1,aliasesByModel:new Map()};
}
async function runFixture({fallback=false,preRefusal=false,postGrantFailure=false,boundsMode="valid"}={}){
 const publishedInput=input();let head;
 const publicationAuthority={authority,commitmentKeyId:keyId,privateCommitmentKey:secret};
 const publisher=createDurableRoutePublicationAuthority({...publicationAuthority,query:async(s,p)=>{
  assert.equal(s,V2_SQL.publish);
  head={commitmentKeyId:p[1],commitmentKeyCheck:p[2],publicationRevision:p[5],bindingRevision:p[6],snapshotId:p[7],routeWitnesses:p[8]};
  return [{result:"published"}];
 }});
 assert.equal((await publisher.publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:publishedInput})).ok,true);
 const trace=[],routeLabels=new Map(),claims=new Map();let boundsCalls=0,fetchCalls=0,emitted=0;
 const runtime=createV2NativeRuntime({
  enabled:true,publicationAuthority,loadPublishedInput:async()=>publishedInput,
  enrollments:[{credentialHash:createHash("sha256").update(bearer).digest("hex"),scope}],
  verifyInferenceBearer:async token=>token===bearer,
  query:async(s,p)=>{
    if(s===V2_SQL.restore){trace.push("restore");return [head];}
    if(s===V2_SQL.logicalClaim){trace.push("fence");return [{result:"claimed"}];}
    if(s===V2_SQL.claim){
      const name=routeLabels.get(p[5]);trace.push("claim:"+name);
      if(preRefusal&&name==="1")return [{result:"provider_availability"}];
      claims.set(p[1],{attempt:p[2],quoteDigest:p[3],name});
      return [{result:p[2]}];
    }
    if(s===V2_SQL.grant){const row=claims.get(p[1]);trace.push("grant:"+row.name);assert.equal(row.attempt,p[2]);return [{result:p[2]}];}
    if(s===V2_SQL.lookup){const row=claims.get(p[1]);trace.push("lookup:"+row.name);return [{attempt:row.attempt,quoteDigest:row.quoteDigest}];}
    if(s===V2_SQL.settle){const row=claims.get(p[1]);trace.push("settle:"+row.name);assert.equal(p[7],"succeeded");return [{result:"settled"}];}
    throw Error("unexpected synthetic query");
  },
  requestBounds:async()=>{
    boundsCalls++;trace.push("bounds");
    if(boundsMode==="reject")throw Error("synthetic bounds rejected");
    if(boundsMode==="timeout")return new Promise(resolve=>setTimeout(()=>resolve({inputTokenUpperBound:50,maxOutputTokens:10}),75));
    if(boundsMode==="invalid")return {inputTokenUpperBound:"50",maxOutputTokens:10};
    return {inputTokenUpperBound:50,maxOutputTokens:10};
  },
  resolveContract:async id=>{
    const name=id.routeId===uuid(1)?"1":"2";
    assert.ok(id.routeId===uuid(1)||id.routeId===uuid(2));
    routeLabels.set(id.route,name);trace.push("contract:"+name);
    return {...Object.fromEntries(["route","revision","tariff","providerAccount","credentialGeneration","transportGeneration","adapterId","protocol"].map(k=>[k,id[k]])),authority:"synthetic",
      quotePrepared({requestDigest}){return {requestDigest,maxProviderNano:"10",maxChargeNano:"10"};},
      extractReceipt(){trace.push("receipt:"+name);return {fixture:true};},
      verifyReceipt(raw,context){assert.deepEqual(raw,{fixture:true});trace.push("verify:"+name);return {authority:"synthetic",attempt:context.attempt,quoteDigest:context.quoteDigest,operationHash:context.operationHash,receiptId:"receipt-"+name,providerNano:"5",chargeNano:"5",state:"succeeded"};}
    };
  },
  resolveCredential:async ({identity})=>{trace.push("credential:"+routeLabels.get(identity.route));return "synthetic-no-real-credential";},
  allowUpstream:url=>/^https:\/\/fixture-[12]\.invalid\/v1\/chat\/completions$/.test(url),
  fetchImpl:async (url,options)=>{
    const name=/fixture-([12])/.exec(url)?.[1];assert.ok(name);trace.push("transport:"+name);fetchCalls++;
    assert.equal(JSON.parse(options.body).model,"native-"+name);
    if(postGrantFailure)throw Error("synthetic post-grant failure");
    return new Response(JSON.stringify({id:"fixture-response",choices:[{index:0,message:{role:"assistant",content:"fixture output"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}}),{status:200,headers:{"content-type":"application/json"}});
  },
  readUsage:value=>value.usage,mergeUsage:(_a,b)=>b,maxCallbackMs:50,now:()=>0,
 });
 const result=await runtime.run({authorization:"Bearer "+bearer,operationId:"synthetic-operation-001",protocol,nativeContext:{model,action:null,fallbackAllowed:fallback},
   request:structuredClone(body),deadline:1000,signal:new AbortController().signal,sink:{commit(){emitted++;return true;}}});
 if(boundsMode==="timeout")await new Promise(r=>setTimeout(r,35));
 return {status:result.status,attemptStatuses:result.attempts?.map(a=>a.status)??[],trace,boundsCalls,fetchCalls,emitted,value:result.value?.body?JSON.parse(result.value.body).choices[0].message.content:null};
}
test("initial order unchanged; no weighted activation and exactly one fake response",async()=>{
 const r=await runFixture();
 assert.deepEqual(r,{status:"succeeded",attemptStatuses:["settled"],trace:["restore","bounds","contract:1","fence","claim:1","grant:1","credential:1","transport:1","receipt:1","lookup:1","verify:1","settle:1"],boundsCalls:1,fetchCalls:1,emitted:0,value:"fixture output"});
});
test("fallback denial and safe predispatch allowed path retain exact counts",async()=>{
 const denied=await runFixture({preRefusal:true});
 assert.deepEqual(denied,{status:"all_routes_unavailable",attemptStatuses:["provider_availability"],trace:["restore","bounds","contract:1","fence","claim:1"],boundsCalls:1,fetchCalls:0,emitted:0,value:null});
 const allowed=await runFixture({fallback:true,preRefusal:true});
 assert.deepEqual(allowed,{status:"succeeded",attemptStatuses:["provider_availability","settled"],trace:["restore","bounds","contract:1","contract:2","fence","claim:1","claim:2","grant:2","credential:2","transport:2","receipt:2","lookup:2","verify:2","settle:2"],boundsCalls:1,fetchCalls:1,emitted:0,value:"fixture output"});
 const ordinary=await runFixture({fallback:true});
 assert.equal(ordinary.fetchCalls,1);assert.equal(ordinary.trace.includes("transport:1"),true);assert.equal(ordinary.trace.includes("transport:2"),false);
});
test("post-grant ambiguity never falls back; invalid/rejected/abandoned bound no effect",async()=>{
 const post=await runFixture({fallback:true,postGrantFailure:true});
 assert.deepEqual(post,{status:"non_retryable_attempt",attemptStatuses:["unknown_outcome"],trace:["restore","bounds","contract:1","contract:2","fence","claim:1","grant:1","credential:1","transport:1"],boundsCalls:1,fetchCalls:1,emitted:0,value:null});
 for(const boundsMode of ["invalid","reject","timeout"]){
  const r=await runFixture({fallback:true,boundsMode});
  assert.deepEqual(r,{status:boundsMode==="invalid"?"invalid_request":"authority_unavailable",attemptStatuses:[],trace:["restore","bounds"],boundsCalls:1,fetchCalls:0,emitted:0,value:null});
 }
});
