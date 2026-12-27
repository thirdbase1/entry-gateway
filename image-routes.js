// Images are a separate, explicit, versioned-tariff capability. Never infer
// generation from a text model's vision/input capability or token prices.
import { operationHash } from "./image-operation-store.js";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

export const IMAGE_PROTOCOL = "openai-images";
const MAX_PROMPT_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PREFLIGHT_ERROR_BYTES = 64 * 1024;
const MAX_PNG_BYTES = 6 * 1024 * 1024;
const MAX_PIXELS = 16_777_216;
const MAX_DECODED_BYTES = 20 * 1024 * 1024;
const OPAQUE_OPERATION = /^[A-Za-z0-9_-]{16,128}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9/_.:-]{0,127}$/;
const ALLOWED_FIELDS = new Set(["model", "prompt", "n", "size", "quality", "max_cost_usd", "image_quote_version"]);
const QUALITY = new Set(["low", "medium", "high", "standard", "hd", "xhigh", "max"]);
const QUOTE_VERSION = /^[a-f0-9]{64}$/;
const positiveRate = value => usdToMicros(value) !== null && value > 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim() === value && value.length > 0;

// Bound decimal conversion with a round-trip check; no floating point
// multiplication is used for customer billing or pre-dispatch comparisons.
export function usdToMicros(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1000 || Object.is(value, -0)) return null;
  const micros = Math.round(value * 1_000_000);
  return micros / 1_000_000 === value ? micros : null;
}

function dimensions(size) {
  if (typeof size !== "string" || !/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size)) return null;
  const [width, height] = size.split("x").map(Number);
  return width <= 4096 && height <= 4096 && width * height <= MAX_PIXELS ? [width, height] : null;
}

function validBase(base) {
  if (!nonempty(base)) return false;
  try {
    const url = new URL(base);
    const host = url.hostname.toLowerCase();
    // IP literals (including URL-normalized integer/octal IPv4), single
    // label/internal DNS names and non-HTTPS routes cannot be image paths.
    const publicDnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
      && !/\.(?:localhost|local|internal|lan|home|corp|intranet)$/.test(host);
    return url.protocol === "https:" && publicDnsName && !url.username && !url.password && !url.hash && !url.search;
  } catch { return false; }
}

// Matrix rows are explicit size × quality offer combinations; never
// compute a Cartesian product or extrapolate absent prices.
function matrixProblem(route) {
  const matrix = route.image_tariffs;
  if (!Array.isArray(matrix) || matrix.length === 0 || matrix.length > 84) return "invalid image tariff matrix";
  if (!QUALITY.has(route.image_default_quality)) return "invalid default image quality";
  if (!dimensions(route.image_default_size)) return "invalid default image size";
  // Matrix is the sole source of pricing/quality truth. Old fixed controls
  // have no defined inheritance precedence and must not coexist.
  for (const field of ["image_quality", "image_output_estimates_usd", "provider_max_cost_usd", "estimated_provider_cost_usd"]) {
    if (route[field] !== undefined) return "ambiguous fixed and matrix image configuration";
  }
  const conifer = route.image_provider_profile === "conifer";
  const allowed = new Set(["size", "quality", "retail_cost_usd", "image_output_estimate_usd", conifer ? "provider_max_cost_usd" : "estimated_provider_cost_usd"]);
  const pairs = new Set(), sizes = new Set();
  for (const row of matrix) {
    if (!object(row) || Object.keys(row).some(key => !allowed.has(key))) return "invalid image tariff fields";
    if (!dimensions(row.size) || !QUALITY.has(row.quality)) return "invalid image tariff pair";
    const pair = row.size + "|" + row.quality;
    if (pairs.has(pair)) return "duplicate image tariff pair";
    pairs.add(pair); sizes.add(row.size);
    if (!positiveRate(row.retail_cost_usd)) return "positive image retail tariff required";
    const providerBudget = conifer ? row.provider_max_cost_usd : row.estimated_provider_cost_usd;
    if (!positiveRate(providerBudget)) return "positive per-pair provider budget required";
    if (row.image_output_estimate_usd !== undefined &&
        (!positiveRate(row.image_output_estimate_usd) || (conifer && row.image_output_estimate_usd > providerBudget))) return "invalid per-pair output estimate";
  }
  if (sizes.size > 12) return "too many image sizes";
  const defaultPair = matrix.find(row => row.size === route.image_default_size && row.quality === route.image_default_quality);
  if (!defaultPair) return "default image size and quality must be a priced pair";
  // Optional redundancy for operators migrating fixed configs, with strict
  // equality rather than a stale default price or unsupported-size union.
  if (route.cost !== undefined && (!object(route.cost) || Object.keys(route.cost).length !== 1 || route.cost.image !== defaultPair.retail_cost_usd)) return "default cost must equal default priced pair";
  if (route.image_sizes !== undefined && (!Array.isArray(route.image_sizes) || route.image_sizes.length !== sizes.size ||
      new Set(route.image_sizes).size !== sizes.size || route.image_sizes.some(size => !sizes.has(size)))) return "image sizes must match tariff matrix";
  return null;
}

