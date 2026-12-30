import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createBoundedAccounting } from "./accounting.js";
const hash = v=>createHash("sha256").update(v).digest("hex");
const authority="fixture", providerAccount=hash("provider-account"), route=hash("route"), revision=hash("revision"), tariff=hash("tariff"), scope=hash("scope");
const request={content:"a"};
const binding={authority,route,revision,tariff,requestDigest:hash(JSON.stringify(request)),mode:"paid",request};
function fixture(maxProviderNano="10",maxChargeNano="20",store={}) {
  let dispatches=0;
  const engine=createBoundedAccounting({store,contracts:[{authority,providerAccount,route,revision,tariff,
    quote:r=>({requestDigest:hash(JSON.stringify(r)),maxProviderNano,maxChargeNano}),
    dispatch:async r=>{dispatches++;assert.equal(r.content,"a");assert.ok(Object.isFrozen(r));return {receipt:null};},
    verify:async ()=>null}]});
  return {engine,dispatches:()=>dispatches};
}
test("1,000 invalid amount forms, max boundary and explicit free/paid",()=>{
  for(let i=0;i<1000;i++){
    const invalid = [String(-i-1),i,i+".00","0"+i,i+"e2"][i%5];
    assert.throws(()=>fixture(invalid).engine.issue(binding),/invalid_amount/);
  }
  assert.equal(fixture("9223372036854775807").engine.issue(binding).maxProviderNano,"9223372036854775807");
  assert.throws(()=>fixture("9223372036854775808").engine.issue(binding),/invalid_amount/);
  assert.throws(()=>fixture("0","1").engine.issue({...binding,mode:"free"}),/not_free/);
  assert.throws(()=>fixture("1","0").engine.issue({...binding,mode:"free"}),/not_free/);
  assert.throws(()=>fixture("0","0").engine.issue(binding),/use_free_quote/);
  assert.equal(fixture("0","0").engine.issue({...binding,mode:"free"}).maxChargeNano,"0");
});
test("request is snapshotted before asynchronous claim acknowledgement",async()=>{
  let acknowledge;
  const f=fixture("10","20",{claim:x=>new Promise(resolve=>acknowledge=()=>resolve(x.attempt)),grantDispatch:async x=>x.attempt,lookup:async()=>null});
  const mutable={content:"a"};
  const quote=f.engine.issue({...binding,request:mutable});
  const pending=f.engine.execute({scope,operationId:"immutable-request-01",quote,request:mutable});
  mutable.content="b";
  acknowledge();
  assert.equal((await pending).status,"unknown_outcome");
  assert.equal(f.dispatches(),1);
});
test("unconfirmed or rejected admission never dispatches",async()=>{
  for (let i=0;i<100;i++){
    const status=["budget","duplicate","conflict","unenrolled","invalid"][i%5];
    const f=fixture("10","20",{claim:async()=>status});
    const quote=f.engine.issue(binding);
    assert.equal((await f.engine.execute({scope,operationId:"rejected-operation-01",quote,request})).status,status);
    assert.equal(f.dispatches(),0);
  }
});

test("rejected or lost dispatch grant never dispatches",async()=>{
  for (const grantDispatch of [async()=> "not_reserved",async()=>{throw Error("ack lost");},async()=>null]){
    const f=fixture("10","20",{claim:async x=>x.attempt,grantDispatch});
    const quote=f.engine.issue(binding);
    assert.ok(["unknown_dispatch_grant","dispatch_denied"].includes((await f.engine.execute({scope,operationId:"grant-rejected-0001",quote,request})).status));
    assert.equal(f.dispatches(),0);
  }
});
