// Credential-free single-process local conformance and bounded load harness.
// Run: node gateway-v2-conformance.mjs [./server.js|./v2/local-server.js] [requests=400] [concurrency=32]
// Never accepts a host URL or live configuration. Each invocation builds isolated fixtures.
import assert from "node:assert/strict";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const entry = realpathSync(resolve(root, process.argv[2] || "server.js"));
assert.ok(entry.startsWith(root + sep), "entry module must be within test checkout");
const count = Number(process.argv[3] || 400), concurrency = Number(process.argv[4] || 32);
assert.ok(Number.isInteger(count) && count >= 4 && count <= 2000);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 64);
const GW = "synthetic-fixture-gateway-key", MET = "synthetic-fixture-metrics-key";
for (const k of Object.keys(process.env)) delete process.env[k];
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const u = new URL(input instanceof Request ? input.url : input);
  assert.equal(u.protocol, "http:");
  assert.equal(u.hostname, "127.0.0.1", "fixture network is loopback only");
  return nativeFetch(input, { ...options, redirect: "error" });
};
const listen = async server => {
  await new Promise((r,j) => {server.once("error",j); server.listen(0,"127.0.0.1",r);});
  return "http://127.0.0.1:" + server.address().port;
};
const close = async s => { if(!s) return; s.closeAllConnections(); await new Promise(r => s.close(r)); };
const protocols = ["openai-chat","openai-responses","anthropic-messages","gemini-generate"];
const wire = (protocol, usage=true) => {
  if (protocol === "openai-chat") return {choices:[{message:{role:"assistant",content:"fixture"},finish_reason:"stop"}],usage:usage?{prompt_tokens:10,completion_tokens:5,prompt_tokens_details:{cached_tokens:3}}:{}};
  if (protocol === "openai-responses") return {object:"response",status:"completed",output:[{type:"message",content:[{type:"output_text",text:"fixture"}]}],usage:usage?{input_tokens:10,output_tokens:5}:{}};
  if (protocol === "anthropic-messages") return {type:"message",content:[{type:"text",text:"fixture"}],stop_reason:"end_turn",usage:usage?{input_tokens:10,output_tokens:5}:{}};
  return {candidates:[{content:{parts:[{text:"fixture"}]},finishReason:"STOP"}],usageMetadata:usage?{promptTokenCount:10,candidatesTokenCount:5}:{}};
};
const frame = x => "data: "+(typeof x==="string"?x:JSON.stringify(x))+"\n\n";
const frames = {
  "openai-chat":[frame({choices:[{delta:{content:"fixture"},finish_reason:null}]}),frame({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:5}}),frame("[DONE]")],
  "openai-responses":[frame({type:"response.output_text.delta",delta:"fixture"}),frame({type:"response.completed",response:{status:"completed",usage:{input_tokens:10,output_tokens:5}}})],
  "anthropic-messages":[frame({type:"message_start",message:{usage:{input_tokens:10}}}),frame({type:"content_block_delta",delta:{type:"text_delta",text:"fixture"}}),frame({type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:5}}),frame({type:"message_stop"})],
  "gemini-generate":[frame({candidates:[{content:{parts:[{text:"fixture"}]}}]}),frame({candidates:[{finishReason:"STOP"}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:5}})],
};
const requestContracts = new Map();
const hits = new Map(); let releaseHold, hold = new Promise(r=>releaseHold=r); let upstreamActive=0, peakUpstream=0;
const upstream = http.createServer(async (req,res) => {
  const [,scenario,protocol] = req.url.split("/");
  hits.set(scenario,(hits.get(scenario)||0)+1);
  upstreamActive++; peakUpstream=Math.max(peakUpstream,upstreamActive);
  res.once("close",()=>upstreamActive--);
  if (scenario === "request-contract") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requestContracts.set(protocol, { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
  } else {
    for await (const _ of req) {} // fully consume synthetic request
  }
  if (scenario==="fail" || scenario==="free-fail") {res.writeHead(503,{"content-type":"application/json"});res.end('{"error":{"message":"fixture unavailable"}}');return;}
  if (!protocols.includes(protocol)) {res.writeHead(404);res.end();return;}
  if (["stream","truncate","cancel"].includes(scenario)) {
    res.writeHead(200,{"content-type":"text/event-stream"});
    // Deliberately fragment the first native SSE event across writes.
    const parts = frames[protocol], first=parts[0];
    res.write(first.slice(0,5)); res.write(first.slice(5));
    if(scenario==="cancel") {await hold; if(!res.destroyed)res.end(parts.slice(1).join(""));return;}
    if(scenario==="truncate") {res.end();return;}
    res.end(parts.slice(1).join(""));return;
  }
  if(scenario==="hold") await hold;
  if(scenario==="load") await sleep(4);
  if(res.destroyed)return;
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify(wire(protocol,scenario!=="unknown")));
});
let gateway;
const checks=[];
async function check(name,fn) {
  try { await fn(); checks.push({name,ok:true}); }
  catch(error) {checks.push({name,ok:false,error:String(error.message||error)});}
}
const route = (model,protocol,scenario,priority=1,cost={input:1,output:2,cache_read:0.5}, upstreamModel=model) => ({
  id:model, aliases:model==="identity"?["identity-alias"]:[], protocol, priority,
  provider:"fixture-"+scenario, upstreamBaseURL:upBase+"/"+scenario+"/"+protocol,
  upstreamModel, upstreamApiKeyEnv:"FIXTURE_PROVIDER_KEY", timeoutMs:3000,cost,
  ...(model==="identity"?{evidenceRouteId:"00000000-0000-4000-8000-000000000001",evidenceRevision:1}:{})
});
const upBase = await listen(upstream);
try {
  const routes=protocols.flatMap(p=>[
    route("native-"+p,p,"ok"),route("stream-"+p,p,"stream"),route("unknown-"+p,p,"unknown"),route("load-"+p,p,"load"),
    route("fallback-"+p,p,"fail"),route("fallback-"+p,p,"ok",2)
  ]);
  for (const p of protocols) {
    const fixtureRoute = route("contract-" + p, p, "request-contract", 1, {input:1,output:2}, "native-" + p);
    fixtureRoute.aliases = ["contract-alias-" + p];
    if (p === "gemini-generate") fixtureRoute.authStyle = "x-goog-api-key";
    if (p === "anthropic-messages") fixtureRoute.anthropicVersion = "2023-06-01";
    routes.push(fixtureRoute);
  }
  routes.push(route("free-only:free","openai-chat","free-fail",1,{input:0,output:0}),
    route("free-only","openai-chat","paid",2),
    route("identity","openai-chat","ok"),route("truncate","openai-chat","truncate"),
    route("truncate","openai-chat","forbidden-fallback",2),route("cancel","openai-chat","cancel"),
    route("cancel","openai-chat","forbidden-fallback",2),route("hold","openai-chat","hold"));
  Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:GW,METRICS_BEARER_KEY:MET,
    FIXTURE_PROVIDER_KEY:"synthetic-only",MODEL_DISCOVERY_JSON:"[]",MODEL_ROUTES_JSON:JSON.stringify(routes),
    REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",MAX_CONCURRENT_REQUESTS:"32",
    GATEWAY_REQUEST_TIMEOUT_MS:"5000",UPSTREAM_HOST_ALLOWLIST:"127.0.0.1"});
  const mod=await import(pathToFileURL(entry));
  gateway=http.createServer(mod.default); const base=await listen(gateway);
  async function request(model,p="openai-chat",stream=false,signal) {
    const path=p==="openai-chat"?"/v1/chat/completions":p==="openai-responses"?"/v1/responses":p==="anthropic-messages"?"/v1/messages":"/v1beta/models/"+model+":"+(stream?"streamGenerateContent":"generateContent");
    const body=p==="gemini-generate"?{contents:[{role:"user",parts:[{text:"fixture"}]}]}:p==="openai-responses"?{model,input:"fixture",stream}:{model,messages:[{role:"user",content:"fixture"}],stream,...(p==="anthropic-messages"?{max_tokens:16}:{})};
    return fetch(base+path,{method:"POST",headers:{authorization:"Bearer "+GW,"content-type":"application/json"},body:JSON.stringify(body),signal:signal||AbortSignal.timeout(6000)});
  }
  for(const p of protocols) {
    await check(p+" native JSON",async()=>{const r=await request("native-"+p,p);assert.equal(r.status,200);assert.deepEqual(await r.json(),wire(p));});
    await check(p+" streaming",async()=>{const r=await request("stream-"+p,p,true);assert.equal(r.status,200);assert.equal(await r.text(),frames[p].join(""));});
    await check(p+" fallback",async()=>{const r=await request("fallback-"+p,p);assert.equal(r.status,200);assert.deepEqual(await r.json(),wire(p));});
    await check(p+" unknown usage",async()=>{const r=await request("unknown-"+p,p);assert.equal(r.status,200);await r.text();});
  }
  for (const p of protocols) {
    await check(p+" native outbound request contract", async()=>{
      const r=await request("contract-alias-"+p,p);
      assert.equal(r.status,200);
      await r.text();
      const observed=requestContracts.get(p);
      assert.ok(observed);
      const endpoint=p==="openai-chat"?"/chat/completions":p==="openai-responses"?"/responses":p==="anthropic-messages"?"/messages":"/models/native-"+p+":generateContent";
      assert.equal(observed.url,"/request-contract/"+p+endpoint);
      assert.equal(observed.body.model,p==="gemini-generate"?undefined:"native-"+p);
      const authHeader=p==="anthropic-messages"?"x-api-key":p==="gemini-generate"?"x-goog-api-key":"authorization";
      assert.equal(observed.headers[authHeader],authHeader==="authorization"?"Bearer synthetic-only":"synthetic-only");
      if(p==="anthropic-messages") assert.equal(observed.headers["anthropic-version"],"2023-06-01");
      if(p==="gemini-generate") assert.equal(observed.body.contents[0].parts[0].text,"fixture");
      if(p==="openai-responses") assert.equal(observed.body.input,"fixture");
      if(p==="openai-chat"||p==="anthropic-messages") assert.equal(observed.body.messages[0].content,"fixture");
    });
  }
  await check("free alias cannot reach paid fallback",async()=>{const old=hits.get("paid")||0;const r=await request("free-only:free");assert.notEqual(r.status,200);await r.text();assert.equal(hits.get("paid")||0,old);});
  await check("exact route evidence alias",async()=>{const cat=await (await fetch(base+"/v1/models",{headers:{authorization:"Bearer "+GW}})).json();const ev=cat.data.find(x=>x.id==="identity").route_evidence_by_protocol["openai-chat"];const r=await request("identity-alias");assert.equal(r.status,200);for(const [header,k] of [["route-identity","route_identity"],["route-revision","revision"],["tariff-identity","tariff_identity"]])assert.equal(r.headers.get("x-gateway-"+header),ev[k]);await r.text();});
  await check("truncated committed stream never falls back",async()=>{const old=hits.get("forbidden-fallback")||0;const r=await request("truncate","openai-chat",true);assert.equal(r.status,200);await assert.rejects(r.text());assert.equal(hits.get("forbidden-fallback")||0,old);});
  await check("disconnect releases stream without fallback",async()=>{const ctl=new AbortController(); const r=await request("cancel","openai-chat",true,ctl.signal);await r.body.getReader().read();ctl.abort();await sleep(100);releaseHold();assert.equal(hits.get("forbidden-fallback")||0,0);});
  await check("deterministic backpressure and recovery",async()=>{
    hold=new Promise(r=>releaseHold=r);
    const before=hits.get("hold")||0;
    const pending=Array.from({length:32},()=>request("hold").then(async r=>{await r.text();return r.status;}));
    try {
      for(let i=0;i<100 && (hits.get("hold")||0)<before+32;i++) await sleep(10);
      assert.equal(hits.get("hold"),before+32);
      const ready=await fetch(base+"/health/ready");
      assert.equal(ready.status,503);await ready.text();
      const shed=await request("hold");assert.equal(shed.status,503);await shed.text();
      assert.equal(hits.get("hold"),before+32,"shed requests must not reach upstream");
    } finally {releaseHold();await Promise.allSettled(pending);}
    assert.deepEqual(await Promise.all(pending),Array(32).fill(200));
  });
  await check("unknown accounting explicit in all four protocols",async()=>{const snap=await (await fetch(base+"/metrics",{headers:{authorization:"Bearer "+MET}})).json();for(const p of protocols){assert.equal(snap.byModel["unknown-"+p].costCoverage.unknown,1,p);assert.equal(snap.byModel["unknown-"+p].costCoverage.completeEstimate,0,p);}});
  await check("cached token accounting preserved",async()=>{
    const snap=await (await fetch(base+"/metrics",{headers:{authorization:"Bearer "+MET}})).json();
    const m=snap.byModel["native-openai-chat"];
    assert.equal(m.tokens.cacheRead,3);
    assert.equal(m.costCoverage.completeEstimate,1);
    assert.ok(Math.abs(m.estimatedSpend-0.0000185)<=0.000000500001);
  });
  // Seeded protocol ordering; fixed in-flight client limit, no live external targets.
  let seed=0x5eed1234; const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  const jobs=Array.from({length:count},()=>protocols[(random()>>>24)%4]),latency=[],status={}; let cursor=0;
  const started=performance.now();
  await Promise.all(Array.from({length:Math.min(concurrency,count)},async()=>{while(cursor<count){const p=jobs[cursor++],t=performance.now();try{const r=await request("load-"+p,p);await r.text();status[r.status]=(status[r.status]||0)+1;}catch{status.error=(status.error||0)+1;} latency.push(performance.now()-t);}}));
  const elapsed=performance.now()-started, sorted=latency.sort((a,b)=>a-b), percentile=q=>Number(sorted[Math.min(sorted.length-1,Math.ceil(q*sorted.length)-1)].toFixed(2));
  await check("bounded load completes or explicitly sheds",async()=>{assert.equal(latency.length,count);assert.equal((status[200]||0)+(status[503]||0),count);assert.ok((status[200]||0)>0);assert.ok(peakUpstream<=32);});
  await check("leases drained",async()=>{for(let i=0;i<20;i++){const h=await (await fetch(base+"/health")).json();if(h.activeRequests===0&&h.activeStreams===0)return;await sleep(25);}assert.fail("active lease did not drain");});
  console.log(JSON.stringify({entry:entry.slice(root.length+1),seed:"0x5eed1234",checks,load:{count,concurrency,peakUpstream,status,elapsedMs:Number(elapsed.toFixed(2)),requestsPerSecond:Number((count*1000/elapsed).toFixed(2)),p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99)},limitations:"loopback only; synthetic fixture, single Node process, no DB, no provider credits, no real network/Worker or distributed capacity claim"},null,2));
  if(checks.some(c=>!c.ok))process.exitCode=1;
} finally {releaseHold();await close(gateway);await close(upstream);}
