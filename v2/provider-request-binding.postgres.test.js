import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";

const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const priorMigrations=[
  [
    "0006-v2-accounting.sql",
    "b03b4fd8fa85295a2f8ede36e552fa0db3570d97"
  ],
  [
    "0007-v2-dispatch-fence.sql",
    "1954d402afa7e67e3fc9c5710c1e9f42d01cee16"
  ],
  [
    "0008-v2-provider-account-cap.sql",
    "de4e28a4e2c702437fa92c5acf0badc37047a53c"
  ]
];

test("staged provider request binding against isolated PostgreSQL", {skip:!port,timeout:90000}, async()=>{
 // Only an explicit disposable loopback cluster; never a production tunnel.
 assert.ok(Number.isInteger(port) && port>1024 && port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER || "postgres")).default;
 const admin=postgres({host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,database:"postgres",max:1,connect_timeout:5});
 const name="gw_v2_binding_fixture_"+randomUUID().replaceAll("-","");
 let created=false;
 try {
 await admin`CREATE DATABASE ${admin(name)}`;
 created=true;
const d=c=>c.repeat(64), id=c=>"req_"+c.repeat(26), key=c=>"key_"+c.repeat(26), account=d('c'), account2=d('d');
const op=(n,over={})=>({scope:d("a"),operationHash:n.toString(16).padStart(64,"0"),attempt:"00000000-0000-0000-0000-"+n.toString(16).padStart(12,"0"),quoteDigest:d("b"),authority:"conifer",providerAccount:account,expectedKey:key("D"),...over});
const config={host:'127.0.0.1',port,database:name,username:'fixture',password:'',ssl:false,max:105,connect_timeout:5,idle_timeout:1};
const s=postgres(config);
const ddlClient=postgres({...config,max:1});
let count=0;const eq=(a,b)=>{assert.deepEqual(a,b);count++};
const call=async (sql,params,client=s)=>(await client.unsafe(sql,params))[0].result;
const args=o=>[o.scope,o.operationHash,o.attempt,o.quoteDigest];
const claim=o=>call("SELECT gw_v2_claim_provider_bound($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14) AS result",[...args(o),o.authority,d('e'),d('f'),d('a'),d('b'),'paid','10','20',o.providerAccount,o.expectedKey]);
const grant=o=>call("SELECT gw_v2_grant_provider_bound($1,$2,$3::uuid,$4) AS result",args(o));
const bind=(o,i=id("A"),opts={},client=s)=>call("SELECT gw_v2_bind_provider_request($1,$2,$3::uuid,$4,$5,$6,$7,$8) AS result",[...args(o),opts.authority??o.authority,opts.account??o.providerAccount,opts.key??o.expectedKey,i],client);
const lookup=async(o,client=s)=>(await client.unsafe("SELECT provider_request_id FROM gw_v2_lookup_provider_request($1,$2,$3::uuid,$4)",args(o)))[0]?.provider_request_id??null;
const start=async o=>{eq(await claim(o),o.attempt);eq(await grant(o),o.attempt)};
const counts=async()=>JSON.parse(JSON.stringify(await s.unsafe("SELECT 'scope' AS kind,scope AS id,provider_held_spent::text AS p,charge_held_spent::text AS c FROM gw_v2_budgets UNION ALL SELECT 'account' AS kind, account AS id,provider_held_spent::text AS p,NULL AS c FROM gw_v2_provider_accounts ORDER BY kind,id")));

const raceBind=async work=>{
 const clients=await Promise.all(work.map(()=>s.reserve()));
 const blocker=await s.reserve();
 let all, blockerOpen=false;
 try {
  const pids=await Promise.all(clients.map(async x=>(await x.unsafe("SELECT pg_backend_pid() AS n"))[0].n));
  eq(new Set(pids).size,work.length);
  assert(pids.every(Number.isInteger));
  await blocker.unsafe('BEGIN');blockerOpen=true;
  await blocker.unsafe('SELECT account FROM gw_v2_provider_accounts WHERE account=$1 FOR UPDATE',[account]);
  all=Promise.all(work.map(([o,i],n)=>bind(o,i,{},clients[n])));
  void all.catch(()=>{});
  let waiting=0;
  for(let n=0;n<100;n++){
   waiting=(await s.unsafe("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid IN ("+pids.join(",")+") AND wait_event_type='Lock'"))[0].n;
   if(waiting===work.length)break;
   await new Promise(r=>setTimeout(r,20));
  }
  eq(waiting,work.length);
  await blocker.unsafe('COMMIT');blockerOpen=false;
  return await all;
 }finally{
  if(blockerOpen)await blocker.unsafe('ROLLBACK').catch(()=>{});
  if(all)await all.catch(()=>{});
  blocker.release();clients.forEach(x=>x.release());
 }
};

try{
 for(const [file,expected] of priorMigrations){
   const sql=await readFile(new URL("../migrations/"+file,import.meta.url),"utf8");
   const bytes=Buffer.from(sql);const hash=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
   eq(hash,expected);await ddlClient.unsafe(sql);
 }
 await s.unsafe("INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES($1,100000),($2,100000)",[account,account2]);
 await s.unsafe("INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,100000,100000),($2,100000,100000)",[d("a"),d("f")]);
 const legacy=op(900);
 const rawClaim=o=>call("SELECT gw_v2_claim($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13) AS result",[...args(o),o.authority,d('e'),d('f'),d('a'),d('b'),'paid','10','20',o.providerAccount]);
 const rawGrant=o=>call("SELECT gw_v2_grant_dispatch($1,$2,$3::uuid,$4) AS result",args(o));
 const rawSettle=(o,receipt,provider,customer,state)=>call("SELECT gw_v2_settle($1,$2,$3::uuid,$4,$5,$6::bigint,$7::bigint,$8) AS result",[...args(o),receipt,String(provider),String(customer),state]);
 eq(await rawClaim(legacy),legacy.attempt);
 const beforeMigration=await counts();
 await ddlClient.unsafe(await readFile(new URL("../migrations/0009-v2-provider-request-binding.sql",import.meta.url),"utf8"));
 await ddlClient.end();
 eq(await counts(),beforeMigration);
 eq((await s.unsafe("SELECT count(*)::int AS n FROM gw_v2_provider_request_bindings"))[0].n,0);
 const publiclyExecutable=await s.unsafe("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE n.nspname='public' AND p.proname IN ('gw_v2_claim_provider_bound','gw_v2_grant_provider_bound','gw_v2_bind_provider_request','gw_v2_lookup_provider_request') AND x.grantee=0 AND x.privilege_type='EXECUTE'");
 eq(publiclyExecutable[0].n,0);
 eq(await claim(legacy),"conflict");eq(await lookup(legacy),null);eq(await grant(legacy),"not_reserved");eq(await rawGrant(legacy),legacy.attempt);
 eq(await rawSettle(legacy,d("3"),3,5,"succeeded"),"settled");eq(await rawSettle(legacy,d("3"),3,5,"succeeded"),"settled");
 const a=op(1);eq(await claim(a),a.attempt);eq(await claim(a),"duplicate");eq(await claim({...a,expectedKey:key("E")}),"conflict");
 eq(await rawGrant(a),"not_reserved");eq(await rawSettle(a,d("4"),0,0,"succeeded"),"unresolved");
 eq(await bind(a),"unresolved");eq(await lookup(a),null);eq(await grant(a),a.attempt);eq(await rawGrant(a),"not_reserved");
 const before=await counts();eq(await bind(a),"bound");eq(await bind(a),"bound");eq(await bind(a,id("B")),"conflict");eq(await lookup(a),id("A"));eq(await rawSettle(a,d("4"),1,2,"succeeded"),"unresolved");eq(await rawSettle(a,d("5"),0,0,"failed_known"),"unresolved");eq(await counts(),before);
 for(const alter of [{scope:d("f")},{operationHash:d("0")},{attempt:op(2).attempt},{quoteDigest:d("e")}]){eq(await bind({...a,...alter}),"unresolved");eq(await lookup({...a,...alter}),null)}
 for(const opts of [{authority:"other"},{account:account2},{key:key("E")}])eq(await bind(a,id("A"),opts),"unresolved");
 eq(await bind(a,"req_bad"),"unresolved");eq(await lookup(a),id("A"));eq(await counts(),before);
 const bindingRead=(await s.unsafe("SELECT * FROM gw_v2_lookup_provider_request($1,$2,$3::uuid,$4)",args(a)))[0];eq(bindingRead,{provider_request_id:id("A"),authority:a.authority,provider_account:a.providerAccount,expected_key_id:a.expectedKey});
 const b=op(2,{scope:d("f"),expectedKey:key("E")});await start(b);eq(await bind(b),"conflict");eq(await lookup(b),null);
 const c=op(3,{providerAccount:account2});await start(c);eq(await bind(c),"bound");
 // Existing refuses before grant; no new route may infer release after grant.
 const refused=op(4);eq(await claim(refused),refused.attempt);
 const r=await call("SELECT gw_v2_settle($1,$2,$3::uuid,$4,$5,0,0,'refused_before_dispatch') AS result",[...args(refused),d("1")]);eq(r,"settled");eq((await grant(refused))===refused.attempt,false);eq(await bind(refused,id("R")),"unresolved");
 const unknown=op(5);await start(unknown);const held=await counts();eq(await lookup(unknown),null);eq((await grant(unknown))===unknown.attempt,false);eq(await call("SELECT gw_v2_settle($1,$2,$3::uuid,$4,$5,0,0,'refused_before_dispatch') AS result",[...args(unknown),d("2")]),"unresolved");eq(await counts(),held);
 // Claim each separate operation then race 100 SQL transactions on one provider ID.
 const contenders=Array.from({length:100},(_,i)=>op(100+i,{scope:d(i%2?"a":"f"),expectedKey:key(i%2?"D":"E")}));
 await Promise.all(contenders.map(start));const beforeRace=await counts();
 const conflictId=id("X");const results=await raceBind(contenders.map(o=>[o,conflictId]));
 eq(results.filter(x=>x==="bound").length,1);eq(results.filter(x=>x==="conflict").length,99);
 const lookups=await Promise.all(contenders.map(o=>lookup(o)));eq(lookups.filter(x=>x===conflictId).length,1);eq(lookups.filter(x=>x===null).length,99);eq(await counts(),beforeRace);
 const single=op(300);await start(single);const beforeSingle=await counts();const ids=[...Array(100)].map((_,i)=>"req_"+(i+1).toString(36).toUpperCase().padStart(26,'0'));
 const rr=await raceBind(ids.map(v=>[single,v]));eq(rr.filter(x=>x==="bound").length,1);eq(rr.filter(x=>x==="conflict").length,99);eq(await lookup(single),ids[rr.indexOf("bound")]);eq(await counts(),beforeSingle);
 // actual commit and physical client close, suppressed app acknowledgement.
 const lost=op(301);await start(lost);const beforeAck=await counts();
 const writer=postgres({...config,max:1});await writer.begin(async tx=>{eq(await bind(lost,id("L"),{},tx),"bound")});await writer.end();
 const reader=postgres({...config,max:1});try{eq(await lookup(lost,reader),id("L"));eq(await bind(lost,id("L"),{},reader),"bound")}finally{await reader.end()}
 eq((await grant(lost))===lost.attempt,false);eq(await counts(),beforeAck);
 const rolled=op(302);await start(rolled);const rb=postgres({...config,max:1});
 try{await rb.begin(async tx=>{eq(await bind(rolled,id("T"),{},tx),"bound");throw Error("synthetic rollback")})}catch(e){eq(e.message,"synthetic rollback")}finally{await rb.end()}
 eq(await lookup(rolled),null);eq((await grant(rolled))===rolled.attempt,false);
 console.log(JSON.stringify({assertions:count,distinctOperations:100,sameOperationContenders:100,oneCrossScopeWinner:1,onePerOperationWinner:1,distinctBackendPidsPerRace:100,observedLockWaitersPerRace:100,commitLostAck:"readback",rollback:"unknown",spendCounters:"unchanged on bind"}));
}finally{await Promise.all([s.end({timeout:5}),ddlClient.end({timeout:5})])}

 }finally{
  try{if(created)await admin`DROP DATABASE ${admin(name)}`}finally{await admin.end({timeout:5})}
 }
});
