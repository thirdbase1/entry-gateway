import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { forwardNativeResponse } from "./v2/native-response.js";
import { installLoopbackDispatcher } from "./v2/test-loopback-dispatcher.js";

const data = value => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const body = data({ choices: [{ delta: { content: "hello 🌍" }, finish_reason: null }] }) + data({ choices: [{ delta: {}, finish_reason: "stop" }], usage: {prompt_tokens: 12,completion_tokens: 2} }) + data("[DONE]");
function fixture({response, protocol="openai-chat", stream=true, maxNonstreamBytes, maxSseEventChars, write}={}) {
  const signal = new AbortController();
  const sink = new EventEmitter();
  const output=[]; const values=[]; const progress=[];
  let ended=false, started=0, outcome;
  sink.write = bytes=>{output.push(Buffer.from(bytes));return write ? write(sink,signal) : true};
  sink.end = ()=>{ended=true};
  sink.send = text=>{output.push(Buffer.from(text));ended=true};
  return {sink,signal,output,values,progress,ended:()=>ended,started:()=>started,outcome:()=>outcome,
    forward:()=>forwardNativeResponse({response,protocol,action:stream?"streamGenerateContent":"generateContent",outgoingBody:{stream},sink,abort:{signal:signal.signal,isAborted:()=>signal.signal.aborted},maxNonstreamBytes,maxSseEventChars,
      onNonstreamValue:v=>values.push(v),onStreamValue:v=>values.push(v),onStreamStart:()=>started++,onOutcome:o=>outcome=o,onProgress:p=>progress.push(p)})};
}
function streamed(chunks, onCancel=()=>{}) {
  let i=0;
  return new Response(new ReadableStream({pull(controller){if(i===chunks.length) controller.close();else controller.enqueue(chunks[i++])},cancel:onCancel}),{status:200,headers:{"content-type":"text/event-stream"}});
}

test("200 UTF-8/SSE split patterns preserve native bytes and terminal usage",async()=>{
  const bytes=Buffer.from(body);
  for(let seed=1;seed<=200;seed++){
    const chunks=[];let state=seed,offset=0;
    while(offset<bytes.length){state=(Math.imul(1664525,state)+1013904223)>>>0; const n=1+(state%23);chunks.push(bytes.subarray(offset,offset+n));offset+=n;}
    const f=fixture({response:streamed(chunks)});await f.forward();
    assert.deepEqual(Buffer.concat(f.output),bytes);assert.equal(f.started(),1);assert.equal(f.ended(),true);assert.equal(f.outcome().failure(),null);
    assert.equal(f.values.at(-1).usage.prompt_tokens,12);
  }
});

test("truncated stream preserves partial evidence, not terminal success",async()=>{
  const partial=data({choices:[{delta:{content:"hello"}}],usage:{prompt_tokens:12}});
  const f=fixture({response:streamed([Buffer.from(partial)])});
  await assert.rejects(f.forward(),/upstream_stream_truncated/);assert.equal(f.ended(),false);assert.equal(f.values[0].usage.prompt_tokens,12);assert.equal(Buffer.concat(f.output).toString(),partial);
});

test("honors slow sink drain and aborts while backpressured",async()=>{
  let writes=0;
  const good=fixture({response:streamed([Buffer.from(body)]),write(sink){writes++;setTimeout(()=>sink.emit("drain"),1);return false;}});
  await good.forward();assert.equal(writes,1);assert.equal(good.ended(),true);assert.equal(good.sink.listenerCount("drain"),0);
  let cancelled=false;
  const bad=fixture({response:streamed([Buffer.from(data({choices:[{delta:{content:"hello"}}]})),Buffer.from(body)],()=>cancelled=true),write(_sink,signal){setTimeout(()=>signal.abort(new Error("fixture disconnect")),1);return false;}});
  await assert.rejects(bad.forward(),/fixture disconnect/);assert.equal(bad.ended(),false);assert.equal(cancelled,true);assert.equal(bad.sink.listenerCount("drain"),0);
});

