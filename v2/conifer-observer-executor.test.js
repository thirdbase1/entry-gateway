import test from "node:test";
import assert from "node:assert/strict";
import {neonConfig} from "@neondatabase/serverless";
import {createV2DatabaseExecutor,createV2DatabaseExecutorFromBindings,createV2FixtureDatabaseExecutor} from "./database-executor.js";
import {V2_SQL} from "./database-statements.js";
import {cleanupTracker} from "./local-ingress-adapter.js";
import {observeConiferNoSpendable,isConiferNoSpendableObservation} from "./conifer-available-balance.js";
const mode="isolated-conifer-observer-v1",url="postgresql://gw_v2_reconciler:synthetic@fixture.neon.tech/fixture";
const h=c=>c.repeat(64),target=Object.freeze({scope:h("a"),operationHash:h("b"),attempt:"11111111-1111-1111-1111-111111111111",quoteDigest:h("c"),providerAccount:h("d"),expectedKeyId:"key_"+"A".repeat(26),credentialGeneration:h("e"),transportGeneration:h("f"),authority:"conifer"});
const row={...target,enrollmentLifetime:"1",availabilityRevision:"0",dispatchGranted:true,state:"held"};
const keys=["scope","operationHash","attempt","quoteDigest","providerAccount","expectedKeyId","credentialGeneration","transportGeneration","enrollmentLifetime","availabilityRevision","authority","dispatchGranted","state"];
const columns=keys.map(name=>[name,name==="dispatchGranted"?16:25]);
const lookupArgs=Object.values(target),recordArgs=[...lookupArgs.slice(0,-1),"1","0","0"];
const reply=(fields,rows)=>new Response(JSON.stringify({fields:fields.map(([name,dataTypeID])=>({name,dataTypeID})),rows}),{headers:{"content-type":"application/json"}});
const lookupReply=(value=row,fields=columns)=>reply(fields,value===null?[]:[keys.map(k=>k==="dispatchGranted"?value[k]===true?"t":"f":value[k])]);
const recordReply=value=>reply([["result",25]],[[value]]);
const withWire=async fn=>{
 const previous=neonConfig.fetchFunction,endpoint=neonConfig.fetchEndpoint;
 try{neonConfig.fetchEndpoint="https://fixture.invalid/sql";return await fn();}
 finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=endpoint;}
};
async function verified(attempt,amount="0"){
 const requestId="req_"+"B".repeat(26);
 const receipt={...attempt,source:"provider-http-response",status:402,responseURL:"https://gateway-api.conifer.build/v1/chat/completions",requestId,headerRequestId:requestId,replayed:false,redirected:false,completeBody:true,contentType:"application/json",body:JSON.stringify({error:{type:"invalid_request_error",code:"insufficient_balance",request_id:requestId,message:"synthetic"}})};
 const witness={providerAccount:attempt.providerAccount,credentialGeneration:attempt.credentialGeneration,transportGeneration:attempt.transportGeneration,expectedKeyId:attempt.expectedKeyId,observerKeyId:"key_"+"C".repeat(26),sameWorkspace:true,readOnly:true,prepaidOnly:true,ownProviderKeysDisabled:true};
 const cleanup=cleanupTracker();let calls=0;
 const r=await observeConiferNoSpendable({attempt,receipt,witness,readCredential:"fixture-read-only",cleanup,signal:new AbortController().signal,fetchImpl:async url=>{
  calls++;const response=new Response('{"available_nanousd":'+amount+',"month_spent_nanousd":1}',{headers:{"content-type":"application/json"}});Object.defineProperty(response,"url",{value:url});return response;
 }});await cleanup.wait();assert.equal(calls,1);return r;
}
const options=()=>({cleanup:cleanupTracker()});
const observer=extra=>createV2DatabaseExecutor({enabled:true,mode,connectionString:url,...extra});

test("observer is explicit operator-only reconciler mode without generic SQL or settlement access",async()=>withWire(async()=>{
 let calls=0,reads=0;neonConfig.fetchFunction=async()=>{calls++;throw Error("no wire");};
 assert.equal(createV2DatabaseExecutor({enabled:false,mode}),null);
 assert.throws(()=>observer({connectionString:url.replace("gw_v2_reconciler","gw_v2_runtime")}),/unconfirmed/);
 assert.throws(()=>createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:mode,get GATEWAY_V2_DATABASE_URL(){reads++;return url;}}),/unconfirmed/);
 assert.equal(reads,0);assert.deepEqual(Object.keys(observer()),["lookupObserverAttempt","recordNoSpendable"]);
 for(const executor of [createV2FixtureDatabaseExecutor({enabled:true,connectionString:url}),createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-reconciler-v1",connectionString:url}),createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-runtime-v1",connectionString:url.replace("gw_v2_reconciler","gw_v2_runtime")}),createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-publisher-v1",connectionString:url.replace("gw_v2_reconciler","gw_v2_publisher")})]){
  await assert.rejects(executor.query(V2_SQL.lookupConiferObserverAttempt,lookupArgs,options()),/invalid_query/);
  await assert.rejects(executor.query(V2_SQL.recordConiferNoSpendable,recordArgs,options()),/invalid_query/);
 }
 assert.equal(calls,0);
}));

