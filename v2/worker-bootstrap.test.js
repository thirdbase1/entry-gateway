import test from "node:test";
import assert from "node:assert/strict";
import { createWorkerV2Bootstrap } from "./worker-bootstrap.js";
import { createV2DatabaseExecutorFromBindings } from "./database-executor.js";
import { cleanupTracker } from "./local-ingress-adapter.js";
const hex=c=>c.repeat(64);
const bindings={GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:"isolated-conifer-runtime-v1",GATEWAY_V2_DATABASE_URL:"postgresql://gw_v2_runtime:fixture@fixture.neon.tech/fixture",GATEWAY_V2_PUBLICATION_AUTHORITY_ID:hex("a"),GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID:hex("b"),GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:hex("c")};
const identity={route:hex("0"),revision:hex("1"),tariff:hex("2"),providerAccount:hex("3"),credentialGeneration:hex("4"),transportGeneration:hex("5"),adapterId:"native-openai-chat-v1",protocol:"openai-chat"};
const source=()=>({authorityId:hex("a"),commitmentKeyId:hex("b"),cohort:{scope:hex("e"),providerAccount:identity.providerAccount},enrollments:[{credentialHash:hex("d"),scope:hex("e")}],loadPublishedInput:async()=>({}),requestBounds:()=>({inputTokenUpperBound:1,maxOutputTokens:1}),resolveContract:async id=>({...Object.fromEntries(Object.keys(identity).map(k=>[k,id[k]])),authority:"fixture",quotePrepared(){},extractReceipt(){},verifyReceipt(){}}),resolveCredential:async ({identity:id})=>({providerAccount:id.providerAccount,credentialGeneration:id.credentialGeneration,transportGeneration:id.transportGeneration,credential:"synthetic-only-key"})});
const make=(over={})=>createWorkerV2Bootstrap({bindings,createDatabase:bindings=>({...createV2DatabaseExecutorFromBindings(bindings),cohort:async()=>({scope:hex("e"),providerAccount:identity.providerAccount,authority:hex("a")})}),loadAuthority:async()=>source(),installRuntime:async()=>true,...over});
const tick=()=>new Promise(r=>setTimeout(r,10));
test("disabled legacy path and missing trusted authority never read a secret or enter native bridge",async()=>{
 let secretReads=0,installCalls=0;
 const off={...bindings,GATEWAY_V2_RUNTIME_ENABLED:"0",get GATEWAY_V2_DATABASE_URL(){secretReads++;throw Error("must not read");}};
 const legacy=make({bindings:off,installRuntime:async()=>{installCalls++;return true;}});
 assert.equal(await legacy.ensure(),"disabled");assert.equal(secretReads,0);
 const missing=make({bindings:{...bindings,get GATEWAY_V2_DATABASE_URL(){secretReads++;throw Error("must not read");}},loadAuthority:null,installRuntime:async()=>{installCalls++;return true;}});
 assert.equal(await missing.ensure(),"unavailable");assert.equal(await missing.ensure(),"unavailable");assert.equal(secretReads,0);assert.equal(installCalls,0);
});
test("only explicit dedicated configuration and exact trusted authority enable one installation",async()=>{
 let installs=0,seen;
 const bootstrap=make({loadAuthority:async value=>{assert.deepEqual(Object.keys(value).sort(),["authorityId","commitmentKeyId","signal"]);assert.equal(value.authorityId,hex("a"));return source();},installRuntime:async config=>{installs++;seen=config;return true;}});
 assert.equal(await bootstrap.ensure(),"installed");assert.equal(await bootstrap.ensure(),"installed");assert.equal(installs,1);
 assert.equal(typeof seen.query,"function");assert.equal(seen.publicationAuthority.authority,hex("a"));assert.equal(seen.publicationAuthority.commitmentKeyId,hex("b"));assert.equal(seen.publicationAuthority.privateCommitmentKey.length,32);assert.equal(seen.enrollments[0].scope,hex("e"));
 assert.equal(Object.hasOwn(seen,"fetchImpl"),false);assert.equal(Object.hasOwn(seen,"verifyInferenceBearer"),false);
 assert.equal((await seen.resolveContract(identity)).credentialGeneration,identity.credentialGeneration);
 assert.equal(await seen.resolveCredential({credentialRef:"FIXTURE_REF",identity}),"synthetic-only-key");
 const wrong=make({loadAuthority:async()=>({...source(),resolveCredential:async()=>({providerAccount:identity.providerAccount,credentialGeneration:hex("f"),transportGeneration:identity.transportGeneration,credential:"synthetic-wrong-key"})}),installRuntime:async config=>{await assert.rejects(config.resolveCredential({identity}),/v2_worker_authority_unavailable/);return true;}});
 assert.equal(await wrong.ensure(),"installed");
});
test("missing, mismatched, malformed or unexpected authority data stays uninstalled",async()=>{
 let installs=0;
 const cases=[{bindings:{...bindings,GATEWAY_V2_DATABASE_ENABLED:"0"}},{bindings:{...bindings,GATEWAY_V2_DATABASE_URL:undefined}},{bindings:{...bindings,GATEWAY_METRICS_DATABASE_URL:bindings.GATEWAY_V2_DATABASE_URL}},{bindings:{...bindings,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:"bad"}},{loadAuthority:async()=>({...source(),authorityId:hex("f")})},{loadAuthority:async()=>({...source(),commitmentKeyId:hex("f")})},{loadAuthority:async()=>({...source(),resolveContract:null})},{loadAuthority:async()=>({...source(),enrollments:[]})},{loadAuthority:async()=>({...source(),cohort:{scope:hex("f"),providerAccount:identity.providerAccount}})},{loadAuthority:async()=>({...source(),cohort:{scope:hex("e"),providerAccount:hex("f")}})},{loadAuthority:async()=>({...source(),enrollments:[...source().enrollments,{credentialHash:hex("f"),scope:hex("0")}]})},{loadAuthority:async()=>({...source(),query:()=>{}})}];
 for(const over of cases){const b=make({...over,installRuntime:async()=>{installs++;return true;}});assert.equal(await b.ensure(),"unavailable");assert.equal(await b.ensure(),"unavailable");}assert.equal(installs,0);
});
test("concurrent request never awaits another invocation's startup and late install cannot reopen wrapper",async()=>{
 let finishLoad,installCalls=0;
 const b=make({loadAuthority:()=>new Promise(r=>finishLoad=r),installRuntime:async()=>{installCalls++;return true;}});
 const first=b.ensure();await tick();
 assert.equal(await b.ensure(),"installing");finishLoad(source());assert.equal(await first,"installed");assert.equal(installCalls,1);
 let finishInstall;const late=make({timeoutMs:100,installRuntime:()=>new Promise(r=>finishInstall=r)});
 assert.equal(await late.ensure(),"unavailable");finishInstall(true);await tick();assert.equal(await late.ensure(),"unavailable");
});


