import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {authority,keyId,keyHex,credentialRef,providerKey,operatorConfig,configBindings,expectedKeyId} from "./operator-authority-fixture-data.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const hash=v=>createHash("sha256").update(v).digest("hex");
const key=Buffer.from(keyHex,"hex");
const input=async config=>(await createWorkerV2AuthoritySource({...configBindings(config,{chunked:true}),[credentialRef]:providerKey})({authorityId:config.authorityId,commitmentKeyId:keyId})).loadPublishedInput();
test("operator contract, enrollment and bounds are keyed publication policy across real PostgreSQL restart",{skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...cfg,database:"postgres",max:1}),database="gw_v2_operator_policy_"+randomUUID().replaceAll("-","");let sql,ddl;
 try{
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...cfg,database,max:8});ddl=postgres({...cfg,database,max:1});
  await ddl.unsafe(await readFile(new URL("../migrations/0012-v2-route-publication.sql",import.meta.url),"utf8"));
  const create=a=>createDurableRoutePublicationAuthority({authority:a,commitmentKeyId:keyId,privateCommitmentKey:key,query:(text,args)=>sql.unsafe(text,args)});
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${keyId},${publicationCommitmentKeyCheck(authority,key)})`;
  const initial=await input(operatorConfig());
  assert.equal((await create(authority).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:initial})).ok,true);
  assert.equal((await create(authority).restore(await input(operatorConfig()))).ok,true);
  const changedCap=operatorConfig({maxProviderNano:"31"});assert.equal((await create(authority).restore(await input(changedCap))).code,"publication_mismatch");
  const changedEnrollment=operatorConfig();changedEnrollment.enrollments[0].scope=hash("other-customer-scope");assert.equal((await create(authority).restore(await input(changedEnrollment))).code,"publication_mismatch");
  const changedBounds=operatorConfig();changedBounds.requestBounds.profile.models[0].inputTokenUpperBound=51;assert.equal((await create(authority).restore(await input(changedBounds))).code,"publication_mismatch");
  const stale=await input(operatorConfig({publicationRevision:2,bindingRevision:1,routeRevision:1,maxProviderNano:"31"}));assert.equal((await create(authority).publish({expectedPublicationRevision:1,expectedBindingRevision:1,input:stale})).code,"identity_conflict");
  const advanced=operatorConfig({publicationRevision:2,bindingRevision:2,routeRevision:2,maxProviderNano:"31"});assert.equal((await create(authority).publish({expectedPublicationRevision:1,expectedBindingRevision:1,input:await input(advanced)})).ok,true);
  assert.equal((await create(authority).restore(await input(advanced))).ok,true);
  // A pre-policy publication with otherwise identical routes cannot silently
  // enroll operator credentials/contracts when the loader is introduced.
  const legacy=hash("fixture-legacy-authority"),legacyConfig=operatorConfig();legacyConfig.authorityId=legacy;
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${legacy},${keyId},${publicationCommitmentKeyCheck(legacy,key)})`;
  const legacyInput=await input(legacyConfig);delete legacyInput.operatorPolicy;
  assert.equal((await create(legacy).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:legacyInput})).ok,true);
  assert.equal((await create(legacy).restore(await input(legacyConfig))).code,"publication_mismatch");
  const stored=JSON.stringify(await sql`SELECT * FROM gw_v2_publication_route_witnesses`);assert.ok(!stored.includes(credentialRef)&&!stored.includes(providerKey)&&!stored.includes(expectedKeyId)&&!stored.includes(initial.operatorPolicy.enrollments[0].credentialHash));
 }finally{if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();}
});