test("one exact observer lookup statement, strict metadata and identity, optional empty result and no malformed-wire claims",async()=>withWire(async()=>{
 let calls=0,response=lookupReply();neonConfig.fetchFunction=async(_url,opts)=>{
  calls++;assert.equal(opts.redirect,"manual");assert.deepEqual(JSON.parse(opts.body),{query:V2_SQL.lookupConiferObserverAttempt,params:lookupArgs});return response.clone();
 };
 const db=observer();let getters=0;
 const accessor={...target};Object.defineProperty(accessor,"scope",{get(){getters++;return target.scope;}});
 for(const invalid of [null,{...target,extra:true},Object.assign({},target,{[Symbol()]:1}),accessor,{...target,authority:"other"},{...target,scope:"a"},{...target,operationHash:"b"},{...target,attempt:"bad"},{...target,quoteDigest:"bad"},{...target,providerAccount:"bad"},{...target,expectedKeyId:"bad"},{...target,credentialGeneration:"bad"},{...target,transportGeneration:"bad"}])await assert.rejects(db.lookupObserverAttempt(invalid,options()),/invalid_query/);
 await assert.rejects(db.lookupObserverAttempt(target),/invalid_query/);assert.equal(calls,0);assert.equal(getters,0);
 const witness=await db.lookupObserverAttempt(target,options());assert.deepEqual(witness,row);assert.equal(Object.isFrozen(witness),true);
 response=lookupReply(null);assert.equal(await db.lookupObserverAttempt(target,options()),null);
 for(const [field,value] of Object.entries({scope:h("0"),operationHash:h("0"),attempt:"11111111-1111-1111-1111-111111111112",quoteDigest:h("0"),providerAccount:h("0"),expectedKeyId:"key_"+"Z".repeat(26),credentialGeneration:h("0"),transportGeneration:h("0"),authority:"other",dispatchGranted:false,state:"succeeded",enrollmentLifetime:"0",availabilityRevision:"-1"})){
  response=lookupReply({...row,[field]:value});await assert.rejects(db.lookupObserverAttempt(target,options()),/unconfirmed/);
 }
 for(const bad of [lookupReply({...row,enrollmentLifetime:"9223372036854775808"}),lookupReply({...row,availabilityRevision:"9223372036854775808"}),lookupReply({...row,availabilityRevision:"01"}),lookupReply(row,columns.map(([k,v])=>[k,k==="dispatchGranted"?25:v])),lookupReply(row,[...columns].reverse()),reply(columns,Array(2).fill(keys.map(k=>k==="dispatchGranted"?"t":row[k]))),reply([["unexpected",25]],[])]){
  response=bad;await assert.rejects(db.lookupObserverAttempt(target,options()),/unconfirmed/);
 }
}));

