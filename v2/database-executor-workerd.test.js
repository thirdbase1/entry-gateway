import test from "node:test";
import assert from "node:assert/strict";
import { spawn,spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp,writeFile,rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
const binary="./node_modules/@cloudflare/workerd-linux-64/bin/workerd",esbuild="./node_modules/.bin/esbuild";
test("real Workerd HTTP bridge uses actual Neon driver with synthetic outbound only",{timeout:15000,skip:existsSync(binary)&&existsSync(esbuild)?false:"optional pinned workerd/esbuild unavailable"},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"gw-v2-db-worker-"));let child;
 try{
  const bundle=join(dir,"bundle.mjs"),config=join(dir,"fixture.capnp");
  const built=spawnSync(esbuild,["v2/database-executor-worker-fixture.mjs","--bundle","--format=esm","--platform=neutral","--main-fields=browser,module,main","--external:cloudflare:*","--external:node:*",`--outfile=${bundle}`,"--log-level=warning"],{encoding:"utf8",env:{PATH:process.env.PATH??"/usr/bin:/bin"}});
  assert.equal(built.status,0,built.stderr);
  const synthetic=`export default {async fetch(request){const u=new URL(request.url),data=await request.json();if(u.hostname==="never.invalid")return Response.json({fields:[{name:"result",dataTypeID:25}],rows:[["followed"]]});if(u.hostname!=="fixture.invalid"||u.pathname!=="/sql"||request.method!=="POST"||request.headers.get("neon-connection-string")!=="postgresql://gw_v2_runtime:fixture@fixture.neon.tech/fixture"||data.query!=="SELECT gw_v2_api.logical_claim($1,$2,$3) AS result"||data.params.length!==3)return new Response("blocked",{status:403});if(data.params[2]==="e".repeat(64))return new Response("redirect",{status:302,headers:{location:"https://never.invalid/sql"}});if(data.params[2]==="d".repeat(64))await new Promise(r=>setTimeout(r,500));return Response.json({fields:[{name:"result",dataTypeID:25}],rows:[["claimed"]]});}}`;
  await writeFile(join(dir,"outbound.mjs"),synthetic);
  await writeFile(config,`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services=[(name="fixture",worker=(modules=[(name="bundle.mjs",esModule=embed "bundle.mjs")],compatibilityDate="2026-12-07",compatibilityFlags=["nodejs_compat"],globalOutbound="synthetic",bindings=[(name="GATEWAY_V2_DATABASE_ENABLED",text="1"),(name="GATEWAY_V2_DATABASE_ROLE_MODE",text="isolated-conifer-runtime-v1"),(name="GATEWAY_V2_DATABASE_URL",text="postgresql://gw_v2_runtime:fixture@fixture.neon.tech/fixture"),(name="GATEWAY_V2_DATABASE_QUERY_TIMEOUT_MS",text="300"),(name="GATEWAY_V2_DATABASE_MAX_INFLIGHT",text="1"),(name="GATEWAY_METRICS_DATABASE_URL",text="postgresql://fixture:fixture@different-fixture.neon.tech/fixture"),(name="GATEWAY_METRICS_QUERY_TIMEOUT_MS",text="400")])),(name="synthetic",worker=(modules=[(name="outbound.mjs",esModule=embed "outbound.mjs")],compatibilityDate="2026-12-07"))],
 sockets=[(name="probe",address="127.0.0.1:0",http=(),service="fixture")]);`);
  child=spawn(binary,["serve",config,"--control-fd","3"],{stdio:["ignore","ignore","pipe","pipe"],env:{PATH:process.env.PATH??"/usr/bin:/bin"}});
  let stderr="";child.stderr.on("data",c=>stderr+=c);
  const launch=await Promise.race([once(child.stdio[3],"data").then(([c])=>c.toString()),once(child,"exit").then(()=>{throw Error(stderr)}),pause(5000,undefined,{ref:false}).then(()=>{throw Error("workerd fixture start timeout")})]);
  const port=JSON.parse(launch.trim()).port;assert.ok(Number.isInteger(port)&&port>0);
  const get=async path=>{const res=await fetch(`http://127.0.0.1:${port}${path}`);return {status:res.status,body:await res.json()};};
  assert.deepEqual(await get("/claim"),{status:200,body:[{result:"claimed"}]},stderr);
  assert.deepEqual(await get("/invalid"),{status:503,body:{error:"v2_database_invalid_query"}});
  assert.deepEqual(await get("/redirect"),{status:503,body:{error:"v2_database_unconfirmed"}});
  assert.deepEqual(await get("/stall"),{status:503,body:{error:"v2_database_unconfirmed"}});
  await pause(550);assert.deepEqual(await get("/claim"),{status:200,body:[{result:"claimed"}]});
 }finally{if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}await rm(dir,{recursive:true,force:true});}
});
