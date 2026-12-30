// Disposable Workerd fixture only. Not referenced from worker.js or wrangler config.
// Pure isolate admission, actual Node HTTP bridge and existing native forwarding.
// No external fetch; config routes every outbound fetch to a deny worker.
import http from "node:http";
import {httpServerHandler} from "cloudflare:node";
import {waitUntil} from "cloudflare:workers";
import {createWeightedAdmission,estimateReservationBytes} from "./weighted-admission.js";
import {createIngressOwnership} from "./ingress-ownership.js";
import {cleanupTracker} from "./local-ingress-adapter.js";
import {forwardNativeResponse} from "./native-response.js";
import {createUpstreamAbort} from "../upstream-abort.js";

const LIMIT=32*1024;
const envelope={decodedInputBytes:LIMIT,responseBudgetBytes:LIMIT,inputMultiplier:5,outputMultiplier:5,fixedBytes:64*1024};
const gate=createWeightedAdmission({budgetBytes:estimateReservationBytes(envelope),maxLeases:1});
const owner=createIngressOwnership(gate,envelope);
const counters={dispatches:0,workDone:0,sinkDone:0,timeout:0,clientAbort:0,sourceCancels:0};
const json={
 "openai-chat":{choices:[{message:{content:"fixture"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1}},
 "openai-responses":{status:"completed",output:[{type:"message",content:[{type:"output_text",text:"fixture"}]}],usage:{input_tokens:2,output_tokens:1}},
 "anthropic-messages":{content:[{type:"text",text:"fixture"}],stop_reason:"end_turn",usage:{input_tokens:2,output_tokens:1}},
 "gemini-generate":{candidates:[{content:{parts:[{text:"fixture"}]},finishReason:"STOP"}],usageMetadata:{promptTokenCount:2,candidatesTokenCount:1}},
};
const frame=x=>"data: "+(typeof x==="string"?x:JSON.stringify(x))+"\n\n";
const sse={
 "openai-chat":[frame({choices:[{delta:{content:"fixture"},finish_reason:null}]}),frame({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1}}),frame("[DONE]")],
 "openai-responses":[frame({type:"response.output_text.delta",delta:"fixture"}),frame({type:"response.completed",response:{status:"completed",usage:{input_tokens:2,output_tokens:1}}})],
 "anthropic-messages":[frame({type:"content_block_delta",delta:{type:"text_delta",text:"fixture"}}),frame({type:"message_stop"})],
 "gemini-generate":[frame({candidates:[{content:{parts:[{text:"fixture"}]},finishReason:"STOP"}]})],
};
const app=http.createServer((req,res)=>{
  const path=req.url;
  if(path==="/snapshot"){res.setHeader("content-type","application/json");res.end(JSON.stringify({...gate.snapshot(),...counters}));return;}
  if(req.method!=="POST"||!path.startsWith("/fixture/")){res.statusCode=404;res.end();return;}
  const protocol=path.slice("/fixture/".length);
  if(!Object.hasOwn(json,protocol)){res.statusCode=400;res.end();return;}
  // Synthetic admission observation from the same synchronous decision,
  // not a separate snapshot that can race the fixture deadline.
  const prior=gate.snapshot();
  res.setHeader("x-fixture-prior-active",String(prior.active));
  for(const key of ["dispatches","workDone","sinkDone","sourceCancels"])res.setHeader("x-fixture-prior-"+key.toLowerCase(),String(counters[key]));
  const lease=owner.acquire();
  if(!lease){res.statusCode=503;res.setHeader("connection","close");res.end("capacity");req.resume();return;}
  const cleanup=cleanupTracker();
  let sinkDone=false;
  const finishSink=()=>{if(!sinkDone){sinkDone=true;counters.sinkDone++;lease.finishSink();}};
  res.once("finish",finishSink);res.once("close",finishSink);
  const work=(async()=>{
    try{
      let size=0,chunks=[];
      for await(const chunk of req){
        size+=chunk.length;
        if(size>LIMIT){res.statusCode=413;res.end();return;}
        chunks.push(chunk);
      }
      let payload;
      try{payload=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}
      catch{res.statusCode=400;res.end();return;}
      chunks=[];
      if(!payload||typeof payload!=="object"||Array.isArray(payload)){res.statusCode=400;res.end();return;}
      counters.dispatches++;
      const abort=createUpstreamAbort({req,res,requestId:"fixture",model:"fixture",protocol,provider:"fixture-only",timeoutMs:1500});
      let response;
      if(payload.stream){
        const frames=sse[protocol];
        response=new Response(new ReadableStream({
          start(controller){
            if(payload.stall){controller.enqueue(new TextEncoder().encode(frames[0]));return;}
            for(const f of frames)controller.enqueue(new TextEncoder().encode(f));
            controller.close();
          },
          cancel(){counters.sourceCancels++;}
        }),{headers:{"content-type":"text/event-stream"}});
      }else response=new Response(JSON.stringify(json[protocol]),{headers:{"content-type":"application/json"}});
      res.setHeader("content-type",response.headers.get("content-type"));
      res.send=text=>res.end(text);
      try{
        await forwardNativeResponse({response,protocol,action:payload.stream?"streamGenerateContent":"generateContent",outgoingBody:{stream:!!payload.stream},sink:res,abort,cleanup,maxNonstreamBytes:LIMIT,maxStreamBytes:LIMIT,maxSseEventChars:LIMIT,onNonstreamValue(){},onStreamValue(){},onStreamStart(){},onOutcome(){},onProgress(){}});
      }catch{
        if(abort.reason()==="timeout")counters.timeout++;
        if(abort.reason()==="client")counters.clientAbort++;
        if(!res.headersSent)res.statusCode=502;
        if(!res.writableEnded)res.end();
      }finally{abort.cleanup();}
    }catch{if(!res.headersSent)res.statusCode=400;if(!res.writableEnded)res.end();}
    finally{
      await cleanup.wait();counters.workDone++;lease.finishWork();
    }
  })();
  // The fixture attaches the whole ownership/cleanup promise to the current
  // request; never stores I/O promises in the isolate admission state.
  waitUntil(work);
});
app.listen(8787);
export default httpServerHandler({port:8787});
