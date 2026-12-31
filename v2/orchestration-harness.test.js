import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createOrchestrationHarness, createFixtureOperationFence } from "./orchestration-harness.js";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const scope=hash("scope");
const operationId="fixture-operation-01";
const request={messages:[{role:"user",content:"synthetic"}]};
function fixture(outcomes,{fallbackAllowed=true,storeFailure,cleanup=true,clock=()=>0,sinkFailure=false,fence,providerAccountOverride}={}) {
  const attempts=[],commits=[],settlements=[],records=new Map(),issued=new WeakSet();
  let capturedCommit;
  const accountingStore={
    async claim(x){
      if(storeFailure==="claim")throw Error("lost claim");
      const key=JSON.stringify([x.scope,x.operationHash]);
      if(records.has(key))return "duplicate";
      const outcome=outcomes.find((_,i)=>hash("route"+i)===x.quote.route);
      if(["provider_availability","provider_budget","budget"].includes(outcome))return outcome;
      records.set(key,{...x,state:"reserved"});return x.attempt;
    },
    async grantDispatch(x){
      if(storeFailure==="grant")throw Error("lost grant");
      const row=records.get(JSON.stringify([x.scope,x.operationHash]));
      if(row.attempt!==x.attempt || row.state!=="reserved")return "denied";
      row.state="dispatch_granted";return x.attempt;
    },
    async lookup(x){return records.get(JSON.stringify([x.scope,x.operationHash]))??null;},
    async settle(x){
      if(storeFailure==="settle")throw Error("lost settle");
      if(storeFailure==="late_commit"){await Promise.resolve();assert.throws(()=>capturedCommit("late bytes"),/inactive_attempt/);}
      const row=records.get(JSON.stringify([x.scope,x.operationHash]));
      if(row?.state!=="dispatch_granted" || row.attempt!==x.attempt || row.quoteDigest!==x.quoteDigest)return "unresolved";
      if(x.state==="refused_before_dispatch")return "unresolved";
      row.state="settled";settlements.push(x);return "settled";
    }
  };
  const contracts=outcomes.map((outcome,index)=>{
    const route=hash("route"+index);
    const authority="fixture-"+index;
    return {authority,route,model:"demo",protocol:"openai-chat",providerAccount:providerAccountOverride??hash("provider"+index),revision:hash("revision"),tariff:hash("tariff"),
      quote:body=>({requestDigest:hash(body),maxProviderNano:"10",maxChargeNano:"20"}),
      async dispatch(body,ctx){
        attempts.push(index);
        capturedCommit=ctx.commit;
        assert.deepEqual(body,request);assert.ok(Object.isFrozen(body));
        if(outcome==="network_error")throw Error("unknown");
        if(outcome==="partial" || outcome==="commit_throw" || outcome==="stream_success" || outcome==="committed_refusal"){
          ctx.commit("synthetic bytes");
          if(outcome!=="stream_success" && outcome!=="committed_refusal")throw Error("incomplete");
        }
        if(outcome==="unverified")return {receipt:null};
        const state=(outcome==="refused" || outcome==="committed_refusal")?"refused_before_dispatch":outcome==="failed"?"failed_known":"succeeded";
        const receipt={authority,attempt:ctx.attempt,quoteDigest:ctx.quote.quoteDigest,operationHash:ctx.operationHash,receiptId:"receipt-"+index,state,
          providerNano:state==="refused_before_dispatch"?"0":"3",chargeNano:state==="refused_before_dispatch"?"0":"5"};
        issued.add(receipt);
        return {receipt,value:"synthetic result"};
      },
      verify:async raw=>issued.has(raw)?raw:null,
      cleanupComplete:async()=>typeof cleanup==="function"?cleanup():cleanup,
    };
  });
  const engine=createOrchestrationHarness({contracts,accountingStore,now:clock,fence});
  const options={scope,operationId,request,model:"demo",protocol:"openai-chat",explicitRoutes:contracts.map(r=>r.route),fallbackAllowed,mode:"paid",deadline:20,sink:{commit:b=>{commits.push(b);if(sinkFailure)throw Error("uncertain write");}}};
  return {run:override=>engine.run({...options,...override}),attempts,commits,settlements,records,options};
}
test("explicit chain permits exact provider-only preclaim denial before any dispatch",async()=>{
  const f=fixture(["provider_availability","provider_budget","succeeded"]);
  const result=await f.run();
  assert.equal(result.status,"succeeded");assert.equal(result.value,"synthetic result");
  assert.deepEqual(f.attempts,[2]);assert.equal(f.commits.length,0);
  assert.deepEqual(f.settlements.map(r=>[r.providerNano,r.chargeNano]),[["3","5"]]);
  assert.equal((await f.run()).status,"duplicate");assert.deepEqual(f.attempts,[2]);
});
test("unknown accounting outcomes, chargeable failures, abort and consent never fall through",async()=>{
  for(const first of ["network_error","unverified","failed","refused"]){
    const f=fixture([first,"succeeded"]);
    assert.equal((await f.run()).status,"non_retryable_attempt");
    assert.deepEqual(f.attempts,[0]);assert.equal(f.records.size,1);
  }
  const disabled=fixture(["provider_availability","succeeded"],{fallbackAllowed:false});
  assert.equal((await disabled.run()).status,"fallback_disabled");assert.deepEqual(disabled.attempts,[]);
  const expired=fixture(["refused","succeeded"],{clock:()=>20});
  assert.equal((await expired.run()).status,"unavailable");assert.deepEqual(expired.attempts,[]);
  const aborted=fixture(["refused","succeeded"]);const c=new AbortController();c.abort();
  assert.equal((await aborted.run({signal:c.signal})).status,"unavailable");assert.deepEqual(aborted.attempts,[]);
  const cleanup=fixture(["provider_budget","succeeded"],{cleanup:false});
  assert.equal((await cleanup.run()).status,"cleanup_unconfirmed");assert.deepEqual(cleanup.attempts,[]);
});
test("committed and uncertain sink writes preclude fallback; settled stream sends no second value",async()=>{
  for(const [outcome,sinkFailure] of [["partial",false],["commit_throw",true]]){
    const f=fixture([outcome,"succeeded"],{sinkFailure});
    const result=await f.run();
    assert.equal(result.status,"interrupted_after_commit");assert.equal(result.committed,true);
    assert.deepEqual(f.attempts,[0]);assert.equal(f.commits.length,1);
  }
  const f=fixture(["stream_success","succeeded"]);
  const result=await f.run();assert.equal(result.status,"succeeded");assert.equal(result.committed,true);assert.equal(result.value,undefined);assert.equal(f.commits.length,1);assert.deepEqual(f.attempts,[0]);
});
test("unknown claim/grant/settle failures cannot retry or double dispatch",async()=>{
  for(const storeFailure of ["claim","grant","settle"]){
    const f=fixture(["succeeded","succeeded"],{storeFailure});
    assert.equal((await f.run()).status,"non_retryable_attempt");
    assert.deepEqual(f.attempts,storeFailure==="settle"?[0]:[]);
    assert.equal((await f.run()).status,"duplicate");
  }
});
test("invalid plan, explicit free refusal, and incompatible logical model do not dispatch",async()=>{
  const f=fixture(["succeeded"]);
  assert.equal((await f.run({explicitRoutes:[hash("unknown")]})).status,"incompatible_route");
  assert.equal((await f.run({model:"other"})).status,"incompatible_route");
  assert.equal((await f.run({protocol:"openai-responses"})).status,"incompatible_route");
  assert.equal((await f.run({mode:"free"})).status,"unconfirmed_operation");
  assert.deepEqual(f.attempts,[]);
});
test("1000 same-scope concurrent logical operations never exceed one dispatch or settlement",async()=>{
  const f=fixture(["succeeded"]);
  const results=await Promise.all(Array.from({length:1000},()=>f.run()));
  assert.equal(results.filter(x=>x.status==="succeeded").length,1);
  assert.equal(results.filter(x=>x.status==="duplicate").length,999);
  assert.deepEqual(f.attempts,[0]);assert.equal(f.settlements.length,1);
  assert.equal((await f.run({request:{messages:[]}})).status,"conflict");
});

