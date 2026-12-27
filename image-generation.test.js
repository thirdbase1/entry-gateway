import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { neonConfig } from "@neondatabase/serverless";
import {
  IMAGE_PROTOCOL, parseImageRoutes, imageRouteProblem, imageCatalogEntry,
  parseImageRequest, imageUpstreamRequest, usdToMicros, normalizeImageResponse,
  readLimitedImageResponse, validPngBase64, coniferEvidence, imageQuoteVersion, resolveImageQuote, coniferPreflightRefusal, parseStrictRefusalJson,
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
const MATRIX = {
  ...CONIFER, id: "matrix-fixture", cost: undefined, image_sizes: undefined,
  image_quality: undefined, provider_max_cost_usd: undefined,
  image_default_quality: "low",
  image_tariffs: [
    { size: "1x1", quality: "low", retail_cost_usd: .025, provider_max_cost_usd: .03, image_output_estimate_usd: .01992 },
    { size: "1x1", quality: "high", retail_cost_usd: .05, provider_max_cost_usd: .05, image_output_estimate_usd: .04 },
    { size: "2x1", quality: "medium", retail_cost_usd: .04, provider_max_cost_usd: .045 },
  ],
};
const matrixVersion = imageQuoteVersion(MATRIX);
const PREFLIGHT = { ...MATRIX, id: "preflight-fixture", image_tariffs: [
  { size: "1x1", quality: "low", retail_cost_usd: .03, provider_max_cost_usd: .03, image_output_estimate_usd: .02472 },
] };
const preflightVersion = imageQuoteVersion(PREFLIGHT);
const PROVIDER_ID = "req_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const providerError = { error: { type: "invalid_request_error", code: "no_eligible_model",
  message: "synthetic private provider pricing details", request_id: PROVIDER_ID } };
const typedPreflightResponse = (body = providerError, headers = {}, status = 422) => Response.json(body, {
  status, headers: { "x-conifer-request-id": PROVIDER_ID, ...headers },
});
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
    assert.equal(imageCatalogEntry(example).cost.image, .03);
    assert.equal(example.image_tariffs.length, 9);
    const lowLand = example.image_tariffs.find(row => row.size === "1536x1024" && row.quality === "low");
    assert.equal(lowLand.image_output_estimate_usd, .01992);
    assert.equal(lowLand.provider_max_cost_usd, .025);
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
    { stream: true }, { model: {} }, { url: "https://attacker" }, { quality: "unsupported" }, { image_quote_version: "bad" },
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

