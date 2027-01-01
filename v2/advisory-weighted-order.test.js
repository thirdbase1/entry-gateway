// Entirely synthetic, in-memory provenance fixtures only. Neither the fake
// DB cohort nor publication acknowledgments establish real authority.
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createWorkerV2Bootstrap} from "./worker-bootstrap.js";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority} from "./durable-route-publication.js";
import {compileTrustedRouteTable} from "./trusted-route-table.js";
import {createServerAdmissionAuthority} from "./server-admission-authority.js";
import {createNativeSelectionStep} from "./native-selection-step.js";
import {createDormantRoutingSeedDeriver} from "./routing-seed.js";
import {createDormantAdvisoryWeightedOrder} from "./advisory-weighted-order.js";
import {V2_SQL} from "./database-statements.js";
import {authority,keyId,keyHex,account,scope,inferenceKey,body,operatorConfig,configBindings,modelId} from "./operator-authority-fixture-data.js";
const hash=v=>createHash("sha256").update(v).digest("hex");
const expected={inputTokenUpperBound:50,maxOutputTokens:10,atMs:123};
const capture=({scope,operationId,protocol,request,nativeContext,signal,cleanup})=>Object.freeze({scope,operationId,protocol,request,nativeContext,signal,cleanup});
const request=()=>({authorization:"Bearer "+inferenceKey,operationId:"synthetic-operation-001",protocol:"openai-chat",request:structuredClone(body),deadline:1000,sink:{commit(){}},nativeContext:{model:body.model,action:null,fallbackAllowed:false}});
function sameAccountConfig(){
 const c=operatorConfig(),routeId="12345678-1234-1234-1234-123456789abd",bindingId="fixture-second-binding";
 const credentialGeneration=hash("second fixture generation"),transportGeneration=hash("second fixture transport");
 const draft={...structuredClone(c.routes[0]),routeId,bindingId,weight:1000};
 const binding={...structuredClone(c.bindings[0]),bindingId,providerId:"fixture-second-provider",credentialGeneration,transportGeneration,approvedModels:[{modelId,routeId,revision:1}]};
 binding.nativeRoutes=[{...binding.nativeRoutes[0],routeId,provider:binding.providerId,upstreamModel:"fixture-second-native",upstreamApiKeyEnv:"GATEWAY_V2_PROVIDER_SECRET_"+credentialGeneration.toUpperCase()}];
 const contract={...structuredClone(c.contracts[0]),routeId};
 Object.assign(contract.profile,{attestationId:hash("second fixture attestation"),expectedKeyId:"key_"+"Z".repeat(26),nativeModel:binding.nativeRoutes[0].upstreamModel});
 Object.assign(contract.profile.prepaidOnlyWitness,{credentialGeneration,expectedKeyId:contract.profile.expectedKeyId,nativeModel:contract.profile.nativeModel});
 c.routes.push(draft);c.bindings.push(binding);c.contracts.push(contract);
 return c;
}
async function fixture(run,{foreignAccount=false}={}){
 const source=await createWorkerV2AuthoritySource(configBindings(sameAccountConfig(),{chunked:true}))({authorityId:authority,commitmentKeyId:keyId}),publishedInput=await source.loadPublishedInput();
 // Synthetic direct publication fixture can carry an independently
 // inconsistent account. The real current source remains single-account;
 // composition must not admit even a valid committed/table-issued sibling.
 if(foreignAccount){
  const alternate=hash("foreign-account-fixture");
  publishedInput.bindings.get("fixture-second-binding").providerAccount=alternate;
  publishedInput.operatorPolicy.contracts[1].profile.prepaidOnlyWitness.providerAccount=alternate;
 }
 const bootstrap=createWorkerV2Bootstrap({bindings:{GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_PUBLICATION_AUTHORITY_ID:authority,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID:keyId,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:keyHex},
  createDatabase:()=>({query(){throw Error("no bootstrap query");},cohort:async()=>({scope,providerAccount:account,authority})}),loadAuthority:async()=>source,installRuntime:async()=>true});
 assert.equal(await bootstrap.ensure(),"installed");
 const cfg={authority,commitmentKeyId:keyId,privateCommitmentKey:Buffer.from(keyHex,"hex")};let head;
 const writer=createDurableRoutePublicationAuthority({...cfg,query:async(s,p)=>{assert.equal(s,V2_SQL.publish);head={commitmentKeyId:p[1],commitmentKeyCheck:p[2],publicationRevision:p[5],bindingRevision:p[6],snapshotId:p[7],routeWitnesses:p[8]};return [{result:"published"}];}});
 assert.equal((await writer.publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:publishedInput})).ok,true);
 const reader=createDurableRoutePublicationAuthority({...cfg,query:async(s)=>{assert.equal(s,V2_SQL.restore);return [head];}});
 const restore=await reader.restore(publishedInput);assert.equal(restore.ok,true);
 const table=compileTrustedRouteTable({principal:publishedInput.principal,publicationWitness:restore.publicationWitness});assert.equal(table.ok,true);
 const foreignReader=createDurableRoutePublicationAuthority({...cfg,query:async()=>[head]});
 const foreignRestore=await foreignReader.restore(publishedInput);assert.equal(foreignRestore.ok,true);
 const otherTable=compileTrustedRouteTable({principal:publishedInput.principal,publicationWitness:foreignRestore.publicationWitness});assert.equal(otherTable.ok,true);
 let config,bridge,step,expired;
 const admission=createServerAdmissionAuthority({enrollments:source.enrollments,verifyInferenceBearer:async value=>value===inferenceKey,runAuthorized:async context=>{
  const captured=capture(context),p=step.requestBounds(context,captured),bound=await p;
  const selection=step.select(context,captured,table,restore.publicationWitness,p,bound);assert.equal(selection.ok,true);
  const input={context,restored:restore,table,selection,selectionBounds:expected};expired=input;
  const advance=async()=>{
   const next=structuredClone(publishedInput);next.publication.revision++;
   const published=await writer.publish({expectedPublicationRevision:1,expectedBindingRevision:1,input:next});
   assert.equal(published.ok,true);
   const restored=await reader.restore(next);assert.equal(restored.ok,true);
  };
  return run({input,bridge,config,foreignRestore,otherTable,step,advance});
 }});
 step=createNativeSelectionStep({admissionAuthority:admission,requestBounds:()=>({inputTokenUpperBound:50,maxOutputTokens:10}),bounded:work=>Promise.resolve(work()),now:()=>123});
 config={bootstrap,admissionAuthority:admission,durableAuthority:reader,selectionStep:step,
  seedDeriver:createDormantRoutingSeedDeriver({routingKey:Buffer.alloc(32,29),authorityId:authority}),scope,providerAccount:account,authority,commitmentKeyId:keyId};
 bridge=createDormantAdvisoryWeightedOrder(config);assert.ok(bridge);
 return {run:()=>admission.run(request()),bridge,config,get expired(){return expired;}};
}
test("dormant exact composition returns existing opaque candidates only, even without fallback permission",async()=>{
 const f=await fixture(({input,bridge})=>{
  const result=bridge.order(input);assert.equal(result.ok,true);assert.equal(result.candidates.length,2);
  assert.deepEqual(bridge.order(input),result);assert.equal(new Set(result.candidates).size,2);
  assert.ok(result.candidates.every(h=>input.selection.candidates.includes(h)));
  assert.equal(JSON.stringify(result),'{"ok":true,"candidates":[{},{}]}');
  assert.equal(input.context.nativeContext.fallbackAllowed,false); // ordering not dispatch
  return {status:"synthetic"};
 });
 assert.equal((await f.run()).status,"synthetic");
 assert.equal(f.bridge.order(f.expired).ok,false);
});
test("wrong prebound authority/cohort/deriver and copied/foreign/expired inputs refuse",async()=>{
 const f=await fixture(({input,bridge,config,foreignRestore,otherTable})=>{
  for(const patch of [{context:{...input.context}},{restored:{...input.restored}},{restored:foreignRestore},{table:{...input.table}},{table:otherTable},{selection:{...input.selection}},{selectionBounds:{...expected,atMs:124}},{selectionBounds:{...expected,inputTokenUpperBound:49}},{extra:1}]){
   assert.equal(bridge.order({...input,...patch}).ok,false);
  }
  input.context.operationId="synthetic-operation-002";assert.equal(bridge.order(input).ok,false);input.context.operationId="synthetic-operation-001";
  const fake={...config,seedDeriver:{derive(){throw Error("must not read fake deriver");}}};assert.equal(createDormantAdvisoryWeightedOrder(fake),null);
  assert.equal(createDormantAdvisoryWeightedOrder({...config,authority:hash("other")}),null);
  assert.equal(createDormantAdvisoryWeightedOrder({...config,scope:hash("other")}),null);
  assert.equal(createDormantAdvisoryWeightedOrder({...config,providerAccount:hash("other")}),null);
  return {status:"synthetic"};
 });
 assert.equal((await f.run()).status,"synthetic");
});
test("exact current selection cannot be substituted by another selection or foreign account",async()=>{
 const normal=await fixture(({input,bridge,config})=>{
  const direct=input.table.select({model:body.model,protocol:"openai-chat",body:input.context.request,...expected});
  assert.equal(direct.ok,true);
  assert.equal(bridge.order({...input,selection:direct}).ok,false);
  const foreignStep=createNativeSelectionStep({admissionAuthority:config.admissionAuthority,requestBounds:()=>({inputTokenUpperBound:50,maxOutputTokens:10}),bounded:work=>Promise.resolve(work()),now:()=>123});
  const other=createDormantAdvisoryWeightedOrder({...config,selectionStep:foreignStep});
  assert.ok(other);assert.equal(other.order(input).ok,false);
  let reads=0;
  Object.defineProperty(input.context.request,"toJSON",{get(){reads++;throw Error("do not read body");}});
  assert.equal(bridge.order(input).ok,true);assert.equal(reads,0);
  // This is historical selection order only, never proof the mutated body
  // is safe for a subsequent runtime prepare or quote.
  return {status:"synthetic"};
 });
 assert.equal((await normal.run()).status,"synthetic");
 const other=await fixture(({input,bridge})=>{
  assert.equal(input.selection.candidates.length,2);
  const ids=input.selection.candidates.map(h=>input.table.inspect(h).providerAccount);
  assert.ok(ids.includes(account)&&ids.includes(hash("foreign-account-fixture")));
  assert.equal(bridge.order(input).ok,false);
  return {status:"synthetic"};
 },{foreignAccount:true});
 assert.equal((await other.run()).status,"synthetic");
});
test("replacing the same local issuer witness refuses stale composition without claiming global freshness",async()=>{
 const f=await fixture(async({input,bridge,advance})=>{
  assert.equal(bridge.order(input).ok,true);
  await advance();
  assert.equal(bridge.order(input).ok,false);
  return {status:"synthetic"};
 });
 assert.equal((await f.run()).status,"synthetic");
});
