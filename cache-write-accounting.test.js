// Provider-native cache-write regressions. All HTTP is loopback fixture IO;
// no provider calls or production metrics DB access.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
const key = "cache-write-local-gateway-key";
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
const close=server=>{server.closeAllConnections?.();server.close();};
const OPENAI_USAGE={input_tokens:12000,output_tokens:0,input_tokens_details:{cached_tokens:4000,cache_write_tokens:7000,cache_write_tokens_details:{ttl_30m_tokens:3000,ttl_12h_tokens:4000}}};
const ANTHROPIC_USAGE={input_tokens:1000,output_tokens:1,cache_read_input_tokens:4000,cache_creation_input_tokens:7000,cache_creation:{ephemeral_5m_input_tokens:3000,ephemeral_1h_input_tokens:4000}};
async function runFixture(t,protocol,upstreamHandler,stream,cost={input:1,output:2,cache_read:0.1,cache_write:1.25,cache_write_30m:1.25,cache_write_12h:2.5,cache_write_5m:1.25,cache_write_1h:2}) {
 const upstream=http.createServer(upstreamHandler); const p=await listen(upstream);t.after(()=>close(upstream));
 process.env.VERCEL="1";process.env.GATEWAY_API_KEYS=key;process.env.CACHE_TEST_UP_KEY="local-fixture";process.env.REQUEST_LOG="true";process.env.MODEL_DISCOVERY_JSON="[]";
 delete process.env.GATEWAY_METRICS_DATABASE_URL; delete process.env.GATEWAY_METRICS_DATABASE_URL_UNPOOLED;
 const model=protocol==="anthropic-messages"?"claude-fixture":"gpt-6.2-sol";
 process.env.MODEL_ROUTES_JSON=JSON.stringify([{id:model,protocol,provider:"local-fixture",upstreamBaseURL:`http://127.0.0.1:${p}`,upstreamApiKeyEnv:"CACHE_TEST_UP_KEY",cost}]);
 const {default:app}=await import(`./server.js?cache-write=${Math.random()}`);const gateway=http.createServer(app);const port=await listen(gateway);t.after(()=>close(gateway));
 const logged=[];const orig=console.log;console.log=line=>logged.push(line);
 try { const res=await fetch(`http://127.0.0.1:${port}${protocol==="anthropic-messages"?"/v1/messages":"/v1/responses"}`,{method:"POST",headers:{Authorization:`Bearer ${key}`,"Content-Type":"application/json"},body:JSON.stringify(protocol==="anthropic-messages"?{model,max_tokens:20,messages:[{role:"user",content:"fixture"}],stream}:{model,input:"fixture",stream})});assert.equal(res.status,200);await res.text(); }
 finally { console.log=orig; }
 const entry=logged.map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(x=>x?.type==="request");assert.ok(entry);return entry;
}
const approx=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-12,`expected ${expected}, got ${actual}`);
test("OpenAI Responses nonstream uses official 30m/12h cache-write breakdown",async t=>{
 const entry=await runFixture(t,"openai-responses",(_req,res)=>{res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({id:"resp_fixture",status:"completed",output:[],usage:OPENAI_USAGE}));},false);
 assert.equal(entry.usage.input,1000);assert.equal(entry.usage.cache_read,4000);assert.equal(entry.usage.cache_write,7000);approx(entry.estimatedCost,0.01515);
 assert.deepEqual(entry.usage.cache_write_details,{"30m":3000,"12h":4000});
});
test("Anthropic stream keeps cache creation breakdown at message_start and prices 1h vs 5m",async t=>{
 const entry=await runFixture(t,"anthropic-messages",(_req,res)=>{res.writeHead(200,{"Content-Type":"text/event-stream"});for(const event of [{type:"message_start",message:{id:"msg_fixture",type:"message",role:"assistant",content:[],usage:ANTHROPIC_USAGE}},{type:"content_block_start",index:0,content_block:{type:"text",text:"hi"}},{type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:10}},{type:"message_stop"}])res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);res.end();},true);
 assert.equal(entry.usage.input,1000);assert.equal(entry.usage.cache_read,4000);assert.equal(entry.usage.cache_write,7000);assert.equal(entry.usage.output,10);approx(entry.estimatedCost,0.01317);
 assert.deepEqual(entry.usage.cache_write_details,{"5m":3000,"1h":4000});
});

test("negotiated per-lifetime overrides and context/time rates are honored, bad breakdown falls back",async()=>{
 const {costOf,resolvedCostFor}=await import("./server.js?cache-write-pure");
 const usage={input:12000,output:0,cache_read:4000,cache_write:7000,cache_write_details:{"30m":3000,"12h":4000}};
 const route={id:"gpt-6.2-sol",protocol:"openai-responses",cost:{input:1,cache_read:0.1,cache_write:1.25,cache_write_30m:0.9,cache_write_12h:1.8}};
 approx(costOf(route,usage),0.0113);
 approx(costOf({...route,cost:{...route.cost,pricing_schedule:{timezone:"UTC",tiers:[{name:"half",windows:[{start:"00:00",end:"23:59"}],multiplier:0.5}]}}},usage,Date.UTC(2026,11,26,12)),0.00565);
 approx(costOf(route,{...usage,cache_write_details:{"30m":3000,"12h":3000}}),0.01015);
 const exposed=resolvedCostFor({id:"gpt-6.2-sol",protocol:"openai-responses",upstreamBaseURL:"https://api.openai.com/v1",cost:{input:1,output:2}});
 assert.equal(exposed.cache_read,0.05);assert.equal(exposed.cache_write,1.25);
 const ordinary=resolvedCostFor({id:"gpt-6-luna",protocol:"openai-responses",upstreamBaseURL:"https://api.openai.com/v1",cost:{input:1,output:2}});
 assert.equal(ordinary.cache_read,0.1);assert.equal(ordinary.cache_write,1.25);
 const reseller=resolvedCostFor({id:"gpt-6.2-sol",upstreamModel:"other-model",protocol:"openai-responses",upstreamBaseURL:"https://reseller.example/v1",cost:{input:1,output:2}});
 assert.equal(reseller.cache_read,1);assert.equal(reseller.cache_write,1);assert.equal(reseller.cache_write_12h,undefined);
 const nativeOpenAI={id:"public-alias",upstreamModel:"gpt-6.2-sol",protocol:"openai-responses",upstreamBaseURL:"https://api.openai.com/v1",cost:{input:1,cache_read:0.1,cache_write:1.25}};
 approx(costOf(nativeOpenAI,usage),0.01515);
 const nativeClaude={id:"public-claude",upstreamModel:"claude-sonnet-5",protocol:"anthropic-messages",upstreamBaseURL:"https://api.anthropic.com/v1",cost:{input:1,output:2,cache_read:0.1,cache_write:1.25}};
 approx(costOf(nativeClaude,{input:1000,output:10,cache_read:4000,cache_write:7000,cache_write_details:{"5m":3000,"1h":4000}}),0.01317);
});
