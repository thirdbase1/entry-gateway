import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const key = "synthetic-cost-coverage-gateway",
  metricsKey = "synthetic-cost-coverage-metrics";
const usageCases = [
  { id: "conflicting-input-alias", protocol: "openai-chat", usage: {prompt_tokens: 10, input_tokens: 1000, completion_tokens: 5}, expected: 0.00001, basis: "partial_lower_bound" },
  { id: "conflicting-output-alias", protocol: "openai-chat", usage: {prompt_tokens: 10, completion_tokens: 5, output_tokens: 500}, expected: 0.00001, basis: "partial_lower_bound" },
  { id: "conflicting-both-aliases", protocol: "openai-chat", usage: {prompt_tokens: 10, input_tokens: 1000, completion_tokens: 5, output_tokens: 500}, expected: null, basis: "unverified" },
  { id: "malformed-output-alias", protocol: "openai-responses", usage: {input_tokens: 10, output_tokens: 5, completion_tokens: "5"}, expected: 0.00001, basis: "partial_lower_bound" },
  { id: "ambiguous-stream-output", protocol: "openai-chat", stream: true, earlyUsage: {prompt_tokens: 10, completion_tokens: 5, output_tokens: 50}, usage: {prompt_tokens: 10, completion_tokens: 5}, expected: 0.00001, basis: "partial_lower_bound" },
  { id: "ambiguous-stream-input", protocol: "openai-chat", stream: true, earlyUsage: {prompt_tokens: 10, input_tokens: 100, completion_tokens: 5}, usage: {prompt_tokens: 10, completion_tokens: 5}, expected: 0.00001, basis: "partial_lower_bound" },
  { id: "matching-meter-aliases", protocol: "gemini-generate", usage: {promptTokenCount: 10, input_tokens: 10, candidatesTokenCount: 5, completion_tokens: 5}, expected: 0.00002, basis: "complete_estimate" },

  { id: "both-missing", protocol: "openai-chat", usage: {}, expected: null, basis: "unverified" },
  {
    id: "known-zero",
    protocol: "openai-chat",
    usage: { prompt_tokens: 0, completion_tokens: 0 },
    expected: 0,
    basis: "complete_estimate",
  },
  {
    id: "known-partial",
    protocol: "openai-chat",
    usage: { completion_tokens: 5 },
    expected: 0.00001,
    basis: "partial_lower_bound",
  },
  {
    id: "unpriced",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5 },
    cost: null,
    expected: null,
    basis: "unverified",
  },
  {
    id: "negative-price",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5 },
    cost: { input: -1, output: -2 },
    expected: null,
    basis: "unverified",
  },
  {
    id: "responses-missing",
    protocol: "openai-responses",
    usage: {},
    expected: null,
    basis: "unverified",
  },
  {
    id: "anthropic-missing",
    protocol: "anthropic-messages",
    usage: {},
    expected: null,
    basis: "unverified",
  },
  {
    id: "gemini-missing",
    protocol: "gemini-generate",
    usage: {},
    expected: null,
    basis: "unverified",
  },
  {
    id: "anthropic-stream",
    protocol: "anthropic-messages",
    stream: true,
    expected: 0.00002,
    basis: "complete_estimate",
  },
  {
    id: "chat-stream-missing",
    protocol: "openai-chat",
    stream: true,
    expected: null,
    basis: "unverified",
  },
  {
    id: "responses-stream-missing",
    protocol: "openai-responses",
    stream: true,
    expected: null,
    basis: "unverified",
  },
  {
    id: "gemini-stream-missing",
    protocol: "gemini-generate",
    stream: true,
    expected: null,
    basis: "unverified",
  },
  {
    id: "responses-background",
    protocol: "openai-responses",
    usage: { input_tokens: 10, output_tokens: 5 },
    background: true,
    expected: 0.00002,
    basis: "partial_lower_bound",
  },
  {
    id: "missing-output-price",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5 },
    cost: { input: 1 },
    expected: 0.00001,
    basis: "partial_lower_bound",
  },
  {
    id: "missing-input-price",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5 },
    cost: { output: 2 },
    expected: 0.00001,
    basis: "partial_lower_bound",
  },
  {
    id: "malformed-cache",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: -1 },
    expected: 0.00001,
    basis: "partial_lower_bound",
  },
  {
    id: "impossible-cache",
    protocol: "openai-chat",
    usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 11 },
    expected: 0.00001,
    basis: "partial_lower_bound",
  },
];
const sse = (x) => `data: ${typeof x === "string" ? x : JSON.stringify(x)}\n\n`;
function upstreamResponse(c) {
  if (c.stream && c.protocol === "anthropic-messages")
    return [
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]
      .map(sse)
      .join("");
  if (c.stream && c.protocol === "openai-responses")
    return [
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { status: "completed", usage: {} } },
    ]
      .map(sse)
      .join("");
  if (c.stream && c.protocol === "gemini-generate")
    return [
      {
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: {},
      },
    ]
      .map(sse)
      .join("");
  if (c.stream)
    return [
      { choices: [{ delta: { content: "ok" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      ...(c.earlyUsage ? [{choices: [], usage: c.earlyUsage}] : []),
      { choices: [], usage: c.usage ?? {} },
      "[DONE]",
    ]
      .map(sse)
      .join("");
  if (c.protocol === "anthropic-messages")
    return { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: c.usage };
  if (c.protocol === "openai-responses")
    return {
      id: "resp_fixture",
      object: "response",
      status: c.background ? "in_progress" : "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: c.usage,
    };
  if (c.protocol === "gemini-generate")
    return {
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: c.usage,
    };
  return { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: c.usage };
}
test("real Gateway proxy distinguishes missing usage, known zero, partial cost and unpriced routes", async (t) => {
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const b = JSON.parse(Buffer.concat(chunks));
    const c = usageCases.find((x) => x.id === b.model || req.url.includes(`/models/${x.id}:`));
    assert.ok(c);
    res.writeHead(200, { "content-type": c.stream ? "text/event-stream" : "application/json" });
    const payload = upstreamResponse(c);
    res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
  const p = await listen(upstream);
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  Object.assign(process.env, {
    VERCEL: "1",
    GATEWAY_API_KEYS: key,
    METRICS_BEARER_KEY: metricsKey,
    MODEL_DISCOVERY_JSON: "[]",
    REQUEST_LOG: "true",
    COST_FIXTURE_KEY: "local-only",
    MODEL_ROUTES_JSON: JSON.stringify(
      usageCases.map((c) => ({
        id: c.id,
        protocol: c.protocol,
        provider: "local",
        upstreamBaseURL: `http://127.0.0.1:${p}`,
        upstreamApiKeyEnv: "COST_FIXTURE_KEY",
        ...(c.cost === null ? {} : { cost: c.cost || { input: 1, output: 2 } }),
      })),
    ),
  });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  delete process.env.GATEWAY_METRICS_DATABASE_URL_UNPOOLED;
  delete process.env.MAX_DAILY_SPEND_USD;
  const { default: app } = await import("./server.js?language-cost-coverage");
  const gateway = http.createServer(app);
  const port = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections();
    gateway.close();
  });
  const logged = [];
  const original = console.log;
  console.log = (message) => logged.push(message);
  try {
    for (const c of usageCases) {
      const path =
        c.protocol === "anthropic-messages"
          ? "/v1/messages"
          : c.protocol === "openai-responses"
            ? "/v1/responses"
            : c.protocol === "gemini-generate"
              ? `/v1beta/models/${c.id}:${c.stream ? "streamGenerateContent" : "generateContent"}`
              : "/v1/chat/completions";
      const body =
        c.protocol === "gemini-generate"
          ? { contents: [{ role: "user", parts: [{ text: "fixture" }] }] }
          : c.protocol === "openai-responses"
            ? {
                model: c.id,
                input: "fixture",
                stream: !!c.stream,
                ...(c.background ? { background: true } : {}),
              }
            : {
                model: c.id,
                messages: [{ role: "user", content: "fixture" }],
                max_tokens: 20,
                stream: !!c.stream,
              };
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, c.id);
      const text = await res.text();
      const expected = upstreamResponse(c);
      assert.equal(text, typeof expected === "string" ? expected : JSON.stringify(expected), c.id);
    }
  } finally {
    console.log = original;
  }
  const entries = logged
    .map((x) => {
      try {
        return JSON.parse(x);
      } catch {
        return null;
      }
    })
    .filter((x) => x?.type === "request");
  assert.equal(entries.length, usageCases.length);
  for (const c of usageCases) {
    const e = entries.find((x) => x.model === c.id);
    assert.ok(e, c.id);
    assert.equal(e.estimatedCost, c.expected, c.id);
    assert.equal(e.costBasis, c.basis, c.id);
    if (c.id === "both-missing") {
      assert.equal(e.usage.input, undefined);
      assert.equal(e.usage.output, undefined);
      assert.equal(e.cache, null);
    }
  }
  const catalog = await (
    await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
    })
  ).json();
  const noInput = catalog.data.find((x) => x.id === "missing-input-price");
  assert.equal(noInput.cost.input, undefined);
  assert.equal(noInput.cost.cache_read, undefined);
  assert.equal(noInput.cost.cache_write, undefined);
  const response = await fetch(`http://127.0.0.1:${port}/metrics`, {
    headers: { Authorization: `Bearer ${metricsKey}` },
  });
  assert.equal(response.status, 200);
  const snap = await response.json();
  for (const c of usageCases) {
    const m = snap.byModel[c.id];
    assert.ok(m, c.id);
    assert.deepEqual(
      m.costCoverage,
      {
        completeEstimate: c.basis === "complete_estimate" ? 1 : 0,
        partialLowerBound: c.basis === "partial_lower_bound" ? 1 : 0,
        unknown: c.basis === "unverified" ? 1 : 0,
      },
      c.id,
    );
    assert.equal(m.estimatedSpend, c.expected ?? 0, c.id);
    const day = snap.daily.find((row) => row.scope === "model" && row.name === c.id);
    assert.deepEqual(day?.costCoverage, m.costCoverage, c.id);
  }
});

