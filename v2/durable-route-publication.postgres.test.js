import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createDurableRoutePublicationAuthority, publicationCommitmentKeyCheck } from "./durable-route-publication.js";
import { compileTrustedRouteTable } from "./trusted-route-table.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const hash=v=>createHash("sha256").update(v).digest("hex");
const routeId="12345678-1234-1234-1234-123456789abc",protocol="openai-chat",modelId="fixture-model";
const principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const capabilities={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
function fixture(revision,bindingRevision,{routeRevision=1,credential="A",transport="A",priority=10,omit=false}={}) {
 const native={routeId,revision:routeRevision,provider:"fixture-provider",protocol,upstreamBaseURL:"https://fixture.invalid/v1",upstreamModel:"fixture-wire-model",upstreamApiKeyEnv:"FIXTURE_PRIVATE_ENV",context_window:100,v2Capabilities:structuredClone(capabilities),cost:{input:1,output:2,cache_read:0,cache_write:0}};
 const binding={providerId:native.provider,protocol,approvedModels:[{modelId,routeId,revision:routeRevision}],contextWindow:100,v2Capabilities:structuredClone(capabilities),configuredRateMicroUsdPerMillion:{...rates},ready:true,providerAccount:hash("account"),credentialGeneration:hash("credential"+credential),transportGeneration:hash("transport"+transport),nativeRoutes:new Map([[routeId,native]])};
 const route={routeId,modelId,bindingId:"fixture-binding",protocol,enabled:true,priority,weight:1,v2Capabilities:structuredClone(capabilities),configuredRateMicroUsdPerMillion:{...rates}};
 return {principal,publication:{revision,bindingRevision,routes:omit?[]:[route]},bindingRevision,bindings:new Map(omit?[]:[["fixture-binding",binding]]),aliasesByModel:new Map()};
}
test("durable publication CAS, exact compiler witness, rotation and restart on disposable PostgreSQL",{skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const connection={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...connection,database:"postgres",max:1});
 const database="gw_v2_publication_fixture_"+randomUUID().replaceAll("-","");
 let sql,ddl;
 try {
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...connection,database,max:16});ddl=postgres({...connection,database,max:1});
  // This isolated authority schema is independent of the financial ledger.
  await ddl.unsafe(await readFile(new URL("../migrations/0012-v2-route-publication.sql",import.meta.url),"utf8"));
  const authority=hash("fixture-authority"),commitmentKeyId=hash("fixture-key-generation"),privateCommitmentKey=Buffer.alloc(32,42);
  const keyCheck=publicationCommitmentKeyCheck(authority,privateCommitmentKey);
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${commitmentKeyId},${keyCheck})`;
  const create=(query=(text,params)=>sql.unsafe(text,params))=>createDurableRoutePublicationAuthority({authority,commitmentKeyId,privateCommitmentKey,query});
  const publish=(issuer,f,expectedPublicationRevision,expectedBindingRevision)=>issuer.publish({input:f,expectedPublicationRevision,expectedBindingRevision});
  const f1=fixture(1,1),f2=fixture(1,1,{priority:20});
  const contenders=await Promise.all([publish(create(),f1,0,0),publish(create(),f2,0,0)]);
  assert.equal(contenders.filter(r=>r.ok).length,1,JSON.stringify(contenders));assert.equal(contenders.filter(r=>r.code==="stale").length,1);
  const winner=contenders[0].ok?f1:f2, winning=contenders.find(r=>r.ok);
  const restored=await create().restore(winner);assert.equal(restored.ok,true);assert.equal(restored.snapshotId,winning.snapshotId);
  assert.equal(compileTrustedRouteTable({principal,publicationWitness:restored.publicationWitness}).ok,true);
  assert.equal((await create().restore(contenders[0].ok?f2:f1)).code,"publication_mismatch");
  assert.equal((await create().restore(fixture(1,1,{transport:"wrong"}))).code,"publication_mismatch");
  const freshDrift=structuredClone(winner);freshDrift.bindings.get("fixture-binding").nativeRoutes.get(routeId).upstreamBaseURL="https://fresh-drift.invalid/v1";
  assert.equal((await create().restore(freshDrift)).code,"publication_mismatch");
  const refDrift=structuredClone(winner);refDrift.bindings.get("fixture-binding").nativeRoutes.get(routeId).upstreamApiKeyEnv="DIFFERENT_FIXTURE_REF";
  assert.equal((await create().restore(refDrift)).code,"publication_mismatch");
  const policyDrift=structuredClone(winner);policyDrift.bindings.get("fixture-binding").nativeRoutes.get(routeId).timeoutMs=1234;
  assert.equal((await create().restore(policyDrift)).code,"publication_mismatch");
  const wrongKey=createDurableRoutePublicationAuthority({authority,commitmentKeyId,privateCommitmentKey:Buffer.alloc(32,43),query:(text,params)=>sql.unsafe(text,params)});
  assert.equal((await wrongKey.restore(winner)).code,"publication_mismatch");
  // Revision CAS across independent publisher processes, not just the local witness.
  const secondRace=await Promise.all(Array.from({length:20},()=>publish(create(),fixture(2,1,{priority:30}),1,1)));
  assert.equal(secondRace.filter(r=>r.ok).length,1);assert.equal(secondRace.filter(r=>r.code==="stale").length,19);
  const raw=secondRace.find(r=>r.ok).routeWitnesses[0];
  // Direct malformed/duplicate SQL proposals cannot partially advance head.
  const direct=async routes=>(await sql.unsafe("SELECT gw_v2_publish_route_table($1,$2,$3,2,1,3,2,$4,$5::jsonb) AS result",[authority,commitmentKeyId,keyCheck,hash("invalid-proposal"),routes]))[0].result;
  assert.equal(await direct([raw,raw]),"invalid");
  assert.equal(await direct([{...raw,routeRevision:"1"}]),"invalid");
  assert.equal(await direct([{...raw,credentialRef:"fixture-forbidden-field"}]),"invalid");
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_publication_history WHERE authority=${authority}`)[0].n,2);
  assert.equal((await publish(create(),fixture(3,1,{credential:"B"}),2,1)).code,"identity_conflict");
  assert.equal((await publish(create(),fixture(3,1,{credential:"B",routeRevision:2}),2,1)).code,"identity_conflict");
  const rotated=fixture(3,2,{credential:"B",transport:"B",routeRevision:2});
  assert.equal((await publish(create(),rotated,2,1)).ok,true);
  const sameProcess=create();assert.equal((await sameProcess.restore(rotated)).ok,true);
  const drift=fixture(4,2,{credential:"B",transport:"B",routeRevision:2});drift.bindings.get("fixture-binding").nativeRoutes.get(routeId).upstreamBaseURL="https://different.invalid/v1";
  assert.equal((await publish(sameProcess,drift,3,2)).ok,false);
  const freshPublishDrift=fixture(4,3,{credential:"B",transport:"B",routeRevision:3});freshPublishDrift.bindings.get("fixture-binding").nativeRoutes.get(routeId).upstreamBaseURL="https://fresh-drift.invalid/v1";
  assert.equal((await publish(create(),freshPublishDrift,3,2)).code,"identity_conflict");
  assert.equal((await publish(create(),fixture(4,3,{omit:true}),3,2)).ok,true);
  const wrongEmptyKey=createDurableRoutePublicationAuthority({authority,commitmentKeyId,privateCommitmentKey:Buffer.alloc(32,43),query:(text,params)=>sql.unsafe(text,params)});
  assert.equal((await wrongEmptyKey.restore(fixture(4,3,{omit:true}))).code,"publication_mismatch");
  assert.equal((await publish(create(),fixture(5,4,{credential:"A",transport:"A",routeRevision:1}),4,3)).code,"identity_conflict");
  assert.equal((await publish(create(),fixture(5,4,{credential:"A",transport:"A",routeRevision:3}),4,3)).code,"identity_conflict");
  const updated=fixture(5,4,{credential:"C",transport:"C",routeRevision:3});
  const lost=create(async(text,params)=>{await sql.unsafe(text,params);throw Error("synthetic lost commit ack");});
  assert.equal((await publish(lost,updated,4,3)).code,"publication_unconfirmed");
  assert.equal((await publish(lost,updated,4,3)).code,"publication_authority_unconfirmed");
  assert.equal((await create().restore(updated)).ok,true);
  assert.equal((await publish(create(),updated,4,3)).code,"stale");
  const head=(await sql`SELECT publication_revision,binding_revision FROM gw_v2_publication_heads WHERE authority=${authority}`)[0];assert.deepEqual([head.publication_revision,head.binding_revision],["5","4"]);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_publication_history WHERE authority=${authority}`)[0].n,5);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_publication_route_witnesses WHERE authority=${authority}`)[0].n,4);
  const serialized=JSON.stringify(await sql`SELECT * FROM gw_v2_publication_route_witnesses`);assert.ok(!serialized.includes("FIXTURE_PRIVATE_ENV")&&!serialized.includes("fixture.invalid")&&!serialized.includes("fixture-wire-model")&&!serialized.includes(privateCommitmentKey.toString("hex")));
  assert.equal((await sql`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE n.nspname='public' AND p.proname='gw_v2_publish_route_table' AND x.grantee=0 AND x.privilege_type='EXECUTE'`)[0].n,0);
 }finally{if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();}
});
