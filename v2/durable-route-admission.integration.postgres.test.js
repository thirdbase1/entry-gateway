import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {compileTrustedRouteTable} from "./trusted-route-table.js";
import {createServerAdmissionAuthority,createDurableLogicalOperationFence} from "./server-admission-authority.js";
import {createAccountingStore} from "./accounting-store.js";
import {createOrchestrationHarness} from "./orchestration-harness.js";
import {createProviderHealthPolicy,createRouteHealth,decideProviderAttempt,claimProviderHealthAttempt,settleProviderHealthAttempt} from "./provider-health.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const hash=value=>createHash("sha256").update(typeof value==="string"?value:JSON.stringify(value)).digest("hex");
const principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const protocol="openai-chat",modelId="fixture-logical",alias="fixture-alias";
const cap={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const accounts=[hash("fixture-paused"),hash("fixture-empty-credit"),hash("fixture-shared-credit"),hash("fixture-shared-credit")];
const scopes=[hash("fixture-customer-1"),hash("fixture-customer-2")];
const keys=["synthetic-inference-key-customer-1","synthetic-inference-key-customer-2"];
const fixture=()=>{
 const bindings=new Map(),routes=[];
 for(let i=0;i<4;i++){
  const bindingId=`fixture-binding-${i}`,routeId=`12345678-1234-1234-1234-${String(i+1).padStart(12,"0")}`,providerId=`fixture-provider-${i}`;
  const native={routeId,revision:1,provider:providerId,protocol,upstreamBaseURL:`https://fixture-${i}.invalid/v1`,upstreamModel:`fixture-native-${i}`,upstreamApiKeyEnv:`FIXTURE_PRIVATE_REF_${i}`,context_window:100,v2Capabilities:structuredClone(cap),cost:{input:1,output:2,cache_read:0,cache_write:0}};
  bindings.set(bindingId,{providerId,protocol,approvedModels:[{modelId,routeId,revision:1}],contextWindow:100,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates},ready:true,providerAccount:accounts[i],credentialGeneration:hash(`fixture-cred-${i}`),transportGeneration:hash(`fixture-transport-${i}`),nativeRoutes:new Map([[routeId,native]])});
  routes.push({routeId,modelId,bindingId,protocol,enabled:true,priority:i,weight:1,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates}});
 }
 return {principal,publication:{revision:1,bindingRevision:1,routes},bindings,bindingRevision:1,aliasesByModel:new Map([[modelId,[alias]]])};
};

