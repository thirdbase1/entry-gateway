import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {readFile,readdir} from "node:fs/promises";
import {neonConfig} from "@neondatabase/serverless";
import {createV2DatabaseExecutor} from "./database-executor.js";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
import {cleanupTracker} from "./local-ingress-adapter.js";
import {observeConiferNoSpendable} from "./conifer-available-balance.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const mode="isolated-conifer-observer-v1",fakeUrl="postgresql://gw_v2_reconciler:synthetic@fixture.neon.tech/fixture";
const h=c=>c.repeat(64),scope=h("a"),account=h("b"),authority=h("c"),cg=h("d"),tg=h("e"),key="key_"+"A".repeat(26);
const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler"];
const options=()=>({cleanup:cleanupTracker()});
const target=(o,q)=>({scope,operationHash:h(o),attempt:randomUUID(),quoteDigest:h(q),providerAccount:account,expectedKeyId:key,credentialGeneration:cg,transportGeneration:tg,authority:"conifer"});
const ids=t=>[t.scope,t.operationHash,t.attempt,t.quoteDigest];
const claimArgs=t=>[...ids(t),"conifer",h("1"),h("2"),h("3"),h("4"),"paid","5","5",account,key,"named-model",cg,tg];
const scalar=async(sql,query,params=[])=>Object.values((await sql.unsafe(query,params))[0])[0];
async function evidence(attempt){
 const requestId="req_"+"B".repeat(26),witness={providerAccount:account,credentialGeneration:cg,transportGeneration:tg,expectedKeyId:key,observerKeyId:"key_"+"C".repeat(26),sameWorkspace:true,readOnly:true,prepaidOnly:true,ownProviderKeysDisabled:true};
 const receipt={...attempt,source:"provider-http-response",status:402,responseURL:"https://gateway-api.conifer.build/v1/chat/completions",requestId,headerRequestId:requestId,replayed:false,redirected:false,completeBody:true,contentType:"application/json",body:JSON.stringify({error:{type:"invalid_request_error",code:"insufficient_balance",request_id:requestId,message:"synthetic"}})};
 const cleanup=cleanupTracker();const result=await observeConiferNoSpendable({attempt,witness,receipt,cleanup,readCredential:"synthetic-only",signal:new AbortController().signal,fetchImpl:async url=>{
  const response=new Response('{"available_nanousd":0,"month_spent_nanousd":0}',{headers:{"content-type":"application/json"}});Object.defineProperty(response,"url",{value:url});return response;
 }});await cleanup.wait();assert.equal(result.observed,true);return result;
}

