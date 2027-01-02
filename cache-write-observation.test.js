import test from "node:test";
import assert from "node:assert/strict";
import { observeCacheWrite, cacheWriteDetailTotal, matchingCacheWriteDetails } from "./cache-write-observation.js";
const observe = u => observeCacheWrite(u, u.prompt_tokens_details || u.input_tokens_details || {});
test("known aggregate, exact native breakdown and sparse usage preserve existing semantics", () => {
  assert.deepEqual(observe({}), {cacheWrite:0});
  assert.deepEqual(observe({cache_creation_input_tokens:0}), {cacheWrite:0});
  assert.deepEqual(observe({cache_creation_input_tokens:7000,cache_creation:{ephemeral_5m_input_tokens:3000,ephemeral_1h_input_tokens:4000}}), {cacheWrite:7000,details:{"5m":3000,"1h":4000}});
  assert.deepEqual(observe({input_tokens_details:{cache_write_tokens_details:{ttl_30m_tokens:0,ttl_12h_tokens:4000}}}), {cacheWrite:4000,details:{"30m":0,"12h":4000}});
  assert.deepEqual(observe({cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}), {cacheWrite:0,details:{"5m":0,"1h":0}});
  assert.deepEqual(observe({cache_write_tokens:7000,input_tokens_details:{cache_write_tokens_details:{ttl_30m_tokens:3000,ttl_12h_tokens:3000}}}), {cacheWrite:7000});
});
test("partial TTL evidence without aggregate is not silently exact zero", () => {
  assert.deepEqual(observe({cache_creation:{ephemeral_1h_input_tokens:4000}}), {cacheWrite:0,unverified:true,lowerBound:4000});
  assert.deepEqual(observe({input_tokens_details:{cache_write_tokens_details:{ttl_12h_tokens:4000}}}), {cacheWrite:0,unverified:true,lowerBound:4000});
  assert.deepEqual(observe({cache_creation:{ephemeral_5m_input_tokens:0}}), {cacheWrite:0,unverified:true});
  assert.deepEqual(observe({cache_creation:{ephemeral_5m_input_tokens:8,ephemeral_1h_input_tokens:-1}}), {cacheWrite:0,unverified:true,lowerBound:8});
  assert.deepEqual(observe({cache_creation:[]}), {cacheWrite:0,unverified:true});
});
test("unsafe sums and contradictory aggregate are never exact", () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(cacheWriteDetailTotal({"5m":max,"1h":1}),undefined);
  assert.equal(matchingCacheWriteDetails({"5m":max,"1h":1},undefined),undefined);
  assert.deepEqual(observe({cache_creation:{ephemeral_5m_input_tokens:max,ephemeral_1h_input_tokens:1}}),{cacheWrite:0,unverified:true,lowerBound:max});
  assert.deepEqual(observe({cache_creation_input_tokens:3,cache_creation:{ephemeral_1h_input_tokens:4}}), {cacheWrite:0,unverified:true,lowerBound:4});
  assert.deepEqual(observe({cache_write_tokens:"bad"}), {cacheWrite:0,unverified:true});
});
test("actual provider usage parser retains lower-bound diagnostics across sparse SSE deltas", async () => {
  const { usageOf, mergeUsage } = await import("./cache-write-observation.js");
  const start=usageOf({message:{usage:{input_tokens:1000,output_tokens:1,cache_creation:{ephemeral_1h_input_tokens:4000}}}});
  assert.equal(start.input_breakdown_unverified,true);
  assert.equal(start.cache_write_lower_bound,4000);
  const merged=mergeUsage(start,usageOf({usage:{output_tokens:10}}));
  assert.equal(merged.input_breakdown_unverified,true);
  assert.equal(merged.cache_write_lower_bound,4000);
  assert.equal(merged.output,10);
  const full=usageOf({message:{usage:{input_tokens:1000,output_tokens:1,cache_creation_input_tokens:7000,cache_creation:{ephemeral_5m_input_tokens:3000,ephemeral_1h_input_tokens:4000}}}});
  const good=mergeUsage(full,usageOf({usage:{output_tokens:10}}));
  assert.equal(good.input_breakdown_unverified,undefined);
  assert.equal(good.cache_write,7000);
  assert.deepEqual(good.cache_write_details,{"5m":3000,"1h":4000});
});
test("competing recognized TTL vocabularies cannot silently override one another", () => {
  const openai={input_tokens_details:{cache_write_tokens_details:{ttl_30m_tokens:4,ttl_12h_tokens:6}}};
  const anthropicComplete={cache_creation:{ephemeral_5m_input_tokens:8,ephemeral_1h_input_tokens:12}};
  const anthropicPartial={cache_creation:{ephemeral_1h_input_tokens:20}};
  assert.deepEqual(observe({...openai,...anthropicComplete}), {cacheWrite:0,unverified:true,lowerBound:20});
  assert.deepEqual(observe({...openai,...anthropicPartial}), {cacheWrite:0,unverified:true,lowerBound:20});
  // Even a smaller incomplete alternative cannot certify the inferred total.
  assert.deepEqual(observe({...openai,cache_creation:{ephemeral_1h_input_tokens:5}}), {cacheWrite:0,unverified:true,lowerBound:10});
  assert.deepEqual(observe({...openai,cache_creation:{ephemeral_5m_input_tokens:2,ephemeral_1h_input_tokens:8}}), {cacheWrite:10});
  assert.deepEqual(observe({...openai,...anthropicComplete,cache_write_tokens:20}), {cacheWrite:20});
  assert.deepEqual(observe({...openai,...anthropicPartial,cache_write_tokens:20}), {cacheWrite:20});
  assert.deepEqual(observe({...openai,...anthropicComplete,cache_write_tokens:10}), {cacheWrite:0,unverified:true,lowerBound:20});
});

