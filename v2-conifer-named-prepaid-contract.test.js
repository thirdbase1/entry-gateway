import assert from "node:assert/strict";
import {test} from "node:test";
import {createServer} from "node:http";
import {createConiferNamedPrepaidContract,isConiferNamedPrepaidContract} from "./v2/conifer-named-prepaid-contract.js";
const d=x=>x.repeat(64), requestId="req_"+"A".repeat(26), keyId="key_"+"B".repeat(26);
const identity={route:d("a"),revision:d("b"),tariff:d("c"),providerAccount:d("d"),credentialGeneration:d("e"),transportGeneration:d("f"),adapterId:"native-openai-chat-v1",protocol:"openai-chat",configuredFree:false};
const nativeModel="claude-haiku-5-5", url="https://gateway-api.conifer.build/v1/chat/completions";
const witness={providerAccount:identity.providerAccount,credentialGeneration:identity.credentialGeneration,expectedKeyId:keyId,nativeModel,prepaidOnly:true,ownProviderKeysDisabled:true,namedModelOnly:true};
const config={identity,expectedKeyId:keyId,nativeModel,maxProviderNano:"400000",prepaidOnlyWitness:witness,chargePolicy:"provider-pass-through"};
const native={ok:true,adapterId:identity.adapterId,protocol:identity.protocol,upstreamModel:nativeModel,action:null,url,body:{model:nativeModel,messages:[{role:"user",content:"fixture"}],max_tokens:240}};
const attempt="12345678-1234-1234-1234-123456789001";
const context={attempt,operationHash:d("1"),quote:{authority:"conifer",route:identity.route,revision:identity.revision,tariff:identity.tariff,providerAccount:identity.providerAccount,mode:"paid",maxProviderNano:config.maxProviderNano,maxChargeNano:config.maxProviderNano,requestDigest:d("2"),quoteDigest:d("3")}};
const binding={provider_request_id:requestId,expected_key_id:keyId,provider_account:identity.providerAccount,authority:"conifer"};
const header=()=>new Headers({"x-conifer-request-id":requestId,"x-conifer-model":nativeModel});
const posted={id:requestId,key:keyId,requested:nativeModel,model:nativeModel,provider:"anthropic",at_ms:1797084192123,settled_at_ms:1797084194300,status:200,input_tokens:1820,output_tokens:240,cost_nanousd:339500,charged_nanousd:339500,list_cost_nanousd:339500,own_key:false,estimated:false,family:"chat",outcome:"completed",funding:"prepaid",tier:"standard",discount_bps:0,
lines:[{meter:"input_tokens",units:320,price_nanousd:100000000,cost_nanousd:32000},{meter:"cache_write_tokens",variant:"5m",units:1500,price_nanousd:125000000,cost_nanousd:187500},{meter:"output_tokens",units:240,price_nanousd:500000000,cost_nanousd:120000}],unpriced:[],attempts:[]};
const verify=(c,body,over={})=>c.verifyPostedReceipt({identity,context,body,boundRequestId:requestId,durableBinding:binding,...over});
async function fixtureRead(c,body=posted,ctx=context) {
  const endpoint="https://gateway-api.conifer.build/v1/requests/"+requestId;
  return c.readPostedReceipt({boundRequestId:requestId,key:"synthetic",identity,context:ctx,signal:new AbortController().signal,fetchImpl:async wanted=>{
    assert.equal(wanted,endpoint);
    const response=Response.json(body);
    return {status:200,redirected:false,url:wanted,headers:response.headers,body:response.body};
  }});
}