test("record requires exact issued witness, genuine matched verifier evidence, one enum result and no replay",async()=>withWire(async()=>{
 let calls=[],status="observed";neonConfig.fetchFunction=async(_url,opts)=>{
  const sent=JSON.parse(opts.body);calls.push(sent);
  return sent.query===V2_SQL.lookupConiferObserverAttempt?lookupReply():recordReply(status);
 };
 const db=observer(),other=observer(),witness=await db.lookupObserverAttempt(target,options()),evidence=await verified(witness);
 assert.equal(isConiferNoSpendableObservation(evidence),true);assert.equal(evidence.authority,"conifer");
 const plain=Object.freeze({...evidence});assert.equal(isConiferNoSpendableObservation(plain),false);
 for(const invalid of [plain,{...evidence,availableNano:"1"},{...evidence,availableNano:"-0"},{...evidence,availableNano:"1e-324"},{...evidence,availableNano:"-9007199254740992"},{observed:false}])await assert.rejects(db.recordNoSpendable(witness,invalid,options()),/invalid_query/);
 await assert.rejects(db.recordNoSpendable({...witness},evidence,options()),/invalid_query/);
 await assert.rejects(other.recordNoSpendable(witness,evidence,options()),/invalid_query/);
 await assert.rejects(db.recordNoSpendable(witness,evidence),/invalid_query/);
 for(const [field,value] of Object.entries({scope:h("0"),operationHash:h("0"),attempt:"11111111-1111-1111-1111-111111111112",quoteDigest:h("0"),providerAccount:h("0"),expectedKeyId:"key_"+"Z".repeat(26),credentialGeneration:h("0"),transportGeneration:h("0"),enrollmentLifetime:"2",availabilityRevision:"1"})){
  const mismatched=await verified({...witness,[field]:value});assert.equal(mismatched.observed,true);
  await assert.rejects(db.recordNoSpendable(witness,mismatched,options()),/invalid_query/);
 }
 assert.equal(calls.length,1);assert.equal(await db.recordNoSpendable(witness,evidence,options()),"observed");
 assert.deepEqual(calls[1],{query:V2_SQL.recordConiferNoSpendable,params:recordArgs});
 await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/invalid_query/);assert.equal(calls.length,2);
 const second=await db.lookupObserverAttempt(target,options()),negative=await verified(second,"-9007199254740991");status="unresolved";
 assert.equal(await db.recordNoSpendable(second,negative,options()),"unresolved");assert.equal(calls.at(-1).params.at(-1),"-9007199254740991");
 const third=await db.lookupObserverAttempt(target,options()),again=await verified(third);status="settled";
 await assert.rejects(db.recordNoSpendable(third,again,options()),/unconfirmed/);const count=calls.length;
 await assert.rejects(db.recordNoSpendable(third,again,options()),/invalid_query/);assert.equal(calls.length,count);
}));

test("malformed record acknowledgments are unconfirmed, not availability or successful settlement",async()=>withWire(async()=>{
 let calls=0,recordResult;
 neonConfig.fetchFunction=async(_url,opts)=>{calls++;return JSON.parse(opts.body).query===V2_SQL.lookupConiferObserverAttempt?lookupReply():recordResult.clone();};
 const db=observer();
 for(const bad of [reply([["unexpected",25]],[["observed"]]),reply([["result",16]],[["t"]]),reply([["result",25]],[]),reply([["result",25]],[["observed"],["observed"]]),reply([["result",25],["extra",25]],[["observed","hidden"]]),recordReply("duplicate"),recordReply("settled"),recordReply("unknown")]){
  recordResult=bad;const witness=await db.lookupObserverAttempt(target,options()),evidence=await verified(witness);
  await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/unconfirmed/);
  await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/invalid_query/);
 }
 assert.equal(calls,16);
}));

test("observer lost acknowledgment retains actual Neon cleanup ownership and consumes the witness",async()=>withWire(async()=>{
 let calls=0,held=false,finish,signal;neonConfig.fetchFunction=async(_url,opts)=>{
  calls++;const sent=JSON.parse(opts.body);if(held){signal=opts.signal;return new Promise(resolve=>{finish=resolve;});}
  return sent.query===V2_SQL.lookupConiferObserverAttempt?lookupReply():recordReply("observed");
 };
 const db=observer({maxInflight:1,timeoutMs:100}),lookupCleanup=options();held=true;
 await assert.rejects(db.lookupObserverAttempt(target,lookupCleanup),/unconfirmed/);assert.equal(lookupCleanup.cleanup.pending(),1);assert.equal(signal.aborted,true);
 await assert.rejects(db.lookupObserverAttempt(target,options()),/unconfirmed/);assert.equal(calls,1);
 held=false;finish(lookupReply());await lookupCleanup.cleanup.wait();
 const witness=await db.lookupObserverAttempt(target,options()),evidence=await verified(witness),recordCleanup=options();held=true;
 await assert.rejects(db.recordNoSpendable(witness,evidence,recordCleanup),/unconfirmed/);assert.equal(signal.aborted,true);assert.equal(recordCleanup.cleanup.pending(),1);
 await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/invalid_query/);await assert.rejects(db.lookupObserverAttempt(target,options()),/unconfirmed/);assert.equal(calls,3);
 held=false;finish(recordReply("observed"));await recordCleanup.cleanup.wait();assert.equal(calls,3);
}));

