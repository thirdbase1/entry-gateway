import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { createDecisionHandler } from "./decision-handler.js";
import { DECISION_MODEL, DECISION_UPSTREAM_URL, parseDecisionRequest,
  normalizeDecisionAnswers, normalizeDecisionUsage, decisionReserveNano } from "./decision-routes.js";

const operation = n => "synthetic-operation-" + String(n).padStart(6,"0");
const makeRequest = n => ({model:DECISION_MODEL,state:{case:n},questions:{
  family:{type:"choice",instructions:"Select family",criteria:{normal:"known",unknown:null}}
},store:false,max_cost_usd:.016});
const makeReceipt = n => ({model:DECISION_MODEL,answers:{family:{type:"choice",
  choice:"normal",probabilities:{normal:.9,unknown:.1},confidence:.9}},
  usage:{input_tokens:n+1,output_tokens:0}});

test("1000 bounded deterministic native request/receipt scenarios",()=>{
  for(let i=0;i<1000;i++){
    const req=makeRequest(i), body=makeReceipt(i), k=i%10;
    if(k===1)req.max_cost_usd=.001;
    if(k===2)req.store=true;
    if(k===3)body.usage.output_tokens=1;
    if(k===4)delete body.usage;
    if(k===5)body.answers.family.probabilities.unknown=.9;
    if(k===6||k===7){
      req.images=[{mediaType:"image/png",base64:"iVBORw0KGgo="}];
      req.max_cost_usd=.032;
      if(k===6)body.usage.input_tokens_details={multimodal_tokens:{image:1}};
    }
    if(k===8)req.questions.family.criteria.constructor="bad";
    if(k===9)body.answers.family.choice="unknown";
    const parsed=parseDecisionRequest(req,operation(i));
    if(k===1){assert.equal(parsed?.error,"decision_cost_cap_exceeded");continue;}
    if(k===2||k===8){assert.equal(parsed,null);continue;}
    assert.ok(parsed&&!parsed.error);
    const usage=normalizeDecisionUsage(body,parsed.hasImages);
    const answer=normalizeDecisionAnswers(body,parsed);
    assert.equal(Boolean(usage),![3,4,7].includes(k));
    assert.equal(Boolean(answer),![5,9].includes(k));
    if(usage)assert.equal(usage.costNano,(i+1)*40+(k===6?40:0));
  }
});

test("actual loopback HTTP handler with mocked upstream and ledger", async t=>{
  const key="fixture-key", hash="fixture-hash", upstreamCalls=[],settlements=[];
  const reserve=decisionReserveNano(false), cap=reserve*2;
  const ops=new Map();let balance=0, mode="valid", claimFailure=false, settleFailure=false;
  const claims=async a=>{
    if(claimFailure)throw Error("synthetic claim failure");
    const id=a.keyHash+":"+a.operationId;
    if(ops.has(id))return "duplicate";
    if(balance+a.reserveNano>a.capNano)return "budget";
    ops.set(id,{...a,state:"held"});balance+=a.reserveNano;return "admitted";
  };
  const settle=async a=>{
    if(settleFailure)throw Error("synthetic settlement failure");
    const id=a.keyHash+":"+a.operationId, row=ops.get(id);
    assert.equal(row.state,"held");assert.equal(row.requestId,a.requestId);
    assert.ok(a.actualNano>=0&&a.actualNano<=row.reserveNano);
    row.state=a.state;balance-=row.reserveNano-a.actualNano;settlements.push(a);
  };
  const handler=createDecisionHandler({
    config:()=>({apiKey:"fixture-upstream",capNano:cap,allowedKeyHashes:new Set([hash])}),
    keyHash:k=>k===key?hash:"not-enrolled",claim:claims,settle,
    fetchImpl:async(url,opts)=>{
      assert.equal(url,DECISION_UPSTREAM_URL);
      assert.equal(opts.redirect,"manual");assert.equal(opts.headers.Authorization,"Bearer fixture-upstream");
      const payload=JSON.parse(opts.body);
      assert.equal(payload.store,false);assert.equal(payload.max_cost_usd,undefined);
      upstreamCalls.push(payload);
      if(mode==="throw")throw Error("synthetic network failure");
      if(mode==="redirect")return new Response("",{status:302,headers:{Location:"https://invalid.example"}});
      const raw=makeReceipt(payload.state.case);
      if(mode==="missing-usage")delete raw.usage;
      if(mode==="bad-answer")raw.answers.family.choice="unknown";
      return new Response(JSON.stringify(raw),{status:200});
    },
  });
  const app=express();
  app.use(express.json({limit:2*1024*1024}));
  app.post("/v1/systemone",handler);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const url="http://127.0.0.1:"+server.address().port+"/v1/systemone";
  const send=(id,n=id,token=key,override={})=>fetch(url,{method:"POST",headers:{
    Authorization:"Bearer "+token,"Content-Type":"application/json","Idempotency-Key":operation(id)
  },body:JSON.stringify({...makeRequest(n),...override})});
  assert.equal((await send(1,1,"unlisted")).status,403);assert.equal(upstreamCalls.length,0);
  assert.equal((await send(1,1,key,{max_cost_usd:.001})).status,402);assert.equal(upstreamCalls.length,0);
  const r=await send(1);assert.equal(r.status,200);const data=await r.json();
  assert.equal(data.gateway.request_id,r.headers.get("x-gateway-request-id"));
  assert.equal(data.gateway.estimated_cost_usd,80/1e9);assert.equal(balance,80);
  assert.equal((await send(1)).status,409);assert.equal(upstreamCalls.length,1);
  claimFailure=true;assert.equal((await send(2)).status,503);assert.equal(upstreamCalls.length,1);claimFailure=false;
  mode="bad-answer";assert.equal((await send(2)).status,502);assert.equal(settlements.at(-1).state,"failed_known");
  mode="missing-usage";assert.equal((await send(3)).status,502);assert.equal(ops.get(hash+":"+operation(3)).state,"held");
  // Still one full reserve is held, plus successful spend. No further reservation can exceed cap.
  assert.equal((await send(4)).status,429);assert.equal(upstreamCalls.length,3);
  assert.ok(balance<=cap);
});

