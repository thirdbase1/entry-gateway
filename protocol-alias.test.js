// Regression tests for native-protocol model aliases (2026-12-24).
//
// A caller asking for claude-haiku-5-5 on /v1/messages used to get a 404 when
// the underlying route was registered under a different public id. The fix is
// config-only: a route's `aliases` field supplies extra public ids for that
// exact native route. No payloads are translated, and the upstream still gets
// the route's own `upstreamModel`.
//
// Covers Anthropic Messages, Gemini generateContent (including the :free
// suffix), OpenAI Responses, protocol isolation, catalog exposure and the
// preserved upstream body/path.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const GW_KEY = "protocol-alias-gateway-key-0123456789";
const METRICS_KEY = "protocol-alias-metrics-key-0123456789";
const UP_KEY = "protocol-alias-upstream-key-0123456789";

const listen = (server) => new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
const close = (server) => { server?.closeAllConnections?.(); server?.close?.(); };

function request(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (body != null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const parse = (response) => JSON.parse(response.body);

test("configured aliases route every native protocol without translating payloads", async () => {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ path: req.url, method: req.method, apiKey: req.headers["x-api-key"], body: JSON.parse(body) });
      if (req.url.includes(":streamGenerateContent?alt=sse")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"candidates":[{"index":0,"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      const native = req.url === "/messages" ? { content: [{ type: "text", text: "ok" }] } :
        req.url === "/responses" ? { output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } :
        req.url.includes(":generateContent") ? { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } :
        { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
      res.end(JSON.stringify({ ok: true, ...native, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const upstreamPort = await listen(upstream);

  process.env.VERCEL = "1";
  process.env.GATEWAY_API_KEYS = GW_KEY;
  process.env.METRICS_BEARER_KEY = METRICS_KEY;
  process.env.REQUEST_LOG = "false";
  process.env.MODEL_DISCOVERY_JSON = "[]";
  process.env.RATE_LIMIT_RPS = "1000";
  process.env.RATE_LIMIT_BURST = "5000";
  process.env.ALIAS_UP_KEY = UP_KEY;
  process.env.MODEL_ROUTES_JSON = JSON.stringify([
    {
      id: "claude-haiku-5-5-route",
      aliases: ["claude-haiku-5-5", "haiku-shortcut"],
      protocol: "anthropic-messages",
      provider: "alias-test-anthropic",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      upstreamModel: "upstream-haiku",
      priority: 1,
      cost: { input: 1, output: 2 },
      reasoning: { supported: true, efforts: ["high"], default_effort: "high", mapping: { type: "anthropic_budget", budgets: { high: 1024 } } },
    },
    {
      id: "gemini-native",
      aliases: { "gemini-4-neon": {} },
      protocol: "gemini-generate",
      provider: "alias-test-google",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      upstreamModel: "gemini-4-neon",
      priority: 2,
    },
    {
      id: "free-model",
      aliases: ["gemma-free-alias"],
      protocol: "gemini-generate",
      provider: "alias-test-free",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      upstreamModel: "gemma-3-free",
      priority: 3,
    },
    {
      id: "responses-native",
      aliases: ["gpt-alias"],
      protocol: "openai-responses",
      provider: "alias-test-responses",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      upstreamModel: "upstream-gpt",
      priority: 4,
    },
    {
      // No upstreamModel: the canonical route id is the upstream model.
      id: "chat-native",
      aliases: ["chat-alias", "chat-alt"],
      protocol: "openai-chat",
      provider: "alias-test-chat",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      priority: 5,
    },
    {
      // No upstreamModel: Gemini aliases must use the canonical route id
      // in the upstream URL, never the alias.
      id: "gemini-canonical",
      aliases: ["gemini-alias"],
      protocol: "gemini-generate",
      provider: "alias-test-google-canonical",
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKeyEnv: "ALIAS_UP_KEY",
      priority: 6,
    },
  ]);

  const { default: app } = await import(`./server.js?alias=${Date.now()}`);
  const gateway = http.createServer(app);
  const gatewayPort = await listen(gateway);
  const auth = { Authorization: `Bearer ${GW_KEY}`, "Content-Type": "application/json" };

  try {
    const anthropic = await request(gatewayPort, {
      method: "POST", path: "/v1/messages", headers: auth,
      body: { model: "claude-haiku-5-5", max_tokens: 16, messages: [{ role: "user", content: "ping" }] },
    });
    assert.equal(anthropic.status, 200, anthropic.body);
    assert.equal(parse(anthropic).ok, true);
    assert.deepEqual(hits[0], {
      path: "/messages", method: "POST", apiKey: UP_KEY,
      body: { model: "upstream-haiku", max_tokens: 16, messages: [{ role: "user", content: "ping" }] },
    }, "Anthropic body and upstream model must be preserved verbatim apart from the configured model substitution");

    const google = await request(gatewayPort, {
      method: "POST", path: "/v1beta/models/gemini-4-neon:generateContent", headers: auth,
      body: { contents: [{ role: "user", parts: [{ text: "ping" }] }] },
    });
    assert.equal(google.status, 200, google.body);
    assert.equal(hits[1].path, "/models/gemini-4-neon:generateContent");
    assert.deepEqual(hits[1].body, { contents: [{ role: "user", parts: [{ text: "ping" }] }] }, "Gemini body has no model field and must stay native");

    const freeAlias = await request(gatewayPort, {
      method: "POST", path: "/v1beta/models/gemma-free-alias:streamGenerateContent", headers: auth,
      body: { contents: [] },
    });
    assert.equal(freeAlias.status, 200, freeAlias.body);
    assert.equal(hits[2].path, "/models/gemma-3-free:streamGenerateContent?alt=sse", "aliases must never leak into the upstream URL");

    const responses = await request(gatewayPort, {
      method: "POST", path: "/v1/responses", headers: auth,
      body: { model: "gpt-alias", input: "ping" },
    });
    assert.equal(responses.status, 200, responses.body);
    assert.equal(hits[3].path, "/responses");
    assert.equal(hits[3].body.model, "upstream-gpt");

    // A route without upstreamModel must still receive its canonical id,
    // not the alias (including normalized whitespace/:free variants).
    const chat = await request(gatewayPort, {
      method: "POST", path: "/v1/chat/completions", headers: auth,
      body: { model: "chat-alias", messages: [] },
    });
    assert.equal(chat.status, 200, chat.body);
    assert.equal(hits[4].path, "/chat/completions");
    assert.equal(hits[4].body.model, "chat-native", "no-upstreamModel routes must not leak aliases");

    const geminiCanonical = await request(gatewayPort, {
      method: "POST", path: "/v1beta/models/gemini-alias:generateContent", headers: auth,
      body: { contents: [] },
    });
    assert.equal(geminiCanonical.status, 200, geminiCanonical.body);
    assert.equal(hits[5].path, "/models/gemini-canonical:generateContent", "Gemini aliases must not leak into the upstream URL");

    const wrongProtocol = await request(gatewayPort, {
      method: "POST", path: "/v1/chat/completions", headers: auth,
      body: { model: "claude-haiku-5-5", messages: [] },
    });
    assert.equal(wrongProtocol.status, 404, "aliases must not cross native protocol boundaries");
    assert.match(parse(wrongProtocol).error.message, /No openai-chat route is configured for claude-haiku-5-5/);

    const catalog = parse(await request(gatewayPort, {
      path: "/v1/models", headers: { Authorization: `Bearer ${GW_KEY}` },
    }));
    const byId = new Map(catalog.data.map((m) => [m.id, m]));
    assert.deepEqual(byId.get("claude-haiku-5-5").protocols, ["anthropic-messages"]);
    assert.equal(byId.get("claude-haiku-5-5").cost.input, 1, "aliases inherit route pricing");
    assert.equal(byId.get("claude-haiku-5-5").reasoning_by_protocol["anthropic-messages"].upstream_parameter, "thinking.budget_tokens");
    assert.deepEqual(byId.get("gemini-4-neon").protocols, ["gemini-generate"]);
    assert.ok(byId.has("gemma-free-alias") && !byId.has("gemma-3-free"));
    assert.deepEqual(byId.get("chat-alias").protocols, ["openai-chat"], "normalized aliases are deduped, not duplicated catalog entries");
    assert.equal(catalog.data.filter((m) => m.id === "chat-alias").length, 1);

    const debug = parse(await request(gatewayPort, {
      path: "/v1/debug/routes", headers: { Authorization: `Bearer ${METRICS_KEY}` },
    }));
    const anthropicRoute = debug.routes.find((r) => r.id === "claude-haiku-5-5-route");
    assert.deepEqual(anthropicRoute.aliases, ["claude-haiku-5-5", "haiku-shortcut"]);
  } finally {
    close(gateway);
    close(upstream);
  }
});
