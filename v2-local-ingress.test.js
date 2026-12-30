import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
const nativeFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{const url=new URL(input instanceof Request?input.url:input);assert.equal(url.protocol,"http:");assert.equal(url.hostname,"127.0.0.1");return nativeFetch(input,{...init,redirect:"error"});};
const until=async fn=>{for(let i=0;i<200;i++){if(fn())return;await pause(5);}assert.fail("condition not reached");};
const listen=async s=>{s.listen(0,"127.0.0.1");await once(s,"listening");return "http://127.0.0.1:"+s.address().port;};
const close=async s=>{s.closeAllConnections();await new Promise(r=>s.close(r));};
for(const key of Object.keys(process.env))delete process.env[key];
const fixtureKey="synthetic-fixture";
let hits=0;
const upstream=http.createServer(async(req,res)=>{
  hits++;
  for await(const _ of req){}
  if(req.url.startsWith("/stream")){
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.write('data: {"choices":[{"delta":{"content":"fixture"},"finish_reason":null}]}\n\n');
    // Client cancellation destroys the upstream connection, no external IO.
    return;
  }
  if(req.url.startsWith("/large")){
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message:{content:"x".repeat(262144)},finish_reason:"stop"}]}));return;
  }
  res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message:{content:"fixture"},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1}}));
});
const up=await listen(upstream);
const routes=["ok","stream","large"].map(id=>({id,protocol:"openai-chat",provider:"fixture-"+id,upstreamBaseURL:up+"/"+id,upstreamModel:id,upstreamApiKeyEnv:"FIXTURE_PROVIDER_KEY",timeoutMs:3000,cost:{input:0,output:0}}));
Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:fixtureKey,FIXTURE_PROVIDER_KEY:"synthetic-only",MODEL_DISCOVERY_JSON:"[]",MODEL_ROUTES_JSON:JSON.stringify(routes),REQUEST_LOG:"false",RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",UPSTREAM_HOST_ALLOWLIST:"127.0.0.1",GATEWAY_V2_LOCAL_INGRESS_MAX_LEASES:"1",GATEWAY_V2_LOCAL_INGRESS_READ_MS:"250"});
const {default:app,localIngressSnapshot:snapshot}=await import("./v2/admitted-local-server.js");
const gateway=http.createServer(app),base=await listen(gateway);
test.after(async()=>{await close(gateway);await close(upstream);});
const post=(body,opts={})=>fetch(base+"/v1/chat/completions",{method:"POST",headers:{authorization:"Bearer "+fixtureKey,"content-type":"application/json",...opts.headers},body,signal:opts.signal});
const reqBody=(model="ok",stream=false)=>JSON.stringify({model,messages:[{role:"user",content:"fixture"}],stream});
test("actual Express route parser and guards settle before admission release",async()=>{
  let n=hits;
  for(const [body,options,status] of [["{",{},400],["null",{},400],["17",{},400],['"scalar"',{},400],[Buffer.from([0x7b,0x22,0xc3,0x28,0x22,0x3a,0x31,0x7d]),{},400],[reqBody(),{headers:{"content-encoding":"unsupported"}},415],["x".repeat(262145),{},413],[reqBody(),{headers:{authorization:"Bearer invalid"}},401]]){
    const res=await post(body,options);assert.equal(res.status,status);assert.ok(res.headers.get("x-gateway-request-id"));await res.text();await until(()=>snapshot().active===0);
  }
  assert.equal(hits,n);
  const res=await post(reqBody());assert.equal(res.status,200);await res.text();await until(()=>snapshot().active===0);assert.equal(hits,n+1);
});
test("real partial parser holds and refuses prior to native dispatch",async()=>{
  let n=hits;
  const url=new URL(base);const r=http.request({host:url.hostname,port:url.port,path:"/v1/chat/completions",method:"POST",headers:{authorization:"Bearer "+fixtureKey,"content-type":"application/json"}});r.on("error",()=>{});r.write("{");
  await until(()=>snapshot().active===1);
  const denied=await post(reqBody());assert.equal(denied.status,503);await denied.text();assert.equal(hits,n);
  r.destroy();await until(()=>snapshot().active===0);
  const ok=await post(reqBody());assert.equal(ok.status,200);await ok.text();await until(()=>snapshot().active===0);
});
test("real native stream client disconnect clears tracked ownership with no extra attempt",async()=>{
  let n=hits;const ac=new AbortController();
  const res=await post(reqBody("stream",true),{signal:ac.signal});
  assert.equal(res.status,200);const reader=res.body.getReader();const first=await reader.read();assert.equal(first.done,false);
  assert.equal(snapshot().active,1);
  const denied=await post(reqBody());assert.equal(denied.status,503);await denied.text();
  ac.abort();await reader.cancel().catch(()=>{});await until(()=>snapshot().active===0);assert.equal(hits,n+1);
});
test("native response output cap and subsequent successful admission",async()=>{
  const result=await post(reqBody("large"));assert.equal(result.status,502);await result.text();await until(()=>snapshot().active===0);
  const next=await post(reqBody());assert.equal(next.status,200);await next.text();await until(()=>snapshot().active===0);
});
test("native cancelled read and pending local cancellation independently tracked",async()=>{
  const {cleanupTracker}=await import("./v2/local-ingress-adapter.js");
  const {forwardNativeResponse}=await import("./v2/native-response.js");
  const tracker=cleanupTracker(),abort=new AbortController();
  let acknowledge;
  const response=new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){return new Promise(r=>acknowledge=r);}}),{headers:{"content-type":"text/event-stream"}});
  const forward=forwardNativeResponse({response,protocol:"openai-chat",action:"streamGenerateContent",outgoingBody:{stream:true},sink:{write(){return true;},end(){}},abort:{signal:abort.signal,isAborted:()=>abort.signal.aborted},cleanup:tracker,onNonstreamValue(){},onStreamValue(){},onStreamStart(){},onOutcome(){},onProgress(){}});
  await until(()=>tracker.pending()>0);
  abort.abort(new Error("synthetic stop"));await assert.rejects(forward,/synthetic stop/);
  await until(()=>typeof acknowledge==="function");
  assert.ok(tracker.pending()>0);
  let settled=false;const waiting=tracker.wait().then(()=>settled=true);await pause(10);assert.equal(settled,false);
  acknowledge();await waiting;assert.equal(tracker.pending(),0);
});

