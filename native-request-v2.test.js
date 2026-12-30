import test from "node:test";
import assert from "node:assert/strict";
import { prepareNativeRequest, nativeRequestURL, nativeRequestHeaders } from "./v2/native-request.js";

const helpers = {
  applyReasoningConfig: body => body,
  normalizeMistralCacheRequest: body => body,
  needsSessionAffinity: () => true,
  derivePromptCacheKey: body => `session-${body.model}`,
};
const route = { id: "native-id", upstreamModel: "vendor/model", provider: "fixture", upstreamBaseURL: "http://127.0.0.1:1234/v1/" };

test("native requests preserve protocol shapes, aliases and original body across 1000 combinations", () => {
  const protocols = ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"];
  for (let i = 0; i < 1000; i++) {
    const protocol = protocols[i % 4];
    const body = Object.freeze({ model: `alias-${i}`, tools: Object.freeze(i % 3 === 0 ? [] : [{ type: "function" }]), tool_choice: "auto", ...(i % 5 === 0 ? { prompt_cache_key: "explicit" } : {}) });
    const before = JSON.stringify(body);
    const actual = prepareNativeRequest({ route, protocol, model: body.model, body }, helpers);
    assert.equal(actual.model, protocol === "gemini-generate" ? body.model : route.upstreamModel);
    if (protocol === "openai-chat" && body.tools.length === 0) {
      assert.equal("tools" in actual, false);
      assert.equal("tool_choice" in actual, false);
    } else {
      assert.equal(actual.tools, body.tools);
      assert.equal(actual.tool_choice, "auto");
    }
    assert.equal(actual.prompt_cache_key, body.prompt_cache_key ?? (protocol === "openai-chat" ? `session-${body.model}` : undefined));
    assert.equal(JSON.stringify(body), before);
  }
});

test("request compatibility helpers are run in order and affinity sees original input", () => {
  const calls = [];
  const body = Object.freeze({ model: "alias" });
  const actual = prepareNativeRequest({route, protocol:"openai-chat", model:"alias", body}, {
    applyReasoningConfig: (b,r,p) => { calls.push("reasoning"); assert.equal(r,route); assert.equal(p,"openai-chat"); assert.equal(b.model, route.upstreamModel); return {...b, reasoning:"normalized"}; },
    normalizeMistralCacheRequest: b => { calls.push("cache"); assert.equal(b.reasoning,"normalized"); return {...b, cache:"normalized"}; },
    needsSessionAffinity: (provider,model,base) => { calls.push("affinity"); assert.deepEqual([provider,model,base],[route.provider,"alias",route.upstreamBaseURL]); return true; },
    derivePromptCacheKey: b => { calls.push("derive"); assert.equal(b,body); return "stable"; }
  });
  assert.deepEqual(calls,["reasoning","cache","affinity","derive"]);
  assert.equal(actual.prompt_cache_key,"stable");
});

test("native URL and authentication match the existing protocol contracts", () => {
  const base="http://127.0.0.1:1234/v1";
  const models={...route, upstreamModel: undefined};
  assert.equal(nativeRequestURL(route,"openai-chat","alias"),base+"/chat/completions");
  assert.equal(nativeRequestURL(route,"openai-responses","alias"),base+"/responses");
  assert.equal(nativeRequestURL(route,"anthropic-messages","alias"),base+"/messages");
  assert.equal(nativeRequestURL(route,"gemini-generate","alias","streamGenerateContent"),base+"/models/vendor%2Fmodel:streamGenerateContent?alt=sse");
  assert.equal(nativeRequestURL(models,"gemini-generate","alias"),base+"/models/native-id:generateContent");
  assert.equal(nativeRequestURL({...route,upstreamPath:"/custom/{model}"},"openai-chat","alias"),base+"/custom/vendor%2Fmodel");
  assert.deepEqual(nativeRequestHeaders(route,"openai-chat","fixture"),{"Content-Type":"application/json",Authorization:"Bearer fixture"});
  assert.deepEqual(nativeRequestHeaders({...route,authStyle:"x-goog-api-key"},"gemini-generate","fixture"),{"Content-Type":"application/json","x-goog-api-key":"fixture"});
  assert.deepEqual(nativeRequestHeaders({...route,anthropicVersion:"fixture-version",headers:{"x-fixture":"1"}},"anthropic-messages","fixture"),{"Content-Type":"application/json","x-fixture":"1","x-api-key":"fixture","anthropic-version":"fixture-version"});
});
