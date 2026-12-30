import test from "node:test";
import assert from "node:assert/strict";
import { createWeightedAdmission, estimateReservationBytes } from "./v2/weighted-admission.js";

test("invalid or overflowing capacity inputs fail closed", () => {
  for (const value of [0,-1,1.5,NaN,Infinity,"1",null,undefined,Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>createWeightedAdmission({budgetBytes:value,maxLeases:1}));
    assert.throws(()=>createWeightedAdmission({budgetBytes:1,maxLeases:value}));
    assert.throws(()=>createWeightedAdmission({budgetBytes:1,maxLeases:1}).tryAcquire(value));
  }
  const inputs={decodedInputBytes:1,responseBudgetBytes:2,inputMultiplier:8,outputMultiplier:8,fixedBytes:10};
  assert.equal(estimateReservationBytes(inputs),34);
  assert.throws(()=>estimateReservationBytes({...inputs,decodedInputBytes:Number.MAX_SAFE_INTEGER}));
  assert.throws(()=>estimateReservationBytes({...inputs,fixedBytes:Number.MAX_SAFE_INTEGER}));
  assert.throws(()=>estimateReservationBytes({...inputs,decodedInputBytes:0,responseBudgetBytes:0,fixedBytes:0}));
  assert.throws(()=>estimateReservationBytes({...inputs,inputMultiplier:"8"}));
});

test("weight and lease caps, resize rejection, and release are atomic", async () => {
  const gate=createWeightedAdmission({budgetBytes:100,maxLeases:10});
  const claims=await Promise.all(Array.from({length:100},()=>Promise.resolve().then(()=>gate.tryAcquire(10))));
  const admitted=claims.filter(Boolean);
  assert.equal(admitted.length,10);
  assert.deepEqual(gate.snapshot(),{budgetBytes:100,maxLeases:10,usedBytes:100,active:10,rejected:90});
  const [first,second]=admitted;
  assert.equal(first.tryResize(11),false);
  assert.equal(first.snapshot().weight,10);
  assert.equal(first.tryResize(5),true);
  assert.equal(second.tryResize(15),true);
  assert.equal(first.release(),true);
  assert.equal(first.release(),false);
  assert.equal(first.tryResize(1),false);
  for(const lease of admitted.slice(1)) assert.equal(lease.release(),true);
  assert.equal(gate.snapshot().usedBytes,0);
  assert.equal(gate.snapshot().active,0);
  const countGate=createWeightedAdmission({budgetBytes:100,maxLeases:1});
  assert.ok(countGate.tryAcquire(1));
  assert.equal(countGate.tryAcquire(1),null);
});

test("1000 seeded lifecycle sequences preserve exact reservation conservation", () => {
  let rng=0x8e2a7c01;
  const next=()=>{rng=(Math.imul(rng,1664525)+1013904223)>>>0;return rng;};
  for(let run=0;run<1000;run++) {
    const gate=createWeightedAdmission({budgetBytes:1+next()%1000,maxLeases:1+next()%20});
    const handles=[];
    for(let i=0;i<100;i++) {
      const op=next()%3;
      if(op===0||!handles.length) {
        const lease=gate.tryAcquire(1+next()%300);
        if(lease)handles.push(lease);
      } else {
        const lease=handles[next()%handles.length];
        if(op===1) {
          const before=lease.snapshot();
          if(!lease.tryResize(1+next()%300)) assert.deepEqual(lease.snapshot(),before);
        } else {
          const wasActive=lease.snapshot().active;
          assert.equal(lease.release(),wasActive);
        }
      }
      const expected=handles.map(x=>x.snapshot()).filter(x=>x.active);
      const snap=gate.snapshot();
      assert.equal(snap.active,expected.length);
      assert.equal(snap.usedBytes,expected.reduce((sum,x)=>sum+x.weight,0));
      assert.ok(snap.usedBytes>=0&&snap.usedBytes<=snap.budgetBytes);
      assert.ok(snap.active<=snap.maxLeases);
    }
    for(const lease of handles)lease.release();
    assert.equal(gate.snapshot().usedBytes,0);
    assert.equal(gate.snapshot().active,0);
  }
});
