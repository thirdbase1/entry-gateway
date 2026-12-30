import test from "node:test";
import assert from "node:assert/strict";
import { createHash,randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createBoundedAccounting } from "./accounting.js";
import { createAccountingStore } from "./accounting-store.js";

const hash = v => createHash("sha256").update(v).digest("hex");
const port = Number(process.env.GATEWAY_V2_FIXTURE_PORT);
test("bounded v2 accounting against isolated PostgreSQL", {skip:!port}, async () => {
  // Only the operator's explicitly selected loopback disposable instance.
  assert.ok(Number.isInteger(port) && port>1024 && port<65536);
  const postgres = (await import(process.env.GATEWAY_V2_FIXTURE_DRIVER || "postgres")).default;
  const admin = postgres({host:"127.0.0.1",port,username:"fixture",database:"postgres",max:2,connect_timeout:3});
  const name = "gw_v2_fixture_"+randomUUID().replaceAll("-","");
  let sql, restartedSql, created=false;
  try {
    await admin`create database ${admin(name)}`;
    created=true;
    sql = postgres({host:"127.0.0.1",port,username:"fixture",database:name,max:20,connect_timeout:3});
    const ddl = await sql.reserve();
    try { await ddl.unsafe(await readFile(new URL("../migrations/0006-v2-accounting.sql",import.meta.url),"utf8")); } finally { ddl.release(); }
    const scope = hash("owner"), other=hash("other"), freeScope=hash("free");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${scope},100,200),(${other},100,200),(${freeScope},0,0)`;
    const route = hash("route"), revision=hash("rev"), tariff=hash("tariff"), authority="fixture";
    const issued=new Set();
    let dispatches=0, receipts=new Map(), behavior="success";
    const store=createAccountingStore((text,args)=>sql.unsafe(text,args));
    const make = (db=store)=>createBoundedAccounting({store:db,contracts:[{authority,route,revision,tariff,
      quote: request=>({requestDigest:hash(JSON.stringify(request)),maxProviderNano:request.free?"0":"10",maxChargeNano:request.free?"0":"20"}),
      async dispatch(request,{attempt,operationHash,quote}) {
        dispatches++;
        const receipt={authority,attempt,operationHash,quoteDigest:quote.quoteDigest,receiptId:attempt,state:behavior==="refuse"?"refused_before_dispatch":behavior==="known_failure"?"failed_known":"succeeded",providerNano:behavior==="refuse"||request.free?"0":"4",chargeNano:behavior==="refuse"||request.free?"0":"8"};
        receipts.set(operationHash,receipt);
        issued.add(receipt);
        if (behavior==="throw") throw Error("lost upstream acknowledgement");
        if (behavior==="partial") return {receipt:{...receipt}};
        return {receipt,value:"fixture"};
      },
      async verify(receipt) { return issued.has(receipt) ? receipt : null; }
    }]});
    const engine=make();
    const request={text:"synthetic"}, binding={authority,route,revision,tariff,requestDigest:hash(JSON.stringify(request)),mode:"paid",request};
    const q=engine.issue(binding);
    assert.throws(()=>engine.issue({...binding,mode:"free"}),/not_free/);
    assert.throws(()=>engine.issue({...binding,tariff:hash("other")}),/unbounded_route/);
    await assert.rejects(engine.execute({scope,operationId:"invalid-operation-01",quote:{...q},request}),/unissued_quote/);
    await assert.rejects(engine.execute({scope,operationId:"invalid-operation-02",quote:q,request:{text:"different"}}),/changed_request/);
    behavior="throw";
    const attempts=Array.from({length:100},(_,i)=>"concurrent-"+String(i).padStart(8,"0"));
    const result=await Promise.all(attempts.map(operationId=>engine.execute({scope,operationId,quote:q,request})));
    assert.equal(result.filter(x=>x.status==="unknown_outcome").length,10);
    assert.equal(result.filter(x=>x.status==="budget").length,90);
    assert.equal(dispatches,10);
    const [balance]=await sql`select * from gw_v2_budgets where scope=${scope}`;
    assert.equal(balance.provider_held_spent,"100");assert.equal(balance.charge_held_spent,"200");
    const retained=attempts.filter((_,i)=>result[i].status==="unknown_outcome");
    for (const op of retained) assert.equal((await engine.execute({scope,operationId:op,quote:q,request})).status,"duplicate");
    assert.equal(dispatches,10);
    for(const op of retained){
      const key=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([scope,op])).digest("hex");
      const receipt=receipts.get(key);
      assert.equal(await engine.settle({scope,operationId:op,quote:q,rawReceipt:{...receipt}}),"unresolved");
      const replay=await Promise.all(Array.from({length:3},()=>engine.settle({scope,operationId:op,quote:q,rawReceipt:receipt})));
      assert.deepEqual(replay,["settled","settled","settled"]);
      assert.equal(await engine.settle({scope:other,operationId:op,quote:q,rawReceipt:receipt}),"unresolved");
    }
    const [spent]=await sql`select * from gw_v2_budgets where scope=${scope}`;
    assert.equal(spent.provider_held_spent,"40");assert.equal(spent.charge_held_spent,"80");
    behavior="refuse";
    assert.deepEqual(await engine.execute({scope,operationId:"refused-operation-01",quote:q,request}),{status:"settled",outcome:"refused_before_dispatch"});
    const [afterRefusal]=await sql`select * from gw_v2_budgets where scope=${scope}`;
    assert.equal(afterRefusal.provider_held_spent,"40");assert.equal(afterRefusal.charge_held_spent,"80");
    behavior="known_failure";
    assert.deepEqual(await engine.execute({scope,operationId:"known-failure-op-01",quote:q,request}),{status:"settled",outcome:"failed_known"});
    const [failedSpent]=await sql`select * from gw_v2_budgets where scope=${scope}`;
    assert.equal(failedSpent.provider_held_spent,"44");
    assert.equal(failedSpent.charge_held_spent,"88");
    behavior="partial";
    assert.equal((await engine.execute({scope,operationId:"partial-operation-01",quote:q,request})).status,"unknown_outcome");
    behavior="success";
    const freeRequest={free:true}, fq=engine.issue({...binding,mode:"free",request:freeRequest,requestDigest:hash(JSON.stringify(freeRequest))});
    assert.equal((await engine.execute({scope:freeScope,operationId:"free-operation-0001",quote:fq,request:freeRequest})).status,"settled");
    const [freeBalance]=await sql`select * from gw_v2_budgets where scope=${freeScope}`;
    assert.equal(freeBalance.provider_held_spent,"0");assert.equal(freeBalance.charge_held_spent,"0");
    const lostStore={...store, async claim(x){await store.claim(x);throw Error("ack lost");}};
    const lost=make(lostStore), lq=lost.issue(binding);
    assert.equal((await lost.execute({scope:other,operationId:"lost-claim-operation",quote:lq,request})).status,"unknown_claim");
    const before=dispatches;
    assert.equal((await engine.execute({scope:other,operationId:"lost-claim-operation",quote:q,request})).status,"duplicate");
    assert.equal(dispatches,before);
    const [lostHeld]=await sql`select * from gw_v2_budgets where scope=${other}`;
    assert.equal(lostHeld.provider_held_spent,"10");
    const unknown=await engine.execute({scope:hash("unknown"),operationId:"not-enrolled-operation",quote:q,request});
    assert.equal(unknown.status,"unenrolled");
    // Direct ledger replay with altered immutable tuple and reused receipt.
    const operationId="direct-receipt-test-01";
    assert.equal((await engine.execute({scope:other,operationId,quote:q,request})).status,"settled");
    const h=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([other,operationId])).digest("hex");
    const row=await store.lookup({scope:other,operationHash:h,quoteDigest:q.quoteDigest});
    assert.equal(await store.claim({scope:other,operationHash:h,attempt:randomUUID(),quoteDigest:q.quoteDigest,quote:{...q,revision:hash("other")}}),"conflict");
    assert.equal(await store.settle({scope:other,operationHash:h,attempt:row.attempt,quoteDigest:q.quoteDigest,receiptHash:hash("wrong"),providerNano:"4",chargeNano:"8",state:"succeeded"}),"conflict");
    // Same logical operation, many concurrent callers: exactly one provider dispatch.
    const duplicateBefore=dispatches;
    const dupe = await Promise.all(Array.from({length:40},()=>engine.execute({scope:other,operationId:"same-operation-00001",quote:q,request})));
    assert.equal(dupe.filter(x=>x.status==="settled").length,1);
    assert.equal(dupe.filter(x=>x.status==="duplicate").length,39);
    assert.equal(dispatches-duplicateBefore,1);
    // Positive provider receipt, lost database settlement acknowledgement.
    const lostSettlementStore={...store, async settle(x){await store.settle(x);throw Error("settled ACK lost");}};
    const recovery=make(lostSettlementStore), rq=recovery.issue(binding);
    const recoveryId="lost-settlement-0001";
    assert.equal((await recovery.execute({scope:other,operationId:recoveryId,quote:rq,request})).status,"unknown_outcome");
    const recHash = createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([other,recoveryId])).digest("hex");
    assert.equal(await engine.settle({scope:other,operationId:recoveryId,quote:q,rawReceipt:receipts.get(recHash)}),"settled");
    // Over-bound and colliding receipts must not release a new hold.
    const directHash=hash("new-operation"), directAttempt=randomUUID();
    assert.equal(await store.claim({scope:other,operationHash:directHash,attempt:directAttempt,quoteDigest:q.quoteDigest,quote:q}),directAttempt);
    const original=receipts.get(h);
    const reused=createHash("sha256").update("entry-v2-receipt:").update(JSON.stringify([original.authority,original.receiptId])).digest("hex");
    assert.equal(await store.settle({scope:other,operationHash:directHash,attempt:directAttempt,quoteDigest:q.quoteDigest,receiptHash:hash("over"),providerNano:"11",chargeNano:"8",state:"succeeded"}),"unresolved");
    assert.equal(await store.settle({scope:other,operationHash:directHash,attempt:directAttempt,quoteDigest:q.quoteDigest,receiptHash:reused,providerNano:"4",chargeNano:"8",state:"succeeded"}),"conflict");
    assert.equal((await store.lookup({scope:other,operationHash:directHash,quoteDigest:q.quoteDigest})).state,"held");
    // Independently restart the JS accounting authority and SQL pool while
    // retaining the original durable attempt, quote and mock receipt registry.
    restartedSql = postgres({host:"127.0.0.1",port,username:"fixture",database:name,max:4,connect_timeout:3});
    const restartedStore=createAccountingStore((text,args)=>restartedSql.unsafe(text,args));
    const restarted=make(restartedStore), freshQuote=restarted.issue(binding);
    assert.equal(freshQuote.quoteDigest,q.quoteDigest);
    const pausedId="malformed-receipt-op";
    behavior="throw";
    assert.equal((await engine.execute({scope,operationId:pausedId,quote:q,request})).status,"unknown_outcome");
    const pausedHash=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([scope,pausedId])).digest("hex");
    const goodReceipt=receipts.get(pausedHash);
    const countBeforeRestart=dispatches;
    assert.equal((await restarted.execute({scope,operationId:pausedId,quote:freshQuote,request})).status,"duplicate");
    assert.equal(dispatches,countBeforeRestart);
    // Even verifier-returned malformed amounts cannot settle or release the
    // reservation: null/missing, numeric, negative, fractional, exponent,
    // leading zero, over-bigint, over-quote, and inconsistent refusal.
    for(const field of ["providerNano","chargeNano"]){
      for(const v of [undefined,null,4,-1,"-1","0.4","1e3","04","9223372036854775808","100"]){
        const malformed={...goodReceipt,[field]:v};
        issued.add(malformed);
        assert.equal(await restarted.settle({scope,operationId:pausedId,quote:freshQuote,rawReceipt:malformed}),"unresolved");
        assert.equal((await restartedStore.lookup({scope,operationHash:pausedHash,quoteDigest:freshQuote.quoteDigest})).state,"held");
      }
    }
    const malformedRefusal={...goodReceipt,state:"refused_before_dispatch"};
    issued.add(malformedRefusal);
    assert.equal(await restarted.settle({scope,operationId:pausedId,quote:freshQuote,rawReceipt:malformedRefusal}),"unresolved");
    assert.equal(await restarted.settle({scope,operationId:pausedId,quote:freshQuote,rawReceipt:goodReceipt}),"settled");
    assert.equal(await restarted.settle({scope,operationId:pausedId,quote:freshQuote,rawReceipt:goodReceipt}),"settled");

    // The provider counter is per authenticated scope, not provider/account
    // wide. Two scopes on the same authority can each hold their own cap.
    const a=hash("provider-scope-a"), b=hash("provider-scope-b");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${a},10,20),(${b},10,20)`;
    behavior="throw";
    for(const s of [a,b]){
      assert.equal((await restarted.execute({scope:s,operationId:"scope-cap-first-01",quote:freshQuote,request})).status,"unknown_outcome");
      assert.equal((await restarted.execute({scope:s,operationId:"scope-cap-next-0001",quote:freshQuote,request})).status,"budget");
    }
    const [aggregate]=await sql`select sum(provider_held_spent)::text n from gw_v2_budgets where scope in (${a},${b})`;
    assert.equal(aggregate.n,"20");
    // Zero-cost operations cannot use a monetary cap to enforce rate or
    // storage limits. Explicitly demonstrate the missing separate gate.
    behavior="success";
    const restartedFree=restarted.issue({...binding,mode:"free",request:freeRequest,requestDigest:hash(JSON.stringify(freeRequest))});
    const freeResults=await Promise.all(Array.from({length:25},(_,i)=>restarted.execute({scope:freeScope,operationId:"free-distinct-"+String(i).padStart(5,"0"),quote:restartedFree,request:freeRequest})));
    assert.ok(freeResults.every(x=>x.status==="settled"));
    const [zero]=await sql`select * from gw_v2_budgets where scope=${freeScope}`;
    assert.equal(zero.provider_held_spent,"0");
    assert.equal(zero.charge_held_spent,"0");
    const [invariant]=await sql`select count(*)::int n from gw_v2_budgets b where b.provider_held_spent<>(select coalesce(sum(case when state='held' then provider_max else provider_actual end),0) from gw_v2_operations where scope=b.scope) or b.charge_held_spent<>(select coalesce(sum(case when state='held' then charge_max else charge_actual end),0) from gw_v2_operations where scope=b.scope)`;
    assert.equal(invariant.n,0);
  } finally {
    await restartedSql?.end();
    await sql?.end();
    if (created) await admin`drop database ${admin(name)}`;
    await admin.end();
  }
});