test("verified refusal after committed bytes cannot trigger fallback even if the adapter contradicts itself",async()=>{
  const f=fixture(["committed_refusal","succeeded"]);
  assert.equal((await f.run()).status,"interrupted_after_commit");
  assert.deepEqual(f.attempts,[0]);assert.equal(f.commits.length,1);assert.equal(f.settlements.length,0);
});
test("shared deadline or disconnect while cleaning prior preclaim denial blocks another attempt",async()=>{
  let clock=0;
  const f=fixture(["provider_availability","succeeded"],{clock:()=>clock,cleanup:()=>{clock=20;return true;}});
  assert.equal((await f.run()).status,"deadline");assert.deepEqual(f.attempts,[]);
  const controller=new AbortController();
  const aborted=fixture(["provider_budget","succeeded"],{cleanup:()=>{controller.abort();return true;}});
  assert.equal((await aborted.run({signal:controller.signal})).status,"client_aborted");assert.deepEqual(aborted.attempts,[]);
});
test("independent scope can reuse logical id without cross-account replay",async()=>{
  const f=fixture(["succeeded"]);
  assert.equal((await f.run()).status,"succeeded");
  assert.equal((await f.run({scope:hash("another-scope")})).status,"succeeded");
  assert.deepEqual(f.attempts,[0,0]);assert.equal(f.settlements.length,2);
});

test("retained commit callback is closed before asynchronous verification and settlement",async()=>{
  const f=fixture(["provider_availability","succeeded"],{storeFailure:"late_commit"});
  const result=await f.run();
  assert.equal(result.status,"succeeded");
  assert.deepEqual(f.attempts,[1]);assert.deepEqual(f.commits,[]);
  assert.deepEqual(f.settlements.map(r=>[r.providerNano,r.chargeNano]),[["3","5"]]);
});

test("caller budget denial does not silently shop for another provider",async()=>{
  const f=fixture(["budget","succeeded"]);
  assert.equal((await f.run()).status,"non_retryable_attempt");assert.deepEqual(f.attempts,[]);assert.equal(f.records.size,0);
});

test("logical fence distinguishes a provider account rebind even with same apparent route",async()=>{
  const fence=createFixtureOperationFence();
  const initial=fixture(["succeeded"],{fence});
  const changed=fixture(["succeeded"],{fence,providerAccountOverride:hash("rotated-account")});
  assert.equal((await initial.run()).status,"succeeded");
  assert.equal((await changed.run()).status,"conflict");
  assert.deepEqual(changed.attempts,[]);
});
