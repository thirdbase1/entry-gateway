import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createBoundedRouteOrchestrator,createFixtureOperationFence} from "./orchestration-harness.js";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
test("same native request body and operation binds exact Gemini path action and publication",async()=>{
 const request={contents:[{role:"user",parts:[{text:"fixture"}]}]};
 const route=hash("route"),scope=hash("scope"),publicationId=hash("publication"),fence=createFixtureOperationFence();
 const intent=action=>({model:"alias",protocol:"gemini-generate",action});
 function runtime(nativeIntent){
  return createBoundedRouteOrchestrator({publicationId,nativeIntent,fence,now:()=>0,accountingStore:{claim:x=>{assert.equal(x.quote.requestDigest,hash([request,nativeIntent]));return "provider_budget";}},
    contracts:[{authority:"fixture",route,revision:hash("rev"),tariff:hash("tariff"),providerAccount:hash("acct"),model:"logical",protocol:"gemini-generate",
      quote:raw=>({requestDigest:hash([raw,nativeIntent]),maxProviderNano:"10",maxChargeNano:"20"}),dispatch:async()=>{throw Error("never dispatch");},verify:async()=>null,cleanupComplete:async()=>true}]});
 }
 const options={scope,operationId:"fixture-native-intent",request,model:"logical",protocol:"gemini-generate",explicitRoutes:[route],mode:"paid",deadline:100,sink:{commit(){throw Error("unexpected");}}};
 assert.equal((await runtime(intent("generateContent")).run(options)).status,"all_routes_unavailable");
 assert.equal((await runtime(intent("generateContent")).run(options)).status,"duplicate");
 assert.equal((await runtime(intent("streamGenerateContent")).run(options)).status,"conflict");
});
