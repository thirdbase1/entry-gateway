import test from "node:test";
import assert from "node:assert/strict";
import { spawn,spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp,writeFile,readdir,rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck } from "./durable-route-publication.js";
import { V2_SQL } from "./database-statements.js";
import { authorityId,commitmentKeyId,commitmentKeyHex,inferenceKey,providerKey,scope,account,fixturePublication } from "./worker-bootstrap-runtime-fixture-data.js";
const binary="./node_modules/@cloudflare/workerd-linux-64/bin/workerd",wrangler="./node_modules/.bin/wrangler";
const fakeDbUrl="postgresql://fixture:fixture@fixture.neon.tech/fixture";
test("actual Workerd Express bridge default/uninstalled/installed and missing dedicated binding",{timeout:45000,skip:existsSync(binary)&&existsSync(wrangler)?false:"optional pinned workerd/wrangler unavailable"},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"gw-v2-worker-bootstrap-"));let child;
 try{
  const buildDir=join(dir,"bundle"),buildConfig=join(dir,"wrangler.jsonc");
  await writeFile(buildConfig,JSON.stringify({name:"fixture-worker-bootstrap",main:resolve("v2/worker-bootstrap-runtime-fixture.mjs"),compatibility_date:"2026-12-07",compatibility_flags:["nodejs_compat"],alias:{"iconv-lite":resolve("shims/iconv-lite.js")}}));
  const build=spawnSync(wrangler,["deploy","--dry-run","--outdir",buildDir,"--config",buildConfig],{encoding:"utf8",timeout:20000,env:{PATH:process.env.PATH??"/usr/bin:/bin",HOME:dir,CI:"1",WRANGLER_SEND_METRICS:"false"}});
  assert.equal(build.status,0,build.stdout+build.stderr);
  const files=(await readdir(buildDir)).filter(f=>/\.(?:js|mjs)$/.test(f));assert.equal(files.length,1,JSON.stringify(files));
  const bundle=join(buildDir,files[0]);
  // The fixture supplies one synthetic committed publication witness using
  // the actual compiler and publisher adapter. No real DB is reachable.
  let witness;
  const key=Buffer.from(commitmentKeyHex,"hex");
  const pub=await createDurableRoutePublicationAuthority({authority:authorityId,commitmentKeyId,privateCommitmentKey:key,query:async(text,args)=>{assert.equal(text,V2_SQL.publish);witness=args[8];return [{result:"published"}];}}).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:fixturePublication()});
  assert.equal(pub.ok,true);
  const head=["1","1",pub.snapshotId,commitmentKeyId,publicationCommitmentKeyCheck(authorityId,key),JSON.stringify(witness)];
  const synthetic=`const SQL=${JSON.stringify(V2_SQL)},head=${JSON.stringify(head)},ops=new Map(),logical=new Map();const answer=(fields,rows)=>Response.json({fields:fields.map(([name,dataTypeID])=>({name,dataTypeID})),rows}),result=v=>answer([["result",25]],[[v]]);
export default {async fetch(request){const u=new URL(request.url);if(request.method!=="POST")return new Response("blocked",{status:403});const body=await request.json();if(u.hostname==="fixture-native.invalid"){if(request.headers.get("authorization")!==${JSON.stringify("Bearer "+providerKey)}||u.pathname!=="/v1/chat/completions"||body.model!=="fixture-wire-model")return new Response("blocked",{status:403});return Response.json({choices:[{message:{role:"assistant",content:"synthetic installed"},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}},{headers:{"x-fixture-receipt":"synthetic-verified","x-private-fixture-header":"do-not-forward"}});}if(u.hostname!=="fixture-db.invalid"||u.pathname!=="/sql"||request.headers.get("neon-connection-string")!==${JSON.stringify(fakeDbUrl)})return new Response("blocked",{status:403});const p=body.params;
if(body.query===SQL.restore&&p[0]===${JSON.stringify(authorityId)})return answer([["publicationRevision",25],["bindingRevision",25],["snapshotId",25],["commitmentKeyId",25],["commitmentKeyCheck",25],["routeWitnesses",3802]],[head]);
if(body.query===SQL.logicalClaim&&p[0]===${JSON.stringify(scope)}){const old=logical.get(p[1]);if(old)return result(old===p[2]?"duplicate":"conflict");logical.set(p[1],p[2]);return result("claimed");}
if(body.query===SQL.claim&&p[0]===${JSON.stringify(scope)}&&p[12]===${JSON.stringify(account)}){if(ops.has(p[1]))return result("duplicate");ops.set(p[1],{attempt:p[2],quote:p[3],granted:false,state:"held"});return result(p[2]);}
const op=ops.get(p[1]);if(body.query===SQL.grant&&op&&op.attempt===p[2]&&op.quote===p[3]&&!op.granted){op.granted=true;return result(op.attempt);}if(body.query===SQL.lookup&&op&&op.quote===p[2])return answer([["attempt",25],["quoteDigest",25],["state",25],["dispatchGranted",16]],[[op.attempt,op.quote,op.state,op.granted?"t":"f"]]);if(body.query===SQL.settle&&op?.granted&&op.attempt===p[2]&&op.quote===p[3]&&p[5]==="3"&&p[6]==="5"&&p[7]==="succeeded"){op.state="succeeded";return result("settled");}return new Response("blocked",{status:403});}}`;
  await writeFile(join(dir,"outbound.mjs"),synthetic);
  const common={RUNTIME:"cloudflare",NODE_ENV:"test",GATEWAY_API_KEYS:inferenceKey,MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"fixture-native.invalid",REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_URL:fakeDbUrl,GATEWAY_V2_PUBLICATION_AUTHORITY_ID:authorityId,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID:commitmentKeyId,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:commitmentKeyHex};
  const run=async(values,assertions)=>{
    const config=join(dir,"fixture.capnp");const bindings=Object.entries({...common,...values}).filter(([,v])=>v!==undefined).map(([k,v])=>`(name=${JSON.stringify(k)},text=${JSON.stringify(v)})`).join(",");
    await writeFile(config,`using Workerd = import "/workerd/workerd.capnp";const config :Workerd.Config=(services=[(name="fixture",worker=(modules=[(name="bundle.mjs",esModule=embed ${JSON.stringify("bundle/"+files[0])})],compatibilityDate="2026-12-07",compatibilityFlags=["nodejs_compat"],globalOutbound="synthetic",bindings=[${bindings}])),(name="synthetic",worker=(modules=[(name="outbound.mjs",esModule=embed "outbound.mjs")],compatibilityDate="2026-12-07"))],sockets=[(name="probe",address="127.0.0.1:0",http=(),service="fixture")]);`);
    child=spawn(binary,["serve",config,"--control-fd","3"],{stdio:["ignore","ignore","pipe","pipe"],env:{PATH:process.env.PATH??"/usr/bin:/bin"}});
    let stderr="";child.stderr.on("data",c=>stderr+=c);
    try{
      const launch=await Promise.race([once(child.stdio[3],"data").then(([c])=>c.toString()),once(child,"exit").then(()=>{throw Error(stderr)}),pause(5000,undefined,{ref:false}).then(()=>{throw Error("workerd fixture start timeout: "+stderr)})]);
      const port=JSON.parse(launch.trim()).port;assert.ok(Number.isInteger(port)&&port>0);
      const request=async(id="fixture-worker-request-1",key=inferenceKey)=>{const res=await fetch(`http://127.0.0.1:${port}/v1/chat/completions`,{method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json","idempotency-key":id},body:JSON.stringify({model:"fixture-model",messages:[{role:"user",content:"fixture"}],max_tokens:10})});return {status:res.status,body:await res.json(),privateHeader:res.headers.get("x-private-fixture-header")};};
      const observe=async()=>await (await fetch(`http://127.0.0.1:${port}/fixture-bootstrap-observation`)).json();
      await assertions(request,()=>stderr,observe);
    }finally{if(child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}child=null;}
  };
  await run({GATEWAY_V2_RUNTIME_ENABLED:"0"},async(request,stderr)=>assert.equal((await request()).status,404,stderr()));
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1"},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1",FIXTURE_TRUSTED_SOURCE:"1",GATEWAY_V2_DATABASE_URL:undefined},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1",FIXTURE_TRUSTED_SOURCE:"1"},async(request,stderr,observe)=>{assert.equal((await request("fixture-invalid-auth","synthetic-invalid-key")).status,401,stderr());assert.deepEqual(await observe(),{loaderCalls:0,secretReads:0});const r=await request();assert.equal(r.status,200,JSON.stringify(r)+stderr());assert.equal(r.body.choices[0].message.content,"synthetic installed");assert.equal(r.privateHeader,null);assert.equal((await request()).status,409,stderr());});
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1",FIXTURE_TRUSTED_SOURCE:"1",FIXTURE_WRONG_GENERATION:"1"},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1",FIXTURE_TRUSTED_SOURCE:"1",FIXTURE_MISSING_RECEIPT:"1"},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({GATEWAY_V2_RUNTIME_ENABLED:"1",FIXTURE_TRUSTED_SOURCE:"1",FIXTURE_SLOW_BOOTSTRAP:"1"},async(request,stderr)=>{const first=request("fixture-worker-slow-start-1");await pause(25);const during=await request("fixture-worker-slow-start-2");assert.equal(during.status,503,stderr());assert.equal((await first).status,200,stderr());});
 }finally{if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}await rm(dir,{recursive:true,force:true});}
});