test("bounded JSON preserves exact payload, rejects oversized or malformed output before commit",async()=>{
  const text='{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12}}';
  const good=fixture({response:new Response(text,{headers:{"content-type":"application/json"}}),stream:false,maxNonstreamBytes:200});await good.forward();assert.equal(Buffer.concat(good.output).toString(),text);assert.equal(good.values[0].usage.prompt_tokens,12);
  const oversized=fixture({response:new Response(text,{headers:{"content-type":"application/json"}}),stream:false,maxNonstreamBytes:5});await assert.rejects(oversized.forward(),/upstream_nonstream_body_too_large/);assert.equal(oversized.output.length,0);assert.equal(oversized.values.length,0);
  const wrong=fixture({response:new Response(text,{headers:{"content-type":"application/json"}})});await assert.rejects(wrong.forward(),/unexpected_content_type/);assert.equal(wrong.output.length,0);
  const malformed=fixture({response:new Response("{broken",{headers:{"content-type":"application/json"}}),stream:false});await assert.rejects(malformed.forward(),/invalid_json/);assert.equal(malformed.output.length,0);
});

test("real v2 HTTP entry bounds oversized nonstream responses before commit",{timeout:15000},async()=>{
  const http = await import("node:http");
  const { Readable } = await import("node:stream");
  const { pipeline } = await import("node:stream/promises");
  const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
  const close=server=>{server?.closeAllConnections?.();server?.close?.()};
  const block=Buffer.alloc(1024*1024,97);
  let gateway,restoreDispatcher;
  let upstreamHits=0;
  const upstream=http.createServer((req,res)=>{
    req.resume();req.on("end",()=>{
      upstreamHits++;
      res.writeHead(200,{"content-type":"application/json"});
      const chunks=function*(){for(let n=0;n<33;n++)yield block};
      pipeline(Readable.from(chunks()),res).catch(()=>{});
    });
  });
  try {
    const port=await listen(upstream);
    for(const key of Object.keys(process.env))delete process.env[key];
    Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:"v2-response-size-fixture-key",METRICS_BEARER_KEY:"v2-response-size-metrics-key",MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"127.0.0.1",UPSTREAM_POOL_DISABLE:"1",FIXTURE:"fixture",REQUEST_LOG:"false",MODEL_ROUTES_JSON:JSON.stringify([{id:"large",protocol:"openai-chat",provider:"fixture",upstreamBaseURL:`http://127.0.0.1:${port}`,upstreamApiKeyEnv:"FIXTURE",cost:{input:1,output:2}}])});
    restoreDispatcher=installLoopbackDispatcher();
    gateway=http.createServer((await import("./v2/local-server.js")).default);
    const gate=await listen(gateway);
    const response=await fetch(`http://127.0.0.1:${gate}/v1/chat/completions`,{method:"POST",headers:{authorization:"Bearer "+process.env.GATEWAY_API_KEYS,"content-type":"application/json"},body:JSON.stringify({model:"large",messages:[{role:"user",content:"fixture"}]}),signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,502);
    const errorBody=await response.text();
    assert.ok(errorBody.length<4096);
    assert.match(errorBody,/upstream_nonstream_body_too_large/);
    assert.equal(upstreamHits,1);
  } finally {close(gateway);close(upstream);await restoreDispatcher?.()}
});


test("stalled stream read or cancellation acknowledgement cannot defeat abort", {timeout:2000}, async()=>{
  let cancelled=false;
  const response=new Response(new ReadableStream({pull(){return new Promise(()=>{})},cancel(){cancelled=true;return new Promise(()=>{})}}),{headers:{"content-type":"text/event-stream"}});
  const f=fixture({response});
  const pending=f.forward();
  setTimeout(()=>f.signal.abort(new Error("stalled fixture deadline")),5);
  await assert.rejects(pending,/stalled fixture deadline/);
  assert.equal(f.ended(),false);assert.equal(cancelled,true);
});

test("32 concurrent oversized synthetic responses never commit partial JSON",async()=>{
  const bytes=Buffer.alloc(64*1024+1,97);
  const all=Array.from({length:32},()=>fixture({response:new Response(bytes,{headers:{"content-type":"application/json"}}),stream:false,maxNonstreamBytes:64*1024}));
  const results=await Promise.allSettled(all.map(f=>f.forward()));
  assert.equal(results.filter(r=>r.status==="rejected" && /upstream_nonstream_body_too_large/.test(String(r.reason))).length,32);
  assert.ok(all.every(f=>f.output.length===0 && f.values.length===0 && !f.ended()));
});

test("v2 forwarding applies configured observational line limit to complete ignored fields", async()=>{
  const fixtures=[["abcdefghij\n"],["abc","defghij\n"],["abcdefghij"]];
  for(const chunks of fixtures){
    const f=fixture({response:streamed(chunks.map(x=>Buffer.from(x))),maxSseEventChars:8});
    await assert.rejects(f.forward(),{message:"upstream_stream_frame_too_large"});
    assert.equal(f.ended(),false);
    assert.equal(f.values.length,0);
  }
});
