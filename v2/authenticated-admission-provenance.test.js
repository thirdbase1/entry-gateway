import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServerAdmissionAuthority,matchesAuthenticatedAdmissionContext} from "./server-admission-authority.js";
const scope="a".repeat(64),syntheticBearer="fixture-only-inference-key",credentialHash=createHash("sha256").update(syntheticBearer).digest("hex");
const request=()=>({authorization:"Bearer "+syntheticBearer,operationId:"synthetic-operation-001",protocol:"openai-chat",request:{model:"fixture"},deadline:123,signal:undefined,sink:{commit(){}},nativeContext:{model:"fixture",action:null,fallbackAllowed:false}});
const tuple=()=>({scope,operationId:"synthetic-operation-001",protocol:"openai-chat",model:"fixture",action:null,fallbackAllowed:false});
const make=(runAuthorized,over={})=>createServerAdmissionAuthority({enrollments:[{credentialHash,scope}],verifyInferenceBearer:async token=>token===syntheticBearer,runAuthorized,...over});
test("only exact authenticated in-flight context and authority match, no copies or changed intent",async()=>{
 let captured;const result={status:"synthetic"};
 const foreign=make(async()=>result);
 const a=make(async ctx=>{
   captured=ctx;
   assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,tuple()),true);
   assert.equal(matchesAuthenticatedAdmissionContext({...ctx},a,tuple()),false);
   assert.equal(matchesAuthenticatedAdmissionContext(ctx,foreign,tuple()),false);
   for(const change of [{scope:"f".repeat(64)},{operationId:"synthetic-operation-002"},{protocol:"openai-responses"},{model:"other"},{action:"other"},{fallbackAllowed:true},{extra:1}])
     assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,{...tuple(),...change}),false);
   assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,{...tuple(),get scope(){throw Error("must not invoke accessor");}}),false);
   const original=ctx.nativeContext;ctx.nativeContext={...original};
   assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,tuple()),false);ctx.nativeContext=original;
   ctx.scope="f".repeat(64);assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,tuple()),false);ctx.scope=scope;
   assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,tuple()),true);
   return result;
 });
 assert.equal(await a.run(request()),result);
 assert.equal(matchesAuthenticatedAdmissionContext(captured,a,tuple()),false);
});
test("failed authentication/validation/callback and nonnative intent do not leave provenance",async()=>{
 let calls=0;const a=make(async()=>{calls++;return {status:"synthetic"};});
 for(const delta of [{authorization:"Bearer unrelated-synthetic-key"},{operationId:"short"},{protocol:"unknown"},{nativeContext:{model:"fixture",action:"wrong",fallbackAllowed:false}}]){
  assert.notEqual((await a.run({...request(),...delta})).status,"synthetic");
 }
 assert.equal(calls,0);
 const denied=make(async()=>{calls++;},{verifyInferenceBearer:async()=>false});
 assert.equal((await denied.run(request())).status,"unauthorized");assert.equal(calls,0);
 let captured;const failed=make(async ctx=>{captured=ctx;assert.equal(matchesAuthenticatedAdmissionContext(ctx,failed,tuple()),true);throw Error("synthetic callback failed");});
 assert.equal((await failed.run(request())).status,"authority_unavailable");
 assert.equal(matchesAuthenticatedAdmissionContext(captured,failed,tuple()),false);
 for(const nativeContext of [undefined,{model:"x".repeat(262),action:null,fallbackAllowed:false}]){
  const legacy=make(async ctx=>{assert.equal(matchesAuthenticatedAdmissionContext(ctx,legacy,tuple()),false);return {status:"synthetic"};});
  assert.equal((await legacy.run({...request(),nativeContext})).status,"synthetic");
 }
});
test("copied native intent remains detached from mutable original",async()=>{
 const raw=request();
 const a=make(async ctx=>{
  raw.nativeContext.model="wrong";raw.nativeContext.fallbackAllowed=true;
  assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,tuple()),true);
  assert.equal(matchesAuthenticatedAdmissionContext(ctx,a,{...tuple(),model:"wrong",fallbackAllowed:true}),false);
  return {status:"synthetic"};
 });
 assert.equal((await a.run(raw)).status,"synthetic");
});
