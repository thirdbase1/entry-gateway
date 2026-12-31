import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createAccountingStore } from "./accounting-store.js";
import { createOrchestrationHarness } from "./orchestration-harness.js";
import { createDurableLogicalOperationFence, createServerAdmissionAuthority } from "./server-admission-authority.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const hash=v=>createHash("sha256").update(v).digest("hex");
const jsonHash=v=>hash(JSON.stringify(v));
const fakeKey=n=>"synthetic-inference-key-"+n;
const scope1=hash("synthetic-scope-1"),scope2=hash("synthetic-scope-2");
const key1=fakeKey(1),key2=fakeKey(2),key3=fakeKey(3),revoked=fakeKey(4);
const enrollments=[{credentialHash:hash(key1),scope:scope1},{credentialHash:hash(key2),scope:scope1},{credentialHash:hash(key3),scope:scope2},{credentialHash:hash(revoked),scope:scope2}];
const verifyInferenceBearer=async value=>[key1,key2,key3].includes(value);
const base={operationId:"synthetic-operation-01",protocol:"openai-chat",request:{model:"demo",messages:[{role:"user",content:"fixture"}]},deadline:Date.now()+60000,sink:{commit(){throw Error("unexpected fixture stream");}}};

test("authority is exact server enrollment, not caller scope, raw digest or admin identity",async()=>{
  const seen=[];
  const boundary=createServerAdmissionAuthority({enrollments,verifyInferenceBearer,runAuthorized:async value=>{seen.push(value);return {status:"ok"};}});
  for(const token of ["",hash(key1),revoked,"synthetic-admin-credential","synthetic-metrics-credential"])assert.equal((await boundary.run({...base,authorization:"Bearer "+token})).status,"unauthorized");
  assert.equal((await boundary.run({...base,authorization:"Bearer "+key1,scope:scope2,providerAccount:hash("fake")})).status,"ok");
  assert.equal(seen[0].scope,scope1);assert.equal(Object.hasOwn(seen[0],"authorization"),false);assert.equal(Object.hasOwn(seen[0],"providerAccount"),false);
  assert.equal((await boundary.run({...base,authorization:"Bearer "+key2,operationId:"bad"})).status,"invalid_request");
  assert.equal((await boundary.run({...base,authorization:"Bearer "+key3})).status,"ok");assert.equal(seen[1].scope,scope2);
  const bad=createServerAdmissionAuthority({enrollments,verifyInferenceBearer:async()=>{throw Error("private fixture");},runAuthorized:async()=>{throw Error("must not reach");}});
  assert.deepEqual(await bad.run({...base,authorization:"Bearer "+key1}),{status:"authority_unavailable"});
  assert.throws(()=>createServerAdmissionAuthority({enrollments:[...enrollments,{credentialHash:hash(key1),scope:scope2}],verifyInferenceBearer,runAuthorized:async()=>{}}),/invalid_admission_enrollment/);
});

