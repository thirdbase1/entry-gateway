import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildRouteEvidenceRegistry, routeEvidenceForTariff, ROUTE_EVIDENCE_HEADERS } from "./route-evidence.js";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rate = { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25 };
const configured = (n, model = "test-model", extras = {}) => ({
  id: model, protocol: "openai-chat", provider: "fixture-provider", evidenceRouteId: id(n), evidenceRevision: 1,
  ...extras,
});

function evidenceFor(route, tariff = rate, multiplier = 1) {
  return routeEvidenceForTariff(buildRouteEvidenceRegistry([route]).get(route), tariff, multiplier);
}

test("stable route identity, explicit revision and normalized effective tariff; no private URL/key material", () => {
  const a = configured(1, "alias-source", { upstreamBaseURL: "https://private.invalid/path?secret=one", upstreamApiKeyEnv: "PRIVATE_KEY_SLOT" });
  const initial = evidenceFor(a, { ...rate, context_over_200k: { input: 3, cache_read: 0.2 } });
  assert.ok(initial);
  const same = evidenceFor({ ...a, aliases: ["new-alias"], upstreamBaseURL: "https://other.invalid/", upstreamApiKeyEnv: "OTHER_KEY_SLOT" }, { context_over_200k: { cache_read: 0.2, input: 3 }, cache_write: 1.25, cache_read: 0.1, output: 2, input: 1 });
  assert.deepEqual(initial, same, "private binding names, URLs, aliases and field order never enter evidence; operator bumps revision on binding change");
  assert.doesNotMatch(JSON.stringify(initial), /private|alias-source|PRIVATE_KEY_SLOT|00000000/);
  const changedRevision = evidenceFor({ ...a, evidenceRevision: 2 }, { ...rate, context_over_200k: { input: 3, cache_read: 0.2 } });
  assert.equal(initial.route_identity, changedRevision.route_identity);
  assert.notEqual(initial.revision, changedRevision.revision);
  assert.notEqual(evidenceFor(a).tariff_identity, evidenceFor(a, { ...rate, cache_read: 0.2 }).tariff_identity);
  assert.notEqual(evidenceFor(a).tariff_identity, evidenceFor(a, rate, 2).tariff_identity);
  assert.notEqual(evidenceFor(a).route_identity, evidenceFor(configured(2, a.id)).route_identity);
  assert.equal(evidenceFor({ ...a, evidenceRevision: 0 }), null);
  assert.equal(evidenceFor(a, { ...rate, cache_read: -1 }), null);
  assert.equal(evidenceFor(a, { ...rate, context_over_200k: { input: 3 }, CONTEXT_OVER_200K: { input: 4 } }), null);
  assert.equal(buildRouteEvidenceRegistry([a, { ...a, enabled: false }]).size, 0);
});

async function listen(server) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}
const gatewayKey = "route-evidence-test-gateway-key";
const metricsKey = "route-evidence-test-metrics-key";
function getEvidence(headers) {
  const values = ROUTE_EVIDENCE_HEADERS.map(h => headers.get(h));
  return values.every(Boolean) ? { route_identity: values[0], revision: values[1], tariff_identity: values[2] } : null;
}

