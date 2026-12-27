import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { neonConfig } from "@neondatabase/serverless";
import {
  IMAGE_PROTOCOL, parseImageRoutes, imageRouteProblem, imageCatalogEntry,
  parseImageRequest, imageUpstreamRequest, usdToMicros, normalizeImageResponse,
  readLimitedImageResponse, validPngBase64, coniferEvidence,
} from "./image-routes.js";
import { operationHash } from "./image-operation-store.js";

const GW_KEY = "fake-image-test-gateway-key";
const CONFIG = {
  id: "fixture-image", name: "Fixture Images", protocol: IMAGE_PROTOCOL, enabled: true,
  provider: "fixture", upstreamBaseURL: "https://image-provider.invalid/v1",
  upstreamModel: "provider-image-model", upstreamApiKeyEnv: "IMAGE_FIXTURE_KEY",
  cost: { image: 0.01992 }, estimated_provider_cost_usd: 0.02, image_sizes: ["1x1", "2x1"], image_default_size: "1x1",
  image_quality: "low", image_output_format: "png", timeoutMs: 500,
};
const CONIFER = { ...CONFIG, id: "conifer-fixture", provider: "conifer",
  upstreamBaseURL: "https://gateway-api.conifer.build/v1", image_provider_profile: "conifer",
  provider_max_cost_usd: 0.04, estimated_provider_cost_usd: undefined };
function fixtureCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const content = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(fixtureCrc32(content));
  return Buffer.concat([length, content, crc]);
}
function png(width = 1, height = 1, compressed) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", compressed ?? deflateSync(Buffer.alloc(height * (1 + width * 3)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const validImage = png().toString("base64");
const request = { model: CONFIG.id, prompt: "synthetic fixture", max_cost_usd: 0.01992, n: 1 };
const operationId = i => `operation_fixture_${String(i).padStart(6, "0")}`;

