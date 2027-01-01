import assert from "node:assert/strict";
import {test} from "node:test";
import {cleanupTracker} from "./v2/local-ingress-adapter.js";
import {observeConiferNoSpendable,parseConiferAvailableBalance} from "./v2/conifer-available-balance.js";
const amount=x=>'{"available_nanousd":'+x+',"month_spent_nanousd":123}';
test("balance requires canonical safe signed integer wire lexeme and unique decoded keys",()=>{
 for(const [x,n] of [["0",0n],["-1",-1n],["9007199254740991",9007199254740991n],["-9007199254740991",-9007199254740991n],["1",1n]])assert.equal(parseConiferAvailableBalance(amount(x)),n);
 for(const x of ["1e-324","0e0","1e0","-0","0.0","-0.1","9007199254740992","-9007199254740992","01","+0","null","true","[]","\"0\"","{\"numericLexeme\":\"0\"}"])assert.equal(parseConiferAvailableBalance(amount(x)),null,x);
 for(const raw of [
 '{"available_nanousd":123,"available_nanousd":0,"month_spent_nanousd":0}',
 '{"available_nanousd":123,"available_\\u006eanousd":0,"month_spent_nanousd":0}',
 '{"available_nanousd":0,"month_spent_nanousd":0,"month_spent_nanousd":0}',
 '{"available_nanousd":0,"month_spent_nanousd":-1}',
 '{"available_nanousd":0}',
 '{"available_nanousd":0,"month_spent_nanousd":0,"spend_limit_nanousd":-1}',
 '{"available_nanousd":0,"month_spent_nanousd":0,"extra":0}',
 '{"available_nanousd":0,"month_spent_nanousd":0,}',
 '{"available_nanousd":0,"month_spent_nanousd":0}garbage',
 ])assert.equal(parseConiferAvailableBalance(raw),null,raw);
 assert.equal(parseConiferAvailableBalance('{"available_\\u006eanousd":-2,"month_spent_nanousd":0,"spend_limit_nanousd":5}'),-2n);
});
const h=c=>c.repeat(64);
function fixture(body=amount("0")){
 const attempt={scope:h("a"),operationHash:h("b"),quoteDigest:h("c"),providerAccount:h("d"),credentialGeneration:h("e"),transportGeneration:h("f"),
 attempt:"11111111-1111-1111-1111-111111111111",expectedKeyId:"key_"+"A".repeat(26),enrollmentLifetime:"1",availabilityRevision:"0",authority:"conifer",dispatchGranted:true,state:"held"};
 const requestId="req_"+"B".repeat(26);
 const receipt={...attempt,source:"provider-http-response",status:402,responseURL:"https://gateway-api.conifer.build/v1/chat/completions",requestId,headerRequestId:requestId,replayed:false,redirected:false,completeBody:true,contentType:"application/json",
 body:JSON.stringify({error:{type:"invalid_request_error",code:"insufficient_balance",request_id:requestId,message:"private message"}})};
 const witness={providerAccount:attempt.providerAccount,credentialGeneration:attempt.credentialGeneration,transportGeneration:attempt.transportGeneration,expectedKeyId:attempt.expectedKeyId,
 observerKeyId:"key_"+"C".repeat(26),sameWorkspace:true,readOnly:true,prepaidOnly:true,ownProviderKeysDisabled:true};
 const calls=[];
 const fetchImpl=async(url,options)=>{calls.push([url,options]);const r=new Response(body,{headers:{"content-type":"application/json"}});
 Object.defineProperty(r,"url",{value:url});return r;};
 return {attempt,receipt,witness,readCredential:"fixture-read-only",fetchImpl,signal:new AbortController().signal,cleanup:cleanupTracker(),calls};
}
test("only exact correlated refusal plus same-workspace read-only zero/negative is evidence, never retry or settlement",async()=>{
 for(const n of ["0","-1"]){
  const x=fixture(amount(n));const r=await observeConiferNoSpendable(x);
  assert.equal(r.observed,true);assert.equal(r.availableNano,n);assert.equal(r.allowRetry,false);assert.equal(r.charge,"unknown");
  assert.equal(x.calls.length,1);assert.equal(x.calls[0][0],"https://gateway-api.conifer.build/v1/balance");assert.equal(x.calls[0][1].method,"GET");assert.equal(x.calls[0][1].redirect,"manual");
  assert.equal(JSON.stringify(r).includes("fixture-read-only"),false);assert.equal(JSON.stringify(r).includes("private message"),false);
 }
 for(const body of [amount("1"),amount("1e-324"),amount("-0"),amount("1.5"),"{}",'{"available_nanousd":1,"available_nanousd":0,"month_spent_nanousd":0}',"x".repeat(32769)]){
 const x=fixture(body);assert.equal((await observeConiferNoSpendable(x)).observed,false);assert.equal(x.calls.length,1);}
});
test("wrong receipt and authority never performs even read-only request",async()=>{
 for(const [key,patch] of [
 ["receipt",{status:429}],["receipt",{headerRequestId:"req_"+"D".repeat(26)}],["receipt",{replayed:true}],["receipt",{requestId:"req_"+"D".repeat(26)}],["receipt",{body:'{"error":{"type":"invalid_request_error","code":"other"}}'}],
 ["receipt",{providerAccount:h("a")}],["receipt",{credentialGeneration:h("a")}],["receipt",{expectedKeyId:"key_"+"D".repeat(26)}],
 ["receipt",{expectedKeyId:undefined}],["receipt",{authority:"other"}],["receipt",{authority:undefined}],["receipt",{redirected:true}],["receipt",{completeBody:false}],
 ["receipt",{responseURL:"https://other.example/v1/chat/completions"}],["witness",{sameWorkspace:false}],["witness",{readOnly:false}],["witness",{prepaidOnly:false}],["witness",{ownProviderKeysDisabled:false}],
 ["witness",{transportGeneration:h("a")}],["attempt",{dispatchGranted:false}],["attempt",{state:"succeeded"}],["attempt",{enrollmentLifetime:"0"}],["attempt",{enrollmentLifetime:"9223372036854775808"}],["attempt",{availabilityRevision:"9223372036854775808"}],
 ]){const x=fixture();Object.assign(x[key],patch);const r=await observeConiferNoSpendable(x);assert.equal(r.observed,false);assert.equal(r.allowRetry,false);assert.equal(x.calls.length,0);}
});
test("transport provenance, malformed UTF8 and mutable attempt cannot produce a signal",async()=>{
 for(const mode of ["url","redirect","status","type","utf8","mutation"]){
  const x=fixture();x.fetchImpl=async(url)=>{
   const r=new Response(mode==="utf8"?Uint8Array.of(255):amount("0"),{status:mode==="status"?403:200,headers:{"content-type":mode==="type"?"text/html":"application/json"}});
   Object.defineProperty(r,"url",{value:mode==="url"?"https://other.example/":url});Object.defineProperty(r,"redirected",{value:mode==="redirect"});
   if(mode==="mutation")x.attempt.availabilityRevision="1";return r;
  };
  assert.equal((await observeConiferNoSpendable(x)).observed,false);
 }
});
test("thousands of synthetic integer and underflow cases",()=>{
 for(let i=0;i<1000;i++){
 assert.equal(parseConiferAvailableBalance(amount(String(i-500))),BigInt(i-500));
 assert.equal(parseConiferAvailableBalance(amount(i+"e-324")),null);
 assert.equal(parseConiferAvailableBalance(amount(i+".0")),null);
 }
});

