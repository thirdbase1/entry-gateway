import test from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";
import { createV2FixtureDatabaseExecutor,createV2DatabaseExecutorFromBindings } from "./database-executor.js";
import { V2_SQL } from "./database-statements.js";
import { cleanupTracker } from "./local-ingress-adapter.js";
const fakeUrl="postgresql://fixture:fixture@fixture.neon.tech/fixture";
const params=["a".repeat(64),"b".repeat(64),"c".repeat(64)];
const response=(v="claimed")=>new Response(JSON.stringify({fields:[{name:"result",dataTypeID:25}],rows:[[v]]}),{headers:{"content-type":"application/json"}});
test("disabled and missing dedicated configuration never opens a database transport",()=>{
 let reads=0;
 assert.equal(createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"0",get GATEWAY_V2_DATABASE_URL(){reads++;throw Error("must not read");}}),null);assert.equal(reads,0);
 assert.throws(()=>createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1"}),/v2_database_unconfirmed/);
 assert.throws(()=>createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_URL:fakeUrl,GATEWAY_METRICS_DATABASE_URL:fakeUrl}),/v2_database_unconfirmed/);
 assert.throws(()=>createV2FixtureDatabaseExecutor({enabled:true,connectionString:fakeUrl,maxInflight:5}),/v2_database_unconfirmed/);
});
test("actual Neon driver executes exactly one fixed query and rejects arbitrary input; fresh bounded ownership despite ignored abort",async()=>{
 const previous=neonConfig.fetchFunction,previousEndpoint=neonConfig.fetchEndpoint;
 let calls=0,signals=[],resolveHeld,hold=false;
 try{
  neonConfig.fetchEndpoint="https://fixture.invalid/sql";
  neonConfig.fetchFunction=async(url,options)=>{
    assert.equal(url,"https://fixture.invalid/sql");calls++;signals.push(options.signal);
    assert.equal(options.redirect,"manual");assert.deepEqual(JSON.parse(options.body),{query:V2_SQL.logicalClaim,params});
    if(hold)return await new Promise(resolve=>{resolveHeld=resolve;});
    return response();
  };
  const db=createV2FixtureDatabaseExecutor({enabled:true,connectionString:fakeUrl,maxInflight:1,timeoutMs:100});
  await assert.rejects(db.query("SELECT 1",[]),/v2_database_invalid_query/);assert.equal(calls,0);
  await assert.rejects(db.query(V2_SQL.logicalClaim,[...params,"excess"]),/v2_database_invalid_query/);assert.equal(calls,0);
  assert.deepEqual(await db.query(V2_SQL.logicalClaim,params),[{result:"claimed"}]);assert.equal(calls,1);
  const cleanup=cleanupTracker();
  hold=true;await assert.rejects(db.query(V2_SQL.logicalClaim,params,{cleanup}),/v2_database_unconfirmed/);assert.equal(calls,2);assert.equal(signals[1].aborted,true);assert.equal(cleanup.pending(),1);
  await assert.rejects(db.query(V2_SQL.logicalClaim,params),/v2_database_unconfirmed/);assert.equal(calls,2); // transport ignored abort, still owns slot
  hold=false;resolveHeld(response());await cleanup.wait();assert.equal(cleanup.pending(),0);
  assert.deepEqual(await db.query(V2_SQL.logicalClaim,params),[{result:"claimed"}]);assert.equal(calls,3);assert.notEqual(signals[2],signals[1]);assert.equal(signals[2].aborted,false);
 }finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=previousEndpoint;}
});
test("provider publication JSONB is one JSON text parameter, no implicit PG array encoding",async()=>{
 const previous=neonConfig.fetchFunction,previousEndpoint=neonConfig.fetchEndpoint;
 try{
  neonConfig.fetchEndpoint="https://fixture.invalid/sql";
  const witness={routeId:"12345678-1234-1234-1234-123456789abc",routeRevision:1,providerAccount:"a".repeat(64),credentialGeneration:"b".repeat(64),transportGeneration:"c".repeat(64),bindingCommitment:"d".repeat(64),transportCommitment:"e".repeat(64)};
  neonConfig.fetchFunction=async(_url,options)=>{const sent=JSON.parse(options.body);assert.equal(sent.query,V2_SQL.publish);assert.deepEqual(JSON.parse(sent.params[8]),[witness]);return response("published");};
  const db=createV2FixtureDatabaseExecutor({enabled:true,connectionString:fakeUrl});
  assert.deepEqual(await db.query(V2_SQL.publish,[...Array(8).fill("fixture"),[witness]]),[{result:"published"}]);
  await assert.rejects(db.query(V2_SQL.publish,[...Array(8).fill("fixture"),[{...witness,privateValue:"must-not-send"}]]),/v2_database_invalid_query/);
 }finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=previousEndpoint;}
});


