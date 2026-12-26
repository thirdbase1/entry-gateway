import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { neonConfig } from "@neondatabase/serverless";

const response = (fields=[],rows=[]) => Response.json({ fields: fields.map(([name,dataTypeID])=>({name,dataTypeID})), rows, rowCount:rows.length });
const listen = server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
const close = server=>{server?.closeAllConnections?.();server?.close?.();};
const KEY="breaker-deadline-local-only";
const DEADLINE=180;
const SLOW_QUERY=1100;
let reads=0, abortedReads=0, halfOpenWrites=0, providerHits=0;

test("gateway absolute deadline also bounds initial and fallback-chain circuit breaker reads", async t=>{
  const upstream=http.createServer((_req,res)=>{providerHits++;res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message:{content:"provider"},finish_reason:"stop"}]}));});
  const up=await listen(upstream);t.after(()=>close(upstream));
  Object.assign(process.env,{VERCEL:"1",GATEWAY_API_KEYS:KEY,UP_KEY:"synthetic",MODEL_DISCOVERY_JSON:"[]",GATEWAY_REQUEST_TIMEOUT_MS:String(DEADLINE),GATEWAY_METRICS_QUERY_TIMEOUT_MS:"2000",GATEWAY_METRICS_DATABASE_URL:"postgresql://fake:fake@metrics.invalid/db?sslmode=require"});
  delete process.env.MAX_DAILY_SPEND_USD;
  const route=(id,priority)=>({id,protocol:"openai-chat",provider:"fixture",upstreamBaseURL:`http://127.0.0.1:${up}`,upstreamApiKeyEnv:"UP_KEY",priority});
  process.env.MODEL_ROUTES_JSON=JSON.stringify([route("single",1),route("chain",1),route("chain",2)]);
  neonConfig.fetchFunction=(_url,init)=>{
    const { query }=JSON.parse(init.body);
    const sql=query.trim().replace(/\s+/g," ");
    if (sql.startsWith("SELECT state, failures, opened_at FROM gw_circuit_breakers")) {
      reads++;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>resolve(response([["state",25],["failures",23],["opened_at",20]],[["open","5","1"]])),SLOW_QUERY);
        init.signal?.addEventListener("abort",()=>{clearTimeout(timer);abortedReads++;reject(init.signal.reason);},{once:true});
      });
    }
    if (sql.startsWith("INSERT INTO gw_circuit_breakers") || sql.startsWith("UPDATE gw_circuit_breakers")) halfOpenWrites++;
    return Promise.resolve(response());
  };
  const {default:app}=await import("./server.js?breaker-deadline-test");
  const server=http.createServer(app);const port=await listen(server);t.after(()=>close(server));
  for(const model of ["single","chain"]){
    const start=Date.now();
    const result=await fetch(`http://127.0.0.1:${port}/v1/chat/completions`,{method:"POST",headers:{authorization:`Bearer ${KEY}`,"content-type":"application/json"},body:JSON.stringify({model,messages:[{role:"user",content:"test"}]})});
    const body=await result.json();
    const elapsed=Date.now()-start;
    assert.equal(result.status,504);
    assert.equal(body.error.type,"GatewayTimeoutError");
    assert.ok(elapsed<650,`breaker lookup blocked response for ${elapsed}ms despite ${DEADLINE}ms total budget`);
  }
  assert.equal(reads,2);
  assert.equal(abortedReads,2);
  assert.equal(halfOpenWrites,0,"expired lookups must not transition stale breaker state");
  assert.equal(providerHits,0);
});
