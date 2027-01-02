import assert from "node:assert/strict";
import {test} from "node:test";
import {createProviderAvailabilityObserver} from "./v2/provider-availability-observation.js";
const scopes={
 "openai-direct-v1":["openai-chat","https://api.openai.com/v1","/chat/completions"],
 "anthropic-direct-v1":["anthropic-messages","https://api.anthropic.com/v1","/messages"],
 "gemini-generate-direct-v1":["gemini-generate","https://generativelanguage.googleapis.com/v1beta","/models/fixture:streamGenerateContent?alt=sse"],
 "deepseek-direct-v1":["openai-chat","https://api.deepseek.com/v1","/chat/completions"],
 "fireworks-nexus-direct-v1":["openai-chat","https://api.fireworks.ai/inference/v1","/chat/completions"],
};
function fixture(profile, status, error, overrides={}) {
 const [protocol,upstreamBaseURL,path]=scopes[profile];
 const binding={profile,protocol,upstreamBaseURL,upstreamModel:"fixture",routeId:"12345678-1234-1234-1234-123456789001",routeRevision:1,providerAccount:"a".repeat(64),credentialGeneration:"b".repeat(64)};
 const body=JSON.stringify({...(profile==="anthropic-direct-v1"?{type:"error"}:{}),error:{message:"SECRET_PROVIDER_MESSAGE",...error}});
 const receipt={...binding,source:"provider-http-response",attemptId:"12345678-1234-1234-1234-123456789002",observedAtMs:1,completeBody:true,redirected:false,status,body,contentType:"application/json",responseURL:upstreamBaseURL+path,...overrides};
 return {binding,receipt,observe:createProviderAvailabilityObserver(binding).observe};
}
const cases=[
 ["openai-direct-v1",429,{type:"insufficient_quota",code:"credit_balance_exhausted"},"provider_credit","balance_exhausted"],
 ...["organization_spend_limit_exceeded","project_spend_limit_exceeded","api_key_spend_limit_exceeded","organization_usage_limit_exceeded"].map(code=>["openai-direct-v1",429,{type:"insufficient_quota",code},"provider_credit","spend_or_usage_limit"]),
 ["openai-direct-v1",429,{type:"rate_limit_error",code:"rate_limit_exceeded"},"rate_limit","rate_limit"],
 ["openai-direct-v1",429,{type:"rate_limit_error",code:"slow_down"},"rate_limit","rate_limit"],
 ["anthropic-direct-v1",402,{type:"billing_error"},"provider_credit","billing_problem"],
 ["anthropic-direct-v1",429,{type:"rate_limit_error",details:{error_code:"enforced_spend_limit_reached"}},"provider_credit","spend_or_usage_limit"],
 ["anthropic-direct-v1",429,{type:"rate_limit_error",details:{error_code:"schema_compilation_rate_limit_exceeded"}},"rate_limit","rate_limit"],
 ["anthropic-direct-v1",401,{type:"authentication_error"},"provider_auth","authentication"],
 ["anthropic-direct-v1",403,{type:"permission_error"},"provider_auth","permission"],
 ["gemini-generate-direct-v1",401,{code:401,status:"UNAUTHENTICATED"},"provider_auth","authentication"],
 ["gemini-generate-direct-v1",403,{code:403,status:"PERMISSION_DENIED"},"provider_auth","permission"],
 ["deepseek-direct-v1",402,{},"provider_credit","balance_exhausted"],
 ["deepseek-direct-v1",401,{},"provider_auth","authentication"],
 ["deepseek-direct-v1",429,{},"rate_limit","rate_limit"],
 ["fireworks-nexus-direct-v1",402,{},"provider_credit","spend_or_usage_limit"],
];
function safe(result) {
 assert.equal(result.allowRetry,false);assert.equal(result.charge,"unknown");assert.equal(result.dispatch,"unknown");
 assert.equal(JSON.stringify(result).includes("SECRET_PROVIDER_MESSAGE"),false);
 assert.equal(Object.isFrozen(result),true);
}
test("documented direct-provider receipts only classify future-route observations",()=>{
 for(const [profile,status,error,disposition,reason] of cases){
   const {observe,receipt,binding}=fixture(profile,status,error,{retryAfter:"12"});
   const result=observe(receipt);
   assert.equal(result.disposition,disposition);assert.equal(result.reason,reason);assert.equal(result.routeRevision,binding.routeRevision);assert.equal(result.providerAccount,binding.providerAccount);
   assert.equal(result.retryAfterMs,disposition==="rate_limit"?12000:undefined);safe(result);
 }
});
test("ambiguous quota, spend, proxy errors, or HTTP status alone do not imply credits or zero charge",()=>{
 for(const [profile,status,error] of [
  ["openai-direct-v1",429,{type:"insufficient_quota"}],
  ["openai-direct-v1",429,{code:"insufficient_quota"}],
  ["openai-direct-v1",429,{type:"rate_limit_error",code:"credit_balance_exhausted"}],
  ["openai-direct-v1",402,{code:"credit_balance_exhausted"}],
  ["openai-direct-v1",429,{message:"rate limit reached"}],
  ["anthropic-direct-v1",400,{type:"invalid_request_error",message:"credit balance too low"}],
  ["anthropic-direct-v1",429,{type:"rate_limit_error"}],
  ["gemini-generate-direct-v1",429,{code:429,status:"RESOURCE_EXHAUSTED"}],
  ["gemini-generate-direct-v1",402,{code:"payment_required",status:"PAYMENT_REQUIRED"}],
  ["gemini-generate-direct-v1",401,{code:403,status:"UNAUTHENTICATED"}],
  ["fireworks-nexus-direct-v1",429,{code:"insufficient_quota"}],
 ]){
   const {observe,receipt}=fixture(profile,status,error);
   const result=observe(receipt);assert.equal(result.disposition,"unknown");safe(result);
 }
});
test("scope, exact protocol and response provenance cannot be reused or redirected",()=>{
 const {binding,receipt,observe}=fixture("openai-direct-v1",429,{code:"credit_balance_exhausted"});
 for(const patch of [
   {source:"client"},{redirected:true},{redirected:undefined},{completeBody:false},{profile:"deepseek-direct-v1"},
   {routeRevision:2},{providerAccount:"c".repeat(64)},{credentialGeneration:"c".repeat(64)},{upstreamModel:"other"},
   {attemptId:"bad"},{observedAtMs:-1},{status:200},{responseURL:"https://api.openai.com.attacker.invalid/v1/chat/completions"},
   {responseURL:"https://api.openai.com/v1/responses"},{responseURL:"https://api.openai.com/v1/chat/completions?key=secret"},
   {contentType:"text/html"},{body:"not-json"},{body:"{}"},{body:"{\"error\":null}"},{body:"x".repeat(32769)},
 ]){const result=observe({...receipt,...patch});assert.equal(result.disposition,"unknown");safe(result);}
 for(const patch of [{upstreamBaseURL:"https://fabric.marin.io/v1"},{upstreamBaseURL:"https://api.openai.com.evil.invalid/v1"},
   {upstreamBaseURL:"http://api.openai.com/v1"},{upstreamBaseURL:"https://api.openai.com/v1?key=secret"},{protocol:"anthropic-messages"},
   {profile:"unknown"},{providerAccount:"raw-secret"}])assert.throws(()=>createProviderAvailabilityObserver({...binding,...patch}),TypeError);
 const gemini=fixture("gemini-generate-direct-v1",403,{code:403,status:"PERMISSION_DENIED"});
 assert.equal(gemini.observe({...gemini.receipt,responseURL:"https://generativelanguage.googleapis.com/v1beta/models/other:streamGenerateContent?alt=sse"}).disposition,"unknown");
 assert.equal(gemini.observe({...gemini.receipt,responseURL:"https://generativelanguage.googleapis.com/v1beta/models/fixture:generateContent"}).disposition,"provider_auth");
});
test("retry-after evidence never authorizes retry and ambiguous dates are omitted",()=>{
 for(const value of ["Wed, 01 Jan 2027 00:00:00 GMT","+1","1, 2","-1","1.5","999999999999999999",undefined]){
   const {observe,receipt}=fixture("openai-direct-v1",429,{code:"rate_limit_exceeded"},{retryAfter:value});
   const result=observe(receipt);assert.equal(result.disposition,"rate_limit");assert.equal(result.retryAfterMs,undefined);safe(result);
 }
 const {observe,receipt}=fixture("openai-direct-v1",429,{code:"rate_limit_exceeded"},{retryAfter:"9999999999"});
 assert.equal(observe(receipt).retryAfterMs,9999999999000);
});
test("10,000 deterministic status/code permutations only exact documented pairings are typed",()=>{
 for(let i=0;i<10000;i++){
   const status=[400,401,402,403,404,408,429,500,503,529][i%10];
   const code=["credit_balance_exhausted","project_spend_limit_exceeded","rate_limit_exceeded","unknown","slow_down"][Math.floor(i/10)%5];
   const {observe,receipt}=fixture("openai-direct-v1",status,{code});
   const result=observe(receipt);
   const expected=status===429?code==="unknown"?"unknown":["rate_limit_exceeded","slow_down"].includes(code)?"rate_limit":"provider_credit":"unknown";
   assert.equal(result.disposition,expected);safe(result);
 }
});
test("direct status-only profiles abstain on contradictory or unverified structured type/code",()=>{
 for(const [profile,status,error] of [
  ["openai-direct-v1",401,{code:"invalid_api_key",type:"insufficient_quota"}],
  ["openai-direct-v1",429,{code:"credit_balance_exhausted",type:"authentication_error"}],
  ["openai-direct-v1",429,{code:"rate_limit_exceeded",type:"insufficient_quota"}],
  ["deepseek-direct-v1",402,{type:"authentication_error",code:"invalid_api_key"}],
  ["fireworks-nexus-direct-v1",402,{type:"authentication_error",code:"invalid_api_key"}],
  ["deepseek-direct-v1",401,{type:"insufficient_quota",code:"credit_balance_exhausted"}],
  ["deepseek-direct-v1",429,{code:"credit_balance_exhausted"}],
  ["deepseek-direct-v1",402,{code:"unrecognized"}],
  ["fireworks-nexus-direct-v1",402,{status:"UNAUTHENTICATED"}],
 ]){
   const {observe,receipt}=fixture(profile,status,error);
   const result=observe(receipt);assert.equal(result.disposition,"unknown");safe(result);
 }
 for(const [profile,status,error,expected] of [
  ["openai-direct-v1",401,{code:"invalid_api_key",type:"invalid_request_error"},"provider_auth"],
  ["deepseek-direct-v1",402,{type:null,code:null},"provider_credit"],
  ["fireworks-nexus-direct-v1",402,{type:null},"provider_credit"],
 ]) {
   const {observe,receipt}=fixture(profile,status,error);
   const result=observe(receipt);assert.equal(result.disposition,expected);safe(result);
 }
});

