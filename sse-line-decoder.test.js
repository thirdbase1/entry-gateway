import test from "node:test";
import assert from "node:assert/strict";
import { createSseLineDecoder } from "./sse-line-decoder.js";
import { createStreamOutcome } from "./stream-outcome.js";

test("fragmented UTF-8, CRLF, blank events and EOF match decoded LF lines", () => {
  const payload = Buffer.from(": heartbeat\r\ndata: {\r\ndata: \"x\":\"🌍你好\"}\r\n\r\n\ndata: truncated");
  const expected = payload.toString().split("\n");
  for (let seed=1; seed<=1000; seed++) {
    let state=seed, offset=0;
    const actual=[];
    const reader=createSseLineDecoder(line=>actual.push(line),1024);
    while(offset<payload.length) {
      state=(Math.imul(state,1664525)+1013904223)>>>0;
      const n=1+(state%19);
      reader.push(payload.subarray(offset,offset+n));
      offset+=n;
    }
    reader.finish();
    assert.deepEqual(actual,expected);
  }
});

test("line limit applies to both complete and fragmented lines, including EOF decoder flush", () => {
  const cases=[
    [Buffer.from("abcdef\n")],
    [Buffer.from("abc"),Buffer.from("def\n")],
    [Buffer.from("abcdef")],
    [Buffer.from("abcde"),Buffer.from([0xe2,0x82])],
  ];
  for (const chunks of cases) {
    const actual=[];
    const reader=createSseLineDecoder(line=>actual.push(line),5);
    assert.throws(()=>{for(const chunk of chunks)reader.push(chunk);reader.finish()}, error=>error.streamOutcome==="upstream_stream_frame_too_large");
    assert.deepEqual(actual,[]);
  }
  const actual=[];
  const reader=createSseLineDecoder(line=>actual.push(line),5);
  reader.push(Buffer.from("12345\nabcde\n"));reader.finish();
  assert.deepEqual(actual,["12345","abcde"]);
});

test("large fragmented tool event preserves exact data and terminal receipt", () => {
  const text="x".repeat(2*1024*1024);
  const event="data: "+JSON.stringify({choices:[{delta:{tool_calls:[{function:{arguments:text}}]},finish_reason:"tool_calls"}],usage:{prompt_tokens:12,completion_tokens:2}})+"\n\ndata: [DONE]\n\n";
  const bytes=Buffer.from(event);
  const values=[];
  const outcome=createStreamOutcome("openai-chat",Date.now,1,v=>values.push(v));
  const reader=createSseLineDecoder(line=>outcome.observeLine(line),8*1024*1024);
  for(let i=0;i<bytes.length;i+=32)reader.push(bytes.subarray(i,i+32));
  reader.finish();outcome.finish();
  assert.equal(outcome.failure(),null);
  assert.equal(values[0].choices[0].delta.tool_calls[0].function.arguments,text);
  assert.equal(values[0].usage.prompt_tokens,12);
});

test("partial EOF event preserves usage but never invents terminal dispatch", () => {
  const values=[];
  const outcome=createStreamOutcome("openai-chat",Date.now,1,v=>values.push(v));
  const reader=createSseLineDecoder(line=>outcome.observeLine(line),1024);
  reader.push(Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3}}\n'));
  reader.finish();outcome.finish();
  assert.equal(values[0].usage.prompt_tokens,3);
  assert.equal(outcome.failure(),"upstream_stream_truncated");
});