test("exact trusted named prepaid enrollment and cap/idempotency bound to quote, no markup guess",()=>{
 const c=createConiferNamedPrepaidContract(config);
 assert.equal(isConiferNamedPrepaidContract(c),true);assert.equal(isConiferNamedPrepaidContract({...c}),false);
 assert.deepEqual(c.quotePrepared({native,identity,requestDigest:d("2"),mode:"paid"}),{requestDigest:d("2"),maxProviderNano:"400000",maxChargeNano:"400000"});
 assert.deepEqual(c.prepareProviderHeaders({attempt,quote:context.quote}),{"x-conifer-max-cost-nanousd":"400000","Idempotency-Key":attempt});
 assert.throws(()=>c.prepareProviderHeaders({attempt,quote:{...context.quote,maxProviderNano:"1"}}));
 for(const bad of [{nativeModel:"auto"},{nativeModel:"custom-router-x"},{maxProviderNano:"0"},{chargePolicy:"marked-up"},
 {prepaidOnlyWitness:{...witness,ownProviderKeysDisabled:false}},{prepaidOnlyWitness:{...witness,expectedKeyId:"different"}},{identity:{...identity,configuredFree:true}}])assert.throws(()=>createConiferNamedPrepaidContract({...config,...bad}));
 for(const patch of [{url:"https://proxy.invalid/v1/chat/completions"},{body:{...native.body,tools:[]}},{body:{...native.body,model:"other"}},{body:{...native.body,max_tokens:undefined}}])
   assert.throws(()=>c.quotePrepared({native:{...native,...patch},identity,requestDigest:d("2"),mode:"paid"}));
});
test("response binding only exact direct authenticated route, no replay or alternate key/router",()=>{
 const c=createConiferNamedPrepaidContract(config);
 const receipt={headers:header(),status:200,responseURL:url,redirected:false,identity,context};
 assert.equal(c.observeResponseBinding(receipt),requestId);
 for(const patch of [{status:503},{redirected:true},{responseURL:"https://other.invalid/v1/chat/completions"},{identity:{...identity,revision:d("2")}},
 {headers:new Headers({"x-request-id":requestId,"x-conifer-model":nativeModel})}]){
   assert.equal(c.observeResponseBinding({...receipt,...patch}),null);
 }
 for(const key of ["x-conifer-replayed","x-conifer-own-key","x-conifer-router","x-conifer-replay-of"]){const h=header();h.set(key,"true");assert.equal(c.observeResponseBinding({...receipt,headers:h}),null);}
 const h=header();h.append("x-conifer-request-id",requestId);assert.equal(c.observeResponseBinding({...receipt,headers:h}),null);
});
test("only posted prepaid exact bound key and request with complete receipt lines settles",async()=>{
 const c=createConiferNamedPrepaidContract(config);
 assert.equal(verify(c,posted),null);
 assert.equal(verify(c,await fixtureRead(c,{...posted,input_tokens:0,output_tokens:0,cost_nanousd:0,charged_nanousd:0,list_cost_nanousd:0,lines:[{meter:"output_tokens",units:0,price_nanousd:0,cost_nanousd:0}]})),null);
 const authentic=await fixtureRead(c);
 const r=verify(c,authentic);
 assert.deepEqual(r,{authority:"conifer",attempt,operationHash:d("1"),quoteDigest:d("3"),receiptId:requestId,state:"succeeded",providerNano:"339500",chargeNano:"339500",allowRetry:false});
 for(const patch of [{funding:"own_key",own_key:true},{estimated:true},{requested:"auto"},{router:"auto"},{model:"different"},{key:"key_"+"C".repeat(26)},
 {id:"req_"+"C".repeat(26)},{outcome:"lost",charged_nanousd:0},{unpriced:[{meter:"cache_write_tokens",units:1}]},{attempts:[{whole:false}]},{discount_bps:100},
 {cost_nanousd:0},{charged_nanousd:400001},{input_tokens:1819},{output_tokens:239},{settled_at_ms:0},{family:"embeddings"},{tier:"priority"},
 {lines:[...posted.lines,posted.lines[0]]},{lines:[{...posted.lines[0],cost_nanousd:31999},...posted.lines.slice(1)]},
 {lines:[{...posted.lines[0],meter:"web_searches"},...posted.lines.slice(1)]},
 {lines:[posted.lines[0],{...posted.lines[1],variant:"unknown"},posted.lines[2]]}])assert.equal(verify(c,await fixtureRead(c,{...posted,...patch})),null);
 for(const patch of [{durableBinding:null},{durableBinding:{...binding,expected_key_id:"key_"+"C".repeat(26)}},{boundRequestId:"req_"+"C".repeat(26)},
 {context:{...context,quote:{...context.quote,maxProviderNano:"999999"}}},{identity:{...identity,credentialGeneration:d("2")}}])assert.equal(verify(c,authentic,patch),null);
 const capped=createConiferNamedPrepaidContract({...config,maxProviderNano:"300000"});
 const cappedContext={...context,quote:{...context.quote,maxProviderNano:"300000",maxChargeNano:"300000"}};
 assert.equal(verify(capped,await fixtureRead(capped,posted,cappedContext),{context:cappedContext}),null);
 assert.throws(()=>{authentic.charged_nanousd=0;});
 assert.equal(verify(c,authentic,{context:{...context,attempt:"12345678-1234-1234-1234-123456789099"}}),null);
});
test("actual local mocked Conifer GET receipt, no POST/retry/network provider call",async t=>{
 const calls=[];let next=posted;
 const mock=createServer((req,res)=>{calls.push([req.method,req.url,req.headers.authorization]);res.setHeader("content-type","application/json");res.end(JSON.stringify(next));});
 await new Promise(resolve=>mock.listen(0,"127.0.0.1",resolve));t.after(()=>{mock.closeAllConnections();mock.close();});
 const c=createConiferNamedPrepaidContract(config);
 // Transport intercepts the fixed URL, never reaches the real provider.
 const fetchImpl=async (wanted,init)=>{
   assert.equal(wanted,"https://gateway-api.conifer.build/v1/requests/"+requestId);
   assert.equal(init.method,"GET");assert.equal(init.redirect,"manual");
   const actual=await fetch("http://127.0.0.1:"+mock.address().port+"/v1/requests/"+requestId,init);
   return {status:actual.status,redirected:actual.redirected,url:wanted,headers:actual.headers,body:actual.body};
 };
 const get=()=>c.readPostedReceipt({boundRequestId:requestId,key:"synthetic-local-only",fetchImpl,identity,context,signal:new AbortController().signal});
 assert.equal(verify(c,await get()).providerNano,"339500");
 next={...posted,estimated:true};assert.equal(verify(c,await get()),null);
 assert.deepEqual(calls,[["GET","/v1/requests/"+requestId,"Bearer synthetic-local-only"],["GET","/v1/requests/"+requestId,"Bearer synthetic-local-only"]]);
});
test("late receipt never inherits changed attempt and rejects/cancels invalid HTTP response",async()=>{
 const c=createConiferNamedPrepaidContract(config);
 const mutable={...context,quote:{...context.quote}};
 let release;
 const pending=c.readPostedReceipt({boundRequestId:requestId,key:"synthetic",identity,context:mutable,signal:new AbortController().signal,
   fetchImpl:async wanted=>{await new Promise(resolve=>{release=resolve;});const response=Response.json(posted);return {status:200,redirected:false,url:wanted,headers:response.headers,body:response.body};}});
 mutable.attempt="12345678-1234-1234-1234-123456789099";
 mutable.operationHash=d("8");mutable.quote.quoteDigest=d("9");release();
 assert.equal(await pending,null);
 let cancelled=false;
 const bad=await c.readPostedReceipt({boundRequestId:requestId,key:"synthetic",identity,context,signal:new AbortController().signal,
   fetchImpl:async wanted=>({status:302,redirected:false,url:wanted,headers:new Headers({"content-type":"application/json"}),body:new ReadableStream({cancel(){cancelled=true;}})})});
 assert.equal(bad,null);assert.equal(cancelled,true);
 assert.equal(await c.readPostedReceipt({boundRequestId:requestId,key:"synthetic",identity,context,fetchImpl:async()=>{throw Error("must_not_call");}}),null);
});