test("real HTTP: authenticated catalog, exact committed fallback header, precommit cleanup and unchanged metrics", async t => {
  const logs = [];
  const capture = original => (...args) => {
    try { logs.push(JSON.parse(args[0])); } catch { /* ordinary non-JSON logs */ }
    original(...args);
  };
  t.mock.method(console, "log", capture(console.log));
  t.mock.method(console, "error", capture(console.error));
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const input = JSON.parse(body);
      const model = input.model;
      const hostileHeaders = Object.fromEntries(ROUTE_EVIDENCE_HEADERS.map(h => [h, "FORGED-BY-UPSTREAM"]));
      if (input.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", ...hostileHeaders });
        res.write('data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}\n\n');
        res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n');
        return res.end("data: [DONE]\n\n");
      }
      res.writeHead(200, { "content-type": "application/json", ...hostileHeaders });
      // 200 invalid JSON stages our real headers, then fails before commit.
      if (model === "broken-primary" || model === "stale-primary") return res.end("invalid json");
      res.end(JSON.stringify({ id: "mock", model, choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
    });
  });
  const upstreamBaseURL = await listen(upstream);
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });
  process.env.VERCEL = "1";
  process.env.GATEWAY_API_KEYS = gatewayKey;
  process.env.METRICS_BEARER_KEY = metricsKey;
  process.env.MODEL_DISCOVERY_JSON = "[]";
  process.env.EVIDENCE_TEST_PROVIDER_KEY = "fake-private-key";
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  const base = { upstreamBaseURL, upstreamApiKeyEnv: "EVIDENCE_TEST_PROVIDER_KEY", cost: rate };
  const routes = [
    configured(1, "one", { ...base, aliases: ["one-alias"] }),
    configured(2, "fallback", { ...base, aliases: ["primary-only"], provider: "primary", upstreamModel: "broken-primary", priority: 1 }),
    configured(3, "fallback", { ...base, aliases: ["backup-only"], provider: "backup", upstreamModel: "healthy-backup", priority: 2 }),
    configured(4, "stale", { ...base, provider: "stale-primary-provider", upstreamModel: "stale-primary", priority: 1 }),
    { id: "stale", protocol: "openai-chat", provider: "plain-backup", ...base, upstreamModel: "plain-backup", priority: 2 },
    configured(5, "duplicate-a", base),
    configured(5, "duplicate-b", base),
  ];
  process.env.MODEL_ROUTES_JSON = JSON.stringify(routes);
  const { default: app } = await import("./server.js");
  const gateway = http.createServer(app);
  const url = await listen(gateway);
  t.after(() => { gateway.closeAllConnections?.(); gateway.close(); });
  const headers = { Authorization: `Bearer ${gatewayKey}` };
  assert.equal((await fetch(url + "/v1/models")).status, 401);
  const catalog = await (await fetch(url + "/v1/models", { headers })).json();
  const byId = Object.fromEntries(catalog.data.map(m => [m.id, m]));
  const ev = name => byId[name].route_evidence_by_protocol?.["openai-chat"];
  assert.ok(ev("one"));
  assert.deepEqual(ev("one"), ev("one-alias"));
  assert.equal(ev("fallback"), undefined);
  assert.equal(ev("stale"), undefined);
  assert.equal(ev("duplicate-a"), undefined);
  assert.notEqual(ev("primary-only").route_identity, ev("backup-only").route_identity);
  assert.doesNotMatch(JSON.stringify(catalog), /EVIDENCE_TEST_PROVIDER_KEY|fake-private-key|127\.0\.0\.1|00000000-0000/);
  const chat = (model, stream = false) => fetch(url + "/v1/chat/completions", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-gateway-route-identity": ev("primary-only").route_identity }, body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "fixture" }] }) });
  const alias = await chat("one-alias");
  assert.equal(alias.status, 200);
  assert.deepEqual(getEvidence(alias.headers), ev("one"));
  await alias.json();
  const streamed = await chat("one", true);
  assert.equal(streamed.status, 200);
  assert.deepEqual(getEvidence(streamed.headers), ev("one"));
  assert.match(await streamed.text(), /data: \[DONE\]/);
  const fallback = await chat("fallback");
  assert.equal(fallback.status, 200);
  assert.deepEqual(getEvidence(fallback.headers), ev("backup-only"));
  assert.equal((await fallback.json()).model, "healthy-backup");
  const stale = await chat("stale");
  assert.equal(stale.status, 200);
  assert.ok(ROUTE_EVIDENCE_HEADERS.every(h => stale.headers.get(h) === null), "failed annotated attempt's staged headers never reach an unannotated fallback");
  await stale.json();
  const duplicate = await chat("duplicate-a");
  assert.equal(duplicate.status, 200);
  assert.ok(ROUTE_EVIDENCE_HEADERS.every(h => duplicate.headers.get(h) === null));
  await duplicate.json();
  const metrics = await (await fetch(url + "/metrics", { headers: { Authorization: `Bearer ${metricsKey}` } })).json();
  assert.equal(metrics.global.requests, 7, "all seven provider attempts, unchanged aggregate count");
  assert.equal(Object.hasOwn(metrics, "byRouteEvidence"), false, "no additional historical metric buckets or egress");
  assert.equal(metrics.byProvider["fixture-provider"].requests, 3);
  assert.equal(metrics.byProvider.primary.requests, 1);
  assert.equal(metrics.byProvider.backup.requests, 1);
  assert.equal(metrics.byModel.fallback.requests, 2);
  assert.ok(metrics.daily.every(row => row.scope !== "route_evidence"));
  const successes = logs.filter(l => l.type === "request" && l.routeEvidence);
  assert.ok(successes.some(l => l.model === "one-alias" && l.routeEvidence.route_identity === ev("one").route_identity));
  assert.ok(successes.some(l => l.model === "fallback" && l.routeEvidence.route_identity === ev("backup-only").route_identity));
  const failures = logs.filter(l => l.type === "upstream_attempt_failed" && l.routeEvidence);
  assert.ok(failures.some(l => l.model === "fallback" && l.routeEvidence.route_identity === ev("primary-only").route_identity));
});
