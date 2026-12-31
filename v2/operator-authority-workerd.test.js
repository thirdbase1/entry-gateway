import test from "node:test";
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,writeFile,readdir,rm} from "node:fs/promises";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
import {authority,keyId,keyHex,scope,account,credentialGeneration,transportGeneration,inferenceKey,providerKey,credentialRef,expectedKeyId,requestId,nativeModel,operatorConfig,configBindings,body} from "./operator-authority-fixture-data.js";
const binary="./node_modules/@cloudflare/workerd-linux-64/bin/workerd",wrangler="./node_modules/.bin/wrangler",fakeDb="postgresql://gw_v2_runtime:fixture@fixture.neon.tech/fixture";
test("actual production Worker entry and operator-binding Conifer source with synthetic outbound only",{timeout:45000,skip:existsSync(binary)&&existsSync(wrangler)?false:"optional pinned Workerd/Wrangler unavailable"},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"gw-v2-operator-worker-"));let child;
 try{
  const buildDir=join(dir,"bundle"),buildConfig=join(dir,"wrangler.jsonc");
  await writeFile(buildConfig,JSON.stringify({name:"fixture-operator-worker",main:resolve("worker.js"),compatibility_date:"2026-12-07",compatibility_flags:["nodejs_compat"],alias:{"iconv-lite":resolve("shims/iconv-lite.js")}}));
  const build=spawnSync(wrangler,["deploy","--dry-run","--outdir",buildDir,"--config",buildConfig],{encoding:"utf8",timeout:20000,env:{PATH:process.env.PATH??"/usr/bin:/bin",HOME:dir,CI:"1",WRANGLER_SEND_METRICS:"false"}});
  assert.equal(build.status,0,build.stdout+build.stderr);const files=(await readdir(buildDir)).filter(f=>/\.(?:js|mjs)$/.test(f));assert.equal(files.length,1,JSON.stringify(files));
  // Only the fixture emulates an already committed operator publication.
  // Actual PG CAS/restart policy is tested in operator-authority-policy.postgres.test.
  const config=operatorConfig(),configVars=configBindings(config,{chunked:true}),key=Buffer.from(keyHex,"hex");
  const loader=await createWorkerV2AuthoritySource({...configVars,[credentialRef]:providerKey})({authorityId:authority,commitmentKeyId:keyId});let witness;
  const published=await createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:async(text,args)=>{assert.equal(text,V2_SQL.publish);witness=args[8];return [{result:"published"}];}}).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:await loader.loadPublishedInput()});assert.equal(published.ok,true);
  const head=["1","1",published.snapshotId,keyId,publicationCommitmentKeyCheck(authority,key),JSON.stringify(witness)];
  const posted={id:requestId,key:expectedKeyId,requested:nativeModel,model:nativeModel,provider:"fixture",at_ms:1,settled_at_ms:2,status:200,input_tokens:8,output_tokens:2,cost_nanousd:12,charged_nanousd:12,list_cost_nanousd:12,own_key:false,estimated:false,family:"chat",outcome:"completed",funding:"prepaid",tier:"standard",discount_bps:0,lines:[{meter:"input_tokens",units:8,price_nanousd:1000000,cost_nanousd:8},{meter:"output_tokens",units:2,price_nanousd:2000000,cost_nanousd:4}],unpriced:[],attempts:[]};
  const wire=Object.fromEntries(["runtimeCohort","restore","logicalClaim","claimReconcilableProviderBound","grantReconcilableProviderBound","bindReconcilableProviderRequest","lookupReconcilableProviderRequest","lookup","settleReconcilableProviderBound"].map(k=>[k,isolatedRoleStatement(V2_SQL[k])]));
  const synthetic=`const SQL=${JSON.stringify(wire)},head=${JSON.stringify(head)},posted=${JSON.stringify(posted)},ops=new Map(),logical=new Map();let sentAttempt=null;const answer=(fields,rows)=>Response.json({fields:fields.map(([name,dataTypeID])=>({name,dataTypeID})),rows}),result=v=>answer([["result",25]],[[v]]);
export default {async fetch(request){const u=new URL(request.url);if(u.hostname==="gateway-api.conifer.build"){
 if(request.headers.get("authorization")!==${JSON.stringify("Bearer "+providerKey)})return new Response("blocked",{status:403});
 if(request.method==="POST"&&u.pathname==="/v1/chat/completions"){
  const b=await request.json();if(b.model!==${JSON.stringify(nativeModel)}||request.headers.get("x-conifer-max-cost-nanousd")!=="30"||sentAttempt!==null)return new Response("blocked",{status:403});
  sentAttempt=request.headers.get("idempotency-key");return Response.json({choices:[{message:{role:"assistant",content:"synthetic operator Conifer"},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}},{headers:{"x-conifer-model":${JSON.stringify(nativeModel)},"x-conifer-request-id":${JSON.stringify(requestId)}}});}
 if(request.method==="GET"&&u.pathname===${JSON.stringify("/v1/requests/"+requestId)}&&[...ops.values()].some(op=>op.attempt===sentAttempt&&op.bound===${JSON.stringify(requestId)}))return Response.json(posted);
 return new Response("blocked",{status:403});}
 if(u.hostname!=="api.neon.tech"||u.pathname!=="/sql"||request.method!=="POST"||request.headers.get("neon-connection-string")!==${JSON.stringify(fakeDb)})return new Response("blocked",{status:403});const data=await request.json(),p=data.params;
 if(data.query===SQL.runtimeCohort&&p.length===0)return answer([["scope",25],["providerAccount",25],["authority",25]],[[${JSON.stringify(scope)},${JSON.stringify(account)},${JSON.stringify(authority)}]]);
 if(data.query===SQL.restore&&p[0]===${JSON.stringify(authority)})return answer([["publicationRevision",25],["bindingRevision",25],["snapshotId",25],["commitmentKeyId",25],["commitmentKeyCheck",25],["routeWitnesses",3802]],[head]);
 if(data.query===SQL.logicalClaim&&p[0]===${JSON.stringify(scope)}){const old=logical.get(p[1]);if(old)return result(old===p[2]?"duplicate":"conflict");logical.set(p[1],p[2]);return result("claimed");}
 if(data.query===SQL.claimReconcilableProviderBound&&p[0]===${JSON.stringify(scope)}&&p[4]==="conifer"&&p[10]==="30"&&p[11]==="30"&&p[12]===${JSON.stringify(account)}&&p[13]===${JSON.stringify(expectedKeyId)}&&p[14]===${JSON.stringify(nativeModel)}&&p[15]===${JSON.stringify(credentialGeneration)}&&p[16]===${JSON.stringify(transportGeneration)}){if(ops.has(p[1]))return result("duplicate");ops.set(p[1],{attempt:p[2],quote:p[3],granted:false,state:"held",bound:null});return result(p[2]);}
 const op=ops.get(p[1]);if(data.query===SQL.grantReconcilableProviderBound&&op&&op.attempt===p[2]&&op.quote===p[3]&&!op.granted&&p[4]===${JSON.stringify(credentialGeneration)}&&p[5]===${JSON.stringify(transportGeneration)}){op.granted=true;return result(op.attempt);}
 if(data.query===SQL.bindReconcilableProviderRequest&&op?.granted&&op.attempt===p[2]&&op.quote===p[3]&&sentAttempt===op.attempt&&p[7]===${JSON.stringify(requestId)}&&p[8]===${JSON.stringify(credentialGeneration)}&&p[9]===${JSON.stringify(transportGeneration)}){op.bound=p[7];return result("bound");}
 if(data.query===SQL.lookupReconcilableProviderRequest&&op?.bound&&op.attempt===p[2]&&op.quote===p[3]&&p[4]===${JSON.stringify(credentialGeneration)}&&p[5]===${JSON.stringify(transportGeneration)})return answer([["provider_request_id",25],["authority",25],["provider_account",25],["expected_key_id",25]],[[op.bound,"conifer",${JSON.stringify(account)},${JSON.stringify(expectedKeyId)}]]);
 if(data.query===SQL.lookup&&op&&op.quote===p[2])return answer([["attempt",25],["quoteDigest",25],["state",25],["dispatchGranted",16]],[[op.attempt,op.quote,op.state,op.granted?"t":"f"]]);
 if(data.query===SQL.settleReconcilableProviderBound&&op?.bound&&op.attempt===p[2]&&op.quote===p[3]&&p[7]===op.bound&&p[10]==="12"&&p[11]==="12"&&p[12]==="succeeded"&&p[17]===${JSON.stringify(credentialGeneration)}&&p[18]===${JSON.stringify(transportGeneration)}){op.state="succeeded";return result("settled");}return new Response("blocked",{status:403});}}`;
  await writeFile(join(dir,"outbound.mjs"),synthetic);
  const base={RUNTIME:"cloudflare",NODE_ENV:"test",GATEWAY_API_KEYS:inferenceKey,MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"gateway-api.conifer.build",REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0",GATEWAY_V2_RUNTIME_ENABLED:"1",GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:"isolated-conifer-runtime-v1",GATEWAY_V2_DATABASE_URL:fakeDb,GATEWAY_V2_PUBLICATION_AUTHORITY_ID:authority,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID:keyId,GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX:keyHex,[credentialRef]:providerKey};
  const run=async(vars,assertions)=>{
    const configPath=join(dir,"fixture.capnp"),bindings=Object.entries({...base,...vars}).filter(([,v])=>v!==undefined).map(([name,value])=>`(name=${JSON.stringify(name)},text=${JSON.stringify(value)})`).join(",");
    await writeFile(configPath,`using Workerd = import "/workerd/workerd.capnp";const config :Workerd.Config=(services=[(name="fixture",worker=(modules=[(name="bundle.mjs",esModule=embed ${JSON.stringify("bundle/"+files[0])})],compatibilityDate="2026-12-07",compatibilityFlags=["nodejs_compat"],globalOutbound="synthetic",bindings=[${bindings}])),(name="synthetic",worker=(modules=[(name="outbound.mjs",esModule=embed "outbound.mjs")],compatibilityDate="2026-12-07"))],sockets=[(name="probe",address="127.0.0.1:0",http=(),service="fixture")]);`);
    child=spawn(binary,["serve",configPath,"--control-fd","3"],{stdio:["ignore","ignore","pipe","pipe"],env:{PATH:process.env.PATH??"/usr/bin:/bin"}});let stderr="";child.stderr.on("data",c=>stderr+=c);
    try{const launch=await Promise.race([once(child.stdio[3],"data").then(([c])=>c.toString()),once(child,"exit").then(()=>{throw Error(stderr)}),pause(5000,undefined,{ref:false}).then(()=>{throw Error("fixture startup timeout "+stderr)})]);const port=JSON.parse(launch.trim()).port;
      const request=async(id="operator-worker-request-1",key=inferenceKey)=>{const r=await fetch(`http://127.0.0.1:${port}/v1/chat/completions`,{method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json","idempotency-key":id},body:JSON.stringify(body)});return {status:r.status,body:await r.json(),providerHeader:r.headers.get("x-conifer-request-id")};};await assertions(request,()=>stderr);
    }finally{if(child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}child=null;}
  };
  await run({GATEWAY_V2_RUNTIME_ENABLED:"0",GATEWAY_V2_DATABASE_ROLE_MODE:undefined},async(request,stderr)=>assert.equal((await request()).status,404,stderr()));
  await run({...configVars,GATEWAY_V2_DATABASE_ROLE_MODE:undefined},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({...configVars,GATEWAY_V2_DATABASE_URL:"postgresql://gw_v2_publisher:fixture@fixture.neon.tech/fixture"},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({},async(request,stderr)=>{assert.equal((await request("invalid-auth-request","wrong-fixture-key")).status,401,stderr());assert.equal((await request()).status,503,stderr());});
  await run({...configVars},async(request,stderr)=>{const r=await request();assert.equal(r.status,200,JSON.stringify(r)+stderr());assert.equal(r.body.choices[0].message.content,"synthetic operator Conifer");assert.equal(r.providerHeader,null);assert.equal((await request()).status,409,stderr());});
  await run(configBindings(config),async(request,stderr)=>assert.equal((await request()).status,200,stderr()));
  const differentScope=operatorConfig();differentScope.enrollments[0].scope="a".repeat(64);
  await run(configBindings(differentScope,{chunked:true}),async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  const multiScope=operatorConfig();multiScope.enrollments.push({credentialHash:"f".repeat(64),scope:"a".repeat(64)});
  await run(configBindings(multiScope,{chunked:true}),async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  const differentAccount=operatorConfig();differentAccount.bindings[0].providerAccount="f".repeat(64);differentAccount.contracts[0].profile.prepaidOnlyWitness.providerAccount="f".repeat(64);
  await run(configBindings(differentAccount,{chunked:true}),async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  const multiAccount=operatorConfig();multiAccount.bindings.push({...structuredClone(multiAccount.bindings[0]),bindingId:"extra-account",providerAccount:"f".repeat(64),nativeRoutes:[]});
  await run(configBindings(multiAccount,{chunked:true}),async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run({...configVars,[credentialRef]:undefined},async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
  await run(configBindings(operatorConfig({maxProviderNano:"31"}),{chunked:true}),async(request,stderr)=>assert.equal((await request()).status,503,stderr()));
 }finally{if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}await rm(dir,{recursive:true,force:true});}
});
