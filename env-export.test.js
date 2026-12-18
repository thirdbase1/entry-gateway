// Tests for the TEMPORARY migration helper GET /internal/env-export.
// Safety contract:
//   - ENV_EXPORT_TOKEN unset  => route is indistinguishable from the 404 catch-all
//   - wrong/missing token      => 404 (no hint the route exists)
//   - correct token            => 200, env values returned, token itself stripped
//   - response is Cache-Control: no-store
// Same discipline as the rest of the repo: node:test + node:http, no new deps.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const GW_KEY = "env-export-gateway-key-0123456789";
const EXPORT_TOKEN = "export-token-0123456789abcdef";

function listen(server) {
  return new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
}

function request(port, { path = "/", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers, agent: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

async function boot(extraEnv) {
  process.env.VERCEL = "1";
  process.env.GATEWAY_API_KEYS = GW_KEY;
  process.env.MODEL_ROUTES_JSON = "[]";
  process.env.MODEL_DISCOVERY_JSON = "[]";
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  if (extraEnv.ENV_EXPORT_TOKEN === undefined) delete process.env.ENV_EXPORT_TOKEN;
  else process.env.ENV_EXPORT_TOKEN = extraEnv.ENV_EXPORT_TOKEN;
  if (extraEnv.SECRET_SAMPLE !== undefined) process.env.SECRET_SAMPLE = extraEnv.SECRET_SAMPLE;
  const { default: app } = await import(`./server.js?env-export-${Date.now()}-${Math.random()}`);
  const server = http.createServer(app);
  const port = await listen(server);
  return { server, port };
}

test("env-export is indistinguishable from 404 when ENV_EXPORT_TOKEN is unset", async (t) => {
  const { server, port } = await boot({ ENV_EXPORT_TOKEN: undefined });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const withHeader = await request(port, { path: "/internal/env-export", headers: { "x-env-export-token": EXPORT_TOKEN } });
  const unknown = await request(port, { path: "/definitely-not-a-route" });
  assert.equal(withHeader.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(JSON.parse(withHeader.body), JSON.parse(unknown.body));
});

test("env-export rejects wrong or missing token with 404", async (t) => {
  const { server, port } = await boot({ ENV_EXPORT_TOKEN: EXPORT_TOKEN, SECRET_SAMPLE: "sample-secret-value-123" });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  for (const headers of [{}, { "x-env-export-token": "wrong-token" }, { Authorization: "Bearer wrong-token" }]) {
    const r = await request(port, { path: "/internal/env-export", headers });
    assert.equal(r.status, 404, `expected 404 for ${JSON.stringify(Object.keys(headers))}`);
    assert.ok(!r.body.includes("sample-secret-value-123"), "secret must never leak on a denied request");
    assert.ok(!r.body.includes("env-export"), "404 body must not hint at the route");
  }
});

test("env-export returns env values with the correct token, strips the token, no-store", async (t) => {
  const { server, port } = await boot({ ENV_EXPORT_TOKEN: EXPORT_TOKEN, SECRET_SAMPLE: "sample-secret-value-123" });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const r = await request(port, { path: "/internal/env-export", headers: { "x-env-export-token": EXPORT_TOKEN } });
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  const body = JSON.parse(r.body);
  assert.equal(body.env.SECRET_SAMPLE, "sample-secret-value-123");
  assert.equal(body.env.GATEWAY_API_KEYS, GW_KEY);
  assert.equal("ENV_EXPORT_TOKEN" in body.env, false, "the export token itself must not be echoed back");
  assert.equal(typeof body.count, "number");
  // Bearer style also accepted
  const r2 = await request(port, { path: "/internal/env-export", headers: { Authorization: `Bearer ${EXPORT_TOKEN}` } });
  assert.equal(r2.status, 200);
});
