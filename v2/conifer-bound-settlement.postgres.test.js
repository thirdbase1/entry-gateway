import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { V2_SQL } from "./database-statements.js";
import { createAccountingStore } from "./accounting-store.js";

const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const d=c=>c.repeat(64), key=c=>"key_"+c.repeat(26), id=c=>"req_"+c.repeat(26);
const receipt=providerId=>createHash("sha256").update("entry-v2-receipt:").update(JSON.stringify(["conifer",providerId])).digest("hex");
const acct=d("c"), other=d("d"), legacyAccount=d("e"), scope=d("a"), scope2=d("f");
const op=(n,over={})=>{
 const providerRequestId=id(String(n%10));
 const quote={authority:"conifer",route:d("1"),revision:d("2"),tariff:d("3"),requestDigest:d("4"),mode:"paid",maxProviderNano:"100",maxChargeNano:"100",providerAccount:acct,...over.quote};
 return {scope,operationHash:n.toString(16).padStart(64,"0"),attempt:"00000000-0000-0000-0000-"+n.toString(16).padStart(12,"0"),
   quoteDigest:d("b"),quote,authority:"conifer",providerAccount:quote.providerAccount,expectedKeyId:key("A"),
   nativeModel:"named-model",providerRequestId,receiptHash:receipt(providerRequestId),providerNano:"40",chargeNano:"40",
   state:"succeeded",route:quote.route,revision:quote.revision,tariff:quote.tariff,requestDigest:quote.requestDigest,...over,quote};
};

