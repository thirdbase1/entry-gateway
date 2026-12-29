// Native SubQ Snap decisions are not language models or generative output.
export const DECISION_MODEL = "subq-snap-1.3";
export const DECISION_PROTOCOL = "subq-decisions";
export const DECISION_PROVIDER = "subq";
export const DECISION_UPSTREAM_URL = "https://api.subq.ai/v1/systemone";
export const DECISION_CONTEXT_WINDOW = 393_216;
export const DECISION_BODY_LIMIT = 2 * 1024 * 1024;
export const DECISION_RESPONSE_LIMIT = 2 * 1024 * 1024;
// Baseline list prices, not temporary discounts or settled provider invoices.
export const TEXT_TOKEN_NANOUSD = 40;
export const IMAGE_TOKEN_NANOUSD = 80;
const MAX_STATE_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_TOTAL_IMAGE_BYTES = 1_500_000;
const MAX_QUESTIONS = 256;
const MAX_CHOICES = 2500;
const MAX_TOTAL_CHOICES = 8192;
const MAX_DEPTH = 16;
const MAX_JSON_NODES = 30_000;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const OPERATION = /^[A-Za-z0-9_-]{16,128}$/;
const BLOCK_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const plain = v => v !== null && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const keysAre = (o, required, allowed = required) => plain(o) &&
  required.every(k => Object.hasOwn(o, k)) && Object.keys(o).every(k => allowed.includes(k));