test("bounded dense args and witnesses reject disguised iterators, getters, holes and extra properties before Neon wire",async()=>{
 const previous=neonConfig.fetchFunction,previousEndpoint=neonConfig.fetchEndpoint;
 let wire=0,iteratorCalls=0,getterCalls=0;
 try{
  neonConfig.fetchEndpoint="https://fixture.invalid/sql";
  neonConfig.fetchFunction=async()=>{wire++;return response();};
  const db=createV2FixtureDatabaseExecutor({enabled:true,connectionString:fakeUrl});
  const custom=[...params];Object.defineProperty(custom,Symbol.iterator,{value:function*(){iteratorCalls++;yield* [...params,"excess"];}});
  const sparse=[...params];delete sparse[1];
  const accessor=[...params];Object.defineProperty(accessor,"1",{get(){getterCalls++;return params[1];}});
  const extra=[...params];Object.defineProperty(extra,"hidden",{value:"unexpected"});
  const symbol=[...params];symbol[Symbol("unknown")]=true;
  for(const args of [custom,sparse,accessor,extra,symbol,new class extends Array{}(...params)])await assert.rejects(db.query(V2_SQL.logicalClaim,args),/v2_database_invalid_query/);
  const witness={routeId:"12345678-1234-1234-1234-123456789abc",routeRevision:1,providerAccount:"a".repeat(64),credentialGeneration:"b".repeat(64),transportGeneration:"c".repeat(64),bindingCommitment:"d".repeat(64),transportCommitment:"e".repeat(64)};
  const fake=[witness];Object.defineProperty(fake,Symbol.iterator,{value:function*(){iteratorCalls++;for(let i=0;i<257;i++)yield witness;}});
  const getter={...witness};Object.defineProperty(getter,"routeRevision",{get(){getterCalls++;return 1;}});
  for(const routes of [fake,Array(257).fill(witness),[witness,witness],[getter]])await assert.rejects(db.query(V2_SQL.publish,[...Array(8).fill("fixture"),routes]),/v2_database_invalid_query/);
  assert.equal(wire,0);assert.equal(iteratorCalls,0);assert.equal(getterCalls,0);
  assert.deepEqual(await db.query(V2_SQL.logicalClaim,params),[{result:"claimed"}]);assert.equal(wire,1);
 }finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=previousEndpoint;}
});