test("ambiguous duplicate provider JSON never changes future-route health evidence",()=>{
 const samples=[
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"rate_limit_exceeded","code":"credit_balance_exhausted"}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"rate_limit_exceeded","\\u0063ode":"credit_balance_exhausted"}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"rate_limit_exceeded"},"error":{"message":"fixture","code":"credit_balance_exhausted"}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"rate_limit_exceeded","code":"rate_limit_exceeded"}}'],
   ["anthropic-direct-v1",429,'{"type":"error","error":{"message":"fixture","type":"rate_limit_error","details":{"error_code":"schema_compilation_rate_limit_exceeded","error_code":"enforced_spend_limit_reached"}}}'],
   ["gemini-generate-direct-v1",401,'{"error":{"message":"fixture","code":403,"code":401,"status":"UNAUTHENTICATED"}}'],
   ["deepseek-direct-v1",402,'{"error":{"message":"fixture","type":"authentication_error","type":null}}'],
   ["fireworks-nexus-direct-v1",402,'{"error":{"message":"fixture","code":"unrecognized","code":null}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"credit_balance_exhausted","metadata":{"x":1,"x":2}}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"credit_balance_exhausted","metadata":{"__proto__":{}}}}'],
   ["openai-direct-v1",429,'{"error":{"message":"fixture","code":"credit_balance_exhausted","metadata":'+"[".repeat(33)+"0"+"]".repeat(33)+"}}"],
 ];
 for(const [profile,status,body] of samples){
   const {observe,receipt}=fixture(profile,status,{}, {body});
   const result=observe(receipt);
   assert.equal(result.disposition,"unknown");
   safe(result);
 }
});
test("unique nested optional metadata and escaped discriminators remain compatible",()=>{
 const {observe,receipt}=fixture("openai-direct-v1",429,{});
 const body='{"error":{"message":"fixture","\\u0063ode":"rate_limit_exceeded","metadata":[{"x":1},{"x":2}],"type":null}}';
 const result=observe({...receipt,body,retryAfter:"1"});
 assert.equal(result.disposition,"rate_limit");assert.equal(result.retryAfterMs,1000);safe(result);
 for(let depth=0;depth<=28;depth++){
   const body='{"error":{"message":"fixture","code":"credit_balance_exhausted","metadata":'+"[".repeat(depth)+"0"+"]".repeat(depth)+"}}";
   const result=observe({...receipt,body});assert.equal(result.disposition,"provider_credit");safe(result);
 }
});