export function imageRouteProblem(route) {
  if (!object(route)) return "route must be an object";
  if (route.protocol !== IMAGE_PROTOCOL) return "explicit image protocol required";
  if (!nonempty(route.id) || !SAFE_ID.test(route.id) || /:free$/i.test(route.id)) return "invalid public model id";
  if (route.enabled !== true && route.enabled !== false) return "explicit enabled flag required";
  if (!nonempty(route.provider) || !SAFE_ID.test(route.provider)) return "invalid provider";
  if (route.name !== undefined && (!nonempty(route.name) || route.name.length > 120)) return "invalid display name";
  if (!validBase(route.upstreamBaseURL)) return "HTTPS upstream base URL required";
  if (!nonempty(route.upstreamModel) || !SAFE_ID.test(route.upstreamModel)) return "invalid upstream model";
  if (typeof route.upstreamApiKeyEnv !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/.test(route.upstreamApiKeyEnv)) return "invalid upstream secret reference";
  if (route.authStyle !== undefined && !["bearer", "x-api-key", "x-goog-api-key"].includes(route.authStyle)) return "unsupported auth style";
  const matrix = route.image_tariffs !== undefined;
  if (matrix) {
    const problem = matrixProblem(route);
    if (problem) return problem;
  } else {
    if (route.image_default_quality !== undefined) return "default quality requires a priced matrix";
    if (!object(route.cost) || Object.keys(route.cost).length !== 1 || !positiveRate(route.cost.image)) return "positive per-image USD tariff required";
    if (!Array.isArray(route.image_sizes) || !route.image_sizes.length || route.image_sizes.length > 12 || route.image_sizes.some(size => !dimensions(size)) || new Set(route.image_sizes).size !== route.image_sizes.length) return "explicit supported image sizes required";
    if (!route.image_sizes.includes(route.image_default_size)) return "default size must be supported";
    if (route.image_output_estimates_usd !== undefined && (!object(route.image_output_estimates_usd) ||
        Object.keys(route.image_output_estimates_usd).length !== route.image_sizes.length ||
        route.image_sizes.some(size => usdToMicros(route.image_output_estimates_usd[size]) === null))) return "invalid provider output estimates";
    if (route.image_quality !== undefined && !QUALITY.has(route.image_quality)) return "invalid fixed image quality";
  }
  if (route.image_response_format !== undefined && route.image_response_format !== "b64_json") return "unsupported response format";
  if (route.image_output_format !== undefined && route.image_output_format !== "png") return "unsupported output format";
  if (route.image_response_format && route.image_output_format) return "ambiguous response format";
  if (route.timeoutMs !== undefined && (!Number.isInteger(route.timeoutMs) || route.timeoutMs < 1 || route.timeoutMs > 240_000)) return "invalid timeout";
  if (route.provider_max_cost_usd !== undefined && (usdToMicros(route.provider_max_cost_usd) === null || route.provider_max_cost_usd <= 0)) return "invalid upstream cost cap";
  // Conifer-specific headers must never be sent to an unrelated reseller or
  // guessed host. No redirects: a provider key must not leave the chosen host.
  if (route.image_provider_profile !== undefined && route.image_provider_profile !== "conifer") return "unknown image provider protocol profile";
  if (route.image_provider_profile === "conifer") {
    const url = new URL(route.upstreamBaseURL);
    if (url.origin !== "https://gateway-api.conifer.build" || url.pathname.replace(/\/$/, "") !== "/v1" || route.authStyle && route.authStyle !== "bearer") return "invalid Conifer endpoint/auth profile";
    if (route.image_response_format || (!matrix && (!route.provider_max_cost_usd || !route.image_quality))) return "Conifer requires upstream cost cap and explicit quality";
    if (route.estimated_provider_cost_usd !== undefined) return "Conifer uses its separate cap/receipt";
  } else {
    if (route.provider_max_cost_usd !== undefined) return "upstream cap not supported by provider profile";
    if (!matrix && !positiveRate(route.estimated_provider_cost_usd)) return "positive separate provider cost estimate required";
  }
  // Explicitly disallow route controls with undefined image charging semantics.
  for (const key of ["aliases", "pricing_schedule", "billingMultiplier", "headers", "upstreamPath"]) {
    if (route[key] !== undefined) return "unsupported image route control";
  }
  return null;
}

