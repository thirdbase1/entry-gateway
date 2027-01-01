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