test("conflicting or malformed aggregate cache-write aliases stay unverified", () => {
  assert.deepEqual(observe({cache_creation_input_tokens:0,cache_write_tokens:5000}),
    {cacheWrite:0,unverified:true,lowerBound:5000});
  assert.deepEqual(observe({cache_creation_input_tokens:9000,cache_write_input_tokens:1000}),
    {cacheWrite:0,unverified:true,lowerBound:9000});
  assert.deepEqual(observe({cache_write_tokens:5,input_tokens_details:{cache_write_tokens:"5"}}),
    {cacheWrite:0,unverified:true,lowerBound:5});
  assert.deepEqual(observe({prompt_tokens_details:{cache_write_tokens:2},input_tokens_details:{cache_write_tokens:8}}),
    {cacheWrite:0,unverified:true,lowerBound:8});
  assert.deepEqual(observe({cache_creation_input_tokens:7,cache_write_tokens:7,
    input_tokens_details:{cache_write_tokens:7},cache_creation:{ephemeral_5m_input_tokens:3,ephemeral_1h_input_tokens:4}}),
    {cacheWrite:7,details:{"5m":3,"1h":4}});
  assert.deepEqual(observe({cache_creation_input_tokens:null,cache_write_tokens:0}),{cacheWrite:0});
});
test("contradictory cache-read aliases stay unverified through sparse usage merge", async () => {
  const { usageOf, mergeUsage } = await import("./cache-write-observation.js");
  const event = usageOf({usage:{prompt_tokens:10000,completion_tokens:1,cache_read_input_tokens:0,
    prompt_tokens_details:{cached_tokens:9000}}});
  assert.equal(event.input_breakdown_unverified,true);
  assert.equal(event.cache_read,0);
  assert.equal(mergeUsage(event,usageOf({usage:{completion_tokens:10}})).input_breakdown_unverified,true);
  for(const usage of [
    {cache_read_input_tokens:3,cached_tokens:"3"},
    {cache_read_tokens:3,prompt_cache_hit_tokens:5},
    {prompt_tokens_details:{cached_tokens:3},input_tokens_details:{cached_tokens:4}},
  ]) assert.equal(usageOf({usage}).input_breakdown_unverified,true);
  const coherent = usageOf({usage:{cache_read_input_tokens:null,cache_read_tokens:3,
    prompt_tokens_details:{cached_tokens:3},input_tokens_details:{cached_tokens:3}}});
  assert.equal(coherent.input_breakdown_unverified,undefined);
  assert.equal(coherent.cache_read,3);
});
test("permuted distinct cache aliases never become an exact input observation", async () => {
  const { usageOf } = await import("./cache-write-observation.js");
  const writes=["cache_creation_input_tokens","cache_write_input_tokens","cache_write_tokens"];
  const reads=["cache_read_input_tokens","cache_read_tokens","cached_tokens","cachedContentTokenCount","prompt_cache_hit_tokens"];
  let assertions=0;
  for (const fields of [writes,reads]) for (let i=0;i<fields.length;i++)
    for(let j=0;j<fields.length;j++) {
      if(i===j) continue;
      for(let n=0;n<20;n++) {
        const usage={prompt_tokens:999,completion_tokens:1,[fields[i]]:n,[fields[j]]:n+1};
        assert.equal(usageOf({usage}).input_breakdown_unverified,true);
        usage[fields[j]]=n;
        assert.equal(usageOf({usage}).input_breakdown_unverified,undefined);
        assertions+=2;
      }
    }
  assert.equal(assertions,1040);
});

test("ambiguous primary token meters remain unknown through cumulative events", async () => {
  const { usageOf, mergeUsage } = await import("./cache-write-observation.js");
  const inputFields=["prompt_tokens","input_tokens","promptTokenCount"];
  const outputFields=["completion_tokens","output_tokens","candidatesTokenCount"];
  let assertions=0;
  for(const [meter,fields] of [["input",inputFields],["output",outputFields]]) {
    const other=meter==="input"?"completion_tokens":"prompt_tokens";
    for(const a of fields)for(const b of fields)if(a!==b)for(let n=0;n<100;n++){
      const good=usageOf({usage:{[a]:n,[b]:n,[other]:3}});
      assert.equal(good[meter],n);
      const conflict=usageOf({usage:{[a]:n,[b]:n+1,[other]:3}});
      assert.equal(conflict[meter],undefined);
      assert.equal(conflict[meter+"_unverified"],true);
      for(const merged of [mergeUsage(good,conflict),mergeUsage(conflict,good),mergeUsage(mergeUsage(good,conflict),good)]){
        assert.equal(merged[meter],undefined);
        assert.equal(merged[meter+"_unverified"],true);
        assert.equal(merged[meter==="input"?"output":"input"],3);
      }
      assertions+=12;
    }
    for(const invalid of ["4",-1,Number.MAX_SAFE_INTEGER+1,{},4.5]){
      const observed=usageOf({usage:{[fields[0]]:4,[fields[1]]:invalid}});
      assert.equal(observed[meter],undefined);
      assert.equal(observed[meter+"_unverified"],true);
    }
  }
  assert.equal(assertions,14400);
});
