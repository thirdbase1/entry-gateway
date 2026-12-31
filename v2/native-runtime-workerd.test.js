import test from "node:test";
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,writeFile,rm,readFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
const binary="./node_modules/@cloudflare/workerd-linux-64/bin/workerd",wrangler="./node_modules/.bin/wrangler";
const fixtureKey="synthetic-native-gate-key-0123456789";
const binding=(name,text)=>`(name=${JSON.stringify(name)},text=${JSON.stringify(text)})`;

test("actual Worker native HTTP entry is legacy by default and explicit uninstalled v2 fails closed",{timeout:30000,skip:existsSync(binary)&&existsSync(wrangler)?false:"optional pinned workerd/wrangler unavailable"},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"gw-v2-runtime-gate-"));let child;
 try{
  const bundled=spawnSync(wrangler,["deploy","--dry-run","--outdir",dir,"--keep-vars","--upload-source-maps=false"],{encoding:"utf8",env:{PATH:process.env.PATH??"/usr/bin:/bin",HOME:dir,TMPDIR:dir,WRANGLER_SEND_METRICS:"false"},timeout:20000});
  assert.equal(bundled.status,0,bundled.stderr);assert.ok((await readFile(join(dir,"worker.js"),"utf8")).length>0);
  await writeFile(join(dir,"outbound.mjs"),'export default {fetch(){console.log("UNEXPECTED_OUTBOUND");return Response.json({error:"fixture never permits outbound"},{status:403});}}');
  const run=async (enabled,malformed=false)=>{
   const values={RUNTIME:"cloudflare",GATEWAY_API_KEYS:fixtureKey,MODEL_DISCOVERY_JSON:"[]",REQUEST_LOG:"false",RATE_LIMIT_RPS:"0.01",RATE_LIMIT_BURST:"1",UPSTREAM_HOST_ALLOWLIST:"fixture-provider.invalid",...(enabled?{GATEWAY_V2_RUNTIME_ENABLED:"1"}:{}),...(malformed?{GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES:"invalid"}:{})};
   const config=join(dir,"fixture.capnp");
   await writeFile(config,`using Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config=(services=[(name="fixture",worker=(modules=[(name="worker.js",esModule=embed "worker.js")],compatibilityDate="2026-12-07",compatibilityFlags=["nodejs_compat"],globalOutbound="synthetic",bindings=[${Object.entries(values).map(([k,v])=>binding(k,v)).join(",")}])),(name="synthetic",worker=(modules=[(name="outbound.mjs",esModule=embed "outbound.mjs")],compatibilityDate="2026-12-07"))],sockets=[(name="probe",address="127.0.0.1:0",http=(),service="fixture")]);`);
   child=spawn(binary,["serve",config,"--control-fd","3"],{stdio:["ignore","pipe","pipe","pipe"],env:{PATH:process.env.PATH??"/usr/bin:/bin"}});
   let output="";child.stderr.on("data",x=>output+=x);child.stdout.on("data",x=>output+=x);
   const launch=await Promise.race([once(child.stdio[3],"data").then(([c])=>c.toString()),once(child,"exit").then(()=>{throw Error(output)}),pause(5000,undefined,{ref:false}).then(()=>{throw Error("workerd fixture start timeout")})]);
   const port=JSON.parse(launch.trim()).port;assert.ok(Number.isInteger(port)&&port>0);
   const request=async key=>{const response=await fetch(`http://127.0.0.1:${port}/v1/chat/completions`,{method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json","idempotency-key":"fixture-native-gate-01"},body:JSON.stringify({model:"fixture-not-configured",messages:[{role:"user",content:"fixture"}],max_tokens:1})});return{status:response.status,text:await response.text()};};
   assert.equal((await request("bad-fixture-key")).status,401);
   const response=await request(fixtureKey);assert.equal(response.status,enabled?503:404,`${response.text}\n${output}`);
   if(enabled)assert.match(response.text,/No verified native route is available/);
   await pause(100);assert.ok(!output.includes("UNEXPECTED_OUTBOUND"));
   child.kill("SIGTERM");await once(child,"exit");child=null;
  };
  await run(false);await run(true);await run(true,true);
 }finally{if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}await rm(dir,{recursive:true,force:true});}
});