test("actual loopback HTTP admission and durable logical fence across independent server instances",{skip:!port,timeout:90000},async()=>{
  assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
  const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
  const connection={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
  const admin=postgres({...connection,database:"postgres",max:1});
  const database="gw_v2_scope_fence_fixture_"+randomUUID().replaceAll("-","");
  let sql,ddl;const servers=[];
  try {
    await admin`CREATE DATABASE ${admin(database)}`;
    sql=postgres({...connection,database,max:16});ddl=postgres({...connection,database,max:1});
    for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql","0011-v2-logical-operation-fence.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
    const account=hash("synthetic-provider-account");
    await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES(${account},100)`;
    assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
    for(const scope of [scope1,scope2])await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scope},100,100)`;
    const dispatches=[],receipts=new WeakSet();
    const contract={authority:"fixture",route:hash("route"),revision:hash("revision"),tariff:hash("tariff"),providerAccount:account,model:"demo",protocol:"openai-chat",
      quote:body=>({requestDigest:jsonHash(body),maxProviderNano:"10",maxChargeNano:"20"}),
      async dispatch(_body,ctx){dispatches.push(ctx.operationHash);const receipt={authority:"fixture",attempt:ctx.attempt,quoteDigest:ctx.quote.quoteDigest,operationHash:ctx.operationHash,receiptId:ctx.attempt,state:"succeeded",providerNano:"3",chargeNano:"5"};receipts.add(receipt);return {receipt,value:"synthetic"};},
      verify:async receipt=>receipts.has(receipt)?receipt:null,cleanupComplete:async()=>true};
    const start=async(loseAck=false)=>{
      let lost=false;
      const fence=createDurableLogicalOperationFence(async(text,args)=>{const result=await sql.unsafe(text,args);if(loseAck&&!lost&&result[0].result==="claimed"){lost=true;throw Error("synthetic lost commit acknowledgment");}return result;});
      const store=createAccountingStore((text,args)=>sql.unsafe(text,args));
      const engine=createOrchestrationHarness({contracts:[contract],accountingStore:store,fence});
      // This fixture is NOT the native HTTP parser or production compiler.
      // A fixed synthetic plan demonstrates server-only scope and route selection.
      const boundary=createServerAdmissionAuthority({enrollments,verifyInferenceBearer,runAuthorized:async context=>engine.run({...context,model:context.request.model,explicitRoutes:[contract.route],fallbackAllowed:false,mode:"paid"})});
      const server=createServer(async(req,res)=>{let body="";for await(const b of req)body+=b;const request=JSON.parse(body);const output=await boundary.run({authorization:req.headers.authorization,operationId:req.headers["idempotency-key"],protocol:"openai-chat",request,deadline:Date.now()+10000,sink:{commit(){throw Error("unexpected stream");}}});res.setHeader("Content-Type","application/json");res.end(JSON.stringify(output));});
      servers.push(server);await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});return `http://127.0.0.1:${server.address().port}`;
    };
    const [a,b,lost]=await Promise.all([start(),start(),start(true)]);
    const request=(url,key,operationId,body=base.request)=>fetch(url,{method:"POST",headers:{authorization:"Bearer "+key,"idempotency-key":operationId,"content-type":"application/json"},body:JSON.stringify(body)}).then(r=>r.json());
    const contenders=await Promise.all(Array.from({length:40},(_,i)=>request(i%2?a:b,i%3?key1:key2,"same-logical-operation-1")));
    assert.equal(contenders.filter(x=>x.status==="succeeded").length,1);
    assert.equal(contenders.filter(x=>x.status==="duplicate").length,39);
    assert.equal(dispatches.length,1);
    assert.equal((await request(b,key2,"same-logical-operation-1",{...base.request,messages:[{role:"user",content:"changed"}]})).status,"conflict");
    assert.equal((await request(a,key3,"same-logical-operation-1")).status,"succeeded"); // separate canonical scope
    assert.equal(dispatches.length,2);
    assert.equal((await request(a,revoked,"revoked-logical-operation")).status,"unauthorized");
    assert.equal((await request(lost,key1,"lost-ack-logical-operation")).status,"unknown_claim");
    assert.equal((await request(b,key2,"lost-ack-logical-operation")).status,"duplicate");
    assert.equal(dispatches.length,2);
    assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_logical_operations`)[0].n,3);
    assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='succeeded'`)[0].n,2);
    assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${account}`)[0].provider_held_spent,"6");
    assert.deepEqual((await sql`SELECT provider_held_spent,charge_held_spent FROM gw_v2_budgets ORDER BY scope`).map(r=>[r.provider_held_spent,r.charge_held_spent]),[["3","5"],["3","5"]]);
    assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_logical_operations WHERE scope=${scope1}`)[0].n,2);
    assert.equal((await sql`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE n.nspname='public' AND p.proname='gw_v2_claim_logical_operation' AND x.grantee=0 AND x.privilege_type='EXECUTE'`)[0].n,0);
    const serialized=JSON.stringify(await sql`SELECT scope,operation_hash,plan_digest FROM gw_v2_logical_operations`);assert.ok(!serialized.includes("same-logical-operation")&&!serialized.includes(key1)&&!serialized.includes(hash(key1)));
  }finally{
    await Promise.all(servers.map(server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})));
    if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();
  }
});