test("versioned sparse quality matrix: exact authorization, cap, receipt and compatibility", () => {
  assert.equal(imageRouteProblem(MATRIX), null);
  assert.match(matrixVersion, /^[a-f0-9]{64}$/);
  assert.equal(imageQuoteVersion({ ...MATRIX, image_tariffs: [...MATRIX.image_tariffs].reverse() }), matrixVersion, "row order does not invalidate quote");
  for (const patch of [
    { upstreamModel: "different-provider-model" }, { image_default_quality: "high" },
    { image_tariffs: MATRIX.image_tariffs.map(row => row.quality === "high" ? { ...row, provider_max_cost_usd: .06 } : row) },
    { image_tariffs: MATRIX.image_tariffs.map(row => row.quality === "high" ? { ...row, retail_cost_usd: .06 } : row) },
  ]) assert.notEqual(imageQuoteVersion({ ...MATRIX, ...patch }), matrixVersion, "changed private/public quote policy invalidates stale authorization");
  for (const patch of [
    { image_quality: "low" }, { provider_max_cost_usd: .03 }, { estimated_provider_cost_usd: .02 },
    { image_output_estimates_usd: {} }, { image_default_quality: "medium" }, { image_default_size: "3x3" },
    { image_sizes: ["1x1"] }, { cost: { image: .02 } }, { image_tariffs: [] },
    { image_tariffs: [...MATRIX.image_tariffs, MATRIX.image_tariffs[0]] },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, quality: "auto" })) },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, provider_max_cost_usd: undefined })) },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, retail_cost_usd: 0 })) },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, image_output_estimate_usd: .07 })) },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, estimated_provider_cost_usd: .02 })) },
    { image_tariffs: MATRIX.image_tariffs.map(row => ({ ...row, upstreamModel: "injected" })) },
  ]) assert.notEqual(imageRouteProblem({ ...MATRIX, ...patch }), null);
  const generic = { ...MATRIX, provider: "fixture", image_provider_profile: undefined,
    upstreamBaseURL: "https://image-provider.invalid/v1",
    image_tariffs: MATRIX.image_tariffs.map(({ provider_max_cost_usd, ...row }) => ({ ...row, estimated_provider_cost_usd: provider_max_cost_usd })) };
  assert.equal(imageRouteProblem(generic), null);
  const entry = imageCatalogEntry(MATRIX);
  assert.deepEqual(entry.cost, { image: .025 });
  assert.equal(entry.image_quote_version, matrixVersion);
  assert.equal(entry.image_default_quality, "low");
  assert.equal(entry.image_tariffs.length, 3);
  assert.doesNotMatch(JSON.stringify(entry), /provider_max_cost|image_output_estimate|IMAGE_FIXTURE_KEY|gateway-api/);
  const base = { ...request, model: MATRIX.id, image_quote_version: matrixVersion, max_cost_usd: .025 };
  const defaultRequest = parseImageRequest(base, operationId(20));
  assert.deepEqual(resolveImageQuote(MATRIX, defaultRequest), {
    size: "1x1", quality: "low", tariffMicros: 25000, version: matrixVersion,
    providerBudgetMicros: 30000, providerBudgetBasis: "cap",
  });
  for (const patch of [
    { image_quote_version: undefined }, { image_quote_version: "a".repeat(64) },
    { max_cost_usd: .024 }, { max_cost_usd: .026 },
  ]) assert.equal(resolveImageQuote(MATRIX, parseImageRequest({ ...base, ...patch }, operationId(21))).error, "image_price_changed");
  for (const patch of [{ size: "2x1" }, { quality: "medium" }, { size: "2x1", quality: "high" }]) {
    assert.equal(resolveImageQuote(MATRIX, parseImageRequest({ ...base, ...patch }, operationId(21))).error, "unsupported_image_tariff");
  }
  const highRequest = parseImageRequest({ ...base, quality: "high", max_cost_usd: .05 }, operationId(22));
  const high = resolveImageQuote(MATRIX, highRequest);
  assert.equal(high.quality, "high"); assert.equal(high.tariffMicros, 50000); assert.equal(high.providerBudgetMicros, 50000);
  const outbound = imageUpstreamRequest(MATRIX, highRequest, "fake", high);
  assert.equal(outbound.body.quality, "high");
  assert.equal(outbound.body.size, "1x1");
  assert.equal(outbound.body.image_quote_version, undefined);
  assert.equal(outbound.headers["x-conifer-max-cost-nanousd"], "50000000");
  const response = Response.json({}, { headers: { "x-conifer-cost-nanousd": "40000000", "x-conifer-request-id": "req_01ARZ3NDEKTSV4RRFFQ69G5FAV", "x-conifer-model": MATRIX.upstreamModel } });
  assert.equal(coniferEvidence(response, MATRIX, {}, high).incompatible, false);
  assert.equal(coniferEvidence(response, MATRIX, {}, resolveImageQuote(MATRIX, defaultRequest)).incompatible, true);
  const receipt = normalizeImageResponse({ data: [{ b64_json: validImage }], usage: { images: 999, cost_usd: 100 } }, MATRIX, highRequest, "receipt", 1000);
  assert.equal(receipt.quality, "high");
  assert.equal(receipt.size, "1x1");
  assert.equal(receipt.image_quote_version, matrixVersion);
  assert.deepEqual(receipt.usage, { images: 1, cost_usd: .05 });
  for (const contradictory of [{ quality: "low" }, { size: "2x1" }, { output_format: "jpeg" }]) {
    assert.equal(normalizeImageResponse({ data: [{ b64_json: validImage }], ...contradictory }, MATRIX, highRequest, "receipt"), null);
  }
  assert.equal(normalizeImageResponse({ data: [{ b64_json: validImage }], model: "other-model" }, CONFIG, parseImageRequest(request, operationId(1)), "receipt"), null);
  assert.equal(resolveImageQuote(CONFIG, parseImageRequest({ ...request, quality: "high" }, operationId(22))).error, "unsupported_image_quality");
  assert.equal(resolveImageQuote(CONFIG, parseImageRequest({ ...request, quality: "low" }, operationId(22))).error, undefined);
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

