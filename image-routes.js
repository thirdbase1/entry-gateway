// Images are a separate, explicit, fixed-tariff capability. Never infer
// generation from a text model's vision/input capability or token prices.
import { operationHash } from "./image-operation-store.js";
import { inflateSync } from "node:zlib";

export const IMAGE_PROTOCOL = "openai-images";
const MAX_PROMPT_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PNG_BYTES = 6 * 1024 * 1024;
const MAX_PIXELS = 16_777_216;
const MAX_DECODED_BYTES = 20 * 1024 * 1024;
const OPAQUE_OPERATION = /^[A-Za-z0-9_-]{16,128}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9/_.:-]{0,127}$/;
const ALLOWED_FIELDS = new Set(["model", "prompt", "n", "size", "max_cost_usd"]);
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
  if (!object(route.cost) || Object.keys(route.cost).length !== 1 || usdToMicros(route.cost.image) === null || route.cost.image <= 0) return "positive per-image USD tariff required";
  if (!Array.isArray(route.image_sizes) || !route.image_sizes.length || route.image_sizes.length > 12 || route.image_sizes.some(size => !dimensions(size)) || new Set(route.image_sizes).size !== route.image_sizes.length) return "explicit supported image sizes required";
  if (!route.image_sizes.includes(route.image_default_size)) return "default size must be supported";
  if (route.image_output_estimates_usd !== undefined && (!object(route.image_output_estimates_usd) ||
      Object.keys(route.image_output_estimates_usd).length !== route.image_sizes.length ||
      route.image_sizes.some(size => usdToMicros(route.image_output_estimates_usd[size]) === null))) return "invalid provider output estimates";
  if (route.image_quality !== undefined && !["low", "medium", "high", "standard", "hd", "xhigh", "max"].includes(route.image_quality)) return "invalid fixed image quality";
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
    if (!route.provider_max_cost_usd || !route.image_quality || route.image_response_format) return "Conifer requires upstream cost cap and fixed quality";
    if (route.estimated_provider_cost_usd !== undefined) return "Conifer uses its separate cap/receipt";
  } else {
    if (route.provider_max_cost_usd !== undefined) return "upstream cap not supported by provider profile";
    if (usdToMicros(route.estimated_provider_cost_usd) === null || route.estimated_provider_cost_usd <= 0) return "positive separate provider cost estimate required";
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

export function imageCatalogEntry(route) {
  // Do not expose any upstream address, key env name, internal options or
  // provider cost cap to inference clients.
  return {
    id: route.id,
    object: "model",
    name: route.name || route.id,
    owned_by: route.provider,
    modelType: "image",
    protocols: [IMAGE_PROTOCOL],
    cost: { image: route.cost.image },
    image_sizes: [...route.image_sizes],
    image_default_size: route.image_default_size,
    ...(route.image_quality ? { image_quality: route.image_quality } : {}),
  };
}

export function parseImageRequest(body, operationId) {
  if (!object(body) || Object.keys(body).some(key => !ALLOWED_FIELDS.has(key))) return null;
  if (typeof operationId !== "string" || !OPAQUE_OPERATION.test(operationId)) return null;
  if (typeof body.model !== "string" || !SAFE_ID.test(body.model)) return null;
  if (typeof body.prompt !== "string" || !body.prompt.trim() || Buffer.byteLength(body.prompt, "utf8") > MAX_PROMPT_BYTES) return null;
  if (body.n !== undefined && body.n !== 1) return null;
  if (body.size !== undefined && !dimensions(body.size)) return null;
  const maxMicros = usdToMicros(body.max_cost_usd);
  if (maxMicros === null || maxMicros <= 0) return null;
  return { model: body.model, prompt: body.prompt, size: body.size, maxMicros, operationId };
}

export function imageUpstreamRequest(route, request, secret) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  const auth = route.authStyle ?? "bearer";
  if (auth === "bearer") headers.Authorization = `Bearer ${secret}`;
  else headers[auth] = secret;
  const body = { model: route.upstreamModel, prompt: request.prompt, n: 1, size: request.size ?? route.image_default_size };
  if (route.image_quality) body.quality = route.image_quality;
  if (route.image_response_format) body.response_format = route.image_response_format;
  if (route.image_output_format) body.output_format = route.image_output_format;
  if (route.image_provider_profile === "conifer") {
    // Stable globally unique caller operation key, independent of gateway
    // credential rotation, payload, model or deployment.
    // This is upstream dedupe only. Entry must own durable pre-dispatch claim
    // and not replay on unknown outcomes (Conifer may reject large replays).
    headers["Idempotency-Key"] = operationHash(request.operationId);
    headers["x-conifer-max-cost-nanousd"] = String(usdToMicros(route.provider_max_cost_usd) * 1000);
  }
  return { url: route.upstreamBaseURL.replace(/\/$/, "") + "/images/generations", headers, body };
}

// Read bounded bytes even for chunked responses. Never fetch URL-only images,
// follow redirects, copy provider response headers/errors, or parse unbounded
// JSON. The base64/PNG validation is independent of provider usage fields.
export async function readLimitedImageResponse(response, aborted) {
  const declared = response.headers.get("content-length");
  const body = response.body;
  if (!body) throw new Error("empty_response");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES)) {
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
      if (length > MAX_RESPONSE_BYTES) throw new Error("response_too_large");
      chunks.push(value);
    } while (true);
    if (aborted()) throw new Error("aborted");
    return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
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
    const type = bytes.toString("ascii", offset + 4, offset + 8);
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

export function normalizeImageResponse(body, route, request, requestId, now = Date.now(), maxBase64Chars = Math.ceil(MAX_PNG_BYTES / 3) * 4) {
  if (!object(body) || !Array.isArray(body.data) || body.data.length !== 1 || !object(body.data[0])) return null;
  const b64 = body.data[0].b64_json;
  if (typeof b64 !== "string" || b64.length > maxBase64Chars || !validPngBase64(b64, request.size ?? route.image_default_size)) return null;
  return {
    id: requestId,
    operation_id: request.operationId,
    model: request.model,
    created: Math.floor(now / 1000),
    data: [{ b64_json: b64 }],
    usage: { images: 1, cost_usd: usdToMicros(route.cost.image) / 1_000_000 },
  };
}

// Cost and receipt evidence from the explicitly configured canonical
// Conifer endpoint only. A slow whole response may lack cost in its headers;
// the documented router.cost_nanousd body is then accepted only when its
// served catalog model matches the request. Conflicting evidence is unknown.
const parseNano = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000 ? value : null;
export function coniferEvidence(response, route, body) {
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
  const capViolation = costNano !== null && costNano > usdToMicros(route.provider_max_cost_usd) * 1000;
  const rawId = response.headers.get("x-conifer-request-id");
  const requestId = typeof rawId === "string" && /^req_[0-9A-HJKMNP-TV-Z]{26}$/i.test(rawId) ? rawId : null;
  const verified = requestId !== null && (namedModel === route.upstreamModel || legacyModel === route.upstreamModel || served === route.upstreamModel);
  return {
    requestId,
    costNano,
    incompatible: replay || incompatibleModel || conflictingCost || capViolation || (body !== undefined && !verified),
  };
}
