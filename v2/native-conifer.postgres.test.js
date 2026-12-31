// Actual native HTTP + Conifer staged contract + disposable PostgreSQL.
// Every upstream URL intercepted by an explicit loopback-only test transport.
import assert from "node:assert/strict";
import {test} from "node:test";
import {createHash,randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {publicationCommitmentKeyCheck,createDurableRoutePublicationAuthority} from "./durable-route-publication.js";
import {compileTrustedRouteTable} from "./trusted-route-table.js";
import {createConiferNamedPrepaidContract} from "./conifer-named-prepaid-contract.js";
import {createConiferReceiptReconciler} from "./conifer-receipt-reconciliation.js";
import {V2_SQL} from "./database-statements.js";
import {createNativeHttpNeonFixture} from "./native-http-neon-fixture.mjs";

const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const viaNeon=process.env.GATEWAY_V2_FIXTURE_NATIVE_CONIFER_NEON==="1";
const hash=x=>createHash("sha256").update(x).digest("hex");
const modelId="fixture-paid-model",alias="fixture-paid-alias",protocol="openai-chat",nativeModel="fixture-conifer-model";
const keyId="key_"+"B".repeat(26),key="synthetic-conifer-prepaid-only",apiKey="synthetic-inference-conifer-only";
const account=hash("conifer-fixture-account"),scope=hash("conifer-fixture-customer");
const routeId="12345678-1234-1234-1234-123456789011",bindingId="fixture-binding",providerId="conifer";
const principal={authenticated:true,actorId:"fixture-conifer-admin",scopes:["provider-routes:read","provider-routes:write"]};
const cap={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:20,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const nativeURL="https://gateway-api.conifer.build/v1/chat/completions";
const body={model:alias,messages:[{role:"user",content:"fixture"}],max_tokens:10};
const fixture=()=>{
 const native={routeId,revision:1,provider:providerId,protocol,upstreamBaseURL:"https://gateway-api.conifer.build/v1",upstreamModel:nativeModel,upstreamApiKeyEnv:"FIXTURE_PREPAID",context_window:100,v2Capabilities:structuredClone(cap),cost:{input:1,output:2,cache_read:0,cache_write:0}};
 const binding={providerId,protocol,approvedModels:[{modelId,routeId,revision:1}],contextWindow:100,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates},ready:true,providerAccount:account,credentialGeneration:hash("conifer-cred"),transportGeneration:hash("conifer-transport"),nativeRoutes:new Map([[routeId,native]])};
 return {principal,publication:{revision:1,bindingRevision:1,routes:[{routeId,modelId,bindingId,protocol,enabled:true,priority:0,weight:1,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates}}]},bindings:new Map([[bindingId,binding]]),bindingRevision:1,aliasesByModel:new Map([[modelId,[alias]]])};
};
test(`actual native Conifer bound cap, one dispatch, persisted receipt and exact posted settlement (${viaNeon?"Neon HTTP wire":"direct SQL"})`,{skip:!port,timeout:90000},async()=>{
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const opts={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...opts,database:"postgres",max:1}),database="gw_v2_conifer_"+randomUUID().replaceAll("-","");
 let sql,ddl,upstream,server,neonFixture;
 const saved={...process.env};
 try{
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...opts,database,max:8});ddl=postgres({...opts,database,max:1});
  for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql","0011-v2-logical-operation-fence.sql","0012-v2-route-publication.sql","0013-v2-provider-concurrency.sql","0014-v2-conifer-bound-settlement.sql","0015-v2-conifer-reconciliation.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
  const authority=hash("conifer-http-authority"),commitmentKeyId=hash("conifer-commitment-key"),privateCommitmentKey=Buffer.alloc(32,93);
  neonFixture=viaNeon?await createNativeHttpNeonFixture(sql):null;
  const query=neonFixture?.query??((text,params)=>sql.unsafe(text,params)),publicationAuthority={authority,commitmentKeyId,privateCommitmentKey};
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${commitmentKeyId},${publicationCommitmentKeyCheck(authority,privateCommitmentKey)})`;
  const published=await createDurableRoutePublicationAuthority({...publicationAuthority,query}).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:fixture()});
  assert.equal(published.ok,true);
  await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scope},10000,10000)`;
  await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap,unresolved_operation_cap) VALUES(${account},10000,10)`;
  assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
  const table=compileTrustedRouteTable({principal,publicationWitness:published.publicationWitness});
  const selected=table.select({model:alias,protocol,body,inputTokenUpperBound:20,maxOutputTokens:10,atMs:Date.now()});
  assert.equal(selected.ok,true);
  const identity=table.inspect(selected.candidates[0]);
  const contract=createConiferNamedPrepaidContract({identity,expectedKeyId:keyId,nativeModel,maxProviderNano:"20",chargePolicy:"provider-pass-through",
   prepaidOnlyWitness:{providerAccount:account,credentialGeneration:identity.credentialGeneration,expectedKeyId:keyId,nativeModel,prepaidOnly:true,ownProviderKeysDisabled:true,namedModelOnly:true}});
  let behavior="success",generic=false,badCredential=false,receiptClosed=false,recoverTimeout=false;
  const posts=[],gets=[],expectedReceipts=new Map();
  upstream=createServer(async(req,res)=>{
   if(req.method==="POST"){
    const chunks=[];for await(const c of req)chunks.push(c);
    const payload=JSON.parse(Buffer.concat(chunks));
    assert.equal(payload.model,nativeModel);assert.equal(req.headers.authorization,"Bearer "+key);
    assert.equal(req.headers["x-conifer-max-cost-nanousd"],"20");assert.match(req.headers["idempotency-key"],/^[a-f0-9-]{36}$/);
    const requestId=behavior==="reuse"?posts[0].requestId:"req_"+String(posts.length+1).padStart(26,"0");
    posts.push({attempt:req.headers["idempotency-key"],requestId,behavior});
    if(behavior!=="reuse")expectedReceipts.set(requestId,{id:requestId,key:keyId,requested:nativeModel,model:nativeModel,provider:"fixture",at_ms:1,settled_at_ms:2,status:200,input_tokens:8,output_tokens:2,
      cost_nanousd:12,charged_nanousd:12,list_cost_nanousd:12,own_key:false,estimated:behavior==="estimated",family:"chat",outcome:"completed",funding:"prepaid",tier:"standard",discount_bps:0,
      lines:[{meter:"input_tokens",units:8,price_nanousd:1000000,cost_nanousd:8},{meter:"output_tokens",units:2,price_nanousd:2000000,cost_nanousd:4}],unpriced:[],attempts:[]});
    res.setHeader("x-conifer-model",nativeModel);
    if(behavior!=="missing")res.setHeader("x-conifer-request-id",requestId);
    if(behavior==="replayed")res.setHeader("x-conifer-replayed","true");
    if(payload.stream){
      res.setHeader("content-type","text/event-stream");
      const prefix={id:"chatcmpl-fixture",object:"chat.completion.chunk",created:1,model:nativeModel};
      res.write("data: "+JSON.stringify({...prefix,choices:[{index:0,delta:{role:"assistant",content:"fixture"},finish_reason:null}]})+"\n\n");
      res.end("data: "+JSON.stringify({...prefix,choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}})+"\n\ndata: [DONE]\n\n");
    }else{res.setHeader("content-type","application/json");res.end(JSON.stringify({choices:[{message:{role:"assistant",content:"fixture"},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}}));}
   }else{
    assert.equal(req.method,"GET");assert.equal(req.headers.authorization,"Bearer "+key);
    const requestId=req.url.split("/").at(-1),receipt=expectedReceipts.get(requestId);
    assert.ok(receipt);gets.push(requestId);
    // The read-only GET must occur only AFTER exact durable binding commit.
    const bound=await sql`SELECT provider_request_id FROM gw_v2_provider_request_bindings WHERE provider_request_id=${requestId}`;
    assert.equal(bound.length,1);
    if(!recoverTimeout&&posts.find(p=>p.requestId===requestId)?.behavior==="timeout"){res.once("close",()=>{receiptClosed=true;});return;}
    res.setHeader("content-type","application/json");res.end(JSON.stringify(receipt));
   }
  });
  upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  const loopback="http://127.0.0.1:"+upstream.address().port;
  for(const k of Object.keys(process.env))delete process.env[k];
  Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:apiKey,METRICS_BEARER_KEY:"synthetic-metrics-key-0123456789",MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"gateway-api.conifer.build",REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0"});
  const mockFetch=async(url,options)=>{
    assert.equal(new URL(url).origin,"https://gateway-api.conifer.build");assert.equal(options.redirect,"manual");
    assert.ok(url===nativeURL||/^https:\/\/gateway-api\.conifer\.build\/v1\/requests\/req_\d{26}$/.test(url));
    const response=await fetch(loopback+new URL(url).pathname,options);
    // Actual local HTTP body/headers/redirect state; only URL reflects the
    // exact configured logical transport, never an external network call.
    Object.defineProperty(response,"url",{value:url});
    return response;
  };
  const mod=await import("../server.js?native-conifer-http-fixture");
  assert.equal(await mod.installGatewayV2NativeRuntime({query,publicationAuthority,loadPublishedInput:fixture,enrollments:[{credentialHash:hash(apiKey),scope}],
   resolveContract:()=>generic?{...contract,authority:"ordinary-synthetic",extractReceipt:()=>null,verifyReceipt:()=>null}:contract,
   resolveCredential:({identity,expectedKeyId})=>({key,providerAccount:account,credentialGeneration:identity.credentialGeneration,expectedKeyId:badCredential?"wrong":expectedKeyId}),requestBounds:()=>({inputTokenUpperBound:20,maxOutputTokens:10}),
   maxCallbackMs:1000,maxProviderHeaderMs:1000,
   fetchImpl:mockFetch}),true);
  server=createServer(mod.default);server.listen(0,"127.0.0.1");await once(server,"listening");
  const request=(id,stream=false)=>fetch("http://127.0.0.1:"+server.address().port+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+apiKey,"idempotency-key":id,"x-entry-provider-fallback":"1"},body:JSON.stringify({...body,...(stream?{stream}: {})})});
  generic=true;assert.equal((await request("fixture-conifer-generic-denied")).status,503);assert.equal(posts.length,0);generic=false;
  const success=await request("fixture-conifer-json-success");assert.equal(success.status,200);assert.equal(success.headers.get("x-conifer-request-id"),null);assert.equal((await success.json()).choices[0].message.content,"fixture");
  assert.equal(posts.length,1);assert.equal(gets.length,1);
  assert.equal((await request("fixture-conifer-json-success")).status,409);assert.equal(posts.length,1);
  const stream=await request("fixture-conifer-stream-good",true);assert.equal(stream.status,200);assert.match(await stream.text(),/\[DONE\]/);assert.equal(gets.length,2);
  behavior="missing";assert.equal((await request("fixture-conifer-missing-bind")).status,503);assert.equal(gets.length,2);
  behavior="estimated";let partial="";
  await assert.rejects(async()=>{const r=await request("fixture-conifer-estimated-stream",true);assert.equal(r.status,200);const reader=r.body.getReader(),decoder=new TextDecoder();for(;;){const {done,value}=await reader.read();if(done)break;partial+=decoder.decode(value,{stream:true});}});
  assert.match(partial,/fixture/);assert.doesNotMatch(partial,/\[DONE\]|"finish_reason":"stop"/);assert.equal(gets.length,3);assert.equal(posts.length,4);
  // Provider must not reuse a receipt across another attempt, even if an
  // otherwise plausible response omits the explicit replay marker.
  behavior="reuse";assert.equal((await request("fixture-conifer-cross-attempt-receipt")).status,503);assert.equal(gets.length,3);
  behavior="replayed";assert.equal((await request("fixture-conifer-replayed-header")).status,503);assert.equal(gets.length,3);
  assert.equal(posts.length,6);
  badCredential=true;assert.equal((await request("fixture-conifer-wrong-key-generation")).status,503);assert.equal(posts.length,6);badCredential=false;
  behavior="timeout";const started=performance.now();assert.equal((await request("fixture-conifer-receipt-timeout")).status,503);assert.ok(performance.now()-started<3000);
  for(let i=0;i<50&&!receiptClosed;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(receiptClosed,true);assert.equal(posts.length,7);assert.equal(gets.length,4);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE authority='conifer' AND state='succeeded' AND provider_actual=12 AND charge_actual=12`)[0].n,2);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE authority='conifer' AND state='held' AND dispatch_granted`)[0].n,6);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_provider_request_bindings WHERE provider_request_id IS NOT NULL`)[0].n,4);
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${account}`)[0].provider_held_spent,"144");
  assert.equal((await sql`SELECT charge_held_spent FROM gw_v2_budgets WHERE scope=${scope}`)[0].charge_held_spent,"144");
  // Reconciliation operates only on exact known request bindings with the
  // generation witness stored at the original claim. No new inference POST.
  const targetFor=async attempt=>{
    const rows=await sql`SELECT scope,operation_hash AS "operationHash",attempt::text,quote_digest AS "quoteDigest" FROM gw_v2_operations WHERE attempt=${attempt}::uuid`;
    assert.equal(rows.length,1);return {...rows[0]};
  };
  const estimated=await targetFor(posts.find(p=>p.behavior==="estimated").attempt);
  const missing=await targetFor(posts.find(p=>p.behavior==="missing").attempt);
  const timed=await targetFor(posts.find(p=>p.behavior==="timeout").attempt);
  const postedId=posts.find(p=>p.behavior==="estimated").requestId;
  await assert.rejects(sql`UPDATE gw_v2_provider_request_bindings SET reconciliation_credential_generation=${hash("unexpected-drift")} WHERE attempt=${estimated.attempt}::uuid`,/immutable_conifer_reconciliation_generation/);
  const heldRow=(await sql`SELECT * FROM gw_v2_operations WHERE attempt=${estimated.attempt}::uuid`)[0];
  const wrongGeneration=hash("wrong-generation");
  assert.equal((await sql`SELECT gw_v2_claim_conifer_reconcilable(${scope},${estimated.operationHash},${randomUUID()}::uuid,${estimated.quoteDigest},'conifer',${heldRow.route},${heldRow.revision},${heldRow.tariff},${heldRow.request_digest},'paid',20,20,${account},${keyId},${nativeModel},${wrongGeneration},${identity.transportGeneration}) AS result`)[0].result,"conflict");
  assert.equal((await sql`SELECT * FROM gw_v2_lookup_conifer_reconcilable_request(${scope},${estimated.operationHash},${estimated.attempt}::uuid,${estimated.quoteDigest},${wrongGeneration},${identity.transportGeneration})`).length,0);
  assert.equal((await sql`SELECT gw_v2_settle_conifer_reconcilable(${scope},${estimated.operationHash},${estimated.attempt}::uuid,${estimated.quoteDigest},'conifer',${account},${keyId},${postedId},${nativeModel},${hash("entry-v2-receipt:"+JSON.stringify(["conifer",postedId]))},12,12,'succeeded',${heldRow.route},${heldRow.revision},${heldRow.tariff},${heldRow.request_digest},${wrongGeneration},${identity.transportGeneration}) AS result`)[0].result,"unresolved");
  assert.equal((await sql`SELECT state FROM gw_v2_operations WHERE attempt=${estimated.attempt}::uuid`)[0].state,"held");
  const options={enabled:true,query,resolveHistoricalContract:({identity:requested,expectedKeyId,nativeModel:requestedModel})=>{
    assert.equal(requested.credentialGeneration,identity.credentialGeneration);assert.equal(requested.transportGeneration,identity.transportGeneration);
    assert.equal(expectedKeyId,keyId);assert.equal(requestedModel,nativeModel);return contract;
  },resolveCredential:({identity:requested,expectedKeyId})=>({key,providerAccount:requested.providerAccount,credentialGeneration:requested.credentialGeneration,expectedKeyId}),
  fetchImpl:mockFetch,timeoutMs:2000,maxActive:1};
  assert.equal(createConiferReceiptReconciler({enabled:false,get query(){throw Error("must not access");}}),null);
  const reconciler=createConiferReceiptReconciler(options),initialGets=gets.length;
  for(const target of [missing,{...estimated,scope:hash("wrong-scope")},{...estimated,attempt:randomUUID()},{...estimated,quoteDigest:hash("wrong-quote")}])
    assert.equal((await reconciler.reconcile(target)).status,"unresolved");
  assert.equal(gets.length,initialGets);
  const rotatedIdentity={...identity,credentialGeneration:hash("rotated-credential-generation")};
  const rotated=createConiferNamedPrepaidContract({identity:rotatedIdentity,expectedKeyId:keyId,nativeModel,maxProviderNano:"20",chargePolicy:"provider-pass-through",
   prepaidOnlyWitness:{providerAccount:account,credentialGeneration:rotatedIdentity.credentialGeneration,expectedKeyId:keyId,nativeModel,prepaidOnly:true,ownProviderKeysDisabled:true,namedModelOnly:true}});
  assert.equal((await createConiferReceiptReconciler({...options,resolveHistoricalContract:()=>rotated}).reconcile(estimated)).status,"unresolved");
  assert.equal((await createConiferReceiptReconciler({...options,resolveCredential:()=>({key,providerAccount:account,credentialGeneration:identity.credentialGeneration,expectedKeyId:"wrong"})}).reconcile(estimated)).status,"unresolved");
  assert.equal(gets.length,initialGets);
  assert.equal((await reconciler.reconcile(estimated)).status,"unresolved"); // estimated receipt remains held
  assert.equal(gets.length,initialGets+1);
  expectedReceipts.get(postedId).estimated=false;
  let lost=true;
  const lostAck=createConiferReceiptReconciler({...options,query:async(text,params,meta)=>{
    const result=await query(text,params,meta);
    if(lost&&text===V2_SQL.settleReconcilableProviderBound){lost=false;throw Error("synthetic lost settlement acknowledgement");}
    return result;
  }});
  assert.equal((await lostAck.reconcile(estimated)).status,"unresolved");
  assert.equal((await sql`SELECT state FROM gw_v2_operations WHERE attempt=${estimated.attempt}::uuid`)[0].state,"succeeded");
  // A restarted reconciler recognizes the committed debit without another
  // provider GET, even if historical credentials are unavailable now.
  const restarted=createConiferReceiptReconciler({...options,resolveHistoricalContract:()=>{throw Error("must not reload a settled contract");},resolveCredential:()=>{throw Error("must not resolve settled credential");}});
  assert.equal((await restarted.reconcile(estimated)).status,"already_recorded");
  assert.equal(gets.length,initialGets+2);
  // A prior 0014 claim without the original generation witness cannot be
  // upgraded by a later duplicate or reconciled using today's credentials.
  const q=await sql`SELECT * FROM gw_v2_operations WHERE attempt=${estimated.attempt}::uuid`;
  const old={scope,operationHash:hash("legacy-unmarked-conifer"),attempt:randomUUID(),quoteDigest:q[0].quote_digest};
  const o=q[0],oldReq="req_"+"9".repeat(26);
  assert.equal((await sql`SELECT gw_v2_claim_conifer_bound(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},'conifer',${o.route},${o.revision},${o.tariff},${o.request_digest},'paid',20,20,${account},${keyId},${nativeModel}) AS result`)[0].result,old.attempt);
  assert.equal((await sql`SELECT gw_v2_claim_conifer_reconcilable(${scope},${old.operationHash},${randomUUID()}::uuid,${old.quoteDigest},'conifer',${o.route},${o.revision},${o.tariff},${o.request_digest},'paid',20,20,${account},${keyId},${nativeModel},${identity.credentialGeneration},${identity.transportGeneration}) AS result`)[0].result,"conflict");
  assert.equal((await sql`SELECT gw_v2_grant_conifer_bound(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest}) AS result`)[0].result,old.attempt);
  assert.equal((await sql`SELECT gw_v2_bind_conifer_request(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},'conifer',${account},${keyId},${oldReq}) AS result`)[0].result,"bound");
  assert.equal((await sql`SELECT gw_v2_grant_conifer_reconcilable(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},${identity.credentialGeneration},${identity.transportGeneration}) AS result`)[0].result,"not_reserved");
  assert.equal((await sql`SELECT gw_v2_bind_conifer_reconcilable(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},'conifer',${account},${keyId},${oldReq},${identity.credentialGeneration},${identity.transportGeneration}) AS result`)[0].result,"unresolved");
  assert.equal((await sql`SELECT * FROM gw_v2_lookup_conifer_reconcilable_request(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},${identity.credentialGeneration},${identity.transportGeneration})`).length,0);
  assert.equal((await sql`SELECT gw_v2_settle_conifer_reconcilable(${scope},${old.operationHash},${old.attempt}::uuid,${old.quoteDigest},'conifer',${account},${keyId},${oldReq},${nativeModel},${hash('old-receipt')},1,1,'succeeded',${o.route},${o.revision},${o.tariff},${o.request_digest},${identity.credentialGeneration},${identity.transportGeneration}) AS result`)[0].result,"unresolved");
  assert.equal((await reconciler.reconcile(old)).status,"unresolved");assert.equal(gets.length,initialGets+2);
  // Ignore cancellation until the transport actually settles: the bounded
  // reconciliation returns unresolved and retains its only local slot.
  let releaseLate,lateStarted;
  const startedLate=new Promise(resolve=>{lateStarted=resolve;});
  const held=createConiferReceiptReconciler({...options,timeoutMs:100,fetchImpl:(_url,_init)=>new Promise(resolve=>{releaseLate=()=>resolve(new Response("",{status:503}));lateStarted();})});
  const heldWork=held.reconcile(timed);await Promise.race([startedLate,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error("late GET did not start")),2000);timer.unref?.();})]);
  assert.equal((await heldWork).status,"unresolved");assert.equal((await held.reconcile(timed)).status,"busy");
  releaseLate();await new Promise(r=>setTimeout(r,10));
  assert.equal((await held.reconcile(missing)).status,"unresolved");
  recoverTimeout=true;
  // Two independent read-only workers may observe one terminal debit.
  // The existing SQL bound settle is idempotent even across instances.
  const beforeParallel=gets.length;
  const outcomes=await Promise.all([createConiferReceiptReconciler(options).reconcile(timed),createConiferReceiptReconciler(options).reconcile(timed)]);
  assert.ok(outcomes.every(x=>["recorded","already_recorded"].includes(x.status)));
  assert.ok(outcomes.some(x=>x.status==="recorded"));
  assert.ok(gets.length-beforeParallel>=1&&gets.length-beforeParallel<=2);
  assert.equal(posts.length,7); // reconciliation never sends inference
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='succeeded' AND provider_actual=12 AND charge_actual=12`)[0].n,4);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='held'`)[0].n,5);
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${account}`)[0].provider_held_spent,"148");
  assert.equal((await sql`SELECT charge_held_spent FROM gw_v2_budgets WHERE scope=${scope}`)[0].charge_held_spent,"148");
  if(viaNeon)assert.ok(neonFixture.calls()>40);
 }finally{
  if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
  if(upstream){upstream.closeAllConnections();await new Promise(r=>upstream.close(r));}
  if(neonFixture)await neonFixture.close();if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();
  for(const k of Object.keys(process.env))delete process.env[k];Object.assign(process.env,saved);
 }
});
