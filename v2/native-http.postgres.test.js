import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {compileTrustedRouteTable} from "./trusted-route-table.js";
import {createServer,request as rawRequest} from "node:http";
import {once} from "node:events";
import {createNativeHttpNeonFixture} from "./native-http-neon-fixture.mjs";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
const aiFixtureDir=process.env.GATEWAY_V2_FIXTURE_AI_SDK_DIR;
const viaNeon=process.env.GATEWAY_V2_FIXTURE_NATIVE_HTTP_NEON==="1";
const hash=value=>createHash("sha256").update(typeof value==="string"?value:JSON.stringify(value)).digest("hex");
const principal={authenticated:true,actorId:"fixture-admin",scopes:["provider-routes:read","provider-routes:write"]};
const protocol="openai-chat",modelId="fixture-logical",alias="fixture-alias";
const cap={version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:30,stream:true,tools:false,toolChoice:false,parallelTools:false,imageInput:false,cache:[]};
const rates={input:1000000,output:2000000,cacheRead:0,cacheWrite:0};
const accounts=[hash("fixture-paused"),hash("fixture-empty-credit"),hash("fixture-shared-credit"),hash("fixture-shared-credit")];
const scopes=[hash("fixture-customer-1"),hash("fixture-customer-2")];
const keys=["synthetic-inference-key-customer-1","synthetic-inference-key-customer-2"];
const fixture=()=>{
 const bindings=new Map(),routes=[];
 for(let i=0;i<4;i++){
  const bindingId=`fixture-binding-${i}`,routeId=`12345678-1234-1234-1234-${String(i+1).padStart(12,"0")}`,providerId=`fixture-provider-${i}`;
  const native={routeId,revision:1,provider:providerId,protocol,upstreamBaseURL:`https://fixture-${i}.invalid/v1`,upstreamModel:`fixture-native-${i}`,upstreamApiKeyEnv:`FIXTURE_PRIVATE_REF_${i}`,context_window:100,v2Capabilities:structuredClone(cap),cost:{input:1,output:2,cache_read:0,cache_write:0}};
  bindings.set(bindingId,{providerId,protocol,approvedModels:[{modelId,routeId,revision:1}],contextWindow:100,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates},ready:true,providerAccount:accounts[i],credentialGeneration:hash(`fixture-cred-${i}`),transportGeneration:hash(`fixture-transport-${i}`),nativeRoutes:new Map([[routeId,native]])});
  routes.push({routeId,modelId,bindingId,protocol,enabled:true,priority:i,weight:1,v2Capabilities:structuredClone(cap),configuredRateMicroUsdPerMillion:{...rates}});
 }
 return {principal,publication:{revision:1,bindingRevision:1,routes},bindings,bindingRevision:1,aliasesByModel:new Map([[modelId,[alias]]])};
};