const safeName = v => typeof v === "string" && SAFE_NAME.test(v) && !BLOCK_KEYS.has(v);
const boundedText = (v, max = 8000) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const prob = v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const validInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export function decisionUtf8Bytes(value) {
  let n = 0;
  for (const char of value) {
    const c = char.codePointAt(0);
    n += c <= 0x7f ? 1 : c <= 0x7ff ? 2 : c <= 0xffff ? 3 : 4;
  }
  return n;
}
function safeJson(value, depth = 0, count = { n: 0 }) {
  if (++count.n > MAX_JSON_NODES || depth > MAX_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(v => safeJson(v, depth + 1, count));
  return plain(value) && Object.entries(value).every(([k, v]) =>
    !BLOCK_KEYS.has(k) && safeJson(v, depth + 1, count));
}
function exactKeys(a, b) {
  return plain(a) && Object.keys(a).length === b.length && b.every(k => Object.hasOwn(a, k));
}
function imageInfo(image) {
  if (!keysAre(image, ["mediaType", "base64"])) return null;
  const { mediaType, base64 } = image;
  if (!["image/png", "image/jpeg", "image/webp"].includes(mediaType) ||
      typeof base64 !== "string" || base64.length < 12 ||
      base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
      base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  if (padding === 2 && (BASE64.indexOf(base64.at(-3)) & 15) !== 0) return null;
  if (padding === 1 && (BASE64.indexOf(base64.at(-2)) & 3) !== 0) return null;
  const bytes = base64.length * 3 / 4 - padding;
  if (bytes > MAX_IMAGE_BYTES) return null;
  const head = [];
  for (let i = 0; i < Math.min(base64.length, 16); i += 4) {
    const n = (BASE64.indexOf(base64[i]) << 18) | (BASE64.indexOf(base64[i+1]) << 12)
      | (Math.max(0, BASE64.indexOf(base64[i+2])) << 6) | Math.max(0, BASE64.indexOf(base64[i+3]));
    head.push((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }
  const match = mediaType === "image/png" ? [137,80,78,71,13,10,26,10].every((x,i) => head[i] === x)
    : mediaType === "image/jpeg" ? head[0] === 255 && head[1] === 216 && head[2] === 255
    : [82,73,70,70].every((x,i) => head[i] === x) && [87,69,66,80].every((x,i) => head[8+i] === x);
  return match ? bytes : null;
}
export function decisionReserveNano(hasImages) {
  return DECISION_CONTEXT_WINDOW * (hasImages ? IMAGE_TOKEN_NANOUSD : TEXT_TOKEN_NANOUSD);
}
export function parseDecisionUsdNano(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const nano = Math.floor(value * 1_000_000_000);
  return Number.isSafeInteger(nano) && nano > 0 ? nano : null;
}
export function parseDecisionRequest(body, operationId) {
  if (!keysAre(body, ["model", "state", "questions", "max_cost_usd"],
      ["model", "state", "questions", "images", "store", "max_cost_usd"])) return null;
  if (body.model !== DECISION_MODEL || typeof operationId !== "string" || !OPERATION.test(operationId) ||
      (Object.hasOwn(body, "store") && body.store !== false) ||
      !(typeof body.state === "string" || Array.isArray(body.state) || plain(body.state)) ||
      !safeJson(body) || !plain(body.questions)) return null;
  try {
    if (decisionUtf8Bytes(JSON.stringify(body)) > DECISION_BODY_LIMIT ||
        decisionUtf8Bytes(JSON.stringify(body.state)) > MAX_STATE_BYTES) return null;
  } catch { return null; }
  const names = Object.keys(body.questions);
  if (names.length < 1 || names.length > MAX_QUESTIONS) return null;
  let choices = 0;
  for (const name of names) {
    const q = body.questions[name];
    if (!safeName(name) || !keysAre(q, ["type","instructions"], ["type","instructions","criteria"]) ||
        !boundedText(q.instructions)) return null;
    if (q.type === "noul") {
      if (Object.hasOwn(q, "criteria") &&
          (!keysAre(q.criteria, [], ["true","false"]) || !Object.values(q.criteria).every(v => boundedText(v)))) return null;
    } else if (q.type === "choice") {
      if (!plain(q.criteria)) return null;
      const ids = Object.keys(q.criteria);
      if (ids.length < 2 || ids.length > MAX_CHOICES || !ids.every(id =>
          safeName(id) && (q.criteria[id] === null || boundedText(q.criteria[id])))) return null;
      choices += ids.length;
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.length > 10 ||
          !q.criteria.every(v => boundedText(v))) return null;
      choices += q.criteria.length;
    } else return null;
    if (choices > MAX_TOTAL_CHOICES) return null;
  }
  let totalImageBytes = 0;
  if (Object.hasOwn(body, "images")) {
    if (!Array.isArray(body.images) || body.images.length < 1 || body.images.length > MAX_IMAGES) return null;
    for (const img of body.images) {
      const bytes = imageInfo(img);
      if (bytes === null) return null;
      totalImageBytes += bytes;
      if (totalImageBytes > MAX_TOTAL_IMAGE_BYTES) return null;
    }
  }
  const maxCostNano = parseDecisionUsdNano(body.max_cost_usd);
  if (maxCostNano === null) return null;
  const reserveNano = decisionReserveNano(Boolean(body.images?.length));
  if (maxCostNano < reserveNano) return { error: "decision_cost_cap_exceeded", reserveNano };
  return {
    operationId, reserveNano, hasImages: Boolean(body.images?.length), request: {
      model: DECISION_MODEL, state: body.state, questions: body.questions,
      ...(body.images ? { images: body.images } : {}), store: false,
    },
  };
}
export function normalizeDecisionUsage(body, hasImages) {
  if (!plain(body) || body.model !== DECISION_MODEL || !plain(body.usage)) return null;
  const u = body.usage;
  if (!validInt(u.input_tokens, 1, DECISION_CONTEXT_WINDOW) || u.output_tokens !== 0) return null;
  const image = Object.hasOwn(u, "input_tokens_details") ? u.input_tokens_details?.multimodal_tokens?.image : undefined;
  // Provider can omit image breakdown. The exact price is then unknown.
  if ((hasImages && !validInt(image, 1, u.input_tokens)) ||
      (!hasImages && image !== undefined && image !== 0)) return null;
  const imageTokens = hasImages ? image : 0;
  const textTokens = u.input_tokens - imageTokens;
  return {
    usage: { input_tokens: u.input_tokens, output_tokens: 0,
      ...(hasImages ? { input_tokens_details: { multimodal_tokens: { image: imageTokens } } } : {}) },
    costNano: textTokens * TEXT_TOKEN_NANOUSD + imageTokens * IMAGE_TOKEN_NANOUSD,
  };
}
function normalizeProbabilities(p, ids) {
  if (!exactKeys(p, ids) || !ids.every(id => prob(p[id]))) return null;
  const sum = ids.reduce((n, id) => n + p[id], 0);
  if (Math.abs(sum - 1) > 0.02) return null;
  return Object.fromEntries(ids.map(id => [id, p[id]]));
}
export function normalizeDecisionAnswers(body, parsed) {
  const names = Object.keys(parsed.request.questions);
  if (!plain(body) || body.model !== DECISION_MODEL || !exactKeys(body.answers, names)) return null;
  const answers = {};
  for (const name of names) {
    const q = parsed.request.questions[name];
    const a = body.answers[name];
    if (!plain(a) || a.type !== q.type) return null;
    if (q.type === "noul") {
      if (!prob(a.noul)) return null;
      answers[name] = { type: "noul", noul: a.noul };
    } else if (q.type === "choice") {
      const ids = Object.keys(q.criteria);
      const p = normalizeProbabilities(a.probabilities, ids);
      if (!p || !safeName(a.choice) || !ids.includes(a.choice) || !prob(a.confidence) ||
          p[a.choice] < Math.max(...Object.values(p)) - 0.001) return null;
      answers[name] = { type: "choice", choice: a.choice, probabilities: p, confidence: a.confidence };
    } else if (q.type === "score") {
      const ids = q.criteria.map((_,i) => String(i));
      const p = normalizeProbabilities(a.probabilities, ids);
      if (!p || !exactKeys(a.legend, ids) || !ids.every(id => a.legend[id] === q.criteria[Number(id)]) ||
          typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < 0 || a.score > ids.length - 1 ||
          Math.abs(a.score - ids.reduce((sum,id) => sum + Number(id)*p[id], 0)) > 0.05 || !prob(a.confidence)) return null;
      answers[name] = { type: "score", score: a.score,
        legend: Object.fromEntries(ids.map(id => [id, q.criteria[Number(id)]])), probabilities: p, confidence: a.confidence };
    } else return null;
  }
  return answers;
}
export async function readLimitedDecisionResponse(response, isAborted) {
  const length = response.headers.get("content-length");
  if (length && (!/^[0-9]+$/.test(length) || Number(length) > DECISION_RESPONSE_LIMIT)) {
    if (response.body) void response.body.cancel().catch(() => {});
    throw new Error("decision_response_size");
  }
  if (!response.body) throw new Error("decision_response_body");
  const reader = response.body.getReader();
  const chunks = []; let total = 0;
  try {
    for (;;) {
      if (isAborted()) throw new Error("decision_response_aborted");
      const { done, value } = await reader.read();
      if (isAborted()) throw new Error("decision_response_aborted");
      if (done) break;
      total += value.byteLength;
      if (total > DECISION_RESPONSE_LIMIT) throw new Error("decision_response_size");
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0; for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    try { await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}
export function decisionCatalogEntry() {
  return { id: DECISION_MODEL, object: "model", name: "SubQ Snap 1.3", owned_by: DECISION_PROVIDER,
    modelType: "decision", protocols: [DECISION_PROTOCOL], capabilities: ["decision","text-input","image-input"],
    context_window: DECISION_CONTEXT_WINDOW,
    cost: { input: TEXT_TOKEN_NANOUSD/1000, image_input: IMAGE_TOKEN_NANOUSD/1000, output: 0 },
    max_questions: MAX_QUESTIONS, max_choices_per_question: MAX_CHOICES,
    max_total_choices: MAX_TOTAL_CHOICES, max_images: MAX_IMAGES, max_body_bytes: DECISION_BODY_LIMIT,
    required_max_cost_usd: { text: decisionReserveNano(false)/1e9, image: decisionReserveNano(true)/1e9 } };
}

/** Reserve native decisions for their dedicated endpoint, including an
 * accidentally configured language alias or explicit upstream override. */
export function isNativeDecisionRoute(route, aliases = []) {
  const isDecisionModel = value => typeof value === "string" &&
    value.trim().toLowerCase().replace(/:free$/, "").split("/").at(-1) === DECISION_MODEL;
  if (route.protocol === DECISION_PROTOCOL ||
      [route.id, route.upstreamModel, ...aliases].some(isDecisionModel)) return true;
  try {
    const base = String(route.upstreamBaseURL || "").replace(/\/$/, "");
    const path = String(route.upstreamPath || "").replace("{model}", encodeURIComponent(route.upstreamModel || route.id || ""));
    const combined = new URL(base + path);
    return /(?:^|\/)systemone\/?$/i.test(decodeURIComponent(combined.pathname));
  } catch { return false; }
}