test("ignored startup cancellation remains request-owned until actual completion",async()=>{
  let finishInstall;
  const tracker=cleanupTracker();
  const b=make({timeoutMs:100,installRuntime:()=>new Promise(resolve=>finishInstall=resolve)});
  assert.equal(await b.ensure({cleanup:tracker}),"unavailable");
  assert.equal(tracker.pending(),1); // loader resolved, installer still owns work
  assert.equal(await b.ensure({cleanup:cleanupTracker()}),"unavailable");
  finishInstall(true);await tracker.wait();assert.equal(tracker.pending(),0);
  assert.equal(await b.ensure(),"unavailable");
});

test("database cohort mismatch refuses initialization before commitment or provider secrets",async()=>{
 for(const cohort of [{scope:hex("0"),providerAccount:identity.providerAccount,authority:hex("a")},{scope:hex("e"),providerAccount:hex("0"),authority:hex("a")},{scope:hex("e"),providerAccount:identity.providerAccount,authority:hex("0")}]){
  let keyReads=0,providerReads=0,installs=0;
  const b=make({bindings:{...bindings,get GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX(){keyReads++;return hex("c");}},createDatabase:()=>({query:async()=>[],cohort:async()=>cohort}),loadAuthority:async()=>({...source(),resolveCredential:async()=>{providerReads++;throw Error("must not read");}}),installRuntime:async()=>{installs++;return true;}});
  assert.equal(await b.ensure(),"unavailable");assert.equal(keyReads,0);assert.equal(providerReads,0);assert.equal(installs,0);
 }
 const sameScope=make({loadAuthority:async()=>({...source(),enrollments:[...source().enrollments,{credentialHash:hex("0"),scope:hex("e")}]})});
 assert.equal(await sameScope.ensure(),"installed");
});