function openUpload(body,headers={}){
  const url=new URL(base);
  let request;
  const response=new Promise((resolve,reject)=>{
    request=http.request({host:url.hostname,port:url.port,path:"/v1/chat/completions",method:"POST",headers:{authorization:"Bearer "+fixtureKey,"content-type":"application/json",...headers}},res=>{
      let data="";res.on("data",c=>data+=c);res.on("end",()=>resolve({status:res.statusCode,data}));res.on("error",reject);
    });
    request.on("error",reject);
    request.write(body); // Intentionally do not end the upload.
  });
  return {request,response};
}
test("slow partial body deadline returns 408, then actual connection cleanup reopens capacity",async()=>{
  const n=hits;
  const open=openUpload("{");
  try{
    await until(()=>snapshot().active===1);
    const denied=await post(reqBody());assert.equal(denied.status,503);await denied.text();
    assert.equal((await open.response).status,408);
    await until(()=>snapshot().active===0);
    assert.equal(hits,n);
    const next=await post(reqBody());assert.equal(next.status,200);await next.text();await until(()=>snapshot().active===0);
  }finally{open.request.destroy();}
});
test("oversized or unsupported unfinished uploads stop early without dispatch",async()=>{
  const n=hits;
  for(const [body,headers,status] of [[Buffer.alloc(262145,120),{},413],["{",{"content-encoding":"unsupported"},415],["{",{"content-type":"application/json; charset=latin1"},415]]){
    const open=openUpload(body,headers);
    try{
      assert.equal((await open.response).status,status);
      await until(()=>snapshot().active===0);
    }finally{open.request.destroy();}
  }
  assert.equal(hits,n);
});