test("actual Neon HTTP driver to disposable PostgreSQL via separate reconciler login; one exact lookup/record and no financial effect",{skip:!port,timeout:90000},async()=>{
 assert(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",database:"postgres",ssl:false,max:1,connect_timeout:5};
 const root=postgres(cfg),database="gw_observer_executor_"+randomUUID().replaceAll("-","");const created=[];let db,runtime,reconciler,server,createdDb=false;
 const previousEndpoint=neonConfig.fetchEndpoint,previousFetch=neonConfig.fetchFunction;
 const calls=[];let loseNextRecordAck=false;
 try{
  await root.unsafe("CREATE DATABASE "+database);createdDb=true;
  for(const [i,role] of roles.entries()){await root.unsafe("CREATE ROLE "+role+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(role);}
  db=postgres({...cfg,database});runtime=postgres({...cfg,database,username:"gw_v2_runtime"});reconciler=postgres({...cfg,database,username:"gw_v2_reconciler"});
  await db.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  const source=new URL("../migrations/",import.meta.url);
  for(const f of (await readdir(source)).filter(f=>/^00(0[6-9]|1[0-7])-.*\.sql$/.test(f)).sort())await db.unsafe(await readFile(new URL(f,source),"utf8"));
  assert.equal(await scalar(reconciler,"SELECT session_user"),"gw_v2_reconciler");
  for(const statement of ["SELECT * FROM public.gw_v2_provider_request_bindings","SELECT * FROM public.gw_v2_conifer_observer_enrollment","SELECT * FROM public.gw_v2_operations"])await assert.rejects(reconciler.unsafe(statement),e=>e.code==="42501");
  await db.unsafe("INSERT INTO public.gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,100,100)",[scope]);
  await db.unsafe("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,availability_state,availability_revision,availability_until) VALUES($1,100,'available',1,clock_timestamp()+interval '10 minutes')",[account]);
  await db.unsafe("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_runtime',$1,$2,$3),('gw_v2_reconciler',$1,$2,$3),('gw_v2_publisher',NULL,NULL,$3)",[scope,account,authority]);
  await db.unsafe("INSERT INTO public.gw_v2_conifer_observer_enrollment(account,credential_generation,transport_generation,expected_key_id,lifetime) VALUES($1,$2,$3,$4,1)",[account,cg,tg,key]);
  const lookup=V2_SQL.lookupConiferObserverAttempt,record=V2_SQL.recordConiferNoSpendable,allowed=new Set([lookup,record]);
  server=createServer(async(req,res)=>{
   try{
    assert.equal(req.method,"POST");assert.equal(req.headers["neon-connection-string"],fakeUrl);
    let body="";for await(const data of req)body+=data;
    const {query,params}=JSON.parse(body);assert(allowed.has(query));assert(Array.isArray(params));calls.push({query,params});
    const rows=await reconciler.unsafe(query,params);
    if(query===record&&loseNextRecordAck){loseNextRecordAck=false;req.socket.destroy();return;}
    const fields=rows.columns.map(c=>({name:c.name,dataTypeID:c.type}));
    const raw=rows.map(row=>fields.map(f=>{const value=row[f.name];return value===null?null:typeof value==="boolean"?(value?"t":"f"):String(value);}));
    res.setHeader("content-type","application/json");res.end(JSON.stringify({fields,rows:raw}));
   }catch{res.statusCode=500;res.end("fixture refused");}
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const endpoint=`http://127.0.0.1:${server.address().port}/sql`;
  neonConfig.fetchEndpoint=endpoint;neonConfig.fetchFunction=(url,opts)=>{assert.equal(url,endpoint);return fetch(url,opts);};
  const observer=createV2DatabaseExecutor({enabled:true,mode,connectionString:fakeUrl,maxInflight:1});
  let rejectedWork;const rejectedOwner={cleanup:{track(work){rejectedWork=work;throw Error("synthetic owner declined");}}};
  const claim=t=>scalar(runtime,isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound),claimArgs(t));
  const grant=t=>scalar(runtime,isolatedRoleStatement(V2_SQL.grantReconcilableProviderBound),[...ids(t),cg,tg]);
  const counters=async()=>{
   const b=(await db.unsafe("SELECT provider_held_spent::text,charge_held_spent::text FROM public.gw_v2_budgets WHERE scope=$1",[scope]))[0];
   const p=await scalar(db,"SELECT provider_held_spent::text FROM public.gw_v2_provider_accounts WHERE account=$1",[account]);
   return {...b,accountHeld:p};
  };
  const first=target("5","6");assert.equal(await claim(first),first.attempt);assert.equal(await grant(first),first.attempt);
  const held=await counters();assert.deepEqual(held,{provider_held_spent:"5",charge_held_spent:"5",accountHeld:"5"});
  await assert.rejects(observer.lookupObserverAttempt(first,rejectedOwner),/unconfirmed/);
  assert.equal(await rejectedWork,null);assert.equal(calls.length,0);assert.deepEqual(await counters(),held);
  const asyncOwner={track(work){rejectedWork=work;return Promise.reject(Error("synthetic async owner declined"));}};
  const child=cleanupTracker(asyncOwner);
  await assert.rejects(observer.lookupObserverAttempt(first,{cleanup:child}),/unconfirmed/);
  await rejectedWork;await new Promise(resolve=>setImmediate(resolve));assert.equal(child.pending(),0);await child.wait();
  assert.equal(calls.length,0);
  const tightObserver=createV2DatabaseExecutor({enabled:true,mode,connectionString:fakeUrl,maxInflight:1,timeoutMs:100});
  const late=tightObserver.lookupObserverAttempt(first,options());
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,140);
  await assert.rejects(late,/unconfirmed/);assert.equal(calls.length,0);assert.deepEqual(await counters(),held);
  for(const wrong of [{providerAccount:h("0")},{expectedKeyId:"key_"+"Z".repeat(26)},{credentialGeneration:h("0")},{transportGeneration:h("0")},{scope:h("0")}])assert.equal(await observer.lookupObserverAttempt({...first,...wrong},options()),null);
  const discarded=await observer.lookupObserverAttempt(first,options());
  const discardedEvidence=await evidence(discarded);const beforeRejectedRecord=calls.length;
  await assert.rejects(observer.recordNoSpendable(discarded,discardedEvidence,rejectedOwner),/unconfirmed/);
  assert.equal(await rejectedWork,null);assert.equal(calls.length,beforeRejectedRecord);assert.deepEqual(await counters(),held);
  await assert.rejects(observer.recordNoSpendable(discarded,discardedEvidence,options()),/invalid_query/);
  assert.equal(calls.length,beforeRejectedRecord);
  const firstWitness=await observer.lookupObserverAttempt(first,options());assert.equal(firstWitness.enrollmentLifetime,"1");assert.equal(firstWitness.availabilityRevision,"1");
  const firstEvidence=await evidence(firstWitness);assert.equal(await observer.recordNoSpendable(firstWitness,firstEvidence,options()),"observed");
  assert.equal(await observer.lookupObserverAttempt(first,options()),null);assert.deepEqual(await counters(),held);
  assert.equal(await scalar(db,"SELECT state FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2",ids(first).slice(0,2)),"held");
  assert.equal(await scalar(db,"SELECT dispatch_granted FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2",ids(first).slice(0,2)),true);
  assert.equal(await claim(target("7","8")),"provider_availability");assert.deepEqual(await counters(),held);
  assert.equal(await scalar(db,"SELECT public.gw_v2_set_provider_availability($1,1,'available',clock_timestamp()+interval '10 minutes')",[account]),"updated");
  const next=target("9","a");assert.equal(await claim(next),next.attempt);assert.equal(await grant(next),next.attempt);
  const beforeLost=await counters(),nextWitness=await observer.lookupObserverAttempt(next,options()),nextEvidence=await evidence(nextWitness);assert.equal(nextWitness.availabilityRevision,"2");
  loseNextRecordAck=true;const cleanup=options();await assert.rejects(observer.recordNoSpendable(nextWitness,nextEvidence,cleanup),/unconfirmed/);await cleanup.cleanup.wait();
  const beforeReplay=calls.length;await assert.rejects(observer.recordNoSpendable(nextWitness,nextEvidence,options()),/invalid_query/);assert.equal(calls.length,beforeReplay);
  assert.equal(await observer.lookupObserverAttempt(next,options()),null);assert.deepEqual(await counters(),beforeLost);
  assert.equal(await scalar(db,"SELECT count(*)::int FROM public.gw_v2_provider_request_bindings WHERE observer_until IS NOT NULL"),2);
  assert.equal(calls.filter(c=>c.query===record).length,2);assert.equal(calls.length,12);
 }finally{
  neonConfig.fetchEndpoint=previousEndpoint;neonConfig.fetchFunction=previousFetch;
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  for(const c of [runtime,reconciler,db])if(c)await c.end();if(createdDb)await root.unsafe("DROP DATABASE "+database);for(const role of created.reverse())await root.unsafe("DROP ROLE "+role);await root.end();
 }
});
