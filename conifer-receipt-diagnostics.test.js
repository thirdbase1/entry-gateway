import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const KEY = "synthetic-gateway-receipt-diagnostics-key";
const REQUEST_ID = "req_01M8QKG70MK3272G0TP16BF898";
const OTHER_ID = "req_01M8QKG70MK3272G0TP16BF899";
const BODY = { choices: [{ message: { content: "synthetic answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } };
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = server => { server.closeAllConnections?.(); server.close(); };

test("real gateway retains exact documented Conifer receipt IDs on failed attempts without public exposure", async t => {
  const upstream = http.createServer((req, res) => {
    const path = req.url.split("/")[1];
    if (path === "network") return res.destroy();
    const status = path === "success" || path === "fallback" ? 200 : path === "limited" ? 429 : 503;
    const ids = {
      success: REQUEST_ID, fallback: OTHER_ID, unavailable: REQUEST_ID, limited: REQUEST_ID,
      malformed: "Bearer synthetic-secret-marker", duplicate: [REQUEST_ID, OTHER_ID],
      other: REQUEST_ID, oversized: "req_" + "A".repeat(300),
    };
    const headers = {
      "content-type": "application/json",
      "x-request-id": path === "success" || path === "fallback" ? ids[path] : "not-the-conifer-receipt",
      "x-gateway-request-id": "gw_forged",
      "authorization": "Bearer synthetic-header-secret-marker",
      "x-api-key": "synthetic-api-secret-marker",
    };
    if (ids[path]) headers["x-conifer-request-id"] = ids[path];
    if (path === "alias") headers["x-request-id"] = REQUEST_ID;
    res.writeHead(status, headers);
    res.end(JSON.stringify(status === 200 ? BODY : { error: { message: "synthetic unavailable" } }));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));
  const route = (id, path, provider = "conifer", priority = 1) => ({
    id, upstreamModel: "synthetic-model", protocol: "openai-chat", provider,
    upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/${path}`, upstreamApiKeyEnv: "MOCK_RECEIPT_KEY", priority,
  });
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: KEY, MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "true",
    MOCK_RECEIPT_KEY: "fake-local-only", MODEL_ROUTES_JSON: JSON.stringify([
      ...["success", "unavailable", "malformed", "duplicate", "other", "oversized", "missing", "alias", "network"].map(path =>
        route(path, path, path === "other" ? "different-provider" : "conifer")),
      route("limited", "limited"), route("limited", "fallback", "conifer", 2),
    ]),
  });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  delete process.env.MAX_DAILY_SPEND_USD;
  const { default: app } = await import("./server.js?conifer-receipts");
  const gateway = http.createServer(app);
  const port = await listen(gateway);
  t.after(() => close(gateway));
  const logs = [];
  const savedLog = console.log, savedError = console.error;
  const capture = line => {
    try { logs.push(JSON.parse(line)); } catch { /* unrelated startup output */ }
  };
  console.log = capture;
  console.error = capture;
  try {
    const post = async model => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "test" }] }),
      });
      const data = await res.json();
      const requestId = res.headers.get("x-gateway-request-id");
      assert.match(requestId, /^gw_/);
      assert.notEqual(requestId, "gw_forged");
      assert.equal(res.headers.get("x-conifer-request-id"), null);
      const records = logs.filter(x => x.requestId === requestId);
      return { res, data, requestId, records };
    };
    const failed = await post("unavailable");
    assert.equal(failed.res.status, 502);
    assert.equal(failed.data.error.type, "UpstreamError");
    assert.equal(failed.data.error.requestId, failed.requestId);
    assert.deepEqual(Object.keys(failed.data.error).sort(), ["failures", "message", "requestId", "type"]);
    assert.equal(failed.data.error.message, "All compatible upstream routes failed.");
    assert.ok(!JSON.stringify(failed.data).includes(REQUEST_ID));
    assert.equal(failed.res.headers.get("x-upstream-request-id"), null);
    const attempt = failed.records.find(x => x.type === "upstream_attempt_failed");
    assert.equal(attempt.upstreamRequestId, REQUEST_ID);
    assert.equal(attempt.upstreamStatus, 503);
    assert.equal(attempt.provider, "conifer");
    assert.equal(attempt.model, "unavailable");
    assert.equal(attempt.protocol, "openai-chat");
    assert.equal(attempt.routeIndex, 0);
    assert.equal(failed.records.filter(x => x.upstreamRequestId === REQUEST_ID).length, 1);
    const recovered = await post("limited");
    assert.equal(recovered.res.status, 200);
    assert.deepEqual(recovered.data, BODY);
    assert.equal(recovered.res.headers.get("x-upstream-request-id"), OTHER_ID);
    const fallbackFailure = recovered.records.find(x => x.type === "upstream_attempt_failed");
    assert.equal(fallbackFailure.upstreamRequestId, REQUEST_ID);
    assert.equal(fallbackFailure.upstreamStatus, 429);
    assert.equal(fallbackFailure.routeIndex, 0);
    const fallbackSuccess = recovered.records.find(x => x.type === "request");
    assert.equal(fallbackSuccess.upstreamRequestId, OTHER_ID);
    assert.equal(fallbackSuccess.routeIndex, 1);
    const success = await post("success");
    assert.equal(success.res.status, 200);
    assert.deepEqual(success.data, BODY);
    assert.equal(success.res.headers.get("x-upstream-request-id"), REQUEST_ID);
    const successLog = success.records.find(x => x.type === "request");
    assert.equal(successLog.status, 200);
    assert.equal(successLog.upstreamRequestId, REQUEST_ID);
    assert.equal(successLog.routeIndex, 0);
    for (const name of ["malformed", "duplicate", "other", "oversized", "missing", "alias"]) {
      const rejected = await post(name);
      assert.equal(rejected.res.status, 502);
      const rejectedAttempt = rejected.records.find(x => x.type === "upstream_attempt_failed");
      assert.equal(rejectedAttempt.upstreamStatus, 503);
      // A vendor we haven't verified may not promote a header into trusted
      // receipt metadata. Missing canonical ID remains unknown, never guessed.
      assert.equal(rejectedAttempt.upstreamRequestId, undefined, name);
    }
    const noResponse = await post("network");
    assert.equal(noResponse.res.status, 502);
    const networkAttempt = noResponse.records.find(x => x.type === "upstream_attempt_failed");
    assert.ok(networkAttempt);
    assert.equal(networkAttempt.upstreamStatus, undefined);
    assert.equal(networkAttempt.upstreamRequestId, undefined);
    process.env.REQUEST_LOG = "false";
    const unloggedSuccess = await post("success");
    assert.equal(unloggedSuccess.res.status, 200);
    assert.deepEqual(unloggedSuccess.data, BODY);
    assert.equal(unloggedSuccess.records.find(x => x.type === "request"), undefined);
    assert.ok(!JSON.stringify(logs).includes("synthetic-secret-marker"));
    assert.ok(!JSON.stringify(logs).includes("synthetic-header-secret-marker"));
    assert.ok(!JSON.stringify(logs).includes("synthetic-api-secret-marker"));
  } finally {
    process.env.REQUEST_LOG = "true";
    console.log = savedLog;
    console.error = savedError;
  }
});