test("durable publication and admitted logical operation compose with actual account exclusions and settlement (fixture only)",{skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const connection={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...connection,database:"postgres",max:1});
 const database="gw_v2_full_boundary_fixture_"+randomUUID().replaceAll("-","");
 let sql,ddl;
 try{
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...connection,database,max:16});ddl=postgres({...connection,database,max:1});
  for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql","0011-v2-logical-operation-fence.sql","0012-v2-route-publication.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
  const authority=hash("fixture-publication-authority"),commitmentKeyId=hash("fixture-publication-key-generation"),privateCommitmentKey=Buffer.alloc(32,81);
  const query=(text,params)=>sql.unsafe(text,params);
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${commitmentKeyId},${publicationCommitmentKeyCheck(authority,privateCommitmentKey)})`;
  const publisher=()=>createDurableRoutePublicationAuthority({authority,commitmentKeyId,privateCommitmentKey,query});
  assert.throws(()=>createDurableRoutePublicationAuthority({authority,commitmentKeyId,query}),/invalid_publication_authority/);
  const source=fixture();
  const published=await publisher().publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:source});
  assert.equal(published.ok,true);
  const wrongGeneration=createDurableRoutePublicationAuthority({authority,commitmentKeyId:hash("wrong-key-generation"),privateCommitmentKey,query});
  assert.equal((await wrongGeneration.restore(source)).code,"publication_mismatch");
  const changed=fixture();changed.bindings.get("fixture-binding-0").nativeRoutes.values().next().value.upstreamModel="changed-target";
  assert.equal((await publisher().restore(changed)).code,"publication_mismatch");
  const restore=async()=>{const witness=await publisher().restore(fixture());assert.equal(witness.ok,true);const table=compileTrustedRouteTable({principal,publicationWitness:witness.publicationWitness});assert.equal(table.ok,true);return table;};
  const tables=await Promise.all([restore(),restore()]);assert.equal(tables[0].snapshotId,tables[1].snapshotId);
  for(const [account,limit] of [[accounts[0],100],[accounts[1],0],[accounts[2],10]])await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES(${account},${limit})`;
  for(const account of [accounts[1],accounts[2]])assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
  for(const scope of scopes)await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scope},100,100)`;
  const dispatches=[],localDenials=[],receipts=new WeakSet();
  const policy=createProviderHealthPolicy();
  const newBoundary=table=>createServerAdmissionAuthority({enrollments:keys.map((key,i)=>({credentialHash:hash(key),scope:scopes[i]})),verifyInferenceBearer:async token=>keys.includes(token),runAuthorized:async context=>{
   const selection=table.select({model:context.request.model,protocol,body:context.request,inputTokenUpperBound:20,maxOutputTokens:10,atMs:0});
   if(!selection.ok)return {status:selection.code};
   const ids=selection.candidates.map(handle=>table.inspect(handle));
   const candidates=ids.map(id=>({snapshotId:id.snapshotId,modelId:id.modelId,protocol:id.protocol,routeKey:id.healthKey,routeRevision:id.routeRevision,routeAuthorityId:id.credentialGeneration,eligible:true,budgetAuthorized:true,configuredFree:id.configuredFree,health:createRouteHealth(id.healthKey,id.credentialGeneration)}));
   const history=[],leases=new Map(),admittedAttempts=new Map(),settledRoutes=new Set();
   const common={requestKey:context.operationId,snapshotId:table.snapshotId,modelId,protocol,freeOnly:false,nowMs:0,deadlineMs:100,maxAttempts:4,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:true,clientConnected:true,downstream:"uncommitted",toolEffects:"none",candidates};
   const durable=createAccountingStore(query);
   const store={...durable,async claim(input){
    const i=ids.findIndex(id=>id.route===input.quote.route);assert.ok(i>=0);const candidate=candidates[i],id=ids[i];
    assert.equal(input.quote.providerAccount,id.providerAccount);assert.equal(input.quote.revision,id.revision);assert.equal(input.quote.tariff,id.tariff);
    const decision=decideProviderAttempt({...common,history},policy);assert.equal(decision.routeKey,id.healthKey);
    const claim=claimProviderHealthAttempt(candidate.health,0,policy);assert.equal(claim.kind,"claimed");candidate.health=claim.state;leases.set(id.route,claim.lease);
    const outcome=await durable.claim(input);
    if(["provider_availability","provider_budget"].includes(outcome)){
     candidate.budgetAuthorized=false;candidate.health=settleProviderHealthAttempt(candidate.health,claim.lease,{kind:"local_excluded",attemptReleased:true},0,policy);
     history.push({requestKey:context.operationId,snapshotId:table.snapshotId,modelId,protocol,freeOnly:false,routeKey:id.healthKey,routeRevision:id.routeRevision,routeAuthorityId:id.credentialGeneration,outcome:"local_excluded",localExclusionReason:outcome,dispatchProofKind:"pre_admission_excluded",dispatchProofId:hash(input.operationHash),grantState:"never_granted",dispatchState:"verified_not_dispatched",attemptReleased:true,charge:"verified_none",providerEffects:"verified_none",downstream:"uncommitted",toolEffects:"none"});
     localDenials.push([context.scope,i,outcome]);
    }
    if(outcome===input.attempt)admittedAttempts.set(input.attempt,id.route);
    return outcome;
   },async settle(input){const result=await durable.settle(input);if(result==="settled"&&input.state==="succeeded"&&admittedAttempts.has(input.attempt))settledRoutes.add(admittedAttempts.get(input.attempt));return result;}};
   const contracts=ids.map((id,i)=>({authority:`fixture-${i}`,route:id.route,revision:id.revision,tariff:id.tariff,providerAccount:id.providerAccount,model:id.modelId,protocol:id.protocol,
    quote:body=>({requestDigest:hash(body),maxProviderNano:"10",maxChargeNano:"20"}),
    async dispatch(body,ctx){const prepared=table.prepare(selection.candidates[i],body);assert.equal(prepared.ok,true);assert.equal(prepared.native.body.model,`fixture-native-${i}`);assert.equal(prepared.identity.providerAccount,id.providerAccount);assert.equal(prepared.identity.credentialGeneration,hash(`fixture-cred-${i}`));assert.equal(prepared.identity.transportGeneration,hash(`fixture-transport-${i}`));assert.equal(prepared.credentialRef,`FIXTURE_PRIVATE_REF_${i}`);dispatches.push([context.scope,i]);const receipt={authority:`fixture-${i}`,attempt:ctx.attempt,quoteDigest:ctx.quote.quoteDigest,operationHash:ctx.operationHash,receiptId:ctx.attempt,state:"succeeded",providerNano:"3",chargeNano:"5"};receipts.add(receipt);return {receipt,value:"synthetic"};},
    verify:async receipt=>receipts.has(receipt)?receipt:null,
    cleanupComplete:async()=>{const candidate=candidates[i],lease=leases.get(id.route);if(lease&&candidate.health.pending.length){if(!settledRoutes.has(id.route))return false;candidate.health=settleProviderHealthAttempt(candidate.health,lease,{kind:"success",attemptReleased:true},0,policy);}return true;},
   }));
   const engine=createOrchestrationHarness({contracts,accountingStore:store,fence:createDurableLogicalOperationFence(query),now:()=>0});
   const result=await engine.run({...context,model:modelId,explicitRoutes:ids.map(id=>id.route),fallbackAllowed:true,mode:"paid"});
   assert.ok(candidates.every(c=>c.health.pending.length===0&&c.health.failures===0));
   return result;
  }});
  const [a,b]=tables.map(newBoundary),body={model:alias,messages:[{role:"user",content:"synthetic"}],max_tokens:10};
  const request=(boundary,key,operationId,requestBody=body)=>boundary.run({authorization:"Bearer "+key,operationId,protocol,request:requestBody,deadline:100,sink:{commit(){throw Error("fixture must not stream");}}});
  assert.equal((await request(a,"synthetic-not-enrolled","fixture-operation-denied")).status,"unauthorized");
  assert.equal((await request(a,hash(keys[0]),"fixture-operation-digest")).status,"unauthorized");
  assert.equal((await request(a,keys[0],"bad")).status,"invalid_request");
  assert.equal((await request(a,keys[0],"fixture-operation-private-model",{...body,model:"fixture-native-2"})).status,"no-compatible-provider");
  assert.equal((await request(a,keys[0],"fixture-operation-private-account",{...body,providerAccount:accounts[2]})).status,"unsupported-request-shape");
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_logical_operations`)[0].n,0);
  const contenders=await Promise.all(Array.from({length:16},(_,i)=>request(i%2?a:b,keys[0],"fixture-operation-once")));
  assert.equal(contenders.filter(r=>r.status==="succeeded").length,1);
  assert.equal(contenders.filter(r=>r.status==="duplicate").length,15);
  assert.deepEqual(dispatches,[[scopes[0],2]]);
  assert.deepEqual(localDenials,[[scopes[0],0,"provider_availability"],[scopes[0],1,"provider_budget"]]);
  const denied=await request(b,keys[1],"fixture-operation-once");assert.equal(denied.status,"all_routes_unavailable");
  assert.deepEqual(localDenials.slice(2),[[scopes[1],0,"provider_availability"],[scopes[1],1,"provider_budget"],[scopes[1],2,"provider_budget"],[scopes[1],3,"provider_budget"]]);
  assert.deepEqual(dispatches,[[scopes[0],2]]); // sibling routes share one cap, no second charge
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_logical_operations`)[0].n,2);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='succeeded'`)[0].n,1);
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${accounts[2]}`)[0].provider_held_spent,"3");
  const persisted=JSON.stringify(await sql`SELECT * FROM gw_v2_publication_route_witnesses`);for(const privateValue of ["FIXTURE_PRIVATE_REF", "fixture-native-", "fixture-0.invalid",privateCommitmentKey.toString("hex")])assert.ok(!persisted.includes(privateValue));
 }finally{if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();}
});