test("cleanup registration failure prevents SQL, settles tracked work, releases budget and never replays a record",async()=>withWire(async()=>{
 let calls=0,tracked;
 neonConfig.fetchFunction=async(_url,opts)=>{
  calls++;return JSON.parse(opts.body).query===V2_SQL.lookupConiferObserverAttempt?lookupReply():recordReply("observed");
 };
 const db=observer({maxInflight:1,timeoutMs:100});
 const broken={cleanup:{track(work){tracked=work;throw Error("fixture owner refused registration");}}};
 await assert.rejects(db.lookupObserverAttempt(target,broken),/unconfirmed/);
 assert.equal(await tracked,null);assert.equal(calls,0);
 // The rejection is fully handled, even after the original timeout would
 // have elapsed. A fresh request can immediately use the released slot.
 await new Promise(resolve=>setTimeout(resolve,120));
 const witness=await db.lookupObserverAttempt(target,options());assert.equal(calls,1);
 const evidence=await verified(witness);
 await assert.rejects(db.recordNoSpendable(witness,evidence,broken),/unconfirmed/);
 assert.equal(await tracked,null);assert.equal(calls,1);
 await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/invalid_query/);
 assert.equal(calls,1);
 const fresh=await db.lookupObserverAttempt(target,options());assert.equal(calls,2);
 assert.equal(await db.recordNoSpendable(fresh,await verified(fresh),options()),"observed");assert.equal(calls,3);
}));

test("nested cleanup tracker whose parent rejects ownership does not retain a permanently pending closed gate",async()=>withWire(async()=>{
 let calls=0;neonConfig.fetchFunction=async()=>{calls++;return lookupReply();};
 const db=observer({maxInflight:1,timeoutMs:100});
 const cleanup=cleanupTracker({track(){throw Error("fixture parent refused registration");}});
 await assert.rejects(db.lookupObserverAttempt(target,{cleanup}),/unconfirmed/);
 // Inspect pending before waiting: a broken tracker would spin its wait
 // loop on already-settled promises and starve a timeout.
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(cleanup.pending(),0);await cleanup.wait();assert.equal(calls,0);
 assert(await db.lookupObserverAttempt(target,options()));assert.equal(calls,1);
}));

test("a synchronous stall after cleanup registration cannot start SQL past the deadline",async()=>withWire(async()=>{
 let calls=0;neonConfig.fetchFunction=async()=>{calls++;return lookupReply();};
 const db=observer({maxInflight:1,timeoutMs:100});
 const result=db.lookupObserverAttempt(target,options());
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,140);
 await assert.rejects(result,/unconfirmed/);assert.equal(calls,0);
 assert(await db.lookupObserverAttempt(target,options()));assert.equal(calls,1);
}));

test("async or nonvoid cleanup registration fails closed before SQL or provider read",async()=>withWire(async()=>{
 let calls=0,tracked;
 neonConfig.fetchFunction=async()=>{calls++;return lookupReply();};
 const db=observer({maxInflight:1,timeoutMs:100});
 const asyncRejected={track(work){tracked=work;return Promise.reject(Error("fixture async owner refused"));}};
 const nonvoid={track(work){tracked=work;return true;}};
 for(const cleanup of [asyncRejected,nonvoid,cleanupTracker(asyncRejected)]){
  await assert.rejects(db.lookupObserverAttempt(target,{cleanup}),/unconfirmed/);
  await tracked;assert.equal(calls,0);
  if(cleanup.pending)assert.equal(cleanup.pending(),0);
 }
 const witness=await db.lookupObserverAttempt(target,options());assert.equal(calls,1);
 const evidence=await verified(witness);
 await assert.rejects(db.recordNoSpendable(witness,evidence,{cleanup:asyncRejected}),/unconfirmed/);
 await tracked;assert.equal(calls,1);
 await assert.rejects(db.recordNoSpendable(witness,evidence,options()),/invalid_query/);
 const requestId="req_"+"B".repeat(26);
 const receipt={...witness,source:"provider-http-response",status:402,responseURL:"https://gateway-api.conifer.build/v1/chat/completions",requestId,headerRequestId:requestId,replayed:false,redirected:false,completeBody:true,contentType:"application/json",body:JSON.stringify({error:{type:"invalid_request_error",code:"insufficient_balance",request_id:requestId,message:"synthetic"}})};
 const attestation={providerAccount:witness.providerAccount,credentialGeneration:witness.credentialGeneration,transportGeneration:witness.transportGeneration,expectedKeyId:witness.expectedKeyId,observerKeyId:"key_"+"C".repeat(26),sameWorkspace:true,readOnly:true,prepaidOnly:true,ownProviderKeysDisabled:true};
 let providerReads=0;
 const result=await observeConiferNoSpendable({attempt:witness,receipt,witness:attestation,readCredential:"fixture-read-only",signal:new AbortController().signal,cleanup:asyncRejected,fetchImpl:async()=>{providerReads++;throw Error("unexpected synthetic read");}});
 assert.equal(result.observed,false);await tracked;assert.equal(providerReads,0);
 await new Promise(resolve=>setTimeout(resolve,120));
}));