test("actual Neon wire result shapes and exact receipt/grant values fail closed",async()=>{
 const previous=neonConfig.fetchFunction,previousEndpoint=neonConfig.fetchEndpoint;
 let fixtureResponse;
 const reply=(fields,rows)=>new Response(JSON.stringify({fields:fields.map(([name,dataTypeID])=>({name,dataTypeID})),rows}),{headers:{"content-type":"application/json"}});
 try{
  neonConfig.fetchEndpoint="https://fixture.invalid/sql";
  neonConfig.fetchFunction=async()=>fixtureResponse.clone();
  const db=createV2FixtureDatabaseExecutor({enabled:true,connectionString:fakeUrl});
  for(const bad of [reply([["unrelated",25]],[["claimed"]]),reply([["result",25],["extra",25]],[["claimed","hidden"]]),reply([["result",25],["result",25]],[["hidden","claimed"]]),reply([["result",1043]],[["claimed"]]),reply([["result",25]],[]),reply([["result",25]],[["made_up"]]),reply([["result",16]],[["t"]]),reply([["result",25]],[["claimed"],["claimed"]])]){
    fixtureResponse=bad;await assert.rejects(db.query(V2_SQL.logicalClaim,params),/v2_database_unconfirmed/);
  }
  const attempt="12345678-1234-1234-1234-123456789abc",wrong="12345678-1234-1234-1234-123456789abd";
  fixtureResponse=reply([["result",25]],[[wrong]]);await assert.rejects(db.query(V2_SQL.grant,[params[0],params[1],attempt,params[2]]),/v2_database_unconfirmed/);
  fixtureResponse=reply([["result",25]],[[attempt]]);assert.deepEqual(await db.query(V2_SQL.grant,[params[0],params[1],attempt,params[2]]),[{result:attempt}]);
  const lookupFields=[["attempt",25],["quoteDigest",25],["state",25],["dispatchGranted",16]];
  fixtureResponse=reply(lookupFields,[[attempt,params[0],"held","t"]]);await assert.rejects(db.query(V2_SQL.lookup,params),/v2_database_unconfirmed/);
  fixtureResponse=reply(lookupFields,[[attempt,params[2],"succeeded","f"]]);await assert.rejects(db.query(V2_SQL.lookup,params),/v2_database_unconfirmed/);
  fixtureResponse=reply(lookupFields,[[attempt,params[2],"held","t"]]);assert.deepEqual(await db.query(V2_SQL.lookup,params),[{attempt,quoteDigest:params[2],state:"held",dispatchGranted:true}]);
  const restoreFields=[["publicationRevision",25],["bindingRevision",25],["snapshotId",25],["commitmentKeyId",25],["commitmentKeyCheck",25],["routeWitnesses",3802]];
  fixtureResponse=reply(restoreFields,[["1","1",params[0],params[1],params[2],JSON.stringify([{routeId:attempt}])]]);await assert.rejects(db.query(V2_SQL.restore,[params[0]]),/v2_database_unconfirmed/);
  fixtureResponse=reply(restoreFields,[["0","0",null,params[1],params[2],"[]"]]);assert.deepEqual(await db.query(V2_SQL.restore,[params[0]]),[{publicationRevision:"0",bindingRevision:"0",snapshotId:null,commitmentKeyId:params[1],commitmentKeyCheck:params[2],routeWitnesses:[]}]);
 }finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=previousEndpoint;}
});

test("production binding requires explicit isolated runtime mode before reading URL; no generic/direct SQL or mixed role",async()=>{
 const {createV2DatabaseExecutor}=await import("./database-executor.js");
 const mode="isolated-conifer-runtime-v1",url="postgresql://gw_v2_runtime:synthetic@fixture.neon.tech/fixture";
 let reads=0;
 for(const invalidMode of [undefined,"fixture-invoker","isolated-conifer-publisher-v1","isolated-conifer-reconciler-v1","isolated-conifer-observer-v1","__proto__"]){
   assert.throws(()=>createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:invalidMode,get GATEWAY_V2_DATABASE_URL(){reads++;return url;}}),/v2_database_unconfirmed/);
 }
 assert.equal(reads,0);
 const config={GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:mode,GATEWAY_V2_DATABASE_URL:url};
 for(const invalidUrl of [url.replace("gw_v2_runtime","gw_v2_publisher"),url.replace("fixture.neon.tech","fixture.invalid"),url+"?options=-c%20role=gw_v2_ledger_owner",url+"?sslmode=disable",url+"?sslmode=require&sslmode=require"]){
   assert.throws(()=>createV2DatabaseExecutorFromBindings({...config,GATEWAY_V2_DATABASE_URL:invalidUrl}),/v2_database_unconfirmed/);
 }
 assert.throws(()=>createV2DatabaseExecutorFromBindings({...config,GATEWAY_METRICS_DATABASE_URL:url}),/v2_database_unconfirmed/);
 assert.throws(()=>createV2DatabaseExecutor({enabled:true,connectionString:url}),/v2_database_unconfirmed/);
 assert.throws(()=>createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-publisher-v1",connectionString:url}),/v2_database_unconfirmed/);
 const runtime=createV2DatabaseExecutorFromBindings(config);
 for(const statement of [V2_SQL.claim,V2_SQL.grant,V2_SQL.claimProviderBound,V2_SQL.publish,"SELECT 1"])await assert.rejects(runtime.query(statement,[]),/v2_database_invalid_query/);
});