export function parseImageRoutes(raw, onProblem = () => {}) {
  if (!raw) return [];
  let input;
  try { input = JSON.parse(raw); } catch { onProblem("invalid JSON"); return []; }
  if (!Array.isArray(input)) { onProblem("expected route array"); return []; }
  if (input.length > 256) { onProblem("too many image routes"); return []; }
  const counts = new Map();
  for (const route of input) if (nonempty(route?.id)) counts.set(route.id, (counts.get(route.id) ?? 0) + 1);
  return input.filter((route, index) => {
    const problem = imageRouteProblem(route) || (counts.get(route?.id) !== 1 ? "duplicate model id" : null);
    if (problem) { onProblem(problem, index); return false; }
    return true;
  });
}

const sortKey = row => row.size + "|" + row.quality;
const rowOrder = (a, b) => sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0;
const pricedRows = route => [...route.image_tariffs].sort(rowOrder);

export function imageQuoteVersion(route) {
  if (!route.image_tariffs) return null;
  // Fixed field order, ASCII tuple ordering, integer monetary amounts.
  // Bind private dispatch policy as well as public retail offers without
  // exposing cap values or credential material. Any policy/price drift
  // invalidates an old authorization before a durable claim or upstream call.
  const canonical = [
    "entry-image-quote-v1", route.id, route.provider, route.upstreamBaseURL,
    route.upstreamModel, route.authStyle ?? "bearer",
    route.image_provider_profile ?? null, route.image_response_format ?? null,
    route.image_output_format ?? null, route.image_default_size, route.image_default_quality,
    ...pricedRows(route).map(row => [
      row.size, row.quality, usdToMicros(row.retail_cost_usd),
      usdToMicros(row.provider_max_cost_usd), usdToMicros(row.estimated_provider_cost_usd),
      usdToMicros(row.image_output_estimate_usd),
    ]),
  ];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function imageCatalogEntry(route) {
  // No provider address, key refs, internal options, or cap disclosed.
  const common = {
    id: route.id,
    object: "model",
    name: route.name || route.id,
    owned_by: route.provider,
    modelType: "image",
    protocols: [IMAGE_PROTOCOL],
  };
  if (!route.image_tariffs) {
    return {
      ...common, cost: { image: route.cost.image },
      image_sizes: [...route.image_sizes],
      image_default_size: route.image_default_size,
      ...(route.image_quality ? { image_quality: route.image_quality } : {}),
    };
  }
  const rows = pricedRows(route);
  const selectedDefault = rows.find(row => row.size === route.image_default_size && row.quality === route.image_default_quality);
  return {
    ...common, cost: { image: selectedDefault.retail_cost_usd },
    image_sizes: [...new Set(rows.map(row => row.size))],
    image_qualities: [...new Set(rows.map(row => row.quality))],
    image_default_size: route.image_default_size,
    image_default_quality: route.image_default_quality,
    image_quote_version: imageQuoteVersion(route),
    image_tariffs: rows.map(row => ({ size: row.size, quality: row.quality, cost_usd: row.retail_cost_usd })),
  };
}

// Resolve exactly once before claiming an operation. Internal snapshots are
// carried through the upstream body, selected provider cap, metering and
// receipt; no downstream helper may independently substitute defaults or cap.
export function resolveImageQuote(route, request) {
  const size = request.size ?? route.image_default_size;
  if (!route.image_tariffs) {
    if (!route.image_sizes.includes(size)) return { error: "unsupported_image_size" };
    if (request.quality !== undefined && request.quality !== route.image_quality) return { error: "unsupported_image_quality" };
    const tariffMicros = usdToMicros(route.cost.image);
    if (request.imageQuoteVersion !== undefined || request.maxMicros !== tariffMicros) return { error: "image_price_changed" };
    return {
      size, quality: route.image_quality ?? null, tariffMicros, version: null,
      providerBudgetMicros: usdToMicros(route.provider_max_cost_usd ?? route.estimated_provider_cost_usd),
      providerBudgetBasis: route.image_provider_profile === "conifer" ? "cap" : "estimate",
    };
  }
  const version = imageQuoteVersion(route);
  const quality = request.quality ?? route.image_default_quality;
  const row = route.image_tariffs.find(row => row.size === size && row.quality === quality);
  if (!row) return { error: "unsupported_image_tariff" };
  const tariffMicros = usdToMicros(row.retail_cost_usd);
  if (request.imageQuoteVersion !== version || request.maxMicros !== tariffMicros) return { error: "image_price_changed" };
  return {
    size, quality, tariffMicros, version,
    providerBudgetMicros: usdToMicros(row.provider_max_cost_usd ?? row.estimated_provider_cost_usd),
    providerBudgetBasis: route.image_provider_profile === "conifer" ? "cap" : "estimate",
  };
}

export function parseImageRequest(body, operationId) {
  if (!object(body) || Object.keys(body).some(key => !ALLOWED_FIELDS.has(key))) return null;
  if (typeof operationId !== "string" || !OPAQUE_OPERATION.test(operationId)) return null;
  if (typeof body.model !== "string" || !SAFE_ID.test(body.model)) return null;
  if (typeof body.prompt !== "string" || !body.prompt.trim() || Buffer.byteLength(body.prompt, "utf8") > MAX_PROMPT_BYTES) return null;
  if (body.n !== undefined && body.n !== 1) return null;
  if (body.size !== undefined && !dimensions(body.size)) return null;
  if (body.quality !== undefined && !QUALITY.has(body.quality)) return null;
  if (body.image_quote_version !== undefined && (typeof body.image_quote_version !== "string" || !QUOTE_VERSION.test(body.image_quote_version))) return null;
  const maxMicros = usdToMicros(body.max_cost_usd);
  if (maxMicros === null || maxMicros <= 0) return null;
  return { model: body.model, prompt: body.prompt, size: body.size, quality: body.quality, imageQuoteVersion: body.image_quote_version, maxMicros, operationId };
}

export function parseImageStatusRequest(body, operationId) {
  const keys = ["model", "size", "quality", "image_quote_version", "max_cost_usd"];
  if (!object(body) || Object.keys(body).length !== keys.length || Object.keys(body).some(key => !keys.includes(key))) return null;
  if (typeof operationId !== "string" || !OPAQUE_OPERATION.test(operationId) ||
      typeof body.model !== "string" || !SAFE_ID.test(body.model) || !dimensions(body.size) ||
      !QUALITY.has(body.quality) || typeof body.image_quote_version !== "string" || !QUOTE_VERSION.test(body.image_quote_version)) return null;
  const tariffMicros = usdToMicros(body.max_cost_usd);
  if (tariffMicros === null || tariffMicros <= 0) return null;
  return { operationId, model: body.model, size: body.size, quality: body.quality, version: body.image_quote_version, tariffMicros };
}

export function imagePreflightReceipt({ operationId, model, size, quality, version, tariffMicros }, requestId) {
  return {
    id: requestId, operation_id: operationId, model, size, quality,
    image_quote_version: version, quoted_cost_usd: tariffMicros / 1_000_000,
    status: "provider_refused_before_dispatch", usage: { images: 0, cost_usd: 0 },
  };
}

export function imageUpstreamRequest(route, request, secret, quote = resolveImageQuote(route, request)) {
  if (quote.error) throw new Error("invalid_image_quote");
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  const auth = route.authStyle ?? "bearer";
  if (auth === "bearer") headers.Authorization = `Bearer ${secret}`;
  else headers[auth] = secret;
  const body = { model: route.upstreamModel, prompt: request.prompt, n: 1, size: quote.size };
  if (quote.quality) body.quality = quote.quality;
  if (route.image_response_format) body.response_format = route.image_response_format;
  if (route.image_output_format) body.output_format = route.image_output_format;
  if (route.image_provider_profile === "conifer") {
    // Stable globally unique caller operation key, independent of gateway
    // credential rotation, payload, model or deployment.
    // This is upstream dedupe only. Entry must own durable pre-dispatch claim
    // and not replay on unknown outcomes (Conifer may reject large replays).
    headers["Idempotency-Key"] = operationHash(request.operationId);
    headers["x-conifer-max-cost-nanousd"] = String(quote.providerBudgetMicros * 1000);
  }
  return { url: route.upstreamBaseURL.replace(/\/$/, "") + "/images/generations", headers, body };
}

// Read bounded bytes even for chunked responses. Never fetch URL-only images,
// follow redirects, copy provider response headers/errors, or parse unbounded
// JSON. The base64/PNG validation is independent of provider usage fields.
// Affirmative financial evidence cannot use JSON.parse's last-key-wins
// semantics. Scan actual JSON grammar, decode keys with JSON.parse (including
// escapes), reject duplicate/unsafe keys at every object level, then parse.
// The refusal stream is already bounded to 64 KiB; depth is bounded too.
export function parseStrictRefusalJson(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  let at = 0;
  const fail = () => { throw new Error("invalid_refusal_json"); };
  const white = () => { while (/[\x20\t\r\n]/.test(text[at] || "")) at++; };
  const string = () => {
    if (text[at] !== '"') fail();
    const start = at++;
    while (at < text.length) {
      if (text[at] === '"') { at++; return JSON.parse(text.slice(start, at)); }
      if (text[at] === "\\") at++;
      at++;
    }
    fail();
  };
  const value = depth => {
    if (depth > 64) fail();
    white();
    if (text[at] === "{") {
      at++; white();
      const seen = new Set();
      if (text[at] === "}") { at++; return; }
      while (true) {
        white();
        const key = string();
        if (seen.has(key) || ["__proto__", "constructor", "prototype"].includes(key)) fail();
        seen.add(key);
        white(); if (text[at++] !== ":") fail();
        value(depth + 1); white();
        const separator = text[at++];
        if (separator === "}") return;
        if (separator !== ",") fail();
      }
    }
    if (text[at] === "[") {
      at++; white();
      if (text[at] === "]") { at++; return; }
      while (true) {
        value(depth + 1); white();
        const separator = text[at++];
        if (separator === "]") return;
        if (separator !== ",") fail();
      }
    }
    if (text[at] === '"') { string(); return; }
    const primitive = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
    primitive.lastIndex = at;
    if (!primitive.exec(text)) fail();
    at = primitive.lastIndex;
  };
  value(0); white();
  if (at !== text.length) fail();
  return JSON.parse(text);
}

export async function readLimitedImageResponse(response, aborted, maxBytes = MAX_RESPONSE_BYTES, strict = false) {
  const declared = response.headers.get("content-length");
  const body = response.body;
  if (!body) throw new Error("empty_response");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    void body.cancel().catch(() => {});
    throw new Error("response_too_large");
  }
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  let complete = false;
  try {
    do {
      if (aborted()) throw new Error("aborted");
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      length += value.byteLength;
      if (length > maxBytes) throw new Error("response_too_large");
      chunks.push(value);
    } while (true);
    if (aborted()) throw new Error("aborted");
    const bytes = Buffer.concat(chunks, length);
    return strict ? parseStrictRefusalJson(bytes) : JSON.parse(bytes.toString("utf8"));
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
  let c = initial;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer, from, to) {
  let crc = 0xffffffff;
  for (let i = from; i < to; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Validate the actual compressed scanlines, not just a plausible container.
// V1 accepts noninterlaced 8-bit grayscale, RGB, grayscale+alpha, and RGBA
// static PNGs. Bound scanline inflation in the decoder itself to prevent
// decompression bombs; verify exact zlib stream length and filter bytes.
export function validPngBase64(value, size) {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(MAX_PNG_BYTES / 3) * 4) return false;
  if (value.length % 4 !== 0) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > MAX_PNG_BYTES || bytes.length < 57 || bytes.toString("base64") !== value || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return false;
  let offset = 8, count = 0, dataStarted = false, dataClosed = false, rowBytes = 0, scanlineBytes = 0;
  const dataChunks = [];
  const expected = dimensions(size);
  if (!expected) return false;
  while (offset + 12 <= bytes.length && ++count <= 8192) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(bytes, offset + 4, end - 4) !== bytes.readUInt32BE(end - 4)) return false;
    if (count === 1) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = bytes.readUInt32BE(offset + 8), height = bytes.readUInt32BE(offset + 12);
      if (width !== expected[0] || height !== expected[1]) return false;
      const depth = bytes[offset + 16], color = bytes[offset + 17];
      const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[color];
      if (depth !== 8 || !channels || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] !== 0) return false;
      rowBytes = 1 + width * channels;
      scanlineBytes = rowBytes * height;
      if (scanlineBytes > MAX_DECODED_BYTES) return false;
    } else if (type === "IDAT") {
      if (dataClosed) return false;
      dataStarted = true;
      if (length) dataChunks.push(bytes.subarray(offset + 8, end - 4));
    } else if (type === "IEND") {
      if (length !== 0 || !dataChunks.length || end !== bytes.length) return false;
      try {
        const compressed = Buffer.concat(dataChunks);
        const { buffer, engine } = inflateSync(compressed, { info: true, maxOutputLength: scanlineBytes });
        if (buffer.length !== scanlineBytes || engine.bytesWritten !== compressed.length) return false;
        for (let row = 0; row < scanlineBytes; row += rowBytes) if (buffer[row] > 4) return false;
        return true;
      } catch { return false; }
    } else {
      // No duplicate IHDR, indexed palette, APNG animation, or unknown
      // critical chunks. Other ancillary chunks are structurally checked
      // and never interpreted by the gateway.
      if (type[0] === type[0].toUpperCase() || ["acTL", "fcTL", "fdAT"].includes(type)) return false;
      if (dataStarted) dataClosed = true;
    }
    offset = end;
  }
  return false;
}

