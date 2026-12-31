import test from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";
import { createV2FixtureDatabaseExecutor } from "./database-executor.js";
import { createAccountingStore } from "./accounting-store.js";
import { V2_SQL } from "./database-statements.js";

const d=c=>c.repeat(64);
const attempt="12345678-1234-1234-1234-123456789abc";
const keyId="key_"+"A".repeat(26), providerId="req_"+"Z".repeat(26);
const quote={authority:"conifer",route:d("1"),revision:d("2"),tariff:d("3"),requestDigest:d("4"),
  mode:"paid",maxProviderNano:"100",maxChargeNano:"100",providerAccount:d("c")};
const ctx={scope:d("a"),operationHash:d("b"),attempt,quoteDigest:d("d"),quote,authority:"conifer",
  providerAccount:quote.providerAccount,expectedKeyId:keyId,nativeModel:"named-model",providerRequestId:providerId,
  receiptHash:d("f"),providerNano:"10",chargeNano:"10",state:"succeeded",route:quote.route,
  revision:quote.revision,tariff:quote.tariff,requestDigest:quote.requestDigest};
const prefix=[ctx.scope,ctx.operationHash,attempt,ctx.quoteDigest];
const settleParams=[...prefix,"conifer",ctx.providerAccount,keyId,providerId,ctx.nativeModel,ctx.receiptHash,"10","10","succeeded",ctx.route,ctx.revision,ctx.tariff,ctx.requestDigest];
const lookupFields=["provider_request_id","authority","provider_account","expected_key_id"];
const lookupRow=[providerId,"conifer",ctx.providerAccount,keyId];
const reply=(fields,rows)=>new Response(JSON.stringify({fields:fields.map(name=>({name,dataTypeID:25})),rows}),{headers:{"content-type":"application/json"}});
const scalar=value=>reply(["result"],[[value]]);

test("actual pinned Neon HTTP executor and store allow exactly the new narrow provider statements",async()=>{
 const previous=neonConfig.fetchFunction,endpoint=neonConfig.fetchEndpoint;
 const sent=[];
 let fixtureResponse;
 try{
   neonConfig.fetchEndpoint="https://fixture.invalid/sql";
   neonConfig.fetchFunction=async(url,options)=>{
     assert.equal(url,"https://fixture.invalid/sql");
     assert.equal(options.redirect,"manual");
     sent.push(JSON.parse(options.body));
     return fixtureResponse.clone();
   };
   const db=createV2FixtureDatabaseExecutor({enabled:true,connectionString:"postgresql://fixture:fixture@fixture.neon.tech/fixture"});
   const store=createAccountingStore(db.query);
   fixtureResponse=scalar(attempt);
   assert.equal(await store.claimProviderBound(ctx),attempt);
   assert.deepEqual(sent.at(-1),{query:V2_SQL.claimProviderBound,params:[...prefix,"conifer",ctx.route,ctx.revision,ctx.tariff,ctx.requestDigest,"paid","100","100",ctx.providerAccount,keyId,ctx.nativeModel]});
   assert.equal(await store.grantProviderBound(ctx),attempt);
   assert.deepEqual(sent.at(-1),{query:V2_SQL.grantProviderBound,params:prefix});
   fixtureResponse=scalar("bound");
   assert.equal(await store.bindProviderRequest(ctx),"bound");
   assert.deepEqual(sent.at(-1),{query:V2_SQL.bindProviderRequest,params:[...prefix,"conifer",ctx.providerAccount,keyId,providerId]});
   fixtureResponse=reply(lookupFields,[lookupRow]);
   assert.deepEqual(await store.lookupProviderRequest(ctx),Object.fromEntries(lookupFields.map((f,i)=>[f,lookupRow[i]])));
   assert.deepEqual(sent.at(-1),{query:V2_SQL.lookupProviderRequest,params:prefix});
   fixtureResponse=reply(lookupFields,[]);assert.equal(await store.lookupProviderRequest(ctx),null);
   fixtureResponse=scalar("settled");
   assert.equal(await store.settleProviderBound(ctx),"settled");
   assert.deepEqual(sent.at(-1),{query:V2_SQL.settleProviderBound,params:settleParams});
   const calls=sent.length;
   const bad=(i,value)=>settleParams.map((v,n)=>n===i?value:v);
   for(const args of [bad(0,"wrong"),bad(2,"wrong-attempt"),bad(4,"other"),bad(5,"raw-account"),bad(6,"raw-key"),bad(7,"wrong-request"),
     bad(8,"auto"),bad(9,"not-hex"),bad(10,"0"),bad(11,"11"),bad(12,"failed_known"),bad(13,"bad-route"),bad(14,"bad-revision"),bad(15,"bad-tariff"),bad(16,"bad-request-digest"),
     bad(10,"9223372036854775808"),[...settleParams,"extra"],settleParams.slice(0,16)]){
     await assert.rejects(db.query(V2_SQL.settleProviderBound,args),/v2_database_invalid_query/);
   }
   for(const args of [{...ctx,nativeModel:"manual-router"},{...ctx,quote:{...quote,authority:"other"}},{...ctx,quote:{...quote,maxProviderNano:"0",maxChargeNano:"0"}},
     {...ctx,quote:{...quote,maxChargeNano:"101"}},{...ctx,expectedKeyId:"sk_fake"}])
     await assert.rejects(store.claimProviderBound(args),/v2_database_invalid_query/);
   await assert.rejects(db.query("SELECT public.gw_v2_claim_provider_bound($1)",[ctx.scope]),/v2_database_invalid_query/);
   await assert.rejects(db.query("SELECT public.gw_v2_bind_provider_request($1)",[ctx.scope]),/v2_database_invalid_query/);
   assert.equal(sent.length,calls);
   for(const row of [
     ["req_wrong","conifer",ctx.providerAccount,keyId],[providerId,"other",ctx.providerAccount,keyId],
     [providerId,"conifer","raw-account",keyId],[providerId,"conifer",ctx.providerAccount,"raw-key"],
   ]){
     fixtureResponse=reply(lookupFields,[row]);
     await assert.rejects(store.lookupProviderRequest(ctx),/v2_database_unconfirmed/);
   }
   fixtureResponse=reply([...lookupFields,"unexpected"],[[...lookupRow,"hidden"]]);
   await assert.rejects(store.lookupProviderRequest(ctx),/v2_database_unconfirmed/);
   fixtureResponse=reply(lookupFields,[lookupRow,lookupRow]);
   await assert.rejects(store.lookupProviderRequest(ctx),/v2_database_unconfirmed/);
   fixtureResponse=scalar("made_up");await assert.rejects(store.settleProviderBound(ctx),/v2_database_unconfirmed/);
   fixtureResponse=scalar("12345678-1234-1234-1234-123456789abd");await assert.rejects(store.grantProviderBound(ctx),/v2_database_unconfirmed/);
   fixtureResponse=scalar("provider_capacity");assert.equal(await store.claimProviderBound(ctx),"provider_capacity");
 }finally{neonConfig.fetchFunction=previous;neonConfig.fetchEndpoint=endpoint;}
});