test("coverage arithmetic keeps old or drifted counters unknown", async () => {
  const { costCoverage } = await import("./metrics-store.js");
  assert.deepEqual(costCoverage(5, 0, 0), {
    completeEstimate: 0,
    partialLowerBound: 0,
    unknown: 5,
  });
  assert.deepEqual(costCoverage(37, 10, 10), {
    completeEstimate: 10,
    partialLowerBound: 10,
    unknown: 17,
  });
  assert.deepEqual(costCoverage(1, 2, 1), {
    completeEstimate: 0,
    partialLowerBound: 0,
    unknown: 1,
  });
  assert.deepEqual(costCoverage("5", undefined, undefined), {
    completeEstimate: 0,
    partialLowerBound: 0,
    unknown: 5,
  });
  assert.deepEqual(costCoverage("5", "2", "1"), {
    completeEstimate: 2,
    partialLowerBound: 1,
    unknown: 2,
  });
  for (const corrupt of ["bad", "", " ", null, true, NaN, Infinity, -1, 0.5, "0x1"]) {
    assert.deepEqual(costCoverage(5, corrupt, 2), {
      completeEstimate: 0,
      partialLowerBound: 0,
      unknown: 5,
    });
    assert.deepEqual(costCoverage(5, 2, corrupt), {
      completeEstimate: 0,
      partialLowerBound: 0,
      unknown: 5,
    });
  }
  const { buildDailyReadStatement } = await import("./metrics-store.js");
  for (const scope of [null, "model"]) {
    const legacy = buildDailyReadStatement(scope, false);
    const current = buildDailyReadStatement(scope, true);
    assert.doesNotMatch(
      legacy.text,
      /status_breakdown|cost_priced_requests|cost_partial_requests|SELECT \*/i,
    );
    assert.doesNotMatch(current.text, /status_breakdown|SELECT \*/i);
    assert.match(current.text, /cost_priced_requests, cost_partial_requests/);
    assert.deepEqual(legacy.params, scope ? [scope] : []);
    assert.deepEqual(current.params, legacy.params);
  }
});