test("assembled Gateway refuses unconfigured decisions and keeps them out of the language catalog", async t=>{
  const key="fixture-gateway-key-no-live-access";
  process.env.VERCEL="1";
  process.env.GATEWAY_API_KEYS=key;
  process.env.MODEL_DISCOVERY_JSON="[]";
  process.env.GATEWAY_DECISIONS_ENABLED="0";
  process.env.SYNTHETIC_DECISION_TEST_KEY="dummy";
  process.env.MODEL_ROUTES_JSON=JSON.stringify([
    {id:"subq-snap-1.3",protocol:"openai-chat",provider:"fixture",upstreamBaseURL:"http://127.0.0.1:1",upstreamApiKeyEnv:"SYNTHETIC_DECISION_TEST_KEY",cost:{input:0,output:0}},
    {id:"fixture-upstream",upstreamModel:"subq/subq-snap-1.3",protocol:"openai-chat",provider:"fixture",upstreamBaseURL:"http://127.0.0.1:1",upstreamApiKeyEnv:"SYNTHETIC_DECISION_TEST_KEY",cost:{input:0,output:0}},
    {id:"fixture-path",upstreamPath:"/v1/systemone",protocol:"openai-chat",provider:"fixture",upstreamBaseURL:"http://127.0.0.1:1",upstreamApiKeyEnv:"SYNTHETIC_DECISION_TEST_KEY",cost:{input:0,output:0}},
    {id:"fixture-other",aliases:["subq-snap-1.3"],protocol:"openai-chat",provider:"fixture",upstreamBaseURL:"http://127.0.0.1:1",upstreamApiKeyEnv:"SYNTHETIC_DECISION_TEST_KEY",cost:{input:0,output:0}},
  ]);
  const {default:app}=await import("./server.js?decision-gateway-fixture");
  const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const url="http://127.0.0.1:"+server.address().port;
  const headers={Authorization:"Bearer "+key,"Content-Type":"application/json","Idempotency-Key":operation(123)};
  const unauthorized=await fetch(url+"/v1/systemone",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(makeRequest(123))});
  assert.equal(unauthorized.status,401);
  const disabled=await fetch(url+"/v1/systemone",{method:"POST",headers,body:JSON.stringify(makeRequest(123))});
  assert.equal(disabled.status,503);
  assert.equal(disabled.headers.get("cache-control"),"no-store");
  assert.equal(disabled.headers.get("x-should-retry"),"false");
  const catalog=await fetch(url+"/v1/decision-models",{headers});
  assert.equal(catalog.status,200);assert.deepEqual((await catalog.json()).data,[]);
  const language=await fetch(url+"/v1/models",{headers});
  assert.equal(language.status,200);
  assert.ok(!(await language.json()).data.some(x=>[DECISION_MODEL,"fixture-other","fixture-path","fixture-upstream"].includes(x.id)));
  const malformed=await fetch(url+"/v1/systemone",{method:"POST",headers,body:"{"});
  assert.equal(malformed.status,400);assert.equal(malformed.headers.get("cache-control"),"no-store");
  process.env.GATEWAY_DECISIONS_ENABLED="1";
  process.env.GATEWAY_DECISION_DATABASE_URL="postgres://fixture:fixture@127.0.0.1:1/fixture";
  process.env.SUBQ_API_KEY="synthetic-key";
  process.env.GATEWAY_DECISION_PER_KEY_CAP_USD="1";
  process.env.UPSTREAM_HOST_ALLOWLIST="127.0.0.1";
  const {decisionKeyHash}=await import("./decision-store.js");
  process.env.GATEWAY_DECISION_ALLOWED_KEY_HASHES=decisionKeyHash(key);
  const blocked=await fetch(url+"/v1/systemone",{method:"POST",headers,body:JSON.stringify(makeRequest(124))});
  assert.equal(blocked.status,503);
  const hidden=await fetch(url+"/v1/decision-models",{headers});assert.deepEqual((await hidden.json()).data,[]);
});