test("model config and quote are explicit and fail closed", () => {
  assert.equal(imageRouteProblem(CONFIG), null);
  assert.equal(imageRouteProblem(CONIFER), null);
  const examples = parseImageRoutes(readFileSync(new URL("./providers/conifer-images.json", import.meta.url), "utf8"));
  assert.deepEqual(examples.map(route => route.id), ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
  for (const example of examples) {
    assert.equal(example.enabled, false);
    assert.equal(example.cost.image, .03);
    assert.equal(example.provider_max_cost_usd, .03);
    assert.equal(example.image_output_estimates_usd["1536x1024"], .01992);
    assert.equal(imageRouteProblem(example), null);
  }
  for (const patch of [
    { enabled: undefined }, { protocol: "openai-chat" }, { upstreamBaseURL: "http://example.com" },
    { upstreamBaseURL: "https://example.com?token=x" }, { upstreamBaseURL: "https://a:b@example.com" }, { upstreamBaseURL: "https://127.0.0.1" }, { upstreamBaseURL: "https://2130706433" }, { upstreamBaseURL: "https://[::1]" }, { upstreamBaseURL: "https://metadata.google.internal" },
    { cost: { image: 0.0199212 } }, { cost: { image: -0.1 } }, { cost: { image: 0 } }, { cost: { input: 1, image: 1 } }, { estimated_provider_cost_usd: undefined },
    { aliases: ["foo"] }, { image_sizes: ["100000x1"] }, { image_quality: "auto" },
    { image_default_size: "2x2" }, { image_response_format: "url" }, { provider_max_cost_usd: 0.1 },
    { image_provider_profile: "conifer" }, { headers: { "x-api-key": "leak" } },
    { image_output_format: "svg" }, { timeoutMs: 500_000 }, { image_sizes: ["1x1","1x1"] },
  ]) assert.notEqual(imageRouteProblem({ ...CONFIG, ...patch }), null, JSON.stringify(patch));
  assert.equal(parseImageRoutes(JSON.stringify([CONFIG, CONFIG])).length, 0);
  assert.equal(parseImageRoutes(JSON.stringify([CONFIG, { ...CONFIG, id: "bad", cost: {} }])).length, 1);
  assert.deepEqual(imageCatalogEntry(CONFIG), {
    id: "fixture-image", object: "model", name: "Fixture Images", owned_by: "fixture",
    modelType: "image", protocols: ["openai-images"], cost: { image: .01992 },
    image_sizes: ["1x1", "2x1"], image_default_size: "1x1", image_quality: "low",
  });
  assert.equal(usdToMicros(0.01992), 19920);
  assert.equal(usdToMicros(.0199201), null);
  assert.equal(usdToMicros(Infinity), null);
  for (const invalid of [
    { n: 2 }, { prompt: " " }, { max_cost_usd: undefined }, { max_cost_usd: "0.1" },
    { stream: true }, { model: {} }, { url: "https://attacker" }, { quality: "high" },
    { response_format: "url" }, { size: "auto" }, { prompt: "x".repeat(17_000) },
  ]) assert.equal(parseImageRequest({ ...request, ...invalid }, operationId(1)), null, JSON.stringify(Object.keys(invalid)));
  assert.equal(parseImageRequest(request, undefined), null);
  const parsed = parseImageRequest(request, operationId(1));
  assert.ok(parsed);
  const upstream = imageUpstreamRequest(CONIFER, parsed, "fake-test-secret");
  assert.equal(upstream.url, "https://gateway-api.conifer.build/v1/images/generations");
  assert.equal(upstream.headers["x-conifer-max-cost-nanousd"], "40000000");
  assert.equal(upstream.headers["Idempotency-Key"], operationHash(operationId(1)));
  assert.equal(upstream.body.model, "provider-image-model");
  assert.equal(upstream.body.response_format, undefined, "GPT Image always returns base64");
  assert.equal(upstream.body.max_cost_usd, undefined, "retail authorization belongs to gateway only");
  assert.equal(upstream.body.quality, "low");
  assert.equal(upstream.body.output_format, "png");
  assert.equal(imageUpstreamRequest(CONFIG, parsed, "fake").headers["Idempotency-Key"], undefined);
});

test("bounded structural output validation and fixed usage", async () => {
  const parsed = parseImageRequest(request, operationId(1));
  assert.equal(validPngBase64(validImage, "1x1"), true);
  assert.equal(validPngBase64(validImage, "2x1"), false);
  assert.equal(validPngBase64(validImage + "AAAA", "1x1"), false);
  assert.equal(validPngBase64(png(1, 1, Buffer.from("invalid zlib")).toString("base64"), "1x1"), false);
  assert.equal(validPngBase64(png(1, 1, deflateSync(Buffer.from([5, 0, 0, 0]))).toString("base64"), "1x1"), false);
  assert.equal(validPngBase64(png(1, 1, deflateSync(Buffer.alloc(500_000))).toString("base64"), "1x1"), false);
  assert.equal(validPngBase64(png(1, 1, Buffer.concat([deflateSync(Buffer.alloc(4)), Buffer.from([1, 2])])).toString("base64"), "1x1"), false);
  assert.equal(validPngBase64(png(1536, 1024).toString("base64"), "1536x1024"), true);
  const broken = png(); broken[20] ^= 1;
  assert.equal(validPngBase64(broken.toString("base64"), "1x1"), false);
  assert.equal(validPngBase64("a".repeat(8 * 1024 * 1024 + 4), "1x1"), false);
  for (const reply of [
    { data: [] }, { data: [{ url: "https://attacker.invalid/image" }] },
    { data: [{ b64_json: validImage }, { b64_json: validImage }] },
    { data: [{ b64_json: "R0lGODlh" }] },
  ]) assert.equal(normalizeImageResponse(reply, CONFIG, parsed, "receipt"), null);
  assert.deepEqual(normalizeImageResponse({
    data: [{ b64_json: validImage, revised_prompt: "secret", url: "https://attacker.invalid" }],
    usage: { images: 99, cost_usd: 999 },
  }, CONFIG, parsed, "receipt", 1000), {
    id: "receipt", operation_id: operationId(1), model: CONFIG.id,
    created: 1, data: [{ b64_json: validImage }], usage: { images: 1, cost_usd: 0.01992 },
  });
  const model = CONIFER.upstreamModel;
  const mk = (headers, body) => coniferEvidence(Response.json({}, { headers }), CONIFER, body);
  const knownId = "req_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const matchingBody = { router: { served: { model }, cost_nanousd: 22000111 } };
  assert.deepEqual(mk({ "x-conifer-request-id": knownId }, matchingBody), { requestId: knownId, costNano: 22000111, incompatible: false });
  assert.deepEqual(mk({ "x-conifer-cost-nanousd": "22000110" }, matchingBody), { requestId: null, costNano: null, incompatible: true });
  assert.deepEqual(mk({ "x-conifer-cost-nanousd": "40000001" }), { requestId: null, costNano: 40000001, incompatible: true });
  assert.equal(mk({ "x-conifer-replayed": "true" }, matchingBody).incompatible, true);
  assert.equal(mk({ "x-conifer-model": "other-model" }, matchingBody).incompatible, true);
  assert.equal(mk({ "x-conifer-request-id": "private-value" }).requestId, null);
  assert.deepEqual(mk({}), { requestId: null, costNano: null, incompatible: false });
  assert.equal(mk({}, matchingBody).incompatible, true, "a successful Conifer body needs a canonical receipt ID");
  assert.equal(mk({ "x-conifer-request-id": knownId }, {}).incompatible, true, "a successful Conifer body needs matching model evidence");
  assert.equal(mk({ "x-conifer-request-id": knownId, "x-conifer-model": model }, {}).incompatible, false);
  assert.equal(normalizeImageResponse({ data: [{ b64_json: validImage }] }, CONFIG, parsed, "receipt", 1000, validImage.length - 1), null);
  const huge = new Response("x", { headers: { "content-length": String(9 * 1024 * 1024) } });
  await assert.rejects(readLimitedImageResponse(huge, () => false), /too_large/);
  const chunks = new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < 9; i++) controller.enqueue(new Uint8Array(1024 * 1024));
    controller.close();
  } }));
  await assert.rejects(readLimitedImageResponse(chunks, () => false), /too_large/);
});

