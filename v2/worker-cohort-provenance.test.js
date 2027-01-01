import test from "node:test";
import assert from "node:assert/strict";
import { createWorkerV2Bootstrap, matchesVerifiedWorkerCohort } from "./worker-bootstrap.js";
const hex=c=>c.repeat(64);
const tuple=()=>({scope:hex("e"),providerAccount:hex("3"),authority:hex("a"),commitmentKeyId:hex("b")});
const dbCohort=()=>{const {commitmentKeyId:_,...cohort}=tuple();return cohort;};
const bindings=()=>({GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_PUBLICATION_AUTHORITY_ID:hex("a"),GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID:hex("b"),GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:hex("c")});
const source=()=>({authorityId:hex("a"),commitmentKeyId:hex("b"),cohort:{scope:hex("e"),providerAccount:hex("3")},enrollments:[{credentialHash:hex("d"),scope:hex("e")}],loadPublishedInput(){},requestBounds(){},resolveContract(){},resolveCredential(){throw Error("must not invoke provider credential resolver");}});
const make=(over={})=>createWorkerV2Bootstrap({bindings:bindings(),createDatabase:()=>({query(){throw Error("no DB query fixture");},cohort:async()=>dbCohort()}),loadAuthority:async()=>source(),installRuntime:async()=>true,...over});
test("only successful exact checked bootstrap has opaque cohort metadata provenance",async()=>{
 const b=make();assert.equal(matchesVerifiedWorkerCohort(b,tuple()),false);
 assert.equal(await b.ensure(),"installed");assert.equal(matchesVerifiedWorkerCohort(b,tuple()),true);
 assert.equal(matchesVerifiedWorkerCohort({...b},tuple()),false);
 assert.equal(matchesVerifiedWorkerCohort(make(),tuple()),false);
 for(const field of Object.keys(tuple()))assert.equal(matchesVerifiedWorkerCohort(b,{...tuple(),[field]:hex("0")}),false);
 assert.equal(matchesVerifiedWorkerCohort(b,{...tuple(),other:true}),false);
 assert.equal(matchesVerifiedWorkerCohort(b,{...tuple(),get scope(){throw Error("must not invoke accessor");}}),false);
 assert.deepEqual(Object.keys(b),["enabled","ensure"]);
 assert.equal(JSON.stringify(b),"{}");
});
test("source and DB fixture inputs remain captured despite caller mutation",async()=>{
 const cohort=dbCohort(),candidate=source();
 const b=make({createDatabase:()=>({query(){throw Error("no DB query fixture");},cohort:async()=>cohort}),loadAuthority:async()=>candidate,installRuntime:async()=>{
  cohort.scope=hex("f");candidate.cohort.scope=hex("f");candidate.enrollments[0].scope=hex("f");return true;
 }});
 assert.equal(await b.ensure(),"installed");assert.equal(matchesVerifiedWorkerCohort(b,tuple()),true);
 assert.equal(matchesVerifiedWorkerCohort(b,{...tuple(),scope:hex("f")}),false);
});
test("disabled, failed read, mismatched source/cohort, failed or late installer cannot mint",async()=>{
 const cases=[
  {bindings:{...bindings(),GATEWAY_V2_RUNTIME_ENABLED:"0"}},
  {createDatabase:()=>({query(){},cohort:async()=>{throw Error("synthetic read failure");}})},
  {createDatabase:()=>({query(){},cohort:async()=>({...dbCohort(),scope:hex("f")})})},
  {createDatabase:()=>({query(){},cohort:async()=>({...dbCohort(),authority:hex("f")})})},
  {loadAuthority:async()=>({...source(),enrollments:[{credentialHash:hex("d"),scope:hex("f")}]})},
  {loadAuthority:async()=>({...source(),authorityId:hex("f")})},
  {loadAuthority:async()=>({...source(),commitmentKeyId:hex("f")})},
  {installRuntime:async()=>false},
 ];
 for(const over of cases){
  const b=make(over);assert.notEqual(await b.ensure(),"installed");
  assert.equal(matchesVerifiedWorkerCohort(b,tuple()),false);
 }
 let finish;const pending=make({timeoutMs:100,installRuntime:()=>new Promise(resolve=>{finish=resolve;})});
 const wait=pending.ensure();await new Promise(r=>setTimeout(r,10));
 assert.equal(matchesVerifiedWorkerCohort(pending,tuple()),false);
 assert.equal(await wait,"unavailable");finish(true);await new Promise(r=>setTimeout(r,10));
 assert.equal(matchesVerifiedWorkerCohort(pending,tuple()),false);
});
