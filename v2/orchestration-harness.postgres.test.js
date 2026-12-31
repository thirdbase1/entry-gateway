import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createAccountingStore } from "./accounting-store.js";
import { createOrchestrationHarness } from "./orchestration-harness.js";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
test("provider-only preclaim fallback and post-grant refusal against actual isolated PostgreSQL", {skip:!port,timeout:90000},async()=>{
  assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
  const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
  const connection={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
  const admin=postgres({...connection,database:"postgres",max:1});
  const database="gw_v2_orchestration_fixture_"+randomUUID().replaceAll("-","");
  let sql;
  try {
    await admin`CREATE DATABASE ${admin(database)}`;
    sql=postgres({...connection,database,max:8});
    const ddl=await sql.reserve();
    try {for(const name of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+name,import.meta.url),"utf8"));}
    finally{ddl.release();}
    const account=[0,1,2,3].map(i=>hash("provider-"+i));
    const scope=[0,1,2,3].map(i=>hash("scope-"+i));
    for(const [i,id] of account.entries())await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES(${id},${i===1?0:100})`;
    for(const id of scope)await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${id},100,100)`;
    assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account[0]},0,'paused',NULL) AS result`)[0].result,"updated");
    for(const i of [1,2,3])assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account[i]},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
    const store=createAccountingStore((text,args)=>sql.unsafe(text,args));
    const dispatches=[],receipts=new WeakSet(),request={messages:[{role:"user",content:"fixture"}]};
    const contract=(i,refused=false)=>({authority:"fixture-"+i,route:hash("route-"+i),revision:hash("revision"),tariff:hash("tariff"),providerAccount:account[i],model:"demo",protocol:"openai-chat",
      quote:body=>({requestDigest:hash(body),maxProviderNano:"10",maxChargeNano:"20"}),
      async dispatch(body,ctx){
        dispatches.push(i);
        const receipt={authority:"fixture-"+i,attempt:ctx.attempt,operationHash:ctx.operationHash,quoteDigest:ctx.quote.quoteDigest,receiptId:ctx.attempt,state:refused?"refused_before_dispatch":"succeeded",providerNano:refused?"0":"3",chargeNano:refused?"0":"5"};
        receipts.add(receipt);return {receipt,value:"synthetic"};
      },
      verify:async receipt=>receipts.has(receipt)?receipt:null,cleanupComplete:async()=>true});
    const options=(s,routes,fallbackAllowed=true)=>({scope:s,operationId:"orchestration-proof-0001",request,model:"demo",protocol:"openai-chat",explicitRoutes:routes.map(r=>r.route),mode:"paid",fallbackAllowed,deadline:Date.now()+10000,sink:{commit(){throw Error("unexpected streaming");}}});
    const routes=[contract(0),contract(1),contract(2)];
    const h=createOrchestrationHarness({contracts:routes,accountingStore:store});
    const result=await h.run(options(scope[0],routes));
    assert.equal(result.status,"succeeded");assert.deepEqual(result.attempts.map(a=>a.status),["provider_availability","provider_budget","settled"]);
    assert.deepEqual(dispatches,[2]);
    const rows=await sql`SELECT provider_account,state,provider_actual,charge_actual FROM gw_v2_operations WHERE scope=${scope[0]}`;
    assert.deepEqual(rows.map(x=>[x.provider_account,x.state,x.provider_actual,x.charge_actual]),[[account[2],"succeeded","3","5"]]);
    assert.deepEqual((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=ANY(${account.slice(0,2)})`).map(x=>x.provider_held_spent),["0","0"]);
    assert.equal((await h.run(options(scope[0],routes))).status,"duplicate");
    assert.equal((await h.run(options(scope[1],routes,false))).status,"fallback_disabled");
    assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE scope=${scope[1]}`)[0].n,0);
    const refusalRoutes=[contract(3,true),contract(2)];
    const refused=createOrchestrationHarness({contracts:refusalRoutes,accountingStore:store});
    const refusedResult=await refused.run(options(scope[2],refusalRoutes));
    assert.equal(refusedResult.status,"non_retryable_attempt");
    assert.deepEqual(dispatches,[2,3]);
    const [held]=await sql`SELECT scope,operation_hash,attempt::text,quote_digest,state,dispatch_granted FROM gw_v2_operations WHERE scope=${scope[2]}`;
    assert.equal(held.state,"held");assert.equal(held.dispatch_granted,true);
    assert.equal(await store.settle({scope:held.scope,operationHash:held.operation_hash,attempt:held.attempt,quoteDigest:held.quote_digest,receiptHash:hash("contradictory-refusal"),providerNano:"0",chargeNano:"0",state:"refused_before_dispatch"}),"unresolved");
    assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${account[3]}`)[0].provider_held_spent,"10");
    const pauseDuringGrant={...store,async grantDispatch(identity){
      assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account[2]},1,'paused',NULL) AS result`)[0].result,"updated");
      return store.grantDispatch(identity);
    }};
    const raceRoutes=[contract(2),contract(3)];
    const race=createOrchestrationHarness({contracts:raceRoutes,accountingStore:pauseDuringGrant});
    assert.equal((await race.run(options(scope[3],raceRoutes))).status,"non_retryable_attempt");
    assert.deepEqual(dispatches,[2,3]);
    const [raceHeld]=await sql`SELECT state,dispatch_granted FROM gw_v2_operations WHERE scope=${scope[3]}`;
    assert.equal(raceHeld.state,"held");assert.equal(raceHeld.dispatch_granted,false);
  } finally {
    if(sql)await sql.end();
    await admin`DROP DATABASE IF EXISTS ${admin(database)}`;
    await admin.end();
  }
});