test("exact named prepaid bound settlement with real PostgreSQL, no generic authority or inferred cost", {skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const config={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,max:32,connect_timeout:5};
 const admin=postgres({...config,database:"postgres",max:1});
 const name="gw_conifer_bound_fixture_"+randomUUID().replaceAll("-","");
 let created=false, s, ddl, assertions=0;
 const eq=(actual,expected)=>{assert.deepEqual(actual,expected);assertions++;};
 const ok=value=>{assert.ok(value);assertions++;};
 try{
   await admin`CREATE DATABASE ${admin(name)}`;created=true;
   s=postgres({...config,database:name});
   ddl=postgres({...config,database:name,max:1});
   const list=[
     "0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql",
     "0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql",
     "0011-v2-logical-operation-fence.sql","0012-v2-route-publication.sql","0013-v2-provider-concurrency.sql",
   ];
   for(const file of list)await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
   await s.unsafe("INSERT INTO gw_v2_provider_accounts(account,provider_cap,unresolved_operation_cap) VALUES($1,10000,2),($2,10000,4),($3,10000,8)",[acct,other,legacyAccount]);
   await s.unsafe("INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,10000,10000),($2,10000,10000)",[scope,scope2]);
   for(const account of [acct,other,legacyAccount])
     eq((await s.unsafe("SELECT gw_v2_set_provider_availability($1,0,'available',clock_timestamp()+interval '30 minutes') AS result",[account]))[0].result,"updated");
   const query=(statement,params)=>s.unsafe(statement,params);
   const store=createAccountingStore(query);
   const counters=async()=>JSON.parse(JSON.stringify(await s.unsafe("SELECT 'scope' AS kind,scope AS id,provider_held_spent::text AS p,charge_held_spent::text AS c FROM gw_v2_budgets UNION ALL SELECT 'account',account,provider_held_spent::text,NULL FROM gw_v2_provider_accounts ORDER BY kind,id")));
   const holdCount=async account=>(await s.unsafe("SELECT count(*)::int AS n FROM gw_v2_operations WHERE provider_account=$1 AND state='held'",[account]))[0].n;
   const readOp=async o=>(await s.unsafe("SELECT state,receipt_hash,provider_actual::text,charge_actual::text,dispatch_granted FROM gw_v2_operations WHERE scope=$1 AND operation_hash=$2",[o.scope,o.operationHash]))[0];
   const old=op(100,{quote:{providerAccount:legacyAccount}});
   const args=o=>[o.scope,o.operationHash,o.attempt,o.quoteDigest];
   const oldClaim=o=>s.unsafe("SELECT gw_v2_claim_provider_bound($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14) AS result",
     [...args(o),o.authority,o.route,o.revision,o.tariff,o.requestDigest,"paid","100","100",o.providerAccount,o.expectedKeyId]).then(r=>r[0].result);
   const oldGrant=o=>s.unsafe("SELECT gw_v2_grant_provider_bound($1,$2,$3::uuid,$4) AS result",args(o)).then(r=>r[0].result);
   const oldBind=o=>s.unsafe("SELECT gw_v2_bind_provider_request($1,$2,$3::uuid,$4,$5,$6,$7,$8) AS result",
     [...args(o),o.authority,o.providerAccount,o.expectedKeyId,o.providerRequestId]).then(r=>r[0].result);
   eq(await oldClaim(old),old.attempt);eq(await oldGrant(old),old.attempt);eq(await oldBind(old),"bound");
   const beforeMigration=await counters();
   await ddl.unsafe(await readFile(new URL("../migrations/0014-v2-conifer-bound-settlement.sql",import.meta.url),"utf8"));
   eq(await counters(),beforeMigration);
   eq((await s.unsafe("SELECT settlement_contract,expected_native_model FROM gw_v2_provider_request_bindings WHERE attempt=$1::uuid",[old.attempt]))[0],{settlement_contract:null,expected_native_model:null});
   eq(await store.claimProviderBound(old),"conflict");eq(await store.lookupProviderRequest(old),null);
   eq(await store.grantProviderBound(old),"not_reserved");eq(await store.bindProviderRequest(old),"unresolved");
   eq(await store.settleProviderBound(old),"unresolved");eq(await counters(),beforeMigration);
   const publicExec=await s.unsafe("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE n.nspname='public' AND p.proname IN ('gw_v2_claim_conifer_bound','gw_v2_grant_conifer_bound','gw_v2_bind_conifer_request','gw_v2_lookup_conifer_request','gw_v2_settle_conifer_bound') AND x.grantee=0 AND x.privilege_type='EXECUTE'");
   eq(publicExec[0].n,0);
   // Paid/pass-through/named route only. None of these creates a hold.
   for(const invalid of [
     op(110,{quote:{mode:"free",maxProviderNano:"0",maxChargeNano:"0"}}),
     op(111,{quote:{maxChargeNano:"101"}}),op(112,{quote:{maxProviderNano:"0",maxChargeNano:"0"}}),
     op(113,{nativeModel:"auto"}),op(114,{nativeModel:"custom-router-trial"}),op(115,{nativeModel:"invalid/model"}),
     op(116,{quote:{authority:"other"}})
   ])eq(await store.claimProviderBound(invalid),"invalid");
   eq(await counters(),beforeMigration);
   const a=op(1),b=op(2),third=op(3);
   eq(await store.claimProviderBound(a),a.attempt);eq(await store.claimProviderBound(a),"duplicate");
   eq(await store.claimProviderBound({...a,nativeModel:"different"}),"conflict");
   eq(await store.claimProviderBound({...a,expectedKeyId:key("B")}),"conflict");
   eq(await store.claimProviderBound(b),b.attempt);
   const reserved=await counters();eq(await holdCount(acct),2);eq(await store.claimProviderBound(third),"provider_capacity");
   eq(await store.settleProviderBound(a),"unresolved");eq(await store.bindProviderRequest(a),"unresolved");
   eq(await store.grantDispatch(a),"not_reserved");eq(await store.grantProviderBound(a),a.attempt);eq(await store.grantProviderBound(a),"not_reserved");
   eq(await store.settleProviderBound(a),"unresolved");eq(await store.lookupProviderRequest(a),null);
   eq(await store.bindProviderRequest(a),"bound");eq(await store.bindProviderRequest(a),"bound");
   eq(await store.bindProviderRequest({...a,providerRequestId:id("Z")}),"conflict");
   eq(await store.lookupProviderRequest(a),{provider_request_id:a.providerRequestId,authority:"conifer",provider_account:acct,expected_key_id:a.expectedKeyId});
   // Generic settlement cannot bypass the new lane before or after terminal state.
   eq(await store.settle(a),"unresolved");
   for(const wrong of [
     {scope:scope2},{operationHash:d("9")},{attempt:third.attempt},{quoteDigest:d("9")},{providerAccount:other},
     {expectedKeyId:key("Z")},{providerRequestId:id("Z"),receiptHash:receipt(id("Z"))},{nativeModel:"another-model"},
     {route:d("9")},{revision:d("9")},{tariff:d("9")},{requestDigest:d("9")},
     {providerNano:"101",chargeNano:"101"},{providerNano:"0",chargeNano:"0"}
   ])eq(await store.settleProviderBound({...a,...wrong}),"unresolved");
   for(const wrong of [
     {receiptHash:d("8")},{providerNano:"1",chargeNano:"2"},{providerNano:"-1",chargeNano:"-1"},
     {state:"failed_known"},{state:"refused_before_dispatch",providerNano:"0",chargeNano:"0"},
     {providerRequestId:"bad"},{nativeModel:"beta-auto"}
   ])eq(await store.settleProviderBound({...a,...wrong}),"invalid");
   eq(await counters(),reserved);eq(await holdCount(acct),2);
   // A verified terminal receipt can settle even when its provider is paused.
   eq((await s.unsafe("SELECT gw_v2_set_provider_availability($1,1,'paused',NULL) AS result",[acct]))[0].result,"updated");
   const winners=await Promise.all(Array.from({length:20},()=>store.settleProviderBound(a)));
   eq(winners,Array(20).fill("settled"));eq(await holdCount(acct),1);
   eq(await readOp(a),{state:"succeeded",receipt_hash:a.receiptHash,provider_actual:"40",charge_actual:"40",dispatch_granted:true});
   const after=await counters();
   const row=(rows,kind,id)=>rows.find(x=>x.kind===kind&&x.id===id);
   eq(BigInt(row(reserved,"account",acct).p)-BigInt(row(after,"account",acct).p),60n);
   eq(BigInt(row(reserved,"scope",scope).p)-BigInt(row(after,"scope",scope).p),60n);
   eq(BigInt(row(reserved,"scope",scope).c)-BigInt(row(after,"scope",scope).c),60n);
   eq(await store.settle(a),"unresolved");eq(await store.settleProviderBound({...a,providerNano:"41",chargeNano:"41"}),"conflict");
   eq(await counters(),after);
   eq(await store.claimProviderBound(third),"provider_availability");
   eq((await s.unsafe("SELECT gw_v2_set_provider_availability($1,2,'available',clock_timestamp()+interval '30 minutes') AS result",[acct]))[0].result,"updated");
   eq(await store.claimProviderBound(third),third.attempt);eq(await holdCount(acct),2);
   // Pre-grant ordinary local refusal is preserved, never after grant.
   eq(await store.settle({...b,state:"refused_before_dispatch",providerNano:"0",chargeNano:"0"}),"settled");
   eq(await store.settle({...b,state:"refused_before_dispatch",providerNano:"0",chargeNano:"0"}),"settled");
   eq(await store.grantProviderBound(b),"not_reserved");eq(await holdCount(acct),1);
   // Another account can bind the same provider ID but global receipt hash
   // uniqueness forbids double settlement. Its unresolved hold remains.
   const cross=op(6,{scope:scope2,quote:{providerAccount:other},providerRequestId:a.providerRequestId,receiptHash:a.receiptHash});
   eq(await store.claimProviderBound(cross),cross.attempt);eq(await store.grantProviderBound(cross),cross.attempt);eq(await store.bindProviderRequest(cross),"bound");
   const crossBefore=await counters();eq(await store.settleProviderBound(cross),"conflict");eq(await counters(),crossBefore);eq(await holdCount(other),1);
   eq((await readOp(cross)).state,"held");
   // Actual commit and close without exposing acknowledgement, then exact replay.
   eq(await store.grantProviderBound(third),third.attempt);eq(await store.bindProviderRequest(third),"bound");
   const writer=postgres({...config,database:name,max:1});
   try { await writer.begin(async tx=>{const txStore=createAccountingStore((sql,params)=>tx.unsafe(sql,params));eq(await txStore.settleProviderBound(third),"settled")}); }
   finally{await writer.end()}
   const replayBefore=await counters();eq(await store.settleProviderBound(third),"settled");eq(await counters(),replayBefore);eq(await holdCount(acct),0);
   // A terminal settlement and competing claims share the same account
   // lock: there can never be two new unresolved holds under cap one.
   await s.unsafe("UPDATE gw_v2_provider_accounts SET unresolved_operation_cap=1 WHERE account=$1",[acct]);
   const race=op(7), contenderA=op(8), contenderB=op(9);
   eq(await store.claimProviderBound(race),race.attempt);eq(await store.grantProviderBound(race),race.attempt);eq(await store.bindProviderRequest(race),"bound");
   const concurrent=await Promise.all([store.settleProviderBound(race),store.claimProviderBound(contenderA),store.claimProviderBound(contenderB)]);
   eq(concurrent[0],"settled");
   ok(concurrent.slice(1).every((v,i)=>v==="provider_capacity"||v===[contenderA,contenderB][i].attempt));
   ok(concurrent.slice(1).filter(v=>v!=="provider_capacity").length<=1);
   eq(await holdCount(acct),concurrent.slice(1).filter(v=>v!=="provider_capacity").length);
   ok(await holdCount(legacyAccount)===1);
   console.log(JSON.stringify({assertions,concurrentExactReplays:winners.length,crossAccountCollision:"held",unknown:"held",zero:"held",legacyBound:"held",settlementClaimRace:concurrent.slice(1).filter(v=>v!=="provider_capacity").length}));
 }finally{
   if(s)await s.end({timeout:5});
   if(ddl)await ddl.end({timeout:5});
   try{if(created)await admin`DROP DATABASE ${admin(name)}`}finally{await admin.end({timeout:5})}
 }
});
