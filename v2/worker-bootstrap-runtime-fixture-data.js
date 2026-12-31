// Synthetic fixture only. No real account, endpoint or credential.
import { createHash } from "node:crypto";
const hash=value=>createHash("sha256").update(value).digest("hex");
export const authorityId=hash("fixture-worker-authority"),commitmentKeyId=hash("fixture-worker-key-id"),commitmentKeyHex=Buffer.alloc(32,7).toString("hex");
export const inferenceKey="synthetic-worker-inference-key",providerKey="synthetic-worker-provider-key",scope=hash("fixture-worker-scope"),account=hash("fixture-worker-provider-account");
const credentialGeneration=hash("fixture-worker-credential-generation"),transportGeneration=hash("fixture-worker-transport-generation");
const principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const protocol="openai-chat",modelId="fixture-model",routeId="12345678-1234-1234-1234-123456789abc",bindingId="fixture-binding";
const cap={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
export function fixturePublication(){
 const native={routeId,revision:1,provider:"fixture-provider",protocol,upstreamBaseURL:"https://fixture-native.invalid/v1",upstreamModel:"fixture-wire-model",upstreamApiKeyEnv:"FIXTURE_PRIVATE_REF",context_window:100,v2Capabilities:{...cap},cost:{input:1,output:2,cache_read:0,cache_write:0}};
 return {principal,bindingRevision:1,publication:{revision:1,bindingRevision:1,routes:[{routeId,modelId,bindingId,protocol,enabled:true,priority:1,weight:1,v2Capabilities:{...cap},configuredRateMicroUsdPerMillion:{...rates}}]},bindings:new Map([[bindingId,{providerId:native.provider,protocol,approvedModels:[{modelId,routeId,revision:1}],contextWindow:100,v2Capabilities:{...cap},configuredRateMicroUsdPerMillion:{...rates},ready:true,providerAccount:account,credentialGeneration,transportGeneration,nativeRoutes:new Map([[routeId,native]])}]])};
}
export async function loadFixtureAuthority({authorityId:requested,commitmentKeyId:requestedKeyId}){
 if(requested!==authorityId||requestedKeyId!==commitmentKeyId)throw Error("fixture identity mismatch");
 const receipts=new WeakSet();
 return {authorityId,commitmentKeyId,cohort:{scope,providerAccount:account},enrollments:[{credentialHash:hash(inferenceKey),scope}],loadPublishedInput:async()=>fixturePublication(),requestBounds:()=>({inputTokenUpperBound:20,maxOutputTokens:10}),
  resolveContract:async identity=>({route:identity.route,revision:identity.revision,tariff:identity.tariff,providerAccount:account,credentialGeneration,transportGeneration,adapterId:identity.adapterId,protocol:identity.protocol,authority:"fixture-contract",
   quotePrepared:({requestDigest})=>({requestDigest,maxProviderNano:"10",maxChargeNano:"20"}),
   extractReceipt({headers,context}){if(headers.get("x-fixture-receipt")!=="synthetic-verified")return null;const receipt={authority:"fixture-contract",attempt:context.attempt,operationHash:context.operationHash,quoteDigest:context.quote.quoteDigest,receiptId:context.attempt,state:"succeeded",providerNano:"3",chargeNano:"5"};receipts.add(receipt);return receipt;},
   verifyReceipt:async receipt=>receipts.has(receipt)?receipt:null}),
  resolveCredential:async ({identity,credentialRef})=>{if(credentialRef!=="FIXTURE_PRIVATE_REF"||identity.providerAccount!==account)throw Error("fixture identity mismatch");return {providerAccount:account,credentialGeneration,transportGeneration,credential:providerKey};},
 };
}