test("only canonical complete Conifer pre-dispatch evidence proves known zero", async () => {
  const req = parseImageRequest({ ...request, model: PREFLIGHT.id, max_cost_usd: .03, image_quote_version: preflightVersion }, operationId(30));
  const quote = resolveImageQuote(PREFLIGHT, req);
  const proof = await coniferPreflightRefusal(typedPreflightResponse(), PREFLIGHT, quote, () => false);
  assert.deepEqual(proof, { requestId: PROVIDER_ID, costNano: 0, code: "no_eligible_model" });
  assert.ok(await coniferPreflightRefusal(typedPreflightResponse(providerError, { "x-conifer-cost-nanousd": "0", "x-request-id": PROVIDER_ID }), PREFLIGHT, quote, () => false));
  const raw = body => new Response(body, { status: 422, headers: {
    "content-type": "application/json", "x-conifer-request-id": PROVIDER_ID,
  } });
  const validRaw = JSON.stringify(providerError);
  const duplicateBodies = [
    validRaw.replace('"code":', '"code":"model_failed","code":'),
    validRaw.replace('"type":', '"type":"server_error","type":'),
    validRaw.replace('"request_id":', '"request_id":"different","request_id":'),
    validRaw.replace('"code":', '"c\\u006fde":"model_failed","code":'),
    validRaw.replace('"error":', '"error":{"code":"model_failed"},"error":'),
    validRaw.slice(0,-1) + ',"usage":{"cost":1},"usage":{"cost":0}}',
    validRaw.slice(0,-1) + ',"model":"wrong","model":"fixture-img"}',
  ];
  for (const body of duplicateBodies) {
    assert.throws(() => parseStrictRefusalJson(Buffer.from(body)));
    assert.equal(await coniferPreflightRefusal(raw(body), PREFLIGHT, quote, () => false), null);
  }
  for (const body of [
    '{"nested":[{"x":1,"x":2}]}',
    '{"nested":{"__proto__":{"polluted":true}}}',
    '{"constructor":1}', '{"prototype":1}', '{"a":1,"\\u0061":2}',
    "[".repeat(65) + "0" + "]".repeat(65),
    '{"a":1,}', '{"a":01}', '{"a":true} trailing',
  ]) assert.throws(() => parseStrictRefusalJson(Buffer.from(body)));
  const quotedMessage = { error: { ...providerError.error, message: 'quoted "code": "model_failed", \n nested {"x":1,"x":2} text' } };
  assert.deepEqual(parseStrictRefusalJson(Buffer.from(JSON.stringify(quotedMessage))), quotedMessage);
  assert.ok(await coniferPreflightRefusal(raw(JSON.stringify(quotedMessage)), PREFLIGHT, quote, () => false));
  assert.deepEqual(parseStrictRefusalJson(Buffer.from('{"a":[{"x":1},{"x":2}],"b":null}')), { a: [{x:1},{x:2}], b:null });
  assert.throws(() => parseStrictRefusalJson(Buffer.from([0xc3, 0x28])));
  const negatives = [
    typedPreflightResponse({ error: { ...providerError.error, code: "upstream_error" } }),
    typedPreflightResponse({ error: { ...providerError.error, type: "billing_error" } }),
    typedPreflightResponse({ error: { ...providerError.error, request_id: "req_01ARZ3NDEKTSV4RRFFQ69G5FAW" } }),
    typedPreflightResponse({ error: { ...providerError.error, details: {} } }),
    typedPreflightResponse({ ...providerError, usage: { cost: 0 } }),
    typedPreflightResponse(providerError, { "x-conifer-cost-nanousd": "1" }),
    typedPreflightResponse(providerError, { "x-conifer-cost-nanousd": "invalid" }),
    typedPreflightResponse(providerError, { "x-conifer-replayed": "true" }),
    typedPreflightResponse(providerError, { "x-conifer-replay-of": PROVIDER_ID }),
    typedPreflightResponse(providerError, { "x-conifer-model": PREFLIGHT.upstreamModel }),
    typedPreflightResponse(providerError, { "x-conifer-effective-model": PREFLIGHT.upstreamModel }),
    typedPreflightResponse(providerError, { "x-conifer-own-key": "true" }),
    typedPreflightResponse(providerError, { "x-request-id": "different" }),
    typedPreflightResponse(providerError, { "x-conifer-requested-model": "different" }),
    typedPreflightResponse(providerError, {}, 402),
    typedPreflightResponse(providerError, {}, 502),
    Response.json(providerError, { status: 422 }),
    new Response(JSON.stringify(providerError), { status: 422, headers: { "x-conifer-request-id": PROVIDER_ID, "content-type": "text/plain" } }),
    typedPreflightResponse({ error: { ...providerError.error, message: "x".repeat(70_000) } }),
  ];
  for (const negative of negatives) assert.equal(await coniferPreflightRefusal(negative, PREFLIGHT, quote, () => false), null);
  assert.equal(await coniferPreflightRefusal(typedPreflightResponse(), { ...PREFLIGHT, image_provider_profile: undefined }, quote, () => false), null);
  assert.equal(await coniferPreflightRefusal(typedPreflightResponse(), PREFLIGHT, { ...quote, version: null }, () => false), null);
  assert.equal(await coniferPreflightRefusal(typedPreflightResponse(), PREFLIGHT, quote, () => true), null);
});