export function normalizeImageResponse(body, route, request, requestId, now = Date.now(), maxBase64Chars = Math.ceil(MAX_PNG_BYTES / 3) * 4, quote = resolveImageQuote(route, request)) {
  if (quote.error) return null;
  if (!object(body) || !Array.isArray(body.data) || body.data.length !== 1 || !object(body.data[0])) return null;
  // Providers need not echo every request field, but explicit response
  // contradictions must not turn a low-quality/other-model result into a
  // high-quality priced receipt. Conifer model attestation is separate and
  // canonical (provider-native body model may be a versioned alias).
  if (body.quality !== undefined && quote.quality !== null && body.quality !== quote.quality) return null;
  if (body.size !== undefined && body.size !== quote.size) return null;
  if (body.output_format !== undefined && body.output_format !== "png") return null;
  if (route.image_provider_profile !== "conifer" && body.model !== undefined && body.model !== route.upstreamModel) return null;
  const b64 = body.data[0].b64_json;
  if (typeof b64 !== "string" || b64.length > maxBase64Chars || !validPngBase64(b64, quote.size)) return null;
  return {
    id: requestId,
    operation_id: request.operationId,
    model: request.model,
    created: Math.floor(now / 1000),
    data: [{ b64_json: b64 }],
    ...(quote.version ? { size: quote.size, quality: quote.quality, image_quote_version: quote.version } : {}),
    usage: { images: 1, cost_usd: quote.tariffMicros / 1_000_000 },
  };
}

