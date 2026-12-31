import test from "node:test";
import assert from "node:assert/strict";
import { createHash,randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { neonConfig } from "@neondatabase/serverless";
import { V2_SQL } from "./database-statements.js";
import { createV2DatabaseExecutorFromBindings } from "./database-executor.js";
import { createAccountingStore } from "./accounting-store.js";
import { createDurableLogicalOperationFence } from "./server-admission-authority.js";
import { createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck } from "./durable-route-publication.js";
import { compileTrustedRouteTable } from "./trusted-route-table.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const fakeUrl="postgresql://fixture:fixture@fixture.neon.tech/fixture";
const hash=v=>createHash("sha256").update(v).digest("hex");
const principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const cap={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rate={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const id="12345678-1234-1234-1234-123456789abc",model="fixture-model",protocol="openai-chat";
function binding(account){const native={routeId:id,revision:1,provider:"fixture-provider",protocol,upstreamBaseURL:"https://fixture.invalid/v1",upstreamModel:"fixture-native",upstreamApiKeyEnv:"FIXTURE_PRIVATE_REF",context_window:100,v2Capabilities:{...cap},cost:{input:1,output:2,cache_read:0,cache_write:0}};
 return {principal,bindingRevision:1,publication:{revision:1,bindingRevision:1,routes:[{routeId:id,modelId:model,bindingId:"fixture",protocol,enabled:true,priority:1,weight:1,v2Capabilities:{...cap},configuredRateMicroUsdPerMillion:{...rate}}]},bindings:new Map([["fixture",{providerId:native.provider,protocol,approvedModels:[{modelId:model,routeId:id,revision:1}],contextWindow:100,v2Capabilities:{...cap},configuredRateMicroUsdPerMillion:{...rate},ready:true,providerAccount:account,credentialGeneration:hash("credential"),transportGeneration:hash("transport"),nativeRoutes:new Map([[id,native]])}]])};}

test("actual Neon HTTP query shape to explicitly disposable local PostgreSQL, no live Neon service",{skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...cfg,database:"postgres",max:1});const database="gw_v2_executor_fixture_"+randomUUID().replaceAll("-","");
 const previousEndpoint=neonConfig.fetchEndpoint,previousFetch=neonConfig.fetchFunction;
 let sql,ddl,server,loseNextAck=false,calls=0;
 try{
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...cfg,database,max:8});ddl=postgres({...cfg,database,max:1});
  for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql","0011-v2-logical-operation-fence.sql","0012-v2-route-publication.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
  // Fixture implements only the exact Neon single-statement HTTP wire
  // shape, translating raw parameters to the disposable PG driver. It is
  // not a production Neon proxy and listens on loopback only.
  const allowed=new Set(Object.values(V2_SQL));
  server=createServer(async(req,res)=>{
    try{
      assert.equal(req.method,"POST");assert.equal(req.headers["neon-connection-string"],fakeUrl);
      let body="";for await(const part of req)body+=part;
      const data=JSON.parse(body);assert.ok(allowed.has(data.query));assert.ok(Array.isArray(data.params));calls++;
      const params=[...data.params];if(data.query===V2_SQL.publish)params[8]=JSON.parse(params[8]);
      const rows=await sql.unsafe(data.query,params);
      if(loseNextAck){loseNextAck=false;req.socket.destroy();return;} // COMMIT already returned to fixture
      const fields=rows.columns.map(c=>({name:c.name,dataTypeID:c.type}));
      const raw=rows.map(row=>fields.map(f=>{const v=row[f.name];return v===null?null:typeof v==="boolean"?(v?"t":"f"):typeof v==="object"?JSON.stringify(v):String(v);}));
      res.setHeader("content-type","application/json");res.end(JSON.stringify({fields,rows:raw}));
    }catch{res.statusCode=500;res.end("fixture refused");}
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const endpoint=`http://127.0.0.1:${server.address().port}/sql`;
  neonConfig.fetchEndpoint=endpoint;
  neonConfig.fetchFunction=(url,opts)=>{assert.equal(url,endpoint);return fetch(url,opts);};
  const db=createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_URL:fakeUrl});
  const scope=hash("customer"),account=hash("provider"),authority=hash("publication"),keyId=hash("commitment-id"),key=Buffer.alloc(32,1);
  await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES(${account},100)`;
  await sql`SELECT gw_v2_set_provider_availability(${account},0,'available',clock_timestamp()+interval '10 min')`;
  await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scope},100,100)`;
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${keyId},${publicationCommitmentKeyCheck(authority,key)})`;
  const publisher=createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:db.query});
  const profile=binding(account);const issued=await publisher.publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:profile});
  assert.equal(issued.ok,true);assert.equal(compileTrustedRouteTable({principal,publicationWitness:issued.publicationWitness}).ok,true);
  assert.equal((await createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:db.query}).restore(profile)).ok,true);
  const fence=createDurableLogicalOperationFence(db.query),plan=hash("plan");
  loseNextAck=true;await assert.rejects(fence.claim(scope,"lost-ack-operation-1",plan),/v2_database_unconfirmed/);
  assert.equal(await fence.claim(scope,"lost-ack-operation-1",plan),"duplicate");
  assert.equal(await fence.claim(scope,"distinct-operation-1",plan),"claimed");
  const store=createAccountingStore(db.query),op={scope,operationHash:hash("attempt-operation"),attempt:randomUUID(),quoteDigest:hash("quote")};
  const quote={authority:"fixture",route:hash("route"),revision:hash("revision"),tariff:hash("tariff"),requestDigest:hash("request"),mode:"paid",maxProviderNano:"10",maxChargeNano:"20",providerAccount:account};
  assert.equal(await store.claim({...op,quote}),op.attempt);assert.equal(await store.grantDispatch(op),op.attempt);
  assert.deepEqual(await store.lookup(op),{attempt:op.attempt,quoteDigest:op.quoteDigest,state:"held",dispatchGranted:true});
  const receipt={...op,receiptHash:hash("receipt"),providerNano:"3",chargeNano:"5",state:"succeeded"};
  assert.equal(await store.settle(receipt),"settled");assert.equal(await store.settle(receipt),"settled");
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${account}`)[0].provider_held_spent,"3");
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations`)[0].n,1);
  assert.equal(calls,10); // publish, restore, three fence calls, claim/grant/lookup/two settles
 }finally{
  neonConfig.fetchEndpoint=previousEndpoint;neonConfig.fetchFunction=previousFetch;
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();
 }
});