// Actual Express endpoint + real Neon SQL HTTP protocol, replaced at network
// boundary. Optional local PostgreSQL adapter runs the same emitted SQL
// against a disposable DB (no real provider or production connection).
test("image API gate, catalog separation, atomic claim, settlement and no paid replay", async () => {
  const priorFetch = globalThis.fetch;
  const priorNeonFetch = neonConfig.fetchFunction;
  const rows = new Map();
  let databaseMode = "ok", upstreamMode = "ok", upstreamCalls = 0, sent = [], sentHeaders = [], dbQueries = 0;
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
    const quoteMigration = await readFile(new URL("./migrations/0002-image-operation-quote.sql", import.meta.url), "utf8");
    await pg.query(quoteMigration);
    await pg.query(quoteMigration); // repeat should be safe
    const refusalMigration = await readFile(new URL("./migrations/0003-image-preflight-refusal.sql", import.meta.url), "utf8");
    await pg.query(refusalMigration);
    await pg.query(refusalMigration);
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
    const select = /^\s*SELECT request_id/.test(query);
    const refusal = /SET state = 'provider_refused_before_dispatch'/.test(query);
    if (databaseMode === "claim-fail" && insert) throw new Error("internal DB secret");
    if (databaseMode === "settle-fail" && !insert) throw new Error("internal DB secret");
    if (databaseMode === "refusal-update-fail" && refusal) throw new Error("refusal update failed");
    if (databaseMode === "status-read-fail" && select) throw new Error("status read unavailable");
    let result = [];
    if (pg) {
      result = (await pg.query(query, params)).rows;
    } else if (insert) {
      const [hash, id, model, tariff, size, quality, quoteVersion, providerBudget, budgetBasis] = params;
      assert.equal(hash.length, 64);
      if (!rows.has(hash)) { rows.set(hash, { id, model, tariff, size, quality, quoteVersion, providerBudget, budgetBasis, state: "dispatched" }); result = [{ request_id: id }]; }
    } else if (select) {
      const [hash, model, size, quality, version, tariff] = params;
      const row = rows.get(hash);
      if (row?.state === "provider_refused_before_dispatch" && row.model === model && row.size === size && row.quality === quality &&
          row.quoteVersion === version && Number(row.tariff) === Number(tariff) && row.refusalCode === "no_eligible_model" && row.costNano === 0) {
        result = [{ request_id: row.id }];
      }
    } else if (refusal) {
      const [providerId, hash, id, model, tariff, size, quality, version, budget] = params;
      const row = rows.get(hash);
      if (row?.id === id && row.state === "dispatched" && row.model === model && Number(row.tariff) === Number(tariff) &&
          row.size === size && row.quality === quality && row.quoteVersion === version && Number(row.providerBudget) === Number(budget)) {
        row.state = "provider_refused_before_dispatch"; row.refusalCode = "no_eligible_model";
        row.providerId = providerId; row.costNano = 0; result = [{ request_id: id }];
      }
    } else {
      const [state, providerId, costNano, hash, id] = params;
      const row = rows.get(hash);
      if (row?.id === id && row.state === "dispatched") { row.state = state; row.providerId = providerId; row.costNano = costNano; result = [{ request_id: id }]; }
    }
    if (databaseMode === "claim-lost" && insert) throw new Error("insert acknowledgment lost");
    if (databaseMode === "refusal-ack-lost" && refusal) throw new Error("refusal settlement acknowledgment lost");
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
    sent.push(body); sentHeaders.push(init.headers);
    if (upstreamMode === "typed-refusal") return typedPreflightResponse();
    if (upstreamMode === "duplicate-refusal") return new Response(
      JSON.stringify(providerError).replace('"code":', '"code":"model_failed","code":'),
      {status:422,headers:{"content-type":"application/json","x-conifer-request-id":PROVIDER_ID}});
    if (upstreamMode === "generic422") return typedPreflightResponse({ error: { ...providerError.error, code: "upstream_error" } });
    if (upstreamMode === "preflight-fixture") {
      // Synthetic meter, not an actual tokenizer/Conifer preflight formula:
      // 5,000 nanodollars per fixture input token at $5/M, output estimate
      // 24,720,000 nano, selected cap 30,000,000 nano.
      const count = body.prompt === "short fixture" ? 16
        : body.prompt === "near ".repeat(1056) ? 1056
        : body.prompt === "界".repeat(4000) ? 4000 : null;
      assert.notEqual(count, null);
      assert.equal(body.quality, "low");
      assert.equal(init.headers["x-conifer-max-cost-nanousd"], "30000000");
      if (24_720_000 + count * 5_000 > 30_000_000) return typedPreflightResponse();
    }
    if (upstreamMode === "redirect") return new Response(null, { status: 302, headers: { location: "https://attacker.invalid/redirect" } });
    if (upstreamMode === "status") return new Response("Missing API key very-private-secret", { status: 503 });
    if (upstreamMode === "url") return Response.json({ data: [{ url: "https://attacker.invalid/image" }] });
    if (upstreamMode === "oversized") return new Response("x", { headers: { "content-length": String(9 * 1024 * 1024) } });
    if (upstreamMode === "timeout") return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("timeout private")), { once: true });
    });
    const headers = target.includes("conifer") ? {
      "x-conifer-cost-nanousd": upstreamMode === "cap-violation" ? "40000000" : "22000111",
      "x-conifer-request-id": "req_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "x-conifer-model": body.model,
    } : {};
    return Response.json({ data: [{ b64_json: png(...body.size.split("x").map(Number)).toString("base64") }],
      usage: { cost_usd: 1000, images: 999 }, ...(upstreamMode === "quality-mismatch" ? { quality: "low" } : {}) }, { headers });
  };
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: GW_KEY, MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false",
    GATEWAY_IMAGE_GENERATION_ENABLED: "1", IMAGE_FIXTURE_KEY: "fake-upstream-key",
    UPSTREAM_HOST_ALLOWLIST: "image-provider.invalid,gateway-api.conifer.build,text.invalid",
    GATEWAY_IMAGE_DATABASE_URL: "postgresql://fake:fake@image-db.invalid/db",
    IMAGE_MODEL_ROUTES_JSON: JSON.stringify([
      CONFIG, CONIFER, MATRIX, PREFLIGHT,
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
    const statusLookup = (body, key, auth = GW_KEY) => priorFetch(base + "/v1/images/operation-status", {
      method: "POST", headers: { Authorization: `Bearer ${auth}`, "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    let models = await catalog();
    assert.equal(models.find(m => m.id === CONFIG.id).modelType, "image");
    assert.deepEqual(models.find(m => m.id === CONIFER.id).cost, { image: .01992 });
    assert.deepEqual(models.find(m => m.id === MATRIX.id), imageCatalogEntry(MATRIX));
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
    const matrixBody = { ...request, model: MATRIX.id, max_cost_usd: .025, image_quote_version: matrixVersion };
    assert.equal((await post({ ...matrixBody, image_quote_version: undefined }, operationId(0))).status, 409);
    assert.equal((await post({ ...matrixBody, image_quote_version: "f".repeat(64) }, operationId(0))).status, 409);
    assert.equal((await post({ ...matrixBody, quality: "high" }, operationId(0))).status, 409);
    assert.equal((await post({ ...matrixBody, size: "2x1" }, operationId(0))).status, 400);
    assert.equal((await post({ ...matrixBody, size: "2x1", quality: "high", max_cost_usd: .05 }, operationId(0))).status, 400);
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
    upstreamMode = "ok";
    const highResponse = await post({ ...matrixBody, quality: "high", max_cost_usd: .05 }, operationId(11));
    assert.equal(highResponse.status, 200);
    const highReceipt = await highResponse.json();
    assert.equal(highReceipt.model, MATRIX.id);
    assert.equal(highReceipt.id, highResponse.headers.get("x-gateway-request-id"));
    assert.equal(highReceipt.operation_id, operationId(11));
    assert.equal(highReceipt.image_quote_version, matrixVersion);
    assert.equal(highReceipt.size, "1x1");
    assert.equal(highReceipt.quality, "high");
    assert.deepEqual(highReceipt.usage, { images: 1, cost_usd: .05 });
    assert.equal(sent.at(-1).quality, "high");
    assert.equal(sentHeaders.at(-1)["x-conifer-max-cost-nanousd"], "50000000");
    assert.equal((await post(matrixBody, operationId(11))).status, 409, "quality change may not replay a paid operation");
    const defaultResponse = await post(matrixBody, operationId(12));
    assert.equal(defaultResponse.status, 200);
    const defaultReceipt = await defaultResponse.json();
    assert.equal(defaultReceipt.quality, "low");
    assert.equal(defaultReceipt.size, "1x1");
    assert.equal(defaultReceipt.usage.cost_usd, .025);
    assert.equal(sentHeaders.at(-1)["x-conifer-max-cost-nanousd"], "30000000");
    upstreamMode = "cap-violation";
    assert.equal((await post(matrixBody, operationId(13))).status, 502);
    assert.equal((await post({ ...matrixBody, quality: "high", max_cost_usd: .05 }, operationId(13))).status, 409);
    upstreamMode = "quality-mismatch";
    assert.equal((await post({ ...matrixBody, quality: "high", max_cost_usd: .05 }, operationId(14))).status, 502);
    assert.equal((await post(matrixBody, operationId(14))).status, 409);
    assert.equal(upstreamCalls, 12);
    // Short, exactly-near-cap, and long UTF-8 over-cap synthetic prompts.
    // The mock—not the gateway—models provider eligibility; no tokenizer
    // guess or automatic prompt truncation/quality fallback is permitted.
    upstreamMode = "preflight-fixture";
    const preflightBody = { ...request, model: PREFLIGHT.id, size: "1x1", quality: "low", max_cost_usd: .03, image_quote_version: preflightVersion };
    const statusBody = { model: PREFLIGHT.id, size: "1x1", quality: "low", max_cost_usd: .03, image_quote_version: preflightVersion };
    for (const [i, prompt] of [[15, "short fixture"], [16, "near ".repeat(1056)]]) {
      const response = await post({ ...preflightBody, prompt }, operationId(i));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).usage.cost_usd, .03);
      assert.equal(sent.at(-1).prompt, prompt);
      assert.equal((await statusLookup(statusBody, operationId(i))).status, 409, "success cannot replay through status");
    }
    const longUtf8 = "界".repeat(4000);
    assert.equal(Buffer.byteLength(longUtf8), 12000);
    const refusalResponse = await post({ ...preflightBody, prompt: longUtf8 }, operationId(17));
    assert.equal(refusalResponse.status, 422);
    const refusal = await refusalResponse.json();
    assert.equal(sent.at(-1).prompt, longUtf8);
    assert.equal(refusal.error.code, "image_preflight_refused");
    assert.doesNotMatch(JSON.stringify(refusal), /synthetic private provider pricing details|req_01AR/);
    assert.equal(refusal.receipt.id, refusalResponse.headers.get("x-gateway-request-id"));
    assert.equal(refusal.receipt.operation_id, operationId(17));
    assert.equal(refusal.receipt.model, PREFLIGHT.id);
    assert.equal(refusal.receipt.size, "1x1");
    assert.equal(refusal.receipt.quality, "low");
    assert.equal(refusal.receipt.image_quote_version, preflightVersion);
    assert.equal(refusal.receipt.quoted_cost_usd, .03);
    assert.equal(refusal.receipt.status, "provider_refused_before_dispatch");
    assert.deepEqual(refusal.receipt.usage, { images: 0, cost_usd: 0 });
    assert.equal((await post(preflightBody, operationId(17))).status, 409);
    const recovered = await statusLookup(statusBody, operationId(17));
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get("x-gateway-request-id"), refusal.receipt.id);
    assert.equal(recovered.headers.get("cache-control"), "no-store");
    assert.deepEqual(await recovered.json(), { receipt: refusal.receipt });
    for (const patch of [{ model: MATRIX.id }, { size: "2x1" }, { quality: "high" }, { image_quote_version: "a".repeat(64) }, { max_cost_usd: .04 }]) {
      const unmatched = await statusLookup({ ...statusBody, ...patch }, operationId(17));
      assert.equal(unmatched.status, 409);
      assert.equal((await unmatched.json()).receipt, undefined);
    }
    assert.equal((await statusLookup({ ...statusBody, prompt: "never include prompt" }, operationId(17))).status, 400);
    assert.equal((await statusLookup(statusBody, operationId(17), "bad-key")).status, 401);
    assert.equal((await statusLookup(statusBody, operationId(999))).status, 409);
    upstreamMode = "generic422";
    const unknown = await post(preflightBody, operationId(18));
    assert.equal(unknown.status, 502);
    assert.equal((await unknown.json()).receipt, undefined);
    assert.equal((await statusLookup(statusBody, operationId(18))).status, 409);
    upstreamMode = "typed-refusal";
    databaseMode = "refusal-ack-lost";
    const ambiguous = await post(preflightBody, operationId(19));
    assert.equal(ambiguous.status, 502);
    assert.equal((await ambiguous.json()).receipt, undefined);
    databaseMode = "ok";
    assert.equal((await post(preflightBody, operationId(19))).status, 409);
    const lostAckProof = await statusLookup(statusBody, operationId(19));
    assert.equal(lostAckProof.status, 200, "committed refusal ACK lost is recoverable by status only");
    assert.equal((await lostAckProof.json()).receipt.operation_id, operationId(19));
    databaseMode = "status-read-fail";
    assert.equal((await statusLookup(statusBody, operationId(19))).status, 409);
    databaseMode = "refusal-update-fail";
    const notPersisted = await post(preflightBody, operationId(20));
    assert.equal(notPersisted.status, 502);
    databaseMode = "ok";
    assert.equal((await statusLookup(statusBody, operationId(20))).status, 409, "unpersisted proof cannot release");
    assert.equal((await post(preflightBody, operationId(20))).status, 409);
    upstreamMode = "duplicate-refusal";
    const duplicateProof = await post(preflightBody, operationId(21));
    assert.equal(duplicateProof.status, 502);
    assert.equal((await duplicateProof.json()).receipt, undefined);
    assert.equal((await statusLookup(statusBody, operationId(21))).status, 409);
    assert.equal((await post(preflightBody, operationId(21))).status, 409);
    assert.equal(upstreamCalls, 19, "no lookup or duplicate may dispatch an image");

    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const metrics = await getMetricsSnapshot(["fixture","conifer"], [CONFIG.id, CONIFER.id]);
    assert.equal(metrics.byModel[CONIFER.id].estimatedSpend, .062);
    assert.equal(metrics.byModel[CONFIG.id].estimatedSpend, .06);
    assert.equal(metrics.byModel[CONFIG.id].tokens.output, 0);
    assert.equal(metrics.byModel[CONFIG.id].requests2xx, 1, "failed settlement must not count as a success");
    assert.equal(metrics.byModel[CONFIG.id].requests5xx, 2);
    if (pg) {
      const result = await pg.query("SELECT state, count(*)::int AS count FROM gw_image_operations GROUP BY state ORDER BY state");
      assert.equal(result.rows.reduce((n, row) => n + row.count, 0), 20);
      const selected = await pg.query("SELECT image_size, image_quality, quote_version, tariff_microusd::int AS tariff, provider_budget_microusd::int AS budget, provider_budget_basis FROM gw_image_operations WHERE operation_hash = $1", [operationHash(operationId(11))]);
      assert.deepEqual(selected.rows, [{ image_size: "1x1", image_quality: "high", quote_version: matrixVersion, tariff: 50000, budget: 50000, provider_budget_basis: "cap" }]);
      const settledRefusals = await pg.query("SELECT state,provider_refusal_code,provider_cost_nanousd::int AS cost, quote_version FROM gw_image_operations WHERE state='provider_refused_before_dispatch'");
      assert.equal(settledRefusals.rows.length, 2);
      for (const row of settledRefusals.rows) assert.deepEqual(row, { state:"provider_refused_before_dispatch", provider_refusal_code:"no_eligible_model", cost:0, quote_version:preflightVersion });
    } else {
      const selected = rows.get(operationHash(operationId(11)));
      assert.equal(selected.size, "1x1");
      assert.equal(selected.quality, "high");
      assert.equal(selected.quoteVersion, matrixVersion);
      assert.equal(Number(selected.tariff), 50000);
      assert.equal(Number(selected.providerBudget), 50000);
      assert.equal(selected.budgetBasis, "cap");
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
