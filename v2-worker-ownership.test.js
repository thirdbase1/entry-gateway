import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import http from "node:http";
import {setTimeout as pause} from "node:timers/promises";
import {existsSync} from "node:fs";

const binary="./node_modules/@cloudflare/workerd-linux-64/bin/workerd";
test("real workerd Node bridge preserves synthetic native wire and conservative ownership",{timeout:15000,skip:existsSync(binary)?false:"optional pinned Linux x64 workerd binary unavailable"},async()=>{
  const child=spawn(binary,["serve","v2/worker-ownership-fixture.capnp","--control-fd","3"],{stdio:["ignore","ignore","pipe","pipe"],env:{PATH:process.env.PATH??"/usr/bin:/bin"}});
  let stderr="";child.stderr.on("data",c=>stderr+=c);
  try{
    const launch=await Promise.race([once(child.stdio[3],"data").then(([c])=>c.toString()),once(child,"exit").then(()=>{throw Error(stderr)}),pause(5000,undefined,{ref:false}).then(()=>{throw Error("workerd fixture start timeout")})]);
    const port=JSON.parse(launch.trim()).port;
    assert.ok(Number.isInteger(port)&&port>0);
    const request=(path,body)=>new Promise((resolve,reject)=>{
      const r=http.request({host:"127.0.0.1",port,path,method:body===undefined?"GET":"POST"},res=>{let text="";res.on("data",c=>text+=c);res.on("end",()=>resolve({status:res.statusCode,text,headers:res.headers}));res.on("error",reject)});
      r.on("error",reject);r.end(body);
    });
    const snapshot=async()=>JSON.parse((await request("/snapshot")).text);
    const idle=async()=>{for(let i=0;i<300;i++){const s=await snapshot();if(s.active===0)return s;await pause(10);}assert.fail("ownership not released");};
    const expectedJson={
      "openai-chat":'{"choices":[{"message":{"content":"fixture"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}',
      "openai-responses":'{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"fixture"}]}],"usage":{"input_tokens":2,"output_tokens":1}}',
      "anthropic-messages":'{"content":[{"type":"text","text":"fixture"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"output_tokens":1}}',
      "gemini-generate":'{"candidates":[{"content":{"parts":[{"text":"fixture"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}}',
    };
    const expectedSse={
      "openai-chat":'data: {"choices":[{"delta":{"content":"fixture"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      "openai-responses":'data: {"type":"response.output_text.delta","delta":"fixture"}\n\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
      "anthropic-messages":'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"fixture"}}\n\ndata: {"type":"message_stop"}\n\n',
      "gemini-generate":'data: {"candidates":[{"content":{"parts":[{"text":"fixture"}]},"finishReason":"STOP"}]}\n\n',
    };
    for(const protocol of Object.keys(expectedJson)){
      const j=await request("/fixture/"+protocol,"{}");assert.equal(j.status,200,j.text);assert.equal(j.text,expectedJson[protocol]);await idle();
      const s=await request("/fixture/"+protocol,'{"stream":true}');assert.equal(s.status,200,s.text);assert.equal(s.text,expectedSse[protocol]);await idle();
    }
    const before=await snapshot();assert.equal(before.dispatches,8);assert.equal(before.workDone,8);assert.equal(before.sinkDone,8);
    const bad=await request("/fixture/openai-chat","{");assert.equal(bad.status,400);await idle();assert.equal((await snapshot()).dispatches,8);
    const disconnectStall=()=>new Promise((resolve,reject)=>{
      const r=http.request({host:"127.0.0.1",port,path:"/fixture/openai-chat",method:"POST"},res=>{
        res.on("error",()=>{});res.once("data",()=>{res.destroy();r.destroy();resolve()});
      });r.on("error",reject);r.end('{"stream":true,"stall":true}');
    });
    await disconnectStall();
    const afterDisconnect=await snapshot();
    // The current workerd bridge may not deliver close promptly. Never
    // manufacture lease release from client disconnect alone.
    const next=await request("/fixture/openai-chat","{}");
    if(afterDisconnect.active===1)assert.equal(afterDisconnect.usedBytes,afterDisconnect.budgetBytes);
    else{
      // A future runtime may positively observe earlier client cleanup.
      assert.equal(afterDisconnect.sourceCancels,1);
      assert.equal(afterDisconnect.workDone,10);assert.equal(afterDisconnect.sinkDone,10);
    }
    // The deadline may race a *later* request even if the earlier snapshot
    // showed an active lease. Validate the counters captured synchronously
    // at that request's actual admission decision instead.
    assert.equal(next.headers["x-fixture-prior-dispatches"],"9");
    if(next.status===503){
      assert.equal(next.headers["x-fixture-prior-active"],"1");
    }else{
      assert.equal(next.status,200);
      assert.equal(next.headers["x-fixture-prior-active"],"0");
      assert.equal(next.headers["x-fixture-prior-sourcecancels"],"1");
      assert.equal(next.headers["x-fixture-prior-workdone"],"10");
      assert.equal(next.headers["x-fixture-prior-sinkdone"],"10");
    }
    const final=await idle();assert.equal(final.usedBytes,0);assert.equal(final.sourceCancels,1);assert.equal(final.timeout+final.clientAbort,1);
    assert.equal(final.dispatches,next.status===503?9:10);
    const recovered=await request("/fixture/openai-chat","{}");assert.equal(recovered.status,200);await idle();
    // Explicitly exercise the opposite ordering as well: a later admission
    // after actual terminal cleanup, regardless of the prior snapshot.
    const priorSecond=await idle();
    await disconnectStall();
    const settledSecond=await idle();
    assert.equal(settledSecond.dispatches,priorSecond.dispatches+1);
    assert.equal(settledSecond.sourceCancels,priorSecond.sourceCancels+1);
    const later=await request("/fixture/openai-chat","{}");
    assert.equal(later.status,200);
    assert.equal(later.headers["x-fixture-prior-active"],"0");
    assert.equal(Number(later.headers["x-fixture-prior-workdone"]),settledSecond.workDone);
    assert.equal(Number(later.headers["x-fixture-prior-sinkdone"]),settledSecond.sinkDone);
    assert.equal(Number(later.headers["x-fixture-prior-sourcecancels"]),settledSecond.sourceCancels);
    await idle();
    console.log(JSON.stringify({afterDisconnect,final,settledSecond}));
  }finally{if(child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}}
});
