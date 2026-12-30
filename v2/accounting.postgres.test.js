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
    // A pre-migration hold may already have dispatched under 0006. Never
    // turn it into a new dispatch permission once the additive fence lands.
    const oldScope=hash("legacy-scope"), oldHash=hash("legacy-operation"), oldAttempt=randomUUID(), oldQuote=hash("legacy-quote");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap,provider_held_spent,charge_held_spent) values (${oldScope},10,20,10,20)`;
    await sql`insert into gw_v2_operations(scope,operation_hash,attempt,quote_digest,authority,route,revision,tariff,request_digest,mode,provider_max,charge_max) values (${oldScope},${oldHash},${oldAttempt},${oldQuote},'fixture',${hash("route")},${hash("rev")},${hash("tariff")},${hash("request")},'paid',10,20)`;
    const fenceDdl=await sql.reserve();
    try { await fenceDdl.unsafe(await readFile(new URL("../migrations/0007-v2-dispatch-fence.sql",import.meta.url),"utf8")); } finally { fenceDdl.release(); }
    const scope = hash("owner"), other=hash("other"), freeScope=hash("free");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${scope},100,200),(${other},100,200),(${freeScope},0,0)`;
    const providerAccount=hash("provider-account"), route = hash("route"), revision=hash("rev"), tariff=hash("tariff"), authority="fixture";
    const issued=new Set();
    let dispatches=0, receipts=new Map(), behavior="success";
    const store=createAccountingStore((text,args)=>sql.unsafe(text,args));
    const legacy={scope:oldScope,operationHash:oldHash,attempt:oldAttempt,quoteDigest:oldQuote};
    assert.equal((await store.lookup(legacy)).dispatchGranted,true);
    assert.equal(await store.grantDispatch(legacy),"not_reserved");
    assert.equal(await store.settle({...legacy,receiptHash:hash("late-legacy-refusal"),providerNano:"0",chargeNano:"0",state:"refused_before_dispatch"}),"unresolved");
    // 0008 must reject unknown historical account mapping and preserve all
    // existing data. Remove only the synthetic fixture row after verification.
    const aggregateDDL=await readFile(new URL("../migrations/0008-v2-provider-account-cap.sql",import.meta.url),"utf8");
    const badMigration=await sql.reserve();
    try {
      await assert.rejects(badMigration.unsafe(aggregateDDL),/v2_provider_account_binding_required/);
      await badMigration.unsafe("ROLLBACK");
    } finally { badMigration.release(); }
    assert.equal((await store.lookup(legacy)).dispatchGranted,true);
    const [oldBalance]=await sql`select provider_held_spent from gw_v2_budgets where scope=${oldScope}`;
    assert.equal(oldBalance.provider_held_spent,"10");
    await sql`delete from gw_v2_operations where scope=${oldScope}`;
    await sql`delete from gw_v2_budgets where scope=${oldScope}`;
    const goodMigration=await sql.reserve();
    try { await goodMigration.unsafe(aggregateDDL); } finally { goodMigration.release(); }
    await sql`insert into gw_v2_provider_accounts(account,provider_cap) values (${providerAccount},100000)`;
    const make = (db=store, account=providerAccount, routeId=route)=>createBoundedAccounting({store:db,contracts:[{authority,providerAccount:account,route:routeId,revision,tariff,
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
    // An independent reconciler releases a held reservation before the
    // original worker can grant dispatch. Even a resumed worker cannot call.
    const refuseScope=hash("refuse-scope");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${refuseScope},10,20)`;
    let grantEntered, releaseGrant;
    const entered=new Promise(r=>grantEntered=r), heldGrant=new Promise(r=>releaseGrant=r);
    const pausedStore={...store,async grantDispatch(x){grantEntered(x);await heldGrant;return store.grantDispatch(x);}};
    const pausedEngine=make(pausedStore), pausedQuote=pausedEngine.issue(binding);
    const operationRefusal="refused-operation-01", beforeRefusalDispatch=dispatches;
    const inFlight=pausedEngine.execute({scope:refuseScope,operationId:operationRefusal,quote:pausedQuote,request});
    const rId=await entered;
    const refusal={authority,attempt:rId.attempt,operationHash:rId.operationHash,quoteDigest:rId.quoteDigest,receiptId:rId.attempt,state:"refused_before_dispatch",providerNano:"0",chargeNano:"0"};
    issued.add(refusal);
    assert.equal(await engine.settle({scope:refuseScope,operationId:operationRefusal,quote:q,rawReceipt:refusal}),"settled");
    releaseGrant();
    assert.equal((await inFlight).status,"dispatch_denied");
    assert.equal(dispatches,beforeRefusalDispatch);
    assert.equal(await engine.settle({scope:refuseScope,operationId:operationRefusal,quote:q,rawReceipt:refusal}),"settled");
    const [released]=await sql`select * from gw_v2_budgets where scope=${refuseScope}`;
    assert.equal(released.provider_held_spent,"0");
    assert.equal(released.charge_held_spent,"0");
    // The opposite ordering: the grant wins; a receipt asserting refusal,
    // even verifier-accepted, cannot release without a true remote fence.
    behavior="refuse";
    assert.equal((await engine.execute({scope:refuseScope,operationId:"refused-after-grant",quote:q,request})).status,"unknown_outcome");
    const [notReleased]=await sql`select * from gw_v2_budgets where scope=${refuseScope}`;
    assert.equal(notReleased.provider_held_spent,"10");
    assert.equal(notReleased.charge_held_spent,"20");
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
    assert.equal(await store.grantDispatch({scope:other,operationHash:directHash,attempt:directAttempt,quoteDigest:q.quoteDigest}),directAttempt);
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
    // Lost grant ACK cannot dispatch, even when the grant committed.
    const grantScope=hash("grant-scope");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${grantScope},10,20)`;
    let lostId;
    const lostGrant=make({...store,async grantDispatch(x){lostId=x;assert.equal(await store.grantDispatch(x),x.attempt);throw Error("grant ACK lost");}});
    const lostGrantQuote=lostGrant.issue(binding), countBeforeLost=dispatches, lostOperation="lost-grant-attempt";
    assert.equal((await lostGrant.execute({scope:grantScope,operationId:lostOperation,quote:lostGrantQuote,request})).status,"unknown_dispatch_grant");
    assert.equal(await store.grantDispatch(lostId),"not_reserved");
    assert.equal((await restarted.execute({scope:grantScope,operationId:lostOperation,quote:freshQuote,request})).status,"duplicate");
    assert.equal(dispatches,countBeforeLost);
    assert.equal(await store.settle({...lostId,receiptHash:hash("lost-grant-false-refusal"),providerNano:"0",chargeNano:"0",state:"refused_before_dispatch"}),"unresolved");
    // 50 independent grant/refusal races against the real SQL authority.
    const raceScope=hash("race-scope");
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${raceScope},500,1000)`;
    for (let i=0;i<50;i++){
      const ident={scope:raceScope,operationHash:hash("race"+i),attempt:randomUUID(),quoteDigest:q.quoteDigest};
      assert.equal(await store.claim({...ident,quote:q}),ident.attempt);
      const args={...ident,receiptHash:hash("race-refusal"+i),providerNano:"0",chargeNano:"0",state:"refused_before_dispatch"};
      assert.equal(await store.settle({...args,state:"succeeded"}),"unresolved");
      assert.equal(await store.settle({...args,state:"failed_known"}),"unresolved");
      assert.equal(await store.grantDispatch({...ident,attempt:randomUUID()}),"not_reserved");
      assert.equal(await store.grantDispatch({...ident,quoteDigest:hash("wrong")}),"not_reserved");
      const grant=()=>store.grantDispatch(ident), refuse=()=>store.settle(args);
      const first=i%2===0;
      const result=await Promise.all(first?[grant(),refuse()]:[refuse(),grant()]);
      const [dispatchResult,refusalResult]=first?result:result.reverse();
      assert.ok((dispatchResult===ident.attempt && refusalResult==="unresolved") || (dispatchResult==="not_reserved" && refusalResult==="settled"));
      assert.equal(await store.grantDispatch(ident),"not_reserved");
    }
    const singleGrant={scope:raceScope,operationHash:hash("single-grant"),attempt:randomUUID(),quoteDigest:q.quoteDigest};
    // Add room regardless of race winner distribution.
    await sql`update gw_v2_budgets set provider_cap=510,charge_cap=1020 where scope=${raceScope}`;
    assert.equal(await store.claim({...singleGrant,quote:q}),singleGrant.attempt);
    const grants=await Promise.all(Array.from({length:40},()=>store.grantDispatch(singleGrant)));
    assert.equal(grants.filter(x=>x===singleGrant.attempt).length,1);
    assert.equal(grants.filter(x=>x==="not_reserved").length,39);
    // Shared account cap spans distinct scopes and distinct routes (even
    // distinct contracts), not only the per-scope cap.
    const aggregateAccount=hash("aggregate-provider"), isolatedAccount=hash("separate-provider"), unregistered=hash("unknown-provider");
    const scopeA=hash("aggregate-a"),scopeB=hash("aggregate-b"),scopeC=hash("aggregate-c");
    const routeB=hash("route-b");
    await sql`insert into gw_v2_provider_accounts(account,provider_cap) values (${aggregateAccount},100),(${isolatedAccount},10)`;
    await sql`insert into gw_v2_budgets(scope,provider_cap,charge_cap) values (${scopeA},1000,2000),(${scopeB},1000,2000),(${scopeC},1000,2000)`;
    const first=make(store,aggregateAccount), second=make(store,aggregateAccount,routeB), separate=make(store,isolatedAccount);
    const fqA=first.issue({...binding,providerAccount:isolatedAccount}), fqB=second.issue({...binding,route:routeB}), fqC=separate.issue(binding);
    assert.equal(fqA.providerAccount,aggregateAccount);
    assert.notEqual(fqA.quoteDigest,fqC.quoteDigest);
    const absent=make(store,unregistered), absentQuote=absent.issue(binding);
    assert.equal((await absent.execute({scope:scopeC,operationId:"unknown-provider-01",quote:absentQuote,request})).status,"provider_unenrolled");
    behavior="throw";
    const cross=Array.from({length:100},(_,i)=>({scope:i%2?scopeA:scopeB,operationId:"account-shared-"+String(i).padStart(5,"0"),quote:i%2?fqA:fqB,request,engine:i%2?first:second}));
    const accountBefore=dispatches;
    const crossResults=await Promise.all(cross.map(x=>x.engine.execute(x)));
    assert.equal(crossResults.filter(x=>x.status==="unknown_outcome").length,10);
    assert.equal(crossResults.filter(x=>x.status==="provider_budget").length,90);
    assert.equal(dispatches-accountBefore,10);
    assert.equal((await separate.execute({scope:scopeC,operationId:"isolated-provider-01",quote:fqC,request})).status,"unknown_outcome");
    const [sharedFull]=await sql`select * from gw_v2_provider_accounts where account=${aggregateAccount}`;
    assert.equal(sharedFull.provider_held_spent,"100");
    for(const [i,x] of cross.entries()){
      if(crossResults[i].status!=="unknown_outcome") continue;
      const key=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([x.scope,x.operationId])).digest("hex");
      const receipt=receipts.get(key);
      assert.equal(await separate.settle({...x,quote:fqC,rawReceipt:receipt}),"unresolved");
      assert.equal(await x.engine.settle({...x,rawReceipt:receipt}),"settled");
      assert.equal(await x.engine.settle({...x,rawReceipt:receipt}),"settled");
    }
    // Receipt identity is unique across the authority, including separate
    // accounts. A verifier returning a colliding upstream ID cannot settle
    // an otherwise correctly bound operation or release its account hold.
    const winnerIndex=crossResults.findIndex(x=>x.status==="unknown_outcome");
    const winner=cross[winnerIndex];
    const winnerHash=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([winner.scope,winner.operationId])).digest("hex");
    const isolatedHash=createHash("sha256").update("entry-v2-operation:").update(JSON.stringify([scopeC,"isolated-provider-01"])).digest("hex");
    const collision={...receipts.get(isolatedHash),receiptId:receipts.get(winnerHash).receiptId};
    issued.add(collision);
    assert.equal(await separate.settle({scope:scopeC,operationId:"isolated-provider-01",quote:fqC,rawReceipt:collision}),"conflict");
    assert.equal((await store.lookup({scope:scopeC,operationHash:isolatedHash,quoteDigest:fqC.quoteDigest})).state,"held");
    const [sharedSpent]=await sql`select * from gw_v2_provider_accounts where account=${aggregateAccount}`;
    assert.equal(sharedSpent.provider_held_spent,"40");
    const [otherSpent]=await sql`select * from gw_v2_provider_accounts where account=${isolatedAccount}`;
    assert.equal(otherSpent.provider_held_spent,"10");
    const postSettle=await Promise.all(Array.from({length:70},(_,i)=>first.execute({scope:scopeA,operationId:"account-after-"+String(i).padStart(5,"0"),quote:fqA,request})));
    assert.equal(postSettle.filter(x=>x.status==="unknown_outcome").length,6);
    assert.equal(postSettle.filter(x=>x.status==="provider_budget").length,64);
    // Reaching the aggregate cap never oversubscribes it.
    const [sharedStillFull]=await sql`select provider_held_spent from gw_v2_provider_accounts where account=${aggregateAccount}`;
    assert.equal(sharedStillFull.provider_held_spent,"100");
    const [scopeBefore]=await sql`select provider_held_spent from gw_v2_provider_accounts where account=${providerAccount}`;
    assert.equal((await restarted.execute({scope:freeScope,operationId:"scope-cap-no-hold-01",quote:freshQuote,request})).status,"budget");
    const [scopeAfter]=await sql`select provider_held_spent from gw_v2_provider_accounts where account=${providerAccount}`;
    assert.equal(scopeAfter.provider_held_spent,scopeBefore.provider_held_spent);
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
    const [providerInvariant]=await sql`select count(*)::int n from gw_v2_provider_accounts a where a.provider_held_spent<>(select coalesce(sum(case when state='held' then provider_max else provider_actual end),0) from gw_v2_operations where provider_account=a.account)`;
    assert.equal(providerInvariant.n,0);
  } finally {
    await restartedSql?.end();
    await sql?.end();
    if (created) await admin`drop database ${admin(name)}`;
    await admin.end();
  }
});