test("observer deadline returns unresolved and retains ignored-abort I/O ownership",async()=>{
 const x=fixture();let finish,requestSignal,requests=0;
 x.timeoutMs=100;
 x.fetchImpl=(_url,options)=>{requests++;requestSignal=options.signal;return new Promise(resolve=>{finish=resolve;});};
 const result=await observeConiferNoSpendable(x);
 assert.equal(result.observed,false);assert.equal(result.allowRetry,false);assert.equal(requests,1);
 assert.equal(requestSignal.aborted,true);assert.equal(x.cleanup.pending(),1);
 const late=new Response(amount("0"),{headers:{"content-type":"application/json"}});
 Object.defineProperty(late,"url",{value:"https://gateway-api.conifer.build/v1/balance"});finish(late);
 await x.cleanup.wait();assert.equal(x.cleanup.pending(),0);assert.equal(late.bodyUsed,true);assert.equal(requests,1);
});
test("observer aborts during a stalled read and never records a late zero",async()=>{
 const x=fixture();const caller=new AbortController();x.signal=caller.signal;let deliver,started;
 const reading=new Promise(resolve=>{started=resolve;});
 x.fetchImpl=async(url,options)=>{
  const stream=new ReadableStream({pull(controller){started(options.signal);return new Promise(resolve=>{deliver=()=>{controller.enqueue(new TextEncoder().encode(amount("0")));controller.close();resolve();};});}});
  const r=new Response(stream,{headers:{"content-type":"application/json"}});Object.defineProperty(r,"url",{value:url});return r;
 };
 const pending=observeConiferNoSpendable(x);const transportSignal=await reading;caller.abort();
 assert.equal((await pending).observed,false);assert.equal(transportSignal.aborted,true);assert.equal(x.cleanup.pending(),1);
 deliver();await x.cleanup.wait();assert.equal(x.cleanup.pending(),0);
});
test("observer rejects absent cleanup ownership and invalid deadlines before transport",async()=>{
 for(const patch of [{cleanup:undefined},{timeoutMs:99},{timeoutMs:10001},{timeoutMs:Infinity}]){
  const x=Object.assign(fixture(),patch);assert.equal((await observeConiferNoSpendable(x)).observed,false);assert.equal(x.calls.length,0);
 }
});
