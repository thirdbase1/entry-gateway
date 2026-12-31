import test from "node:test";
import assert from "node:assert/strict";
import { parseUniqueOperatorJson } from "./operator-authority-config.js";
import { createWorkerV2AuthoritySource } from "./worker-authority-source.js";
import { createTrustedRoutePublicationAuthority,compileTrustedRouteTable } from "./trusted-route-table.js";
import { isConiferNamedPrepaidContract } from "./conifer-named-prepaid-contract.js";
import { authority,keyId,credentialRef,providerKey,expectedKeyId,operatorConfig,configBindings,body,account,credentialGeneration,transportGeneration } from "./operator-authority-fixture-data.js";
const load=bindings=>createWorkerV2AuthoritySource(bindings)({authorityId:authority,commitmentKeyId:keyId});
function table(input){const issued=createTrustedRoutePublicationAuthority().publish(input);assert.equal(issued.ok,true,JSON.stringify(issued));const t=compileTrustedRouteTable({principal:input.principal,publicationWitness:issued.publicationWitness});assert.equal(t.ok,true);return t;}
function selection(t){const s=t.select({model:body.model,protocol:"openai-chat",body,inputTokenUpperBound:50,maxOutputTokens:10,atMs:Date.now()});assert.equal(s.ok,true,JSON.stringify(s));return s.candidates[0];}
test("strict bounded operator JSON rejects repeated decoded keys, malformed and deep input",()=>{
 for(const input of ['{"a":1,"a":2}','{"a":1,"\\u0061":2}','{"a":{"b":1,"b":2}}','{"__proto__":{}}','{"a":1,}','[1,]','{"a":false}garbage','['.repeat(34)+'0'+']'.repeat(34),'"'+'x'.repeat(100)+'"'])assert.throws(()=>parseUniqueOperatorJson(input,input.length>100?64:65536),/invalid_operator_authority_config/);
 assert.deepEqual(parseUniqueOperatorJson('{\n  "a":[1,true,null,{"b":"escaped\\tvalue"}]}'),{a:[1,true,null,{b:"escaped\tvalue"}]});
});
test("actual compiler and branded Conifer contract, exact dedicated secret read only after identity",async()=>{
 let reads=0;const bindings={...configBindings(operatorConfig(),{chunked:true}),get [credentialRef](){reads++;return providerKey;},get LEGACY_KEY(){throw Error("must not read");}};
 const source=await load(bindings);assert.equal(reads,0);assert.equal(source.enrollments.length,1);
 const input=await source.loadPublishedInput(),t=table(input),handle=selection(t),id=t.inspect(handle);assert.equal(id.providerAccount,account);
 assert.equal(id.credentialGeneration,credentialGeneration);assert.equal(id.transportGeneration,transportGeneration);
 const contract=await source.resolveContract(id);assert.equal(isConiferNamedPrepaidContract(contract),true);assert.equal(contract.expectedKeyId,expectedKeyId);
 const native=t.prepare(handle,body);assert.equal(native.ok,true);
 const quoted=contract.quotePrepared({native:native.native,identity:id,requestDigest:"a".repeat(64),mode:"paid"});assert.equal(quoted.maxProviderNano,"30");
 assert.deepEqual(source.requestBounds({request:body,protocol:"openai-chat",model:body.model}),{inputTokenUpperBound:50,maxOutputTokens:10});
 assert.throws(()=>source.requestBounds({request:{...body,max_tokens:21},protocol:"openai-chat",model:body.model}),/unverified_operator_provider_profile/);
 await assert.rejects(source.resolveCredential({credentialRef:"LEGACY_KEY",identity:id,expectedKeyId}),/invalid_operator_authority_config/);
 await assert.rejects(source.resolveCredential({credentialRef,identity:{...id,credentialGeneration:"f".repeat(64)},expectedKeyId}),/invalid_operator_authority_config/);
 await assert.rejects(source.resolveCredential({credentialRef,identity:id,expectedKeyId:"key_"+"X".repeat(26)}),/invalid_operator_authority_config/);assert.equal(reads,0);
 const resolved=await source.resolveCredential({credentialRef,identity:id,expectedKeyId});assert.equal(resolved.credential,providerKey);assert.equal(resolved.expectedKeyId,expectedKeyId);assert.equal(reads,1);
 assert.ok(!JSON.stringify(source).includes(providerKey));assert.ok(!JSON.stringify(source).includes(credentialRef));
 input.publication.routes[0].priority=99;assert.equal((await source.loadPublishedInput()).publication.routes[0].priority,1);
});
test("malformed, mismatched or legacy configuration fails closed before any provider secret read",async()=>{
 let reads=0;
 const cases=[c=>c.authorityId="f".repeat(64),c=>c.commitmentKeyId="f".repeat(64),c=>c.enrollments=[],c=>c.enrollments.push(c.enrollments[0]),c=>c.enrollments.push({credentialHash:"f".repeat(64),scope:"a".repeat(64)}),c=>c.bindings.push({...structuredClone(c.bindings[0]),bindingId:"different-account",providerAccount:"f".repeat(64),nativeRoutes:[]}),c=>c.contracts[0].contractId="legacy-provider",c=>c.contracts[0].profile.prepaidOnlyWitness.ownProviderKeysDisabled=false,c=>c.contracts[0].profile.expectedKeyId="fake",c=>c.bindings[0].nativeRoutes[0].upstreamApiKeyEnv="OLD_PROVIDER_KEY",c=>c.bindings[0].nativeRoutes[0].upstreamApiKeyEnv="GATEWAY_V2_PROVIDER_SECRET_OTHER",c=>c.bindings[0].nativeRoutes[0].upstreamBaseURL="https://different.invalid/v1",c=>c.requestBounds.profile.models[0].inputTokenUpperBound=101,c=>c.contracts[0].profile.rawKey="fixture-forbidden",c=>c.bindings[0].nativeRoutes.push({...c.bindings[0].nativeRoutes[0],routeId:"12345678-1234-1234-1234-123456789abd"})];
 for(const alter of cases){const c=operatorConfig();alter(c);await assert.rejects(load({...configBindings(c,{chunked:true}),get [credentialRef](){reads++;return providerKey;}}),/invalid_operator_authority_config/);}
 const mixed=configBindings(operatorConfig(),{chunked:true});mixed.GATEWAY_V2_AUTHORITY_CONFIG_JSON="{}";await assert.rejects(load(mixed),/invalid_operator_authority_config/);
 const broken=configBindings(operatorConfig(),{chunked:true});broken.GATEWAY_V2_AUTHORITY_PART_01+=" ";await assert.rejects(load(broken),/invalid_operator_authority_config/);
 assert.equal(reads,0);
});


test("manifest reads only explicitly counted UTF-8 chunks and retains all scoped enrollments",async()=>{
 const c=operatorConfig();for(let i=0;i<12;i++)c.enrollments.push({credentialHash:i.toString(16).padStart(64,"0"),scope:c.enrollments[0].scope});
 const vars=configBindings(c,{chunked:true}),manifest=JSON.parse(vars.GATEWAY_V2_AUTHORITY_CONFIG_MANIFEST_JSON);assert.ok(manifest.chunks>1);
 Object.defineProperty(vars,"GATEWAY_V2_AUTHORITY_PART_"+String(manifest.chunks+1).padStart(2,"0"),{get(){throw Error("undeclared chunk must not be read");}});
 assert.equal((await load(vars)).enrollments.length,13);
});
