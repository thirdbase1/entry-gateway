import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const GATEWAY_KEY = "test-mistral-gateway-key-0123456789";
const UPSTREAM_KEY = "test-mistral-upstream-key-0123456789";
const listen = (server) => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => { server?.closeAllConnections?.(); server?.close?.(); };

// A strict fake Mistral endpoint mirrors the documented request field names
// and the observed HTTP 400 without contacting any actual model provider.
test("Mistral cache options normalize on actual gateway forwarding, preserving fallback isolation", async () => {
  const hits = [];
  let failMistral = false;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => raw += chunk);
    req.on("end", () => {
      const body = JSON.parse(raw);
      hits.push({ path: req.url, body });
      const mistral = req.url.startsWith("/mistral/");
      const conifer = req.url.startsWith("/conifer/") && body.model.startsWith("mistral");
      if ((mistral && ("promptCacheKey" in body || "user" in body)) || (conifer && "promptCacheKey" in body)) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "extra inputs are not permitted" }));
      }
      if (mistral && failMistral) {
        res.writeHead(502, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "synthetic upstream failure" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
    });
  });
  const upstreamPort = await listen(upstream);
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: GATEWAY_KEY, METRICS_BEARER_KEY: "test-metrics-key-01234567890123",
    MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false", CACHE_TEST_KEY: UPSTREAM_KEY,
    MODEL_ROUTES_JSON: JSON.stringify([
      { id: "native-mistral", aliases: ["mistral-alias"], protocol: "openai-chat", provider: "mistral", upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/mistral`, upstreamApiKeyEnv: "CACHE_TEST_KEY", priority: 1, upstreamModel: "mistral-native" },
      { id: "native-mistral", aliases: ["mistral-alias"], protocol: "openai-chat", provider: "other", upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/other`, upstreamApiKeyEnv: "CACHE_TEST_KEY", priority: 2, upstreamModel: "other-model" },
      { id: "mistral-5-0-flash", protocol: "openai-chat", provider: "conifer", upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/conifer`, upstreamApiKeyEnv: "CACHE_TEST_KEY", priority: 1 },
      { id: "gpt-6-luna", protocol: "openai-chat", provider: "conifer", upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/conifer`, upstreamApiKeyEnv: "CACHE_TEST_KEY", priority: 1 },
    ]),
  });
  const { default: app, normalizeMistralCacheRequest } = await import("./server.js");
  const gateway = http.createServer(app);
  try {
    const port = await listen(gateway);
    const prompt = { model: "mistral-alias", messages: [{ role: "user", content: "synthetic prompt" }], promptCacheKey: "test-conversation", user: "test-conversation", temperature: 0.2 };
    const request = body => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${GATEWAY_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await request(prompt)).status, 200);
    assert.deepEqual(hits[0].body, { model: "mistral-native", messages: prompt.messages, prompt_cache_key: "test-conversation", temperature: 0.2 });
    assert.equal((await request({ ...prompt, prompt_cache_key: "explicit" })).status, 200);
    assert.equal(hits[1].body.prompt_cache_key, "explicit");
    failMistral = true;
    assert.equal((await request(prompt)).status, 200);
    assert.equal(hits[2].body.prompt_cache_key, "test-conversation");
    assert.equal(hits[3].body.promptCacheKey, "test-conversation");
    assert.equal(hits[3].body.user, "test-conversation");
    assert.equal(hits[3].body.model, "other-model");
    assert.strictEqual(normalizeMistralCacheRequest(prompt, { provider: "mistral", upstreamBaseURL: "https://api.mistral.ai/v1" }, "anthropic-messages"), prompt);
    assert.strictEqual(normalizeMistralCacheRequest(prompt, { provider: "other", upstreamBaseURL: "https://api.mistral.ai.evil.invalid/v1" }, "openai-chat"), prompt);
    assert.equal(normalizeMistralCacheRequest(prompt, { provider: "other", upstreamBaseURL: "https://api.mistral.ai/v1" }, "openai-chat").prompt_cache_key, "test-conversation");
    assert.equal((await request({ ...prompt, model: "mistral-5-0-flash" })).status, 200);
    assert.equal(hits[4].body.promptCacheKey, undefined);
    assert.equal(hits[4].body.prompt_cache_key, undefined);
    assert.equal(hits[4].body.user, "test-conversation");
    assert.equal((await request({ ...prompt, model: "mistral-5-0-flash", prompt_cache_key: "explicit" })).status, 200);
    assert.equal(hits[5].body.prompt_cache_key, "explicit");
    assert.equal((await request({ ...prompt, model: "gpt-6-luna" })).status, 200);
    assert.equal(hits[6].body.promptCacheKey, "test-conversation");
    assert.equal(prompt.promptCacheKey, "test-conversation");
  } finally { close(gateway); close(upstream); }
});
