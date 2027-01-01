import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// Explicit synthetic fetch: no provider/network calls. Run in a fresh
// test process with no deployed credentials or discovery/metrics binding.
test("local config refusal does not hide a healthy sibling account with the same provider label", async()=>{
 const route=(id,priority,env,base="https://fixture.invalid/v1",native=id)=>({
  id,protocol:"openai-chat",provider:"fixture-provider",priority,
  upstreamBaseURL:base,upstreamApiKeyEnv:env,upstreamModel:native,
  enabled:true,cost:{input:0,output:0}
 });
 // Node test files run in separate processes. Remove inherited gateway
 // configuration, so this fixture cannot contact a deployed metrics DB or
 // load any additive/discovery routes from the caller environment.
 for(const name of Object.keys(process.env))if(/^(GATEWAY_|MODEL_|EXTRA_MODEL_|IMAGE_|VERCEL_|UPSTREAM_|RUNTIME$|FIXTURE_)/.test(name))delete process.env[name];
 process.env.VERCEL="1";
 process.env.UPSTREAM_POOL_DISABLE="1";
 process.env.GATEWAY_API_KEYS="fixture-gateway-key";
 process.env.MODEL_DISCOVERY_JSON="[]";
 process.env.FIXTURE_OK="fixture-healthy-account";
 process.env.MODEL_ROUTES_JSON=JSON.stringify([
  route("missing-primary",1,"FIXTURE_MISSING"),route("missing-primary",2,"FIXTURE_OK"),
  route("invalid-primary",1,"FIXTURE_OK","invalid-url"),route("invalid-primary",2,"FIXTURE_OK"),
  route("duplicate-invalid",1,"FIXTURE_MISSING",undefined,"first"),
  route("duplicate-invalid",2,"FIXTURE_MISSING",undefined,"second")
 ]);
 const originalFetch=globalThis.fetch, calls=[];
 globalThis.fetch=async(url,options)=>{
  calls.push({url:String(url),authorization:new Headers(options.headers).get("authorization")});
  assert.equal(String(url),"https://fixture.invalid/v1/chat/completions");
  return new Response(JSON.stringify({id:"fixture",object:"chat.completion",choices:[{index:0,message:{role:"assistant",content:"ok"},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}),{status:200,headers:{"content-type":"application/json"}});
 };
 let gateway;
 try{
  const {default:app}=await import("./server.js");
  gateway=await new Promise(resolve=>{const s=http.createServer(app);s.listen(0,"127.0.0.1",()=>resolve(s));});
  const post=model=>new Promise((resolve,reject)=>{
   const req=http.request({host:"127.0.0.1",port:gateway.address().port,path:"/v1/chat/completions",method:"POST",headers:{Authorization:"Bearer fixture-gateway-key","Content-Type":"application/json"}},res=>{
    let body="";res.on("data",v=>body+=v);res.on("end",()=>resolve({status:res.statusCode,body:JSON.parse(body)}));res.on("error",reject);
   });req.on("error",reject);req.end(JSON.stringify({model,messages:[{role:"user",content:"hi"}]}));
  });
  for(const model of ["missing-primary","invalid-primary"]){
   const res=await post(model);
   assert.equal(res.status,200,JSON.stringify(res.body));
   assert.equal(res.body.choices[0].message.content,"ok");
  }
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.authorization==="Bearer fixture-healthy-account"));
  const refused=await post("duplicate-invalid");
  assert.equal(refused.status,502);
  assert.equal(calls.length,2);
  assert.match(JSON.stringify(refused.body),/skipped \(known-bad configuration\)/);
 }finally{
  globalThis.fetch=originalFetch;
  if(gateway)await new Promise(resolve=>gateway.close(resolve));
 }
});