test(`feature-disabled native HTTP route and actual staged transport/accounting against mock upstream and disposable PG (${viaNeon?"Neon HTTP wire":"direct SQL"})`,{skip:!port,timeout:90000},async()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const connection={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
 const admin=postgres({...connection,database:"postgres",max:1});
 const database="gw_v2_native_http_fixture_"+randomUUID().replaceAll("-","");
 let sql,ddl,server,secondServer,ingressServer,invalidConfigServer,upstream,neonFixture,blockArrival,blockRelease;
 const saved={...process.env};
 try{
  await admin`CREATE DATABASE ${admin(database)}`;sql=postgres({...connection,database,max:16});ddl=postgres({...connection,database,max:1});
  for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql","0010-v2-provider-availability.sql","0011-v2-logical-operation-fence.sql","0012-v2-route-publication.sql","0013-v2-provider-concurrency.sql"])await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
  const authority=hash("fixture-native-http-authority"),commitmentKeyId=hash("fixture-key-generation"),privateCommitmentKey=Buffer.alloc(32,92);
  neonFixture=viaNeon?await createNativeHttpNeonFixture(sql,{queryTimeoutMs:1000}):null;
  const query=neonFixture?.query??((text,params)=>sql.unsafe(text,params));
  const publicationAuthority={authority,commitmentKeyId,privateCommitmentKey};
  await sql`INSERT INTO gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES(${authority},${commitmentKeyId},${publicationCommitmentKeyCheck(authority,privateCommitmentKey)})`;
  const source=fixture();
  const published=await createDurableRoutePublicationAuthority({...publicationAuthority,query}).publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:source});
  assert.equal(published.ok,true);
  for(const [account,limit] of [[accounts[0],100],[accounts[1],0],[accounts[2],1000]])await sql`INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES(${account},${limit})`;
  for(const account of [accounts[1],accounts[2]])assert.equal((await sql`SELECT gw_v2_set_provider_availability(${account},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
  await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scopes[0]},1000,2000)`;
  // No inherited deployment/metrics/provider secrets or remote services.
  for(const k of Object.keys(process.env))delete process.env[k];
  Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:keys.join(","),METRICS_BEARER_KEY:"synthetic-metrics-key-0123456789",MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"fixture-0.invalid,fixture-1.invalid,fixture-2.invalid,fixture-3.invalid",REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0",GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES:"16"});
  const mod=await import("../server.js?native-v2-http-fixture");
  server=createServer(mod.default);server.listen(0,"127.0.0.1");await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  const body={model:alias,messages:[{role:"user",content:"fixture"}],max_tokens:10};
  const request=(id,bodyValue=body,{fallback=true,key=keys[0]}={})=>fetch(origin+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key,...(id?{"idempotency-key":id}:{}),...(fallback?{"x-entry-provider-fallback":"1"}:{})},body:JSON.stringify(bodyValue)});
  const legacy=await request("fixture-legacy-default");
  assert.equal(legacy.status,404); // actual default v1 handler, not v2 unavailable
  process.env.GATEWAY_V2_RUNTIME_ENABLED="1";
  assert.equal((await request("fixture-uninstalled-v2")).status,503);
  const calls=[],observed=[],verified=new WeakSet();
  let behavior="json",drift=false,hang="";
  const never=()=>new Promise(()=>{});
  upstream=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const payload=JSON.parse(Buffer.concat(chunks));
    calls.push({model:payload.model,auth:req.headers.authorization,behavior});
    assert.equal(payload.model,"fixture-native-2");
    assert.equal(req.headers.authorization,"Bearer synthetic-provider-credential-2");
    if(behavior==="blocked"){blockArrival();await new Promise(resolve=>{blockRelease=resolve;});}
    if(behavior==="redirect"){res.writeHead(302,{Location:"https://never-follow.invalid/"});res.end();return;}
    if(behavior==="failed"){res.writeHead(429,{"Content-Type":"application/json"});res.end(JSON.stringify({error:"DO_NOT_EXPOSE_PRIVATE_PROVIDER_DETAIL"}));return;}
    res.setHeader("x-private-test-header","DO_NOT_EXPOSE_PROVIDER_HEADER");
    if(behavior!=="unknown")res.setHeader("x-fixture-receipt","synthetic-authenticated-receipt");
    if(payload.stream){
      res.setHeader("Content-Type","text/event-stream");
      const prefix={id:"chatcmpl-fixture",object:"chat.completion.chunk",created:1,model:"fixture-native-2"};
      res.write('data: '+JSON.stringify({...prefix,choices:[{index:0,delta:{role:"assistant",content:"fixture"},finish_reason:null}]})+'\n\n');
      if(behavior==="large-stream")for(let i=0;i<20;i++){
        const frame='data: '+JSON.stringify({...prefix,choices:[{index:0,delta:{content:"x".repeat(60*1024)},finish_reason:null}]})+'\n\n';
        if(!res.write(frame))await once(res,"drain");
      }
      const terminal='data: '+JSON.stringify({...prefix,choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}})+'\n\ndata: [DONE]\n\n';
      await new Promise(resolve=>setTimeout(resolve,10));res.write(terminal.slice(0,23));
      await new Promise(resolve=>setTimeout(resolve,10));res.end(terminal.slice(23));
    }else{
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({choices:[{message:{role:"assistant",content:"fixture"},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:2}}));
    }
  });
  upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  const upstreamOrigin="http://127.0.0.1:"+upstream.address().port;
  const table=compileTrustedRouteTable({principal,publicationWitness:published.publicationWitness});
  const selected=table.select({model:alias,protocol,body,inputTokenUpperBound:20,maxOutputTokens:10,atMs:Date.now()});
  const ids=selected.candidates.map(c=>table.inspect(c));
  const contracts=new Map(ids.map((id,i)=>[id.route,{...id,authority:"fixture-contract-"+i,
    quotePrepared:({requestDigest})=>hang==="quote"?never():({requestDigest,maxProviderNano:"10",maxChargeNano:"20"}),
    extractReceipt({headers,usage,context,streamOutcome,streamEnded}){
      observed.push({usage,streamEnded,streamOutcome});
      if(hang==="receipt")return never();
      if(headers.get("x-fixture-receipt")!=="synthetic-authenticated-receipt")return null;
      const receipt={authority:"fixture-contract-"+i,attempt:context.attempt,operationHash:context.operationHash,quoteDigest:context.quote.quoteDigest,receiptId:context.attempt,state:"succeeded",providerNano:"3",chargeNano:"5"};verified.add(receipt);return receipt;
    },
    verifyReceipt:async receipt=>hang==="verify"?never():verified.has(receipt)?receipt:null
  }]));
  const runtimeConfig={query,publicationAuthority,
    loadPublishedInput:async()=>{if(hang==="load")return never();const f=fixture();if(drift)f.bindings.get("fixture-binding-2").nativeRoutes.values().next().value.upstreamModel="drifted";return f;},
    enrollments:[{credentialHash:hash(keys[0]),scope:scopes[0]}],resolveContract:id=>hang==="contract"?never():contracts.get(id.route),
    resolveCredential:async ({identity,credentialRef})=>{assert.equal(identity.providerAccount,accounts[2]);assert.equal(credentialRef,"FIXTURE_PRIVATE_REF_2");return hang==="credential"?never():"synthetic-provider-credential-2";},
    requestBounds:()=>hang==="bounds"?never():({inputTokenUpperBound:20,maxOutputTokens:10}),
    maxCallbackMs:500,maxProviderHeaderMs:500,
    fetchImpl:(url,options)=>{assert.equal(new URL(url).hostname,"fixture-2.invalid");assert.equal(options.redirect,"manual");return hang==="fetch"?never():fetch(upstreamOrigin+new URL(url).pathname,options);}
  };
  assert.equal(await mod.installGatewayV2NativeRuntime(runtimeConfig),true);
  assert.equal((await request("fixture-unenrolled-key",body,{key:keys[1]})).status,401);
  assert.equal((await request(null)).status,400);
  assert.equal((await request("fixture-no-fallback",body,{fallback:false})).status,503);assert.equal(calls.length,0);
  const response=await request("fixture-json-success");assert.equal(response.status,200);assert.equal(response.headers.get("x-private-test-header"),null);assert.equal((await response.json()).choices[0].message.content,"fixture");
  assert.equal(calls.length,1);assert.equal(observed[0].usage.input,8);assert.equal(observed[0].usage.output,2);
  assert.equal((await request("fixture-json-success")).status,409);assert.equal(calls.length,1);
  const contenders=await Promise.all(Array.from({length:8},()=>request("fixture-concurrent-once")));
  assert.equal(contenders.filter(r=>r.status===200).length,1);
  // The real executor caps concurrent SQL at four. Explicit pre-admission
  // 503s are conservative capacity denials, not duplicate acknowledgments.
  if(viaNeon)assert.equal(contenders.filter(r=>r.status===409||r.status===503).length,7);
  else assert.equal(contenders.filter(r=>r.status===409).length,7);
  await Promise.all(contenders.map(r=>r.text()));assert.equal(calls.length,2);
  const stream=await request("fixture-stream-success",{...body,stream:true});assert.equal(stream.status,200);assert.match(await stream.text(),/data: \[DONE\]/);assert.equal(calls.length,3);assert.equal(observed[2].streamEnded,true);
  behavior="failed";
  const failed=await request("fixture-after-grant");assert.equal(failed.status,503);assert.ok(!(await failed.text()).includes("DO_NOT_EXPOSE"));assert.equal(calls.length,4);
  behavior="unknown";
  let partialWire="";
  await assert.rejects(async()=>{const partial=await request("fixture-unknown-stream",{...body,stream:true});assert.equal(partial.status,200);const reader=partial.body.getReader();const decoder=new TextDecoder();for(;;){const {done,value}=await reader.read();if(done)break;partialWire+=decoder.decode(value,{stream:true});}},err=>err instanceof TypeError);
  assert.match(partialWire,/fixture/);assert.ok(!partialWire.includes("[DONE]")&&!partialWire.includes('"finish_reason":"stop"')&&!partialWire.includes('"usage"'));assert.equal(calls.length,5);
  behavior="redirect";assert.equal((await request("fixture-redirect-rejected")).status,503);assert.equal(calls.length,6);
  let expectedSuccess=3,expectedHeld=3,expectedCalls=6;
  if(aiFixtureDir){
    const {streamText}=await import(aiFixtureDir+"/ai/dist/index.mjs");
    const {createOpenAI}=await import(aiFixtureDir+"/@ai-sdk/openai/dist/index.mjs");
    const provider=createOpenAI({baseURL:origin+"/v1",apiKey:keys[0]});
    const sdkRun=async id=>{
      const result=streamText({model:provider.chat(alias),prompt:"fixture",maxOutputTokens:10,headers:{"idempotency-key":id,"x-entry-provider-fallback":"1"},onError(){}});
      const parts=[];let error;try{for await(const part of result.fullStream)parts.push(part);}catch(e){error=e;}
      return {parts,error};
    };
    behavior="json";
    const good=await sdkRun("fixture-sdk-success");
    assert.equal(good.error,undefined);assert.ok(good.parts.some(p=>p.type==="finish"&&p.finishReason==="stop"));expectedSuccess++;expectedCalls++;
    behavior="unknown";
    const bad=await sdkRun("fixture-sdk-unknown");
    assert.ok(bad.error||bad.parts.some(p=>p.type==="error"));assert.ok(bad.parts.some(p=>p.type==="text-delta"));
    assert.ok(!bad.parts.some(p=>p.type==="finish"&&p.finishReason==="stop"));expectedHeld++;expectedCalls++;
  }
  behavior="json";
  for(const stage of ["load","bounds","contract","quote","credential","fetch","receipt","verify"]){
    hang=stage;const started=performance.now();
    const timed=await request("fixture-timeout-"+stage);assert.equal(timed.status,503);await timed.text();
    assert.ok(performance.now()-started<3000);
    if(["credential","fetch","receipt","verify"].includes(stage))expectedHeld++;
    if(["receipt","verify"].includes(stage))expectedCalls++;
  }
  hang="";assert.equal((await request("fixture-timeout-receipt")).status,409);assert.equal(calls.length,expectedCalls);
  drift=true;
  assert.equal((await request("fixture-drift-rejected")).status,503);assert.equal(calls.length,expectedCalls);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='succeeded'`)[0].n,expectedSuccess);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE state='held' AND dispatch_granted`)[0].n,expectedHeld);
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${accounts[2]}`)[0].provider_held_spent,String(expectedSuccess*3+expectedHeld*10));
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE provider_account IN (${accounts[0]},${accounts[1]})`)[0].n,0);
  // A second HTTP server has its own runtime, local health and callback set.
  // Both share only the disposable PostgreSQL authority and synthetic provider.
  drift=false;hang="";behavior="json";
  await sql`INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES(${scopes[1]},0,0)`;
  const secondMod=await import("../server.js?native-v2-http-second-instance");
  assert.equal(await secondMod.installGatewayV2NativeRuntime({...runtimeConfig,enrollments:[
    {credentialHash:hash(keys[0]),scope:scopes[0]},{credentialHash:hash(keys[1]),scope:scopes[1]}
  ]}),true);
  secondServer=createServer(secondMod.default);secondServer.listen(0,"127.0.0.1");await once(secondServer,"listening");
  const secondOrigin="http://127.0.0.1:"+secondServer.address().port;
  const second=(id,key=keys[0])=>fetch(secondOrigin+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key,"idempotency-key":id,"x-entry-provider-fallback":"1"},body:JSON.stringify(body)});
  await sql`UPDATE gw_v2_provider_accounts SET unresolved_operation_cap=${expectedHeld+1} WHERE account=${accounts[2]}`;
  // Existing unresolved work consumes exactly its own cap, regardless of age.
  // One available slot is occupied by uncompleted work on the first instance.
  behavior="blocked";
  const arrived=new Promise(resolve=>{blockArrival=resolve;});
  const first=request("fixture-distributed-inflight");
  await Promise.race([arrived,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error("distributed arrival timeout")),3000);timer.unref?.();})]);
  assert.equal(calls.length,expectedCalls+1);
  const denied=await second("fixture-distributed-capacity");assert.equal(denied.status,503);
  await denied.text();assert.equal(calls.length,expectedCalls+1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE provider_account=${accounts[2]} AND state='held'`)[0].n,expectedHeld+1);
  behavior="json";blockRelease();
  assert.equal((await first).status,200);
  // Same refused logical key cannot replay even after capacity frees.
  assert.equal((await second("fixture-distributed-capacity")).status,409);
  assert.equal(calls.length,expectedCalls+1);
  // A new key can use the verified released slot. Customer spend remains
  // separately enforced; provider capacity never upgrades a customer budget.
  assert.equal((await second("fixture-distributed-other-customer",keys[1])).status,429);
  assert.equal(calls.length,expectedCalls+1);
  const both=await Promise.all([request("fixture-distributed-same-key"),second("fixture-distributed-same-key")]);
  assert.equal(both.filter(r=>r.status===200).length,1);
  assert.equal(both.filter(r=>r.status===409).length,1);
  await Promise.all(both.map(r=>r.text()));assert.equal(calls.length,expectedCalls+2);
  // A provider failure retains the last slot. A new runtime cannot treat a
  // restarted process/idle age as no spend or safely replay the request.
  behavior="failed";assert.equal((await second("fixture-distributed-unknown")).status,503);
  behavior="json";assert.equal((await request("fixture-distributed-after-unknown")).status,503);
  assert.equal(calls.length,expectedCalls+3);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE provider_account=${accounts[2]} AND state='held'`)[0].n,expectedHeld+1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM gw_v2_operations WHERE scope=${scopes[1]}`)[0].n,0);
  // Zero-price operations from distinct customers still compete for a
  // single provider-account slot. No dollar balance can enforce this alone.
  const freeAccount=accounts[0];
  await sql`UPDATE gw_v2_provider_accounts SET unresolved_operation_cap=1 WHERE account=${freeAccount}`;
  assert.equal((await sql`SELECT gw_v2_set_provider_availability(${freeAccount},0,'available',clock_timestamp()+interval '10 min') AS result`)[0].result,"updated");
  const makeFree=(scope,id)=>({scope,op:hash(id),attempt:randomUUID(),quote:hash(id+"quote")});
  const freeClaim=x=>sql`SELECT gw_v2_claim(${x.scope},${x.op},${x.attempt}::uuid,${x.quote},'fixture-free-authority',${hash("free-route")},${hash("free-revision")},${hash("free-tariff")},${hash("free-request")},'free',0,0,${freeAccount}) AS result`;
  const freeOps=[makeFree(scopes[0],"free-one"),makeFree(scopes[1],"free-two")];
  const freeResults=await Promise.all(freeOps.map(freeClaim));
  const freeWinner=freeOps.find(x=>freeResults.some(r=>r[0].result===x.attempt));
  assert.ok(freeWinner);assert.equal(freeResults.filter(r=>r[0].result==="provider_capacity").length,1);
  await sql`UPDATE gw_v2_operations SET created_at=now()-interval '30 days' WHERE provider_account=${freeAccount}`;
  const aged=makeFree(scopes[1],"free-aged");
  assert.equal((await freeClaim(aged))[0].result,"provider_capacity");
  const w=freeWinner;
  assert.equal((await sql`SELECT gw_v2_grant_dispatch(${w.scope},${w.op},${w.attempt}::uuid,${w.quote}) AS result`)[0].result,w.attempt);
  assert.equal((await sql`SELECT gw_v2_settle(${w.scope},${w.op},${w.attempt}::uuid,${w.quote},${hash("unproven-refusal")},0,0,'refused_before_dispatch') AS result`)[0].result,"unresolved");
  assert.equal((await freeClaim(aged))[0].result,"provider_capacity");
  assert.equal((await sql`SELECT gw_v2_settle(${w.scope},${w.op},${w.attempt}::uuid,${w.quote},${hash("fixture-verified-terminal")},0,0,'succeeded') AS result`)[0].result,"settled");
  assert.equal((await freeClaim(aged))[0].result,aged.attempt);
  // Account cost remains exactly zero, independent of concurrency occupancy.
  assert.equal((await sql`SELECT provider_held_spent FROM gw_v2_provider_accounts WHERE account=${freeAccount}`)[0].provider_held_spent,"0");
  // Actual native ingress owns one pre-parser envelope. A timed-out
  // callback may keep the request's data alive after a 503/disconnect.
  await sql`UPDATE gw_v2_provider_accounts SET unresolved_operation_cap=100 WHERE account=${accounts[2]}`;
  assert.equal((await sql`SELECT gw_v2_set_provider_availability(${accounts[0]},1,'paused',NULL) AS result`)[0].result,"updated");
  process.env.GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES="1";
  process.env.GATEWAY_V2_NATIVE_INGRESS_RESPONSE_BYTES=String(2*1024*1024);
  const ingressMod=await import("../server.js?native-v2-http-ingress-instance");
  let gateHang=false,gateStarted,gateRelease,loadCount=0;
  assert.equal(await ingressMod.installGatewayV2NativeRuntime({...runtimeConfig,
    loadPublishedInput:()=>{loadCount++;if(!gateHang)return fixture();return new Promise(resolve=>{gateRelease=()=>resolve(fixture());gateStarted();});}
  }),true);
  ingressServer=createServer(ingressMod.default);ingressServer.listen(0,"127.0.0.1");await once(ingressServer,"listening");
  const ingressOrigin="http://127.0.0.1:"+ingressServer.address().port;
  const gateRequest=(id,value=body,signal)=>fetch(ingressOrigin+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+keys[0],"idempotency-key":id,"x-entry-provider-fallback":"1"},body:JSON.stringify(value),signal});
  const timedArrival=(p,label)=>Promise.race([p,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error("fixture arrival timeout: "+label)),3000);timer.unref?.();})]);
  const waitGate=async n=>{for(let i=0;i<100;i++){if(ingressMod.nativeIngressSnapshot()?.active===n)return;await new Promise(r=>setTimeout(r,10));}assert.equal(ingressMod.nativeIngressSnapshot()?.active,n);};
  // An unauthenticated slow upload must be refused without waiting for
  // its declared body, allocating a lease, or reading publication data.
  let invalidInput;
  const invalidSlow=await new Promise((resolve,reject)=>{
    const req=invalidInput=rawRequest(ingressOrigin+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json","content-length":"100000",authorization:"Bearer invalid-synthetic-key"}},res=>{
      res.resume();resolve(res.statusCode);
    });
    req.once("error",reject);req.setTimeout(1000,()=>{req.destroy();reject(Error("invalid bearer waited for input"));});req.write('{"partial":');
  });
  assert.equal(invalidSlow,401);assert.equal(ingressMod.nativeIngressSnapshot(),null);assert.equal(loadCount,0);
  // The still-incomplete unauthorized upload does not prevent a valid
  // authenticated request from reaching its existing durable replay fence.
  const beforeInvalid=calls.length;
  assert.equal((await gateRequest("fixture-distributed-same-key")).status,409);
  assert.equal(calls.length,beforeInvalid);invalidInput.destroy();await waitGate(0);loadCount=0;
  const oversized=await gateRequest("fixture-ingress-oversized",{...body,messages:[{role:"user",content:"x".repeat(270*1024)}]});
  assert.equal(oversized.status,413);await oversized.text();await waitGate(0);assert.equal(loadCount,0);
  gateHang=true;let gateArrived=new Promise(resolve=>{gateStarted=resolve;});
  const timed=gateRequest("fixture-ingress-hung-load");await timedArrival(gateArrived,"hung load");assert.equal(ingressMod.nativeIngressSnapshot().active,1);
  assert.equal((await timed).status,503);assert.equal(ingressMod.nativeIngressSnapshot().active,1);
  const before=loadCount;
  assert.equal((await gateRequest("fixture-ingress-hung-load")).status,503);
  assert.equal((await gateRequest("fixture-ingress-other-key")).status,503);
  assert.equal(loadCount,before);assert.equal(ingressMod.nativeIngressSnapshot().active,1);
  gateHang=false;gateRelease();await waitGate(0);
  // Abort an independently started callback. Transport close is not the
  // actual callback completion or permission to reuse its reservation.
  gateHang=true;gateArrived=new Promise(resolve=>{gateStarted=resolve;});
  const controller=new AbortController();
  const aborted=gateRequest("fixture-ingress-aborted-load",body,controller.signal);
  const reject=assert.rejects(aborted);await timedArrival(gateArrived,"aborted load");controller.abort();await reject;
  assert.equal(ingressMod.nativeIngressSnapshot().active,1);
  assert.equal((await gateRequest("fixture-ingress-after-abort")).status,503);
  gateHang=false;gateRelease();await waitGate(0);
  if(viaNeon){
    // Even the executor's own deadline rejects its query promise before
    // an abort-ignoring native Neon transport resolves. Keep the same
    // ingress envelope until that actual transport's eventual completion.
    const held=neonFixture.holdNext();
    const stalled=gateRequest("fixture-ingress-neon-timeout");
    await timedArrival(held.arrived,"held Neon transport");
    assert.equal((await stalled).status,503);
    await new Promise(resolve=>setTimeout(resolve,1100)); // both awaits expired
    assert.equal(ingressMod.nativeIngressSnapshot().active,1);
    assert.equal((await gateRequest("fixture-ingress-neon-still-owned")).status,503);
    held.release();await waitGate(0);
  }
  // Known durable logical replay is still a conflict after local envelope
  // recovery. No new provider dispatch or replay is introduced by the gate.
  const callsBeforeGate=calls.length;
  assert.equal((await gateRequest("fixture-distributed-same-key")).status,409);
  await waitGate(0);assert.equal(calls.length,callsBeforeGate);
  behavior="blocked";const gateDispatch=new Promise(resolve=>{blockArrival=resolve;});
  const activeStream=gateRequest("fixture-ingress-stream",{...body,stream:true});await timedArrival(gateDispatch,"active stream");
  assert.equal(ingressMod.nativeIngressSnapshot().active,1);
  assert.equal((await gateRequest("fixture-ingress-while-streaming")).status,503);
  behavior="json";blockRelease();const completedStream=await activeStream;assert.equal(completedStream.status,200);
  assert.match(await completedStream.text(),/data: \[DONE\]/);await waitGate(0);assert.equal(calls.length,callsBeforeGate+1);
  // Explicit operator response budget supports real multi-event streams
  // above 1 MiB without silently shrinking the configured aggregate limit.
  behavior="large-stream";const long=await gateRequest("fixture-ingress-long-stream",{...body,stream:true});
  assert.equal(long.status,200);const longWire=await long.text();assert.ok(longWire.length>1024*1024);
  assert.match(longWire,/data: \[DONE\]/);await waitGate(0);assert.equal(calls.length,callsBeforeGate+2);
  const gateSnapshot=ingressMod.nativeIngressSnapshot();
  assert.equal(gateSnapshot.usedBytes,0);assert.equal(gateSnapshot.active,0);assert.ok(gateSnapshot.rejected>=4);
  // Invalid private gate configuration cannot turn an invalid bearer into
  // an availability response or consume a lease. Valid authenticated
  // traffic is refused before parsing the still-incomplete request.
  process.env.GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES="invalid";
  const invalidConfigMod=await import("../server.js?native-v2-http-invalid-config");
  invalidConfigServer=createServer(invalidConfigMod.default);invalidConfigServer.listen(0,"127.0.0.1");await once(invalidConfigServer,"listening");
  const badOrigin="http://127.0.0.1:"+invalidConfigServer.address().port;
  const partialStatus=token=>new Promise((resolve,reject)=>{
    const req=rawRequest(badOrigin+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json","content-length":"100000",authorization:"Bearer "+token}},res=>{res.resume();resolve(res.statusCode);req.destroy();});
    req.once("error",reject);req.setTimeout(1000,()=>{req.destroy();reject(Error("private config waited for input"));});req.write('{"partial":');
  });
  assert.equal(await partialStatus("invalid-synthetic-key"),401);
  assert.equal(await partialStatus(keys[0]),503);
  assert.equal(invalidConfigMod.nativeIngressSnapshot(),null);
  if(viaNeon)assert.ok(neonFixture.calls()>10,"runtime must exercise the actual Neon wire");
 }finally{
  blockRelease?.();
  if(invalidConfigServer){invalidConfigServer.closeAllConnections();await new Promise(resolve=>invalidConfigServer.close(resolve));}
  if(ingressServer){ingressServer.closeAllConnections();await new Promise(resolve=>ingressServer.close(resolve));}
  if(secondServer){secondServer.closeAllConnections();await new Promise(resolve=>secondServer.close(resolve));}
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(upstream){upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));}
  if(neonFixture)await neonFixture.close();
  if(ddl)await ddl.end();if(sql)await sql.end();await admin`DROP DATABASE IF EXISTS ${admin(database)}`;await admin.end();
  for(const k of Object.keys(process.env))delete process.env[k];Object.assign(process.env,saved);
 }
});
