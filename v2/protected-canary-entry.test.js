import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createProtectedCanaryEntry} from "./protected-canary-entry.js";
const key="synthetic-canary-only-bearer-0123456789";
const enabled={GATEWAY_V2_CANARY_ENABLED:"1",GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:"isolated-conifer-runtime-v1",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0",MAX_DAILY_SPEND_USD:"0",MAX_CONCURRENT_REQUESTS:"1",GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES:"1",GATEWAY_V2_DATABASE_MAX_INFLIGHT:"1",UPSTREAM_HOST_ALLOWLIST:"gateway-api.conifer.build",GATEWAY_API_KEYS:key};
const request=(path="/v1/chat/completions",method="POST",authorization="Bearer "+key)=>new Request("https://fixture.invalid"+path,{method,headers:{authorization}});
test("separate canary refuses everything except one enabled authenticated text endpoint before native import",async()=>{
 let imports=0,dispatches=0;
 const entry=createProtectedCanaryEntry(async()=>{imports++;return {fetch:async()=>{dispatches++;return Response.json({ok:true});}};});
 for(const p of ["/","/health","/metrics","/v1/models","/v1/responses","/v1/images/generations","/v1/chat/completions?foo=1","/v1/chat/completions/"])assert.equal((await entry.fetch(request(p),enabled,{})).status,404);
 for(const m of ["GET","PUT","DELETE","HEAD","OPTIONS"])assert.equal((await entry.fetch(request(undefined,m),enabled,{})).status,404);
 let secretReads=0;
 const disabled={...enabled,GATEWAY_V2_CANARY_ENABLED:"0",get GATEWAY_API_KEYS(){secretReads++;throw Error("must not read");}};
 assert.equal((await entry.fetch(request(),disabled,{})).status,503);assert.equal(secretReads,0);
 for(const keyValue of [undefined,"0","",key+","+key," "+key])assert.equal((await entry.fetch(request(),{...enabled,GATEWAY_API_KEYS:keyValue},{})).status,503);
 for(const value of ["invalid","Bearer wrong", "Bearer "+key+", Bearer "+key])assert.equal((await entry.fetch(request(undefined,"POST",value),enabled,{})).status,401);
 for(const name of ["GATEWAY_METRICS_DATABASE_URL","METRICS_BEARER_KEY","MODEL_ROUTES_JSON","EXTRA_MODEL_ROUTES_JSON_22","IMAGE_MODEL_ROUTES_JSON","MODEL_DISCOVERY_JSON"])assert.equal((await entry.fetch(request(),{...enabled,[name]:"nonempty"},{})).status,503);
 for(const binding of [{GATEWAY_IMAGE_GENERATION_ENABLED:"1"},{GATEWAY_DECISIONS_ENABLED:"1"},{MAX_DAILY_SPEND_USD:"1"},{MAX_CONCURRENT_REQUESTS:"2"},{GATEWAY_V2_DATABASE_MAX_INFLIGHT:"2"},{GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES:"2"},{UPSTREAM_HOST_ALLOWLIST:"gateway-api.conifer.build,other.invalid"},{GATEWAY_V2_DATABASE_ROLE_MODE:"legacy"}])assert.equal((await entry.fetch(request(),{...enabled,...binding},{})).status,503);
 assert.equal(imports,0);assert.equal(dispatches,0);
 assert.equal((await entry.fetch(request(),enabled,{})).status,200);assert.equal(imports,1);assert.equal(dispatches,1);
});

test("canary deployment manifest is separate and intentionally unreachable with no secrets or automatic routing",async()=>{
 const raw=await readFile(new URL("../wrangler.canary.jsonc",import.meta.url),"utf8");
 const config=JSON.parse(raw.split("\n").filter(line=>!line.trimStart().startsWith("//")).join("\n"));
 assert.equal(config.name,"entry-gateway-v2-isolated-canary");assert.equal(config.main,"canary-worker.js");
 assert.deepEqual(config.routes,[]);assert.equal(config.workers_dev,false);assert.equal(config.preview_urls,false);
 assert.equal(Object.hasOwn(config,"account_id"),false);assert.equal(Object.hasOwn(config,"route"),false);assert.equal(Object.hasOwn(config,"services"),false);
 for(const name of ["GATEWAY_V2_CANARY_ENABLED","GATEWAY_V2_RUNTIME_ENABLED","GATEWAY_V2_DATABASE_ENABLED"])assert.equal(config.vars[name],"0");
 for(const name of ["GATEWAY_API_KEYS","GATEWAY_V2_DATABASE_URL","GATEWAY_METRICS_DATABASE_URL","GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX","GATEWAY_V2_AUTHORITY_CONFIG_JSON"])assert.equal(Object.hasOwn(config.vars,name),false);
});
