import test from "node:test";
import assert from "node:assert/strict";
import { forwardNativeResponse } from "./native-response.js";
const enc=new TextEncoder(),dec=new TextDecoder();
const event=(value,separator="\r\n")=>"data: "+(typeof value==="string"?value:JSON.stringify(value))+separator+separator;
async function observe(protocol,wire,{abortAfter=Infinity}={}){
 const controller=new AbortController(),early=[],held=[];
 let ended=false,offset=0;
 const bytes=enc.encode(wire);
 const response=new Response(new ReadableStream({pull(c){if(offset===abortAfter){controller.abort(Error("fixture abort"));c.close();return;}if(offset===bytes.length)c.close();else c.enqueue(bytes.slice(offset,++offset));}}),{headers:{"Content-Type":"text/event-stream"}});
 let error;
 try{await forwardNativeResponse({response,protocol,outgoingBody:{stream:true},action:protocol==="gemini-generate"?"streamGenerateContent":undefined,
  sink:{write(v){early.push(v);return true;},end(){ended=true;}},
  abort:{signal:controller.signal,isAborted:()=>controller.signal.aborted},terminalFence:{hold(v){held.push(v);}},
  onNonstreamValue(){},onStreamValue(){},onStreamStart(){},onOutcome(){},onProgress(){},
  maxStreamBytes:32768,maxSseEventChars:32768});}catch(e){error=e;}
 return {early:dec.decode(Buffer.concat(early)),held:dec.decode(Buffer.concat(held)),ended,error};
}
const cases=[
 ["openai-chat",event({choices:[{delta:{content:"fixture"},finish_reason:null}]}),
  event({choices:[],usage:{prompt_tokens:8,completion_tokens:2}})+event({choices:[{delta:{},finish_reason:"stop"}]})+event("[DONE]")],
 ["anthropic-messages",event({type:"message_start",message:{usage:{input_tokens:8}}})+event({type:"content_block_delta",delta:{type:"text_delta",text:"fixture"}}),
  event({type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:2}})+event({type:"message_stop"})],
 ["openai-responses",event({type:"response.output_text.delta",delta:"fixture"}),
  event({type:"response.completed",response:{usage:{input_tokens:8,output_tokens:2}}})],
 ["gemini-generate",event({candidates:[{content:{parts:[{text:"fixture"}]}}],usageMetadata:{promptTokenCount:8}}),
  event({candidates:[{finishReason:"STOP"}],usageMetadata:{promptTokenCount:8,candidatesTokenCount:2}})]
];
for(const [protocol,prior,terminal] of cases)test(protocol+" exact terminal suffix held with every byte fragmented",async()=>{
 const result=await observe(protocol,prior+terminal);
 assert.equal(result.error,undefined);assert.equal(result.ended,true);assert.equal(result.early,prior);assert.equal(result.held,terminal);
 // A failed/unknown receipt never releases held; successful finalizer may
 // append its byte-exact suffix once, reproducing native wire.
 assert.equal(result.early+result.held,prior+terminal);
});
test("bare CR, malformed or truncated events cannot smuggle terminal markers to client",async()=>{
 const [,prior,terminal]=cases[0];
 for(const suffix of ["data: [DONE]\r\r","data: {malformed}\n\n",terminal.slice(0,-2)]){
  const result=await observe("openai-chat",prior+suffix);
  assert.ok(result.error);assert.equal(result.ended,false);assert.equal(result.early,prior);assert.ok(!result.early.includes("[DONE]"));
 }
 const result=await observe("openai-chat",prior+terminal,{abortAfter:enc.encode(prior).length+8});
 assert.ok(result.error);assert.equal(result.ended,false);assert.equal(result.early,prior);
});
test("mislabelled terminal SSE event metadata is fenced even before native terminal",async()=>{
 const [,prior,terminal]=cases[0];
 const metadata="event: done\r\ndata: {}\r\n\r\n";
 const result=await observe("openai-chat",prior+metadata+terminal);
 assert.equal(result.error,undefined);assert.equal(result.early,prior);assert.equal(result.held,metadata+terminal);
});
