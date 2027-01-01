import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createDormantRoutingSeedDeriver, matchesRoutingSeedAuthority } from "./routing-seed.js";
const authorityId = "a".repeat(64);
const key = () => Buffer.alloc(32, 42);
const tuple = {scope:"b".repeat(64),operationId:"synthetic-operation-0001",publicationRevision:3,bindingRevision:2,snapshotId:"c".repeat(64)};
const make = () => createDormantRoutingSeedDeriver({routingKey:key(),authorityId});
test("dedicated routing seed uses exact canonical domain and is stable under independent process construction",()=>{
  const seed=make().derive(tuple);
  const expected=createHmac("sha256",key()).update(JSON.stringify(["entry-gateway-v2-advisory-routing-seed-v1",authorityId,tuple.scope,tuple.operationId,3,2,tuple.snapshotId])).digest("hex");
  assert.equal(seed,expected);assert.match(seed,/^[a-f0-9]{64}$/);
  assert.equal(make().derive(Object.fromEntries(Object.entries(tuple).reverse())),seed);
  const inputKey=key();const held=createDormantRoutingSeedDeriver({routingKey:inputKey,authorityId});
  inputKey.fill(17);assert.equal(held.derive(tuple),seed);
  assert.equal(JSON.stringify(held),"{}");
});
test("scope, operation, publication generation, authority and dedicated key produce distinct synthetic seeds",()=>{
  const stable=make(),seed=stable.derive(tuple);
  for(const delta of [{scope:"d".repeat(64)},{operationId:"synthetic-operation-0002"},{publicationRevision:4},{bindingRevision:3},{snapshotId:"d".repeat(64)}])
    assert.notEqual(stable.derive({...tuple,...delta}),seed);
  assert.notEqual(createDormantRoutingSeedDeriver({routingKey:key(),authorityId:"d".repeat(64)}).derive(tuple),seed);
  assert.notEqual(createDormantRoutingSeedDeriver({routingKey:Buffer.alloc(32,24),authorityId}).derive(tuple),seed);
});
test("invalid key, authority, bounds, shape, and accessor inputs fail without producing a seed",()=>{
  for(const bad of [null,{routingKey:key()},{routingKey:Buffer.alloc(31),authorityId},{routingKey:Buffer.alloc(33),authorityId},{routingKey:"x".repeat(32),authorityId},{routingKey:key(),authorityId:"A".repeat(64)},{routingKey:key(),authorityId,other:true}])
    assert.throws(()=>createDormantRoutingSeedDeriver(bad),/invalid_routing_seed_configuration/);
  const stable=make();
  for(const delta of [{scope:"b".repeat(63)},{scope:"B".repeat(64)},{operationId:"too-short"},{operationId:"a".repeat(129)},{operationId:"synthetic/invalid-operation"},{publicationRevision:0},{publicationRevision:1.1},{publicationRevision:Number.MAX_SAFE_INTEGER+1},{bindingRevision:"2"},{snapshotId:"C".repeat(64)},{extra:1}])
    assert.equal(stable.derive({...tuple,...delta}),null);
  assert.equal(stable.derive(null),null);
  assert.equal(stable.derive(Object.create(tuple)),null);
  assert.equal(stable.derive({...tuple,[Symbol("extra")]:1}),null);
  const accessor={...tuple,get scope(){throw Error("must not invoke accessor");}};
  assert.equal(stable.derive(accessor),null);
  assert.throws(()=>createDormantRoutingSeedDeriver({get routingKey(){throw Error("must not invoke accessor");},authorityId}),/invalid_routing_seed_configuration/);
});
test("intrinsic key length, exact copied bytes, no shadowed length or shared backing",()=>{
  const short=new Uint8Array(1);
  Object.defineProperty(short,"byteLength",{value:32});
  const shortBoth=new Uint8Array(1);
  Object.defineProperties(shortBoth,{byteLength:{value:32},length:{value:32}});
  const ownLength=key();Object.defineProperty(ownLength,"length",{value:1});
  const ownAccessor=key();Object.defineProperty(ownAccessor,"byteLength",{get(){throw Error("must not invoke accessor");}});
  const subclass=new (class extends Uint8Array {})(32);
  const shared=new Uint8Array(new SharedArrayBuffer(32));
  const resizable=new Uint8Array(new ArrayBuffer(32,{maxByteLength:64}));
  const proxy=new Proxy(key(),{});
  for(const routingKey of [short,shortBoth,ownLength,ownAccessor,subclass,shared,resizable,proxy])
    assert.throws(()=>createDormantRoutingSeedDeriver({routingKey,authorityId}),/invalid_routing_seed_configuration/);
  const slice=new Uint8Array(64).subarray(16,48);slice.fill(42);
  assert.equal(createDormantRoutingSeedDeriver({routingKey:slice,authorityId}).derive(tuple),make().derive(tuple));
});
test("dormant deriver authority matcher refuses forged objects and unrelated authority",()=>{
 const exact=make();
 assert.equal(matchesRoutingSeedAuthority(exact,authorityId),true);
 assert.equal(matchesRoutingSeedAuthority({...exact},authorityId),false);
 assert.equal(matchesRoutingSeedAuthority({derive:exact.derive},authorityId),false);
 assert.equal(matchesRoutingSeedAuthority(exact,"b".repeat(64)),false);
 assert.equal(matchesRoutingSeedAuthority(exact,undefined),false);
 assert.equal(matchesRoutingSeedAuthority(null,authorityId),false);
 assert.equal(matchesRoutingSeedAuthority(createDormantRoutingSeedDeriver({routingKey:key(),authorityId:"b".repeat(64)}),authorityId),false);
});