// Current canonical Conifer gateway docs define no_eligible_model (HTTP
// 422, OpenAI invalid_request_error) as pre-dispatch eligibility refusal,
// including the per-request worst-case list-price cap or lack of an allowed
// host. They do not define a separate structured reason for price vs policy.
// Trust only the documented complete envelope on the exact configured
// canonical endpoint, with matching request ID and no contrary evidence.
// Older Conifer docs on other endpoint/SDK versions describe 402 ceiling
// errors; intentionally do NOT accept that different protocol as proof.
export async function coniferPreflightRefusal(response, route, quote, aborted) {
  if (response.status !== 422 || route.image_provider_profile !== "conifer" ||
      !quote?.version || quote.providerBudgetBasis !== "cap" || quote.providerBudgetMicros <= 0) return null;
  const url = new URL(route.upstreamBaseURL);
  if (url.origin !== "https://gateway-api.conifer.build" || url.pathname.replace(/\/$/, "") !== "/v1") return null;
  const header = name => response.headers.get(name);
  if (header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  const id = header("x-conifer-request-id");
  if (typeof id !== "string" || !/^req_[0-9A-HJKMNP-TV-Z]{26}$/i.test(id)) return null;
  for (const alias of ["x-request-id", "request-id"]) if (header(alias) !== null && header(alias) !== id) return null;
  const cost = header("x-conifer-cost-nanousd");
  if (cost !== null && cost !== "0") return null;
  const replay = header("x-conifer-replayed");
  if (replay !== null && replay !== "false") return null;
  // These are answer/replay/commit evidence, not a pristine refusal.
  for (const contrary of ["x-conifer-replay-of", "x-conifer-model", "x-conifer-effective-model",
    "x-conifer-router", "x-conifer-own-key", "x-conifer-keepalive", "x-conifer-list-cost-nanousd"]) {
    if (header(contrary) !== null) return null;
  }
  const requestedModel = header("x-conifer-requested-model");
  if (requestedModel !== null && requestedModel !== route.upstreamModel) return null;
  let body;
  try { body = await readLimitedImageResponse(response, aborted, MAX_PREFLIGHT_ERROR_BYTES, true); }
  catch { return null; }
  // Unknown envelope shapes are uncertain, not zero. Never persist/copy the
  // provider's message, quote figures, details or raw JSON.
  if (!object(body) || Object.keys(body).length !== 1 || !object(body.error)) return null;
  const e = body.error;
  if (Object.keys(e).length !== 4 || Object.keys(e).some(key => !["type", "code", "message", "request_id"].includes(key)) ||
      e.type !== "invalid_request_error" || e.code !== "no_eligible_model" ||
      e.request_id !== id || typeof e.message !== "string" || !e.message.trim()) return null;
  return { requestId: id, costNano: 0, code: "no_eligible_model" };
}

// Cost and receipt evidence from the explicitly configured canonical
// Conifer endpoint only. A slow whole response may lack cost in its headers;
// the documented router.cost_nanousd body is then accepted only when its
// served catalog model matches the request. Conflicting evidence is unknown.
const parseNano = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000 ? value : null;
export function coniferEvidence(response, route, body, quote) {
  if (route.image_provider_profile !== "conifer") return { requestId: null, costNano: null, incompatible: false };
  const raw = response.headers.get("x-conifer-cost-nanousd");
  const headerCost = typeof raw === "string" && /^\d{1,13}$/.test(raw) ? parseNano(Number(raw)) : null;
  const served = body?.router?.served?.model;
  const namedModel = response.headers.get("x-conifer-model");
  const legacyModel = response.headers.get("x-conifer-effective-model");
  const replay = response.headers.get("x-conifer-replayed") === "true";
  const incompatibleModel = (namedModel !== null && namedModel !== route.upstreamModel) ||
    (legacyModel !== null && legacyModel !== route.upstreamModel) ||
    (typeof served === "string" && served !== route.upstreamModel);
  const bodyCost = served === route.upstreamModel ? parseNano(body?.router?.cost_nanousd) : null;
  const conflictingCost = headerCost !== null && bodyCost !== null && headerCost !== bodyCost;
  const costNano = replay || incompatibleModel || conflictingCost ? null : headerCost ?? bodyCost;
  const budget = quote?.providerBudgetMicros ?? usdToMicros(route.provider_max_cost_usd);
  const capViolation = budget === null || (costNano !== null && costNano > budget * 1000);
  const rawId = response.headers.get("x-conifer-request-id");
  const requestId = typeof rawId === "string" && /^req_[0-9A-HJKMNP-TV-Z]{26}$/i.test(rawId) ? rawId : null;
  const verified = requestId !== null && (namedModel === route.upstreamModel || legacyModel === route.upstreamModel || served === route.upstreamModel);
  return {
    requestId,
    costNano,
    incompatible: replay || incompatibleModel || conflictingCost || capViolation || (body !== undefined && !verified),
  };
}