// Actual Express endpoint + real Neon SQL HTTP protocol, replaced at network
// boundary. Optional local PostgreSQL adapter runs the same emitted SQL
// against a disposable DB (no real provider or production connection).
test("image API gate, catalog separation, atomic claim, settlement and no paid replay", async () => {
  const priorFetch = globalThis.fetch;
  const priorNeonFetch = neonConfig.fetchFunction;
  const rows = new Map();
  let databaseMode = "ok", upstreamMode = "ok", upstreamCalls = 0, sent = [], dbQueries = 0;
  let pg;
  if (process.env.ENTRY_GATEWAY_IMAGE_TEST_PG_MODULE && process.env.ENTRY_GATEWAY_IMAGE_TEST_PG_URL) {
    // Explicitly opt-in to a local-only disposable PostgreSQL fixture.
    const db = new URL(process.env.ENTRY_GATEWAY_IMAGE_TEST_PG_URL);
    assert.equal(db.hostname, "127.0.0.1");
    assert.equal(db.pathname, "/entry_gateway_image_test");
    const { Pool } = await import(process.env.ENTRY_GATEWAY_IMAGE_TEST_PG_MODULE);
    pg = new Pool({ connectionString: db.href });
    const { readFile } = await import("node:fs/promises");
    await pg.query(await readFile(new URL("./migrations/0001-image-operation-fence.sql", import.meta.url), "utf8"));
  }
  const neonResponse = result => Response.json({
    command: "INSERT", fields: [{ name: "request_id", dataTypeID: 25 }],
    rowCount: result.length, rows: result.map(row => [row.request_id]), rowAsArray: true,
  });
  neonConfig.fetchFunction = async (_url, init) => {
    dbQueries++;
    assert.ok(init.signal instanceof AbortSignal);
    const { query, params } = JSON.parse(init.body);
    assert.match(query, /gw_image_operations/);
    assert.doesNotMatch(JSON.stringify(params), /synthetic fixture|fake-test-secret/);
    const insert = /INSERT INTO/.test(query);
    if (databaseMode === "claim-fail" && insert) throw new Error("internal DB secret");
    if (databaseMode === "settle-fail" && !insert) throw new Error("internal DB secret");
    let result = [];
    if (pg) {
      result = (await pg.query(query, params)).rows;
    } else if (insert) {
      const [hash, id, model, tariff] = params;
      assert.equal(hash.length, 64);
      if (!rows.has(hash)) { rows.set(hash, { id, model, tariff, state: "dispatched" }); result = [{ request_id: id }]; }
    } else {
      const [state, providerId, costNano, hash, id] = params;
      const row = rows.get(hash);
      if (row?.id === id && row.state === "dispatched") { row.state = state; row.providerId = providerId; row.costNano = costNano; result = [{ request_id: id }]; }
    }
    if (databaseMode === "claim-lost" && insert) throw new Error("insert acknowledgment lost");
    return neonResponse(result);
  };
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    assert.ok(target === "https://image-provider.invalid/v1/images/generations" || target === "https://gateway-api.conifer.build/v1/images/generations", `Unexpected outbound ${target}`);
    upstreamCalls++;
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, "Bearer fake-upstream-key");
    const body = JSON.parse(init.body);
    sent.push(body);
    if (upstreamMode === "redirect") return new Response(null, { status: 302, headers: { location: "https://attacker.invalid/redirect" } });
    if (upstreamMode === "status") return new Response("Missing API key very-private-secret", { status: 503 });
    if (upstreamMode === "url") return Response.json({ data: [{ url: "https://attacker.invalid/image" }] });
    if (upstreamMode === "oversized") return new Response("x", { headers: { "content-length": String(9 * 1024 * 1024) } });
    if (upstreamMode === "timeout") return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("timeout private")), { once: true });
    });
    const headers = target.includes("conifer") ? {
      "x-conifer-cost-nanousd": "22000111",
      "x-conifer-request-id": "req_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "x-conifer-model": body.model,
    } : {};
    return Response.json({ data: [{ b64_json: png(...body.size.split("x").map(Number)).toString("base64") }],
      usage: { cost_usd: 1000, images: 999 } }, { headers });
  };
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: GW_KEY, MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false",
    GATEWAY_IMAGE_GENERATION_ENABLED: "1", IMAGE_FIXTURE_KEY: "fake-upstream-key",
    UPSTREAM_HOST_ALLOWLIST: "image-provider.invalid,gateway-api.conifer.build,text.invalid",
    GATEWAY_IMAGE_DATABASE_URL: "postgresql://fake:fake@image-db.invalid/db",
    IMAGE_MODEL_ROUTES_JSON: JSON.stringify([
      CONFIG, CONIFER,
      { ...CONFIG, id: "alt-image", upstreamBaseURL: "https://image-provider.invalid/v1" },
      { ...CONFIG, id: "redirect-image" },
      { ...CONFIG, id: "disabled-image", enabled: false },
      { ...CONFIG, id: "missing-provider-key", upstreamApiKeyEnv: "UNCONFIGURED_KEY" },
      { ...CONFIG, id: "collision" },
    ]),
    MODEL_ROUTES_JSON: JSON.stringify([
      { id: "text-model", aliases: ["collision"], protocol: "openai-chat", provider: "text", upstreamBaseURL: "https://text.invalid/v1", upstreamApiKeyEnv: "IMAGE_FIXTURE_KEY", cost: { input: 1, output: 2 } },
      { id: "untrusted-image-discovery", protocol: IMAGE_PROTOCOL, provider: "text", upstreamBaseURL: "https://text.invalid/v1", upstreamApiKeyEnv: "IMAGE_FIXTURE_KEY", cost: { image: 0 } },
    ]),
  });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  const { default: app } = await import("./server.js");
  const server = http.createServer(app);
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const catalog = async () => (await (await priorFetch(base + "/v1/models", { headers: { Authorization: `Bearer ${GW_KEY}` } })).json()).data;
    const post = (body, key, auth = GW_KEY) => priorFetch(base + "/v1/images/generations", {
      method: "POST", headers: { Authorization: `Bearer ${auth}`, "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    let models = await catalog();
    assert.equal(models.find(m => m.id === CONFIG.id).modelType, "image");
    assert.deepEqual(models.find(m => m.id === CONIFER.id).cost, { image: .01992 });
    assert.equal(models.filter(m => m.id === "collision").length, 1);
    assert.equal(models.find(m => m.id === "collision").modelType, undefined);
    assert.ok(!models.some(m => ["untrusted-image-discovery", "disabled-image", "missing-provider-key"].includes(m.id)));
    assert.doesNotMatch(JSON.stringify(models), /fake-upstream-key|IMAGE_FIXTURE_KEY|image-provider\.invalid/);
    process.env.GATEWAY_IMAGE_GENERATION_ENABLED = "0";
    assert.ok(!(await catalog()).some(m => m.modelType === "image"));
    assert.equal((await post(request, operationId(0))).status, 503);
    process.env.GATEWAY_IMAGE_GENERATION_ENABLED = "1";
    assert.equal((await post(request, operationId(0), "bad-key")).status, 401);
    assert.equal((await post({ ...request, max_cost_usd: .01991 }, operationId(0))).status, 409);
    assert.equal((await post({ ...request, max_cost_usd: .01993 }, operationId(0))).status, 409);
    assert.equal((await post({ ...request, size: "3x3" }, operationId(0))).status, 400);
    assert.equal((await post({ ...request, model: "missing-provider-key" }, operationId(0))).status, 503);
    assert.equal((await post({ ...request, model: "text-model" }, operationId(0))).status, 503);
    assert.equal((await post({ ...request, prompt: "x".repeat(33_000) }, operationId(0))).status, 413);
    assert.equal(upstreamCalls, 0);
    assert.equal(dbQueries, 0);

    const both = await Promise.all([post(request, operationId(1)), post(request, operationId(1))]);
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
    assert.equal(upstreamCalls, 1);
    const success = both.find(r => r.status === 200);
    const receipt = await success.json();
    assert.equal(receipt.id, success.headers.get("x-gateway-request-id"));
    assert.equal(success.headers.get("cache-control"), "no-store");
    assert.equal(receipt.operation_id, operationId(1));
    assert.equal(receipt.model, request.model);
    assert.deepEqual(receipt.usage, { images: 1, cost_usd: .01992 });
    assert.equal((await post({ ...request, model: "alt-image" }, operationId(1))).status, 409);
    assert.equal(upstreamCalls, 1);
    assert.equal(sent[0].model, CONFIG.upstreamModel);
    assert.equal(sent[0].max_cost_usd, undefined);

    databaseMode = "claim-fail";
    assert.equal((await post(request, operationId(2))).status, 503);
    assert.equal(upstreamCalls, 1);
    databaseMode = "claim-lost";
    assert.equal((await post(request, operationId(3))).status, 503);
    databaseMode = "ok";
    assert.equal((await post(request, operationId(3))).status, 409);
    assert.equal(upstreamCalls, 1);

    databaseMode = "settle-fail";
    assert.equal((await post(request, operationId(4))).status, 502);
    databaseMode = "ok";
    assert.equal((await post(request, operationId(4))).status, 409);
    assert.equal(upstreamCalls, 2);

    // Use distinct model identities to keep the fixture below the breaker
    // threshold on any one route; each operation has one outbound attempt.
    upstreamMode = "status";
    const rejected = await post(request, operationId(5));
    assert.equal(rejected.status, 502);
    assert.equal(rejected.headers.get("x-should-retry"), "false");
    assert.doesNotMatch(await rejected.text(), /private|Missing API key|provider\.invalid/i);
    assert.equal((await post(request, operationId(5))).status, 409);
    upstreamMode = "url";
    assert.equal((await post({ ...request, model: "alt-image" }, operationId(6))).status, 502);
    upstreamMode = "oversized";
    assert.equal((await post({ ...request, model: "alt-image" }, operationId(7))).status, 502);
    upstreamMode = "timeout";
    assert.equal((await post({ ...request, model: "conifer-fixture" }, operationId(8))).status, 502);
    assert.equal((await post({ ...request, model: "conifer-fixture" }, operationId(8))).status, 409);
    assert.equal(upstreamCalls, 6);
    upstreamMode = "ok";
    const conifer = await post({ ...request, model: "conifer-fixture", size: "2x1" }, operationId(9));
    assert.equal(conifer.status, 200);
    assert.deepEqual((await conifer.json()).usage, { images: 1, cost_usd: .01992 });
    upstreamMode = "redirect";
    assert.equal((await post({ ...request, model: "redirect-image" }, operationId(10))).status, 502);
    assert.equal((await post({ ...request, model: "redirect-image" }, operationId(10))).status, 409);
    assert.equal(upstreamCalls, 8, "redirect response must never lead to another request");
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const metrics = await getMetricsSnapshot(["fixture","conifer"], [CONFIG.id, CONIFER.id]);
    assert.equal(metrics.byModel[CONIFER.id].estimatedSpend, .062);
    assert.equal(metrics.byModel[CONFIG.id].estimatedSpend, .06);
    assert.equal(metrics.byModel[CONFIG.id].tokens.output, 0);
    assert.equal(metrics.byModel[CONFIG.id].requests2xx, 1, "failed settlement must not count as a success");
    assert.equal(metrics.byModel[CONFIG.id].requests5xx, 2);
    if (pg) {
      const result = await pg.query("SELECT state, count(*)::int AS count FROM gw_image_operations GROUP BY state ORDER BY state");
      assert.equal(result.rows.reduce((n, row) => n + row.count, 0), 9);
    }
  } finally {
    // Permit deferred SQL promise completion before restoring network stubs.
    await new Promise(resolve => setTimeout(resolve, 50));
    server.closeAllConnections();
    server.close();
    await pg?.end();
    globalThis.fetch = priorFetch;
    neonConfig.fetchFunction = priorNeonFetch;
  }
});
