import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServerAdmissionAuthority} from "./server-admission-authority.js";
import {createTrustedRoutePublicationAuthority,compileTrustedRouteTable} from "./trusted-route-table.js";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createNativeSelectionStep,matchesNativeSelectionStep} from "./native-selection-step.js";
import {authority,keyId,scope,inferenceKey,operatorConfig,configBindings,body} from "./operator-authority-fixture-data.js";
const principal={authenticated:true,actorId:"fixture",scopes:["provider-routes:read","provider-routes:write"]};
const expected={inputTokenUpperBound:50,maxOutputTokens:10,atMs:123};
const req=()=>({authorization:"Bearer "+inferenceKey,operationId:"synthetic-operation-001",protocol:"openai-chat",request:structuredClone(body),deadline:1000,sink:{commit(){}},nativeContext:{model:"fixture-alias",action:null,fallbackAllowed:false}});
const capture=({scope,operationId,protocol,request,nativeContext,signal,cleanup})=>Object.freeze({scope,operationId,protocol,request,nativeContext,signal,cleanup});
const make=runAuthorized=>createServerAdmissionAuthority({enrollments:[{credentialHash:createHash("sha256").update(inferenceKey).digest("hex"),scope}],verifyInferenceBearer:async()=>true,runAuthorized});
async function tableFixture(){
 const source=await createWorkerV2AuthoritySource(configBindings(operatorConfig(),{chunked:true}))({authorityId:authority,commitmentKeyId:keyId});
 const input=await source.loadPublishedInput(),published=createTrustedRoutePublicationAuthority().publish(input);
 assert.equal(published.ok,true);
 const witness=published.publicationWitness,table=compileTrustedRouteTable({principal,publicationWitness:witness});
 assert.equal(table.ok,true);return {witness,table};
}
test("same existing estimator promise, exact checked selection and scoped active callback",async()=>{
 const {table,witness}=await tableFixture();let observed,ctxRef,step,calls=0,clock=0,boundedPromise;
 const admission=make(async ctx=>{
   ctxRef=ctx;const captured=capture(ctx),promise=step.requestBounds(ctx,captured);
   assert.equal(promise,boundedPromise);
   const bound=await promise;observed=step.select(ctx,captured,table,witness,promise,bound);
   assert.equal(observed.ok,true);
   assert.equal(observed.candidates.length,1);
   assert.equal(matchesNativeSelectionStep(observed,step,ctx,table,expected),true);
   assert.equal(matchesNativeSelectionStep({...observed},step,ctx,table,expected),false);
   assert.equal(matchesNativeSelectionStep(observed,step,{...ctx},table,expected),false);
   assert.equal(matchesNativeSelectionStep(observed,step,ctx,table,{...expected,atMs:124}),false);
   assert.equal(matchesNativeSelectionStep(observed,step,ctx,table,{...expected,maxOutputTokens:11}),false);
   const direct=table.select({model:"fixture-alias",protocol:"openai-chat",body:ctx.request,...expected});
   assert.equal(matchesNativeSelectionStep(direct,step,ctx,table,expected),false);
   return {status:"synthetic"};
 });
 step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:({request,protocol,model})=>{
  calls++;assert.deepEqual(request,body);assert.equal(protocol,"openai-chat");assert.equal(model,"fixture-alias");
  return {inputTokenUpperBound:50,maxOutputTokens:10};
 },bounded:work=>(boundedPromise=Promise.resolve(work())),now:()=>{clock++;return 123;}});
 assert.equal((await admission.run(req())).status,"synthetic");assert.equal(calls,1);assert.equal(clock,1);
 assert.equal(matchesNativeSelectionStep(observed,step,ctxRef,table,expected),false);
});
test("foreign or substituted bounds/selection/context cannot mint or change existing selection",async()=>{
 const {table,witness}=await tableFixture(),foreign=await tableFixture();let step;
 const admission=make(async ctx=>{
  const captured=capture(ctx),promise=step.requestBounds(ctx,captured),bound=await promise;
  const substituted=step.select(ctx,captured,table,witness,promise,{...bound});
  assert.equal(substituted.ok,true);assert.equal(matchesNativeSelectionStep(substituted,step,ctx,table,expected),false);
  const replay=step.select(ctx,captured,table,witness,promise,bound);
  assert.equal(replay.ok,true);assert.equal(matchesNativeSelectionStep(replay,step,ctx,table,expected),false);
  const p=step.requestBounds(ctx,captured),b=await p,wrong=step.select(ctx,captured,table,foreign.witness,p,b);
  assert.equal(wrong.ok,true);assert.equal(matchesNativeSelectionStep(wrong,step,ctx,table,expected),false);
  const p2=step.requestBounds(ctx,captured),b2=await p2;
  ctx.operationId="changed-operation-0001";
  const changed=step.select(ctx,captured,table,witness,p2,b2);
  assert.equal(changed.ok,true);assert.equal(matchesNativeSelectionStep(changed,step,ctx,table,expected),false);
  return {status:"synthetic"};
 });
 step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:()=>({inputTokenUpperBound:50,maxOutputTokens:10}),bounded:work=>Promise.resolve(work()),now:()=>123});
 assert.equal((await admission.run(req())).status,"synthetic");
});
test("mutable capture cannot brand; bound provenance records actual single-read inputs rather than immutability",async()=>{
 const {table,witness}=await tableFixture();let step,caseId=0,reads=0;
 const admission=make(async ctx=>{
  const captured=capture(ctx),mutable={...captured};
  const p1=step.requestBounds(ctx,mutable),b1=await p1;
  const one=step.select(ctx,mutable,table,witness,p1,b1);assert.equal(one.ok,true);
  assert.equal(matchesNativeSelectionStep(one,step,ctx,table,expected),false);
  caseId=1;const p2=step.requestBounds(ctx,captured),b2=await p2;
  b2.inputTokenUpperBound=49;
  const two=step.select(ctx,captured,table,witness,p2,b2);assert.equal(two.ok,true);
  assert.equal(matchesNativeSelectionStep(two,step,ctx,table,{...expected,inputTokenUpperBound:49}),true);
  assert.equal(matchesNativeSelectionStep(two,step,ctx,table,expected),false);
  caseId=2;const p3=step.requestBounds(ctx,captured),b3=await p3;
  const three=step.select(ctx,captured,table,witness,p3,b3);assert.equal(three.ok,true);
  assert.equal(reads,1);assert.equal(matchesNativeSelectionStep(three,step,ctx,table,expected),true);
  return {status:"synthetic"};
 });
 step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:()=>caseId===2?
  {get inputTokenUpperBound(){reads++;return 50;},maxOutputTokens:10}:{inputTokenUpperBound:50,maxOutputTokens:10},bounded:work=>Promise.resolve(work()),now:()=>123});
 assert.equal((await admission.run(req())).status,"synthetic");
});
test("proxy estimator result uses original single property reads without extra descriptor traps",async()=>{
 const {table,witness}=await tableFixture();let step,descriptors=0,reads=[];
 const makeBound=()=>new Proxy({inputTokenUpperBound:50,maxOutputTokens:10},{
  getOwnPropertyDescriptor(target,k){if(k==="inputTokenUpperBound"){descriptors++;target.inputTokenUpperBound=49;}return Reflect.getOwnPropertyDescriptor(target,k);},
  get(target,k,receiver){if(k==="inputTokenUpperBound"||k==="maxOutputTokens")reads.push(k);return Reflect.get(target,k,receiver);}
 });
 // Original runtime only reads these two properties at selection.
 const original=makeBound();assert.equal(original.inputTokenUpperBound,50);assert.equal(original.maxOutputTokens,10);
 assert.deepEqual(reads,["inputTokenUpperBound","maxOutputTokens"]);reads=[];
 const admission=make(async ctx=>{
  const captured=capture(ctx),promise=step.requestBounds(ctx,captured),bound=await promise;
  const result=step.select(ctx,captured,table,witness,promise,bound);
  assert.equal(result.ok,true);
  assert.equal(matchesNativeSelectionStep(result,step,ctx,table,expected),true);
  assert.equal(matchesNativeSelectionStep(result,step,ctx,table,{...expected,inputTokenUpperBound:49}),false);
  return {status:"synthetic"};
 });
 step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:makeBound,bounded:work=>Promise.resolve(work()),now:()=>123});
 assert.equal((await admission.run(req())).status,"synthetic");
 assert.equal(descriptors,0);assert.deepEqual(reads,["inputTokenUpperBound","maxOutputTokens"]);
});
test("malformed bound keeps original selection failure; rejected or timed-out bounded promise never selects",async()=>{
 const {table,witness}=await tableFixture();
 for(const value of [undefined,{inputTokenUpperBound:"50",maxOutputTokens:10}]){
  let step;
  const admission=make(async ctx=>{
   const captured=capture(ctx),p=step.requestBounds(ctx,captured),bound=await p;
   const result=step.select(ctx,captured,table,witness,p,bound);
   assert.equal(result.ok,false);assert.equal(matchesNativeSelectionStep(result,step,ctx,table,expected),false);
   return {status:"synthetic"};
  });
  step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:()=>value,bounded:work=>Promise.resolve(work()),now:()=>123});
  assert.equal((await admission.run(req())).status,"synthetic");
 }
 for(const kind of ["rejection","timeout"]){
  let step,selected=0;
  const admission=make(async ctx=>{
   const captured=capture(ctx),p=step.requestBounds(ctx,captured);
   const bound=await p;selected++;
   return step.select(ctx,captured,table,witness,p,bound);
  });
  step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:()=>Promise.reject(Error("synthetic rejection")),
   bounded:work=>kind==="rejection"?Promise.resolve().then(work):Promise.reject(Error("synthetic bounded timeout")),now:()=>123});
  assert.equal((await admission.run(req())).status,"authority_unavailable");assert.equal(selected,0);
 }
});
