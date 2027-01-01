import express from "express";
import { createLocalIngress as createNativeIngress, OUTPUT_CAP as NATIVE_INGRESS_OUTPUT_CAP, authenticateIngress, closeRejectedIngressInput } from "./v2/local-ingress-adapter.js";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  recordRequest,
  recordUpstreamError,
  recordBreakerFailure,
  recordBreakerSuccess,
  isCircuitOpen,
  getMetricsSnapshot,
  getAllCircuitBreakers,
  beginActiveLease,
  endActiveLease,
  countActiveLeases,
  getDailySpendUsd,
  flushPendingWrites,
  scheduleWindowFlush,
  CB_COOLDOWN_MS,
  usingDb,
} from "./metrics-store.js";
import { evaluateSpendLimit, secondsUntilNextWatMidnight } from "./spend-guard.js";
import { getOrCreateCachedContent } from "./gemini-cache.js";
import { createUpstreamAbort, waitForResponseDrain } from "./upstream-abort.js";
import { createStreamOutcome, MAX_SSE_EVENT_CHARS } from "./stream-outcome.js";
import { createSseLineDecoder } from "./sse-line-decoder.js";
import { nonstreamFailure } from "./nonstream-outcome.js";
import { validateStartupConfig } from "./config-validation.js";
import { applyTimeTier, nextPricingBoundaryMs, scheduleOfRoute, tierNameOf } from "./pricing-schedule.js";
import { aggregateReasoningMetadata, applyReasoningConfig } from "./reasoning.js";
import {
  IMAGE_PROTOCOL, parseImageRoutes, imageCatalogEntry, parseImageRequest, resolveImageQuote,
  imageUpstreamRequest, readLimitedImageResponse, normalizeImageResponse,
  coniferEvidence, coniferPreflightRefusal, imagePreflightReceipt, parseImageStatusRequest,
} from "./image-routes.js";
import {
  imageStoreConfigured, claimImageOperation, settleImageOperation,
  settleImagePreflightRefusal, lookupImagePreflightRefusal,
} from "./image-operation-store.js";
import { DECISION_BODY_LIMIT, isNativeDecisionRoute } from "./decision-routes.js";
import { createDecisionHandler, decisionCatalogHandler } from "./decision-handler.js";
import {
  buildRouteEvidenceRegistry, routeEvidenceForTariff, ROUTE_EVIDENCE_HEADERS,
  setRouteEvidenceHeaders,
} from "./route-evidence.js";


// Explicit legacy local fixture import only. Staged native runtime requires
// its separate opt-in flag and trusted server bootstrap below.
const LOCAL_V2_REGISTRY = process.env.NODE_ENV === "test" && typeof import.meta.url === "string" && import.meta.url.endsWith("?entry-gateway-v2-registry");
const createRouteRegistry = LOCAL_V2_REGISTRY ? (await import("./v2/route-registry.js")).createRouteRegistry : null;
const forwardNativeResponse = LOCAL_V2_REGISTRY ? (await import("./v2/native-response.js")).forwardNativeResponse : null;
const nativeRequest = LOCAL_V2_REGISTRY ? await import("./v2/native-request.js") : null;
const v2Snapshots = new WeakMap();

// Cloudflare Workers detection: on Workers the Node http server is provided
// by cloudflare:node's httpServerHandler (see worker.js), process.env is
// populated from Worker secrets/vars, and long-lived process features
// (undici Agent pool, app.listen, setInterval) do not apply.
const IS_WORKERS = process.env.RUNTIME === "cloudflare" || (typeof navigator !== "undefined" && /Cloudflare-Workers/i.test(navigator.userAgent || ""));
const LOCAL_V2_INGRESS = LOCAL_V2_REGISTRY && !IS_WORKERS && process.env.GATEWAY_V2_LOCAL_INGRESS_OWNERSHIP === "1";
const localIngressModule = LOCAL_V2_INGRESS ? await import("./v2/local-ingress-adapter.js") : null;
let localIngress = null;
export const localIngressSnapshot = () => localIngress?.snapshot() ?? null;


// ─── Upstream connection pooling (load) ──────────────────────────────────────
// Node's global fetch defaults to a small per-origin pool (~10 connections).
// Behind a long-lived Rimbra process serving many concurrent SSE streams to
// a handful of providers, that cap queues requests behind each other even
// when the provider could take more. Install a larger pooled dispatcher.
// undici is a declared dependency specifically for this: dynamic require of
// the builtin is not available across Node builds we support (verified:
// MODULE_NOT_FOUND on local Node 24), so we import the package and ALWAYS
// fail soft to Node's default agent if it is somehow unavailable — pooling
// is an optimization, never a boot blocker. Operators can tune/disable:
//   UPSTREAM_POOL_CONNECTIONS (default 128 per origin)
//   UPSTREAM_POOL_KEEPALIVE_MS (default 4000)
//   UPSTREAM_POOL_DISABLE=1
export const UPSTREAM_POOL = await (async () => {
  if (IS_WORKERS) return { installed: false, reason: "cloudflare-workers" };
  if (process.env.UPSTREAM_POOL_DISABLE === "1") return { installed: false, reason: "disabled" };
  const connections = Math.max(1, Number(process.env.UPSTREAM_POOL_CONNECTIONS || 128));
  const keepAliveTimeout = Math.max(0, Number(process.env.UPSTREAM_POOL_KEEPALIVE_MS || 4000));
  try {
    const { Agent, setGlobalDispatcher } = await import("undici");
    if (typeof Agent !== "function" || typeof setGlobalDispatcher !== "function") {
      return { installed: false, reason: "undici-shape" };
    }
    setGlobalDispatcher(new Agent({ connections, keepAliveTimeout, keepAliveMaxTimeout: 600_000 }));
    return { installed: true, connections, keepAliveTimeout };
  } catch (e) {
    console.error(JSON.stringify({ type: "upstream_pool_fallback", error: e instanceof Error ? e.message : String(e) }));
    return { installed: false, reason: "undici-unavailable" };
  }
})();

const app = express();
// Vercel (and most PaaS) terminate TLS upstream and forward to this
// process over plain HTTP, setting X-Forwarded-Proto: https. Without
// trusting the proxy, Express's req.protocol always reports "http" even
// on a real https:// request -- which made the /admin auto-inject below
// emit an http:// gateway-url, and a browser on the https admin page
// mixed-content-blocks any fetch() to a plain http:// URL (shows up as
// yet another opaque "Failed to fetch").
app.set("trust proxy", true);

// Every response carries a gateway request id (rule.md rule 10). This runs
// FIRST, before express.json(), so even a 400 from body parsing or a 413 from
// the size limit -- both of which are raised by the parser itself, before any
// later middleware or route handler ever runs -- still carries a correlation
// id the operator can grep for. Previously only handle()'s success/502 paths
// set the header, so every rejected request arrived with no id at all.
let requestIdCounter = 0;
app.use((req, res, next) => {
  // Monotonic per-process counter + timestamp: cheaper than Math.random()
  // on the hot path and still unique within a process lifetime. Format
  // stays `gw_<ms>_<token>` so log greps and the header contract clients
  // already see are unchanged.
  requestIdCounter = (requestIdCounter + 1) >>> 0;
  const id = `gw_${Date.now()}_${requestIdCounter.toString(36).padStart(6, "0")}`;
  res.locals.requestId = id;
  res.locals.requestStartedAt = Date.now();
  res.setHeader("x-gateway-request-id", id);
  // Private, paid binary output and all its errors must never be cached.
  if (isImagePath(req) || isDecisionPath(req)) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Should-Retry", "false");
  }
  next();
});

// On Cloudflare Workers, Express 4's body-parser pulls in iconv-lite, whose
// require("./streams") breaks inside workerd at module load. Use a tiny
// dependency-free parser there with the same contract (JSON object/array,
// text/* as string, 25mb cap, 400 on malformed JSON). Node keeps express.json.
const WORKERS_BODY_LIMIT = 25 * 1024 * 1024;
const IMAGE_BODY_LIMIT = 32 * 1024;
const V2_NATIVE_BODY_LIMIT = 256 * 1024;
let workerV2Bootstrap = null;
const v2RuntimeEnabled = () => process.env.GATEWAY_V2_RUNTIME_ENABLED === "1" || workerV2Bootstrap?.enabled() === true;
// The Worker installs only a trusted hook, never performs startup outside
// the authenticated native route. Node's explicit installation is unchanged.
export function installCloudflareV2Bootstrap(bootstrap) {
  if(!IS_WORKERS||workerV2Bootstrap||typeof bootstrap?.enabled!=="function"||typeof bootstrap?.ensure!=="function")throw Error("invalid_worker_v2_bootstrap");
  workerV2Bootstrap=bootstrap;
}
const v2NativePath = req => v2RuntimeEnabled() && req.method === "POST" && /^(?:\/v1\/(?:chat\/completions|responses|messages)|\/v1beta\/models\/[^/]+)\/?$/i.test(String(req.path || ""));
const isImagePath = req => ["/v1/images/generations", "/v1/images/operation-status"].includes(String(req.path || "").replace(/\/+$/, "").toLowerCase());
const isDecisionPath = req => ["/v1/systemone", "/v1/decision-models"].includes(String(req.path || "").replace(/\/+$/, "").toLowerCase());
function workersBodyParser() {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    const isJson = ct.includes("json") || ct === "";
    const isText = ct.startsWith("text/");
    const chunks = [];
    const bodyLimit = v2NativePath(req) ? V2_NATIVE_BODY_LIMIT : isDecisionPath(req) ? DECISION_BODY_LIMIT : isImagePath(req) ? IMAGE_BODY_LIMIT : WORKERS_BODY_LIMIT;
    let size = 0;
    let done = false;
    const fail = (err) => { if (done) return; done = true; err.status = err.status || 400; next(err); };
    req.on("data", (c) => {
      if (done) return;
      const buf = typeof c === "string" ? Buffer.from(c) : c;
      size += buf.length;
      if (size > bodyLimit) { const e = new Error("too large"); e.type = "entity.too.large"; return fail(e); }
      chunks.push(buf);
    });
    req.on("error", (e) => fail(e));
    req.on("end", () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (isText && !isJson) { req.body = text; return next(); }
      if (!text) { req.body = {}; return next(); }
      try {
        req.body = JSON.parse(text);
      } catch (e) {
        e.type = "entity.parse.failed";
        e.status = 400;
        return next(e);
      }
      return next();
    });
  };
}
// Actual opted-in native v2 path owns an envelope before any body parser.
// The legacy registry fixture and v1 parser remain independent. A failed
// or disabled native authority must never fall through to the v1 handler.
let nativeIngress = null, nativeIngressSettings = null;
function nativeIngressConfig(){
  if(nativeIngressSettings)return nativeIngressSettings;
  const maxLeases=Number(process.env.GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES??8);
  const readMs=Number(process.env.GATEWAY_V2_NATIVE_INGRESS_READ_MS??10000);
  const responseBudgetBytes=Number(process.env.GATEWAY_V2_NATIVE_INGRESS_RESPONSE_BYTES??NATIVE_INGRESS_OUTPUT_CAP);
  if(!Number.isSafeInteger(maxLeases)||maxLeases<1||maxLeases>(IS_WORKERS?16:64)||
    !Number.isSafeInteger(readMs)||readMs<100||readMs>10000||
    !Number.isSafeInteger(responseBudgetBytes)||responseBudgetBytes<1024||responseBudgetBytes>32*1024*1024)
      throw Error("invalid_native_ingress_envelope");
  // The same settings are frozen for installation and admission. A Worker
  // cannot accidentally allocate an oversized weighted envelope estimate.
  return nativeIngressSettings=Object.freeze({maxLeases,readMs,responseBudgetBytes,
    maxEnvelopeBytes:IS_WORKERS?32*1024*1024:Number.MAX_SAFE_INTEGER});
}
export const nativeIngressSnapshot = () => nativeIngress?.snapshot() ?? null;
const nativePaths=["/v1/chat/completions","/v1/responses","/v1/messages","/v1beta/models/:modelAction"];
const nativeUnavailable=res=>res.status(503).json({error:{type:"ServiceUnavailableError",message:"No verified native route is available."}});
app.post(nativePaths,(req,res,next)=>{
  if(!v2RuntimeEnabled())return next();
  const holdWork=IS_WORKERS?work=>{if(cloudflareWaitUntil)cloudflareWaitUntil(work);}:undefined;
  // Invalid credentials are refused before even private ingress settings
  // are parsed. Existing auth/rate accounting occurs exactly once.
  applyCorsHeaders(req,res);
  if(!authenticateIngress(req,res,auth,{holdWork}))return;
  try {
    if(!nativeIngress){
      nativeIngress=createNativeIngress({...nativeIngressConfig(),
        guards:()=>[concurrencyGuard,spendLimitGuard,bodySizeGuard],
        handle:(req,res)=>routeNative(req,res,undefined,true),
        headers:()=>{},capacityMessage:"Gateway instance is at capacity. Retry shortly.",
        closeRejectedInput:true,hideInternalErrors:true,
        holdWork,
      });
    }
    return nativeIngress.middleware(req,res,next);
  } catch {
    if(!res.headersSent&&!res.destroyed)nativeUnavailable(res);
    closeRejectedIngressInput(req,res,{holdWork});
  }
});
if (localIngressModule) {
  localIngress = localIngressModule.createLocalIngress({
    maxLeases: Number(process.env.GATEWAY_V2_LOCAL_INGRESS_MAX_LEASES ?? 64),
    readMs: Number(process.env.GATEWAY_V2_LOCAL_INGRESS_READ_MS ?? 2000),
    guards: () => [auth, concurrencyGuard, spendLimitGuard, bodySizeGuard],
    handle: (req, res) => handle(req, res),
    headers: applyCorsHeaders,
  });
  app.post(["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1beta/models/:modelAction"], localIngress.middleware);
}
if (IS_WORKERS) {
  app.use(workersBodyParser());
} else {
  const normalJson = express.json({ limit: "25mb" });
  const v2Json = express.json({ limit: V2_NATIVE_BODY_LIMIT, inflate: false });
  const imageJson = express.json({ limit: IMAGE_BODY_LIMIT });
  const decisionJson = express.json({ limit: DECISION_BODY_LIMIT });
  app.use((req, res, next) => (v2NativePath(req) ? v2Json : isDecisionPath(req) ? decisionJson : isImagePath(req) ? imageJson : normalJson)(req, res, next));
  // Accept direct natural-language prompts as well as JSON. JSON clients keep
  // the existing OpenAI/Anthropic/Gemini shapes; text/plain is normalized in
  // handle() after the protocol and requested model are known.
  const normalText = express.text({ type: ["text/plain", "text/*"], limit: "25mb" });
  const v2Text = express.text({ type: ["text/plain", "text/*"], limit: V2_NATIVE_BODY_LIMIT, inflate: false });
  const imageText = express.text({ type: ["text/plain", "text/*"], limit: IMAGE_BODY_LIMIT });
  const decisionText = express.text({ type: ["text/plain", "text/*"], limit: DECISION_BODY_LIMIT });
  app.use((req, res, next) => (v2NativePath(req) ? v2Text : isDecisionPath(req) ? decisionText : isImagePath(req) ? imageText : normalText)(req, res, next));
}

// CORS: the settings/gateway dashboard on entry-agents.vercel.app calls
// CORS: the inference API is called SERVER-to-server by Entry Agents (no
// browser consumer remains -- the old browser dashboard moved behind the new
// authenticated dashboard app, which polls its own same-origin API). The
// allowlist is therefore trimmed to localhost development only; everything
// else gets no CORS headers, so browsers can never read the API cross-origin.
const ALLOWED_ORIGINS = new Set([
  "http://localhost:3000",
  "http://localhost:8787",
]);
// Malformed Origin headers must never throw middleware errors (cheap DoS
// vector historically): a bad origin simply means "not allowed".
function originAllowed(origin) {
  return ALLOWED_ORIGINS.has(origin);
}
function applyCorsHeaders(req, res) {
  // Baseline security response headers on every response.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  }
}
app.use((req, res, next) => {
  applyCorsHeaders(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// ─── Forwardable upstream response headers ──────────────────────────────────
// An ALLOWLIST, not the previous 4-item denylist. A denylist over
// attacker-influenced input is a guaranteed eventual miss: a provider only has
// to start emitting one new secret-bearing header and it is forwarded
// verbatim. Confirmed live against a mock upstream returning
// `Authorization: Bearer <upstream key>`, `x-api-key`, `set-cookie`, and a
// forged `x-gateway-request-id` -- all four reached the client before this.
// What the client genuinely needs is body/content metadata and rate-limit
// signals it can act on; everything else upstream-specific is dropped.
const FORWARDABLE_RESPONSE_HEADERS = new Set([
  "content-type",
  // provider rate-limit / retry hints
  "retry-after",
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "anthropic-ratelimit-output-tokens-reset",
  "openai-version",
  "openai-organization",
  "openai-processing-ms",
]);
// Never forwarded even if a future edit adds them above: the gateway's own
// correlation header plus every credential and cookie carrier.
const BLOCKED_RESPONSE_HEADERS = new Set([
  "x-gateway-request-id",
  ...ROUTE_EVIDENCE_HEADERS,
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "www-authenticate",
]);
export function forwardableResponseHeader(name) {
  const lower = String(name).toLowerCase();
  if (BLOCKED_RESPONSE_HEADERS.has(lower)) return false;
  return FORWARDABLE_RESPONSE_HEADERS.has(lower);
}

const PORT = Number(process.env.PORT || 8787);
let discovered = [];
// The default per-attempt upstream hard-timeout (routes may override with
// timeoutMs). Exposed via /metrics definitions so the dashboard can
// distinguish "p95/p99 sit at the timeout ceiling" from ordinary clusters.
const positiveTimeout = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const DEFAULT_UPSTREAM_TIMEOUT_MS = positiveTimeout(process.env.UPSTREAM_TIMEOUT_MS, 120000);
// vercel.json explicitly sets maxDuration=300s. Reserve 15s for handling
// terminal errors and persisting metrics, across the whole fallback chain.
// Self-hosted routes retain their configured per-attempt limits unless an
// operator explicitly sets a total deadline.
const configuredGatewayTimeoutMs = positiveTimeout(process.env.GATEWAY_REQUEST_TIMEOUT_MS, process.env.VERCEL ? 285000 : Infinity);
// An environment override may shorten, never exceed, this deployment's
// configured 300s Vercel maxDuration minus its best-effort cleanup margin.
const GATEWAY_REQUEST_TIMEOUT_MS = process.env.VERCEL ? Math.min(configuredGatewayTimeoutMs, 285000) : configuredGatewayTimeoutMs;
function gatewayDeadlineAt(res) {
  return (res.locals?.requestStartedAt ?? Date.now()) + GATEWAY_REQUEST_TIMEOUT_MS;
}
function remainingRequestTime(res) {
  return gatewayDeadlineAt(res) - Date.now();
}

// Breaker queries share the request wall-clock budget, rather than starting
// their own independent multi-second DB deadline immediately before a 504.
function breakerRequestOptions(res) {
  const deadlineAt = gatewayDeadlineAt(res);
  if (!Number.isFinite(deadlineAt)) return {};
  const remaining = deadlineAt - Date.now();
  const signal = remaining <= 0
    ? AbortSignal.abort(new Error("Gateway request deadline exceeded."))
    : AbortSignal.timeout(Math.min(2_147_483_647, Math.ceil(remaining)));
  return { signal, deadlineAt };
}


const parseJson = (name, fallback) => {
  try { return process.env[name] ? JSON.parse(process.env[name]) : fallback; }
  catch (e) { console.error(`${name}: invalid JSON: ${e.message}`); return fallback; }
};
// Route environment slots accept either the documented array form or one
// model object pasted directly into the variable. Normalize both forms so a
// single-model addition cannot disappear silently.
const parseRouteList = (name) => {
  const value = parseJson(name, []);
  return Array.isArray(value) ? value : (value && typeof value === "object" ? [value] : []);
};
// PERF: keys()/adminKeys()/configured() used to re-parse env vars (JSON.parse
// across 6 route lists, plus split/trim/Set construction) on EVERY request.
// Under high concurrency that's pure wasted CPU on the hot path. These are
// memoized behind a short TTL so a rotated key / edited route list still takes
// effect within a few seconds without a redeploy, while steady-state traffic
// pays the parse cost at most once per window. The cached Set/array is only
// ever read (.has/.size/iteration), never mutated, so sharing the reference
// across requests is safe.
const CONFIG_CACHE_MS = Math.max(0, Number(process.env.CONFIG_CACHE_MS ?? 5000));
function ttlCache(build, ttlMs = CONFIG_CACHE_MS) {
  let at = -Infinity, value = null;
  return () => {
    const now = Date.now();
    if (now - at > ttlMs) { value = build(); at = now; }
    return value;
  };
}
const keys = ttlCache(() => new Set((process.env.GATEWAY_API_KEYS || "").split(",").map(x => x.trim()).filter(Boolean)));
// EXTRA_MODEL_ROUTES_JSON is a second, additive routes list -- kept
// separate from MODEL_ROUTES_JSON (a Vercel "Sensitive" env var, which
// Vercel makes permanently write-only/unreadable once set, by design) so
// new one-off routes can be added without ever needing to read back and
// re-paste the existing list. Same shape as MODEL_ROUTES_JSON entries.
//
// EXTRA_MODEL_ROUTES_JSON_2: turns out EXTRA_MODEL_ROUTES_JSON itself got
// created as Vercel type "sensitive" at some point too (confirmed via the
// API decrypt=true param returning decrypted:false for it), defeating the
// whole point of keeping a *readable* additive list. Rather than delete
// it blindly -- which would silently drop whatever routes are already in
// there with no way to recover them -- this adds a second slot, created
// as type "encrypted" (still hidden by default in the dashboard, but
// actually decryptable via the API), for all future one-off additions.
// EXTRA_MODEL_ROUTES_JSON_3: same story again -- checked 2026-08-17 via
// the API's decrypt=true param and EXTRA_MODEL_ROUTES_JSON_2 also came
// back type "sensitive"/decrypted:false, so it's just as unreadable as
// the first one now (whether it got re-typed at some point or was never
// actually "encrypted" as the comment above hoped). Same fix: a third
// slot for new additions, verified as type "encrypted" (readable via
// the API) when it was created this time.
//
// BUG FOUND 2026-08-28: EXTRA_MODEL_ROUTES_JSON_4 was created on Vercel
// at some point (type "encrypted", has a value) but was NEVER added to
// this array -- so whatever routes it holds have been completely inert
// in production this whole time, silently. Also confirmed the same day:
// the opaque base64 "eyJ2...` blob the Vercel API returns for
// decrypt=true on an "encrypted"-type var is NOT a double-encryption bug
// -- it's just Vercel's normal API representation for that var type
// (confirmed by creating EXTRA_MODEL_ROUTES_JSON_5 fresh with known
// plaintext and seeing the identical envelope shape come straight back
// in the creation response itself). So _2/_3/_4 are likely fine
// underneath; there's just no way to read the real plaintext back via
// this API for any of them. Wiring in both _4 and a new _5 now (used for
// the api.b.ai models added this same day: deepseek-v4-flash-vision-exp,
// glm-5.3-flash, qwen3.8-flash).
// EXTRA_MODEL_ROUTES_JSON_6: dedicated additive slot for Token Harbor routes so
// they follow the same env-driven configuration pattern as the B.AI routes.
// Keep TOKEN_HARBOR_API_KEY server-side; never place the secret in route JSON.
// EXTRA_MODEL_ROUTES_JSON_7: dedicated additive slot for StepFun routes.
// EXTRA_MODEL_ROUTES_JSON_8: dedicated additive slot for DPHN routes.
// EXTRA_MODEL_ROUTES_JSON_9: dedicated additive slot for SubQ and OpenRouter routes.
// EXTRA_MODEL_ROUTES_JSON_10: dedicated additive slot for the next model addition.
// EXTRA_MODEL_ROUTES_JSON_11: dedicated additive slot for Marin (Fabric)
// routes, starting with DeepSeek V4.1 Flash 1214. Keep MARIN_API_KEY
// server-side; never place the secret in route JSON.
// EXTRA_MODEL_ROUTES_JSON_12: dedicated additive slot for Fireworks Nexus
// routes (chat-responses only: the `auto` router via openai-chat). Nexus
// Pro/Team only accept the `auto` router ID for Fireworks-hosted models --
// pinning a specific open model (e.g. glm-latest) returns 403 -- so the
// public id and upstreamModel are both `auto`. Keep FIREWORKS_API_KEY
// server-side; never place the secret in route JSON.
// EXTRA_MODEL_ROUTES_JSON_13..22: ten more additive slots, reserved for
// future providers so a new provider can be registered without touching
// this code. Each accepts either an array of route objects or a single
// route object (same shape as MODEL_ROUTES_JSON). Keep provider API keys
// server-side; never place secrets in route JSON.
// Keep provider API keys server-side; never place secrets in route JSON.

// ─── Public model IDs: legacy suffix normalization ─────────────────────────
// For compatibility, normalize a trailing ":free" to the common public ID.
// Keep the configured upstream identifier (or explicit upstreamModel) for
// provider requests. Distinct routes for the resulting public ID coexist in
// priority order, including routes with different provider pricing.
// Explicit legacy ":free" requests restrict the candidate set to configured
// zero-priced routes; canonical requests retain normal routing and fallback.
const FREE_ID_SUFFIX_RE = /:free$/i;
function normalizeRouteFreeId(r) {
  if (typeof r?.id === "string" && FREE_ID_SUFFIX_RE.test(r.id)) {
    return {
      ...r,
      id: r.id.replace(FREE_ID_SUFFIX_RE, ""),
      // The upstream still knows the model by its real ":free" id.
      upstreamModel: r.upstreamModel || r.id,
    };
  }
  return r;
}

// ─── Public model aliases ────────────────────────────────────────────────────
// A route's `aliases` field is an ADDITIONAL list of public ids for that same
// native route/protocol. It is config-only: clients never get to choose an
// upstream model or protocol. Canonical route objects stay untouched -- alias
// entries point at those objects, preserving `id`, `cost`, `reasoning`,
// `upstreamModel`, and every other billing/routing property.
//
// Accept either an array of alias strings or an object whose keys are alias
// strings (values are per-alias metadata and are ignored here). Normalize the
// same way public model ids are normalized on the request side: trim and
// strip a trailing ":free". Dedupe so one route cannot appear twice in a
// candidate chain (which would cause a redundant retry against itself).
const aliasStrings = (aliases) => {
  const values = Array.isArray(aliases)
    ? aliases
    : aliases && typeof aliases === "object" ? Object.keys(aliases) : [];
  const normalized = [];
  const seen = new Set();
  for (const a of values) {
    if (typeof a !== "string" || !a.trim()) continue;
    const id = publicModelId(a.trim());
    if (id && !seen.has(id)) { seen.add(id); normalized.push(id); }
  }
  return normalized;
};
const publicModelId = (model) => typeof model === "string" && FREE_ID_SUFFIX_RE.test(model)
  ? model.replace(FREE_ID_SUFFIX_RE, "") : model;

const configured = ttlCache(() => [
  ...(parseRouteList("MODEL_ROUTES_JSON")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_2")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_3")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_4")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_5")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_6")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_7")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_8")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_9")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_10")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_11")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_12")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_13")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_14")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_15")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_16")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_17")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_18")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_19")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_20")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_21")),
  ...(parseRouteList("EXTRA_MODEL_ROUTES_JSON_22")),
].filter(r => r?.id && r?.upstreamBaseURL).map(r => ({ protocol: "openai-chat", priority: 100, enabled: true, ...r })).map(normalizeRouteFreeId));
const routes = ttlCache(() => {
  if (LOCAL_V2_REGISTRY) {
    const snapshot = createRouteRegistry(configured(), discovered);
    v2Snapshots.set(snapshot.routes, snapshot);
    return snapshot.routes;
  }
  const m = new Map();
  // NOTE: upstreamApiKeyEnv is part of the dedup key -- without it, two
  // routes for the same id+protocol+baseURL+model but *different*
  // credentials (e.g. two OrcaRouter accounts used as primary/fallback
  // for the same model) silently collapsed into one, with whichever
  // entry appeared last in the configured() array clobbering the other.
  // Found 2026-08-16 wiring a second OrcaRouter key for qwen3.8-27b: the
  // fallback entry silently replaced the primary instead of coexisting
  // as a second candidates() entry, so handle()'s priority-ordered
  // fallback loop never actually got two routes to try.
  for (const r of [...configured(), ...discovered].filter(route => route.protocol !== IMAGE_PROTOCOL && !isNativeDecisionRoute(route,aliasStrings(route.aliases)))) m.set(`${r.id}|${r.protocol}|${r.upstreamBaseURL}|${r.upstreamModel || r.id}|${r.upstreamApiKeyEnv || ""}`, r);
  return [...m.values()];
});

// Images never enter token-priced discovery or fallback routing. Dedicated
// explicit configuration and activation; unavailable providers are hidden.
const configuredImageRoutes = ttlCache(() => parseImageRoutes(process.env.IMAGE_MODEL_ROUTES_JSON, (reason, index) => {
  console.error(JSON.stringify({ type: "image_config_invalid", index, reason }));
}));
const enabledImageRoutes = (textRoutes = routes()) => {
  if (process.env.GATEWAY_IMAGE_GENERATION_ENABLED !== "1" || !imageStoreConfigured()) return [];
  const textIds = new Set(textRoutes.flatMap(route => [route.id, ...aliasStrings(route.aliases)]));
  return configuredImageRoutes().filter(route =>
    route.enabled === true && !textIds.has(route.id) &&
    typeof process.env[route.upstreamApiKeyEnv] === "string" &&
    process.env[route.upstreamApiKeyEnv].trim() && imageUpstreamAllowed(route)
  );
};
const allOperationalRoutes = () => {
  const textRoutes = routes();
  return [...textRoutes, ...enabledImageRoutes(textRoutes)];
};

// Candidate index: routes() scans + sorts on EVERY request (bodySizeGuard,
// handle()). Build a `${id}|${protocol}` -> priority-sorted enabled-route
// list once per routes() TTL window and reuse it. The index is rebuilt
// whenever the underlying routes array identity changes (TTL refresh or a
// discovery update), so config rotation semantics are unchanged. Callers
// must treat the returned array as read-only (handle() only iterates it).
let candidateIndexCache = { source: null, index: null, evidence: null };
function getCandidateIndex() {
  const all = routes();
  if (candidateIndexCache.source === all && candidateIndexCache.index) return candidateIndexCache.index;
  const index = new Map();
  const add = (id, r) => {
    const key = `${id}|${r.protocol}`;
    let list = index.get(key);
    if (!list) { list = []; index.set(key, list); }
    list.push(r);
  };
  for (const r of all) {
    if (r.enabled === false) continue;
    add(r.id, r);
    for (const alias of aliasStrings(r.aliases)) if (alias !== r.id) add(alias, r);
  }
  for (const list of index.values()) list.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  candidateIndexCache = { source: all, index, evidence: buildRouteEvidenceRegistry(all) };
  return index;
}
// Cached /v1/models payload, keyed to the same routes() identity. The
// handler previously rebuilt grouping + reasoning aggregation per request;
// SDK clients and dashboards poll this frequently. The payload object is
// only ever read (JSON-serialized) by res.json(), never mutated.
//
// TIME-TIER EXPIRY: a payload whose exposed `cost` depends on the current
// pricing_schedule tier must not outlive the tier boundary after `builtAt`.
// With no scheduled routes (the overwhelmingly common case) the cache keeps
// its old identity-only semantics. When any route is scheduled, the payload
// is rebuilt once the next boundary passes -- computed as `validUntil`
// (earliest future tier start/end across scheduled routes, capped at 60s so
// schedule edits/exclusions still propagate promptly). One boundary per
// route is enough: rebuilds only happen at boundaries, so the following
// boundary is always recomputed fresh.
let modelsPayloadCache = { source: null, payload: null, validUntil: Infinity };
const bearerToken = req => ((req.headers.authorization || "").startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : "");

// SECURITY: constant-time key verification. The previous auth paths used
// Set.has(supplied) directly, which short-circuits on the first differing
// byte and leaks a per-position timing signal for every configured key.
// Instead of comparing raw key strings, both sides are SHA-256 hashed
// first (hashing always reads the full input, so the digest comparison is
// over uniform-length data) and then compared with timingSafeEqual. The
// hash set is memoized behind the same TTL cache as the raw key sets, so
// this adds no per-request hashing cost to the hot path beyond the cheap
// single hash of the supplied token.
const safeEquals = (a, b) => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};
const hashSet = list => new Set(list.map(k => createHash("sha256").update(k).digest("hex")));
const keyHashes = ttlCache(() => hashSet((process.env.GATEWAY_API_KEYS || "").split(",").map(x => x.trim()).filter(Boolean)));
// Static metrics fallback key (non-Vercel/self-hosted path; never issued to browsers).
const metricsKeyHashes = ttlCache(() => hashSet((process.env.METRICS_BEARER_KEY || "").split(",").map(x => x.trim()).filter(Boolean)));
// Vercel OIDC verification config, read lazily so tests can toggle per request.
// JWKS remote set is cached per URL; verification failures fail CLOSED.
// Issuer resilience (verified 2026-10-11: Vercel's team and global JWKS are
// identical key sets, and the operator may toggle federation mode on either
// project): tokens are accepted from the configured issuer OR the platform
// global issuer — audience + subject + EXPECT_PROJECT checks still bind every
// token to this exact dashboard project and environment, so the widened
// issuer set does not widen who gets in.
const metricsOidcConfig = () => {
  const issuer = process.env.METRICS_OIDC_ISSUER;
  const audience = process.env.METRICS_OIDC_AUDIENCE;
  if (!issuer || !audience) return null;
  const jwksUrl = process.env.METRICS_OIDC_JWKS_URL || `${issuer.replace(/\/$/, "")}/.well-known/jwks`;
  if (!metricsOidcConfig.jwks || metricsOidcConfig.jwksUrl !== jwksUrl) {
    metricsOidcConfig.jwks = createRemoteJWKSet(new URL(jwksUrl));
    metricsOidcConfig.jwksUrl = jwksUrl;
  }
  const issuers = [...new Set([issuer, "https://oidc.vercel.com"])];
  return { issuers, audience, subject: process.env.METRICS_OIDC_SUBJECT || "", jwks: metricsOidcConfig.jwks };
};
const inHashSet = (set, value) => set.has(value) || [...set].some(h => safeEquals(h, createHash("sha256").update(value).digest("hex")));

// ─── Per-key rate limiting ──────────────────────────────────────────────────
// A single gateway key is shared by everything downstream of it, so without a
// cap one runaway/compromised client can hammer every upstream at once (blowing
// up cost and tripping provider quotas for everyone). This is a token bucket
// per API key. NOTE: like the metrics store's in-memory fallback, this is
// PER-WARM-INSTANCE -- it's a cheap first-line brake that keeps the hot path off
// the database, not a hard global quota. Set RATE_LIMIT_RPS=0 to disable.
const RATE_LIMIT_RPS = Number(process.env.RATE_LIMIT_RPS ?? 50);
const RATE_LIMIT_BURST = Math.max(1, Number(process.env.RATE_LIMIT_BURST ?? 100));
const _buckets = new Map(); // key -> { tokens, ts }
const BUCKET_SWEEP_INTERVAL_MS = 60_000;
let _lastSweep = Date.now();
// SECURITY 2026-09-21: the bucket Map was keyed on the RAW API key, which
// meant every live gateway key sat in process memory for as long as its
// bucket survived the sweep -- a heap dump, a core file, or any accidental
// `console.log(buckets)` would expose them. Keys are already SHA-256 hashed
// for the timingSafeEqual auth comparison, so reuse that digest as the bucket
// key: it is stable per key, uniform-length, and reveals nothing.
const bucketKeyFor = (key) => createHash("sha256").update(key).digest("hex");
function rateLimitAllowed(key) {
  if (!(RATE_LIMIT_RPS > 0)) return { allowed: true, remaining: Infinity };
  const bucketKey = bucketKeyFor(key);
  const now = Date.now();
  // Opportunistically evict idle buckets so the Map can't grow unbounded with
  // one entry per distinct key ever seen.
  if (now - _lastSweep > BUCKET_SWEEP_INTERVAL_MS) {
    _lastSweep = now;
    for (const [k, b] of _buckets) if (b.tokens >= RATE_LIMIT_BURST) _buckets.delete(k);
  }
  let b = _buckets.get(bucketKey);
  if (!b) { b = { tokens: RATE_LIMIT_BURST, ts: now }; _buckets.set(bucketKey, b); }
  b.tokens = Math.min(RATE_LIMIT_BURST, b.tokens + ((now - b.ts) / 1000) * RATE_LIMIT_RPS);
  b.ts = now;
  if (b.tokens >= 1) { b.tokens -= 1; return { allowed: true, remaining: Math.floor(b.tokens) }; }
  return { allowed: false, remaining: 0 };
}

const auth = (req, res, next) => {
  const supplied = bearerToken(req);
  const valid = keyHashes();
  if (!valid.size) return res.status(500).json({ error: { type: "ConfigError", message: "GATEWAY_API_KEYS is not configured." } });
  if (!inHashSet(valid, supplied)) return res.status(401).json({ error: { type: "AuthError", message: "Invalid or missing API key." } });
  const rl = rateLimitAllowed(supplied);
  if (!rl.allowed) {
    res.setHeader("Retry-After", "1");
    res.setHeader("X-RateLimit-Limit", String(RATE_LIMIT_BURST));
    res.setHeader("X-RateLimit-Remaining", "0");
    return res.status(429).json({ error: { type: "RateLimitError", message: "Too many requests for this API key. Please slow down." } });
  }
  if (Number.isFinite(rl.remaining)) res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
  next();
};

// ─── Optional daily spend ceiling (MAX_DAILY_SPEND_USD) ──────────────────────
// Server-side cost protection for the paid proxy routes: once the gateway's
// recorded ESTIMATED spend for the current WAT day reaches the ceiling, new
// upstream calls are rejected with 429 + Retry-After until the 12am WAT
// reset. Disabled unless MAX_DAILY_SPEND_USD is set to a positive number.
// See spend-guard.js for the enforcement model (best-effort: the check is
// cached for SPEND_CHECK_TTL_MS and a request's future output cost is
// unknowable, so in-flight traffic can overshoot within that window). A
// metrics-store failure degrades this to disabled (fail-open), consistent
// with "metrics must never block the proxy path".
const MAX_DAILY_SPEND_USD = Number(process.env.MAX_DAILY_SPEND_USD ?? 0);
const SPEND_CHECK_TTL_MS = Math.max(1000, Number(process.env.SPEND_CHECK_TTL_MS ?? 15000));
const cachedDailySpend = ttlCache(() => getDailySpendUsd(), SPEND_CHECK_TTL_MS);
const spendLimitGuard = async (req, res, next) => {
  if (!(MAX_DAILY_SPEND_USD > 0)) return next();
  // The cached read holds the promise itself, so concurrent requests within
  // one TTL window share a single database round-trip.
  const decision = evaluateSpendLimit(await cachedDailySpend(), MAX_DAILY_SPEND_USD);
  if (decision.allowed) return next();
  const retryAfter = secondsUntilNextWatMidnight();
  res.setHeader("Retry-After", String(retryAfter));
  log({ type: "spend_limit_reached", spent: decision.spent, limit: decision.limit, retryAfter });
  return res.status(429).json({
    error: {
      type: "SpendLimitError",
      message: `Daily estimated spend ceiling reached ($${decision.spent.toFixed(2)} of $${decision.limit.toFixed(2)}). Resets at 12am WAT.`,
    },
  });
};

// ─── Per-instance concurrency shed (load) ────────────────────────────────────
// Prevents a single replica from accepting work it cannot finish before its
// upstream/provider quota (or its own memory) runs out. Deliberately
// opt-in: MAX_CONCURRENT_REQUESTS unset/0 keeps current behavior exactly.
// When set, the (N+1)th concurrent proxied request is shed immediately with
// 503 + Retry-After instead of queueing unboundedly in memory. The slot is
// held for the whole handle() (including streaming) and always released.
// This is a per-replica brake for autoscaling, not a global quota: Rimbra
// adds replicas, each replica sheds only its own excess.
const MAX_CONCURRENT_REQUESTS = Math.max(0, Number(process.env.MAX_CONCURRENT_REQUESTS || 0));
let inFlightRequests = 0;
export function gatewayLoadSnapshot() {
  return {
    inFlight: inFlightRequests,
    maxConcurrent: MAX_CONCURRENT_REQUESTS || null,
    saturated: MAX_CONCURRENT_REQUESTS > 0 && inFlightRequests >= MAX_CONCURRENT_REQUESTS,
    upstreamPool: UPSTREAM_POOL,
  };
}
const concurrencyGuard = (req, res, next) => {
  if (!(MAX_CONCURRENT_REQUESTS > 0)) return next();
  if (inFlightRequests >= MAX_CONCURRENT_REQUESTS) {
    res.setHeader("Retry-After", "1");
    return res.status(503).json({ error: { type: "ServiceUnavailableError", message: "Gateway instance is at capacity. Retry shortly.", requestId: res.locals?.requestId } });
  }
  inFlightRequests += 1;
  let released = false;
  const release = () => { if (!released) { released = true; inFlightRequests = Math.max(0, inFlightRequests - 1); } };
  res.on("finish", release);
  res.on("close", release);
  next();
};

// PER-ROUTE BODY SIZE. express.json applies one global 25mb ceiling, which
// means a route for a small model accepts a 25mb prompt -- a cost and timeout
// risk the route's own configuration cannot express. This enforces the
// selected route's `maxBodyBytes` (falling back to the global ceiling) against
// the actual received body length, so the tighter of the two always wins.
// Runs after auth: an unauthenticated caller should not be able to make the
// gateway parse and measure a body it will reject anyway, and the route is
// only knowable once the model has been resolved.
const bodySizeGuard = (req, res, next) => {
  if(v2NativePath(req))return next(); // strict v2 catalog and bounded ingress own this branch
  const p = protocol(req.path);
  const model = modelFor(req, p);
  if (!model) return next(); // no model -> handle()'s own 400/404 path
  const route = candidates(model, p)[0];
  const limit = Number(route?.maxBodyBytes);
  if (!Number.isFinite(limit) || limit <= 0) return next();
  // req.body is already parsed at this point (express.json ran first), so the
  // serialized length is the real received size rather than a re-encoding.
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(req.body ?? {}));
  } catch {
    return next(); // unserializable body is handle()'s problem, not ours
  }
  if (bytes > limit) {
    return res.status(413).json({
      error: {
        type: "InvalidRequestError",
        message: `Request body exceeds the ${limit}-byte limit configured for this route.`,
      },
    });
  }
  next();
};
// ─── metricsAuth: the metrics/configuration permission boundary ──────────────
// The inference API key (GATEWAY_API_KEYS) authorizes ONLY /v1/* inference.
// Metrics and route-configuration access require a separate credential:
//   1. A platform workload identity (Vercel OIDC): the caller (the dashboard's
//      server runtime) presents a Bearer JWT minted by Vercel; it is verified
//      against Vercel's public JWKS for signature, issuer, audience, subject
//      (which binds the dashboard PROJECT and ENVIRONMENT), and expiry. No
//      shared secret exists anywhere for this path.
//   2. A static fallback key (METRICS_BEARER_KEY) for non-Vercel/self-hosted
//      deployments -- narrowly scoped to these routes, never issued to browsers.
// Legacy privilege surfaces (gateway-key fallback, ADMIN_API_KEYS, the
// auto-issued gw_dash session) were removed; the env vars are ignored with a
// startup warning so stale deployments fail closed loudly, not silently open.
const metricsAuth = async (req, res, next) => {
  const supplied = bearerToken(req);
  if (!supplied) {
    console.error(JSON.stringify({ type: "metrics_authz_failed", reason: "missing_credential", path: req.path }));
    return res.status(401).json({ error: { type: "AuthError", message: "Metrics access requires a metrics credential." } });
  }
  // Path 1: static fallback key (only when configured).
  const fallbackHashes = metricsKeyHashes();
  if (fallbackHashes.size && inHashSet(fallbackHashes, supplied)) return next();
  // Path 2: Vercel OIDC (only when configured). JWTs have the classic 3-part shape.
  const oidc = metricsOidcConfig();
  if (oidc && supplied.split(".").length === 3) {
    try {
      // Signature, audience and expiry via jose; issuer and subject are checked
      // manually below so a mismatch can be diagnosed from the actual claims
      // (jwtVerify's claim errors hide the received values).
      const { payload } = await jwtVerify(supplied, oidc.jwks, {
        audience: oidc.audience,
        clockTolerance: 5,
      });
      if (!oidc.issuers.includes(String(payload.iss))) {
        throw new Error(`unexpected issuer: ${payload.iss}`);
      }
      if (oidc.subject && payload.sub !== oidc.subject) {
        throw new Error(`unexpected subject: ${payload.sub}`);
      }
      // Defense in depth: the subject must bind the dashboard project regardless
      // of an over-broad METRICS_OIDC_SUBJECT configuration.
      if (process.env.METRICS_OIDC_EXPECT_PROJECT && !String(payload.sub || "").includes(`project:${process.env.METRICS_OIDC_EXPECT_PROJECT}`)) {
        throw new Error("subject does not bind the dashboard project");
      }
      return next();
    } catch (e) {
      console.error(JSON.stringify({ type: "metrics_authz_failed", reason: "oidc_rejected", detail: e instanceof Error ? e.message : String(e), path: req.path }));
      return res.status(401).json({ error: { type: "AuthError", message: "Metrics credential rejected." } });
    }
  }
  console.error(JSON.stringify({ type: "metrics_authz_failed", reason: "unknown_credential", path: req.path }));
  return res.status(401).json({ error: { type: "AuthError", message: "Invalid metrics credential." } });
};

// Deprecation notice for removed privilege env vars (fail closed, loudly).
for (const legacy of ["ADMIN_API_KEYS", "ADMIN_AUTOAUTH", "ADMIN_STRICT_KEYS", "DASHBOARD_SESSION_SECRET"]) {
  if (process.env[legacy]) {
    console.error(JSON.stringify({ type: "deprecated_env_ignored", variable: legacy, note: "Privilege env removed: the inference key no longer grants metrics/admin access; use METRICS_BEARER_KEY / METRICS_OIDC_* for the dashboard." }));
  }
}

// /v1/models is part of the OpenAI-compatible inference surface (SDK clients
// list models with their inference key), and the dashboard also renders it.
// Inference keys go through auth() so they keep per-key rate limiting and
// headers; the metrics credential is accepted as the second path.
const modelsAuth = (req, res, next) => {
  const supplied = bearerToken(req);
  if (!keyHashes().size) return res.status(500).json({ error: { type: "ConfigError", message: "GATEWAY_API_KEYS is not configured." } });
  if (inHashSet(keyHashes(), supplied)) return auth(req, res, next);
  if (inHashSet(metricsKeyHashes(), supplied) || metricsOidcConfig()) return metricsAuth(req, res, next);
  return res.status(401).json({ error: { type: "AuthError", message: "Invalid or missing API key." } });
};
// Case-insensitive match: Google's two action names differ only in the
// capitalization of the shared "GenerateContent" tail --
// ":generateContent" (non-streaming, lowercase g) vs
// ":streamGenerateContent" (streaming, uppercase G, since it's
// stream+Generate+Content). A case-SENSITIVE path.includes("generateContent")
// only ever matched the non-streaming action -- every streaming Gemini
// call (i.e. every real chat turn, since the app always streams) fell
// through to the "openai-chat" branch instead, which then 400'd with "A
// model is required" because Gemini-shaped bodies have no top-level
// `model` field. Found 2026-08-13 while validating explicit caching.
const protocol = path => { const normalizedPath = String(path || "").replace(/\/+$/, "").toLowerCase(); return normalizedPath === "/v1/messages" ? "anthropic-messages" : normalizedPath === "/v1/responses" ? "openai-responses" : /generatecontent/i.test(normalizedPath) ? "gemini-generate" : "openai-chat"; };
const modelFor = (req, p) => {
  if (p !== "gemini-generate") return req.body?.model;
  const raw = req.params.modelAction || "";
  const idx = raw.lastIndexOf(":");
  return idx === -1 ? raw || req.body?.model : raw.slice(0, idx);
};
// Gemini-generate action ("generateContent" vs "streamGenerateContent") --
// the AI SDK's Google provider calls :streamGenerateContent?alt=sse for
// streaming requests, encoded in the same :modelAction path segment as the
// model id (e.g. "gemini-3.5-flash:streamGenerateContent"). modelFor()
// above only extracts the model half; this extracts the action half so
// upstreamUrl() can forward the *same* action upstream instead of always
// hardcoding :generateContent, which silently broke Gemini streaming (the
// upstream would return a single JSON blob instead of an SSE stream, with
// no error -- just a client-side parse failure on the caller's side).
const actionFor = (req, p) => {
  if (p !== "gemini-generate") return null;
  const raw = req.params.modelAction || "";
  const idx = raw.lastIndexOf(":");
  const action = idx === -1 ? "generateContent" : raw.slice(idx + 1);
  // SECURITY: `action` is an attacker-controlled path segment (it comes
  // straight from the request URL). It gets interpolated into the upstream
  // request path in upstreamUrl(). Previously it was forwarded verbatim, so a
  // request to `/v1beta/models/gemini-3.5-flash:foo/../../admin` (or any other
  // crafted action) could steer the proxied POST at an unintended endpoint on
  // the configured upstream host. Gemini's chat API only has two real actions,
  // so anything else is collapsed to the safe non-streaming default.
  return action === "streamGenerateContent" || action === "generateContent" ? action : "generateContent";
};
// A zero-cost estimate is eligible only with explicit base input/output rates,
// no paid/unknown optional price or schedule, and the actual provider's
// legacy free ID. A zero multiplier is not proof that upstream charges zero.
// This is a configured-route safeguard, not verification of provider terms.
function isLegacyFreeRoute(route) {
  const upstreamModel = route.upstreamModel || route.id;
  const cost = route.cost;
  return typeof upstreamModel === "string" && FREE_ID_SUFFIX_RE.test(upstreamModel)
    && cost && typeof cost === "object" && !Array.isArray(cost)
    && cost.input === 0 && cost.output === 0
    && Object.values(cost).every(rate => rate === 0)
    && route.pricing_schedule === undefined
    && (route.billingMultiplier === undefined
      || (Number.isFinite(route.billingMultiplier) && route.billingMultiplier >= 0));
}
const candidates = (model, p) => {
  if (LOCAL_V2_REGISTRY) {
    const all = routes();
    const snapshot = v2Snapshots.get(all);
    if (!snapshot) throw new Error("Missing exact v2 route snapshot");
    candidateIndexCache = { source: all, index: null, evidence: snapshot.evidence };
    return snapshot.select(model, p);
  }
  const selected = getCandidateIndex().get(`${publicModelId(model)}|${p}`) || [];
  return typeof model === "string" && FREE_ID_SUFFIX_RE.test(model)
    ? selected.filter(isLegacyFreeRoute)
    : selected;
};

// SSRF GUARD: every proxied request and every discovery poll fetches a URL
// built from operator-configured env vars. If an attacker could ever inject
// or influence MODEL_ROUTES_JSON / MODEL_DISCOVERY_JSON contents (a leaked
// Vercel team token, a compromised dashboard, copy-pasted config), a route
// with `upstreamBaseURL: "file:///proc/self/environ"` or an internal-network
// host turns this gateway into an arbitrary-fetch oracle that also attaches
// provider keys to the request. These two checks confine outbound fetches to
// http(s) and, optionally, to an explicit allowlist of upstream hosts
// (UPSTREAM_HOST_ALLOWLIST=comma,separated,hosts -- empty/unset keeps the
// historical behavior of trusting whatever the operator configured).
export function isHttpUpstream(baseURL) {
  try {
    const u = new URL(baseURL);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
const upstreamHostAllowlist = ttlCache(() =>
  new Set((process.env.UPSTREAM_HOST_ALLOWLIST || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean))
);
export function upstreamHostAllowed(baseURL) {
  const allow = upstreamHostAllowlist();
  if (!allow.size) return true; // no allowlist configured -> trust operator config
  try {
    return allow.has(new URL(baseURL).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// Generic image providers require an explicit host allowlist. The Conifer
// profile additionally pins exact HTTPS origin/path in its config validator.
// As for token routes, this operator-maintained allowlist is the trust boundary;
// no request field can select an upstream host and redirects are rejected.
function imageUpstreamAllowed(route) {
  if (route.image_provider_profile !== "conifer" && !upstreamHostAllowlist().size) return false;
  return upstreamHostAllowed(route.upstreamBaseURL);
}
const upstreamUrl = (r, p, model, action) => {
  const base = r.upstreamBaseURL.replace(/\/$/, "");
  // Never put a client-facing id (especially an alias) in the upstream URL:
  // the upstream knows the route by upstreamModel, or by its canonical id.
  const upstreamModel = r.upstreamModel || r.id || model;
  // actionFor() already allowlists this, but encode it too as defense-in-depth
  // so no crafted segment can ever escape the intended `/models/<id>:<action>`
  // shape regardless of how this function is called.
  const geminiAction = encodeURIComponent(action || "generateContent");
  const path = r.upstreamPath || (p === "openai-chat" ? "/chat/completions" : p === "openai-responses" ? "/responses" : p === "anthropic-messages" ? "/messages" : `/models/${encodeURIComponent(upstreamModel)}:${geminiAction}`);
  const url = `${base}${path.replace("{model}", encodeURIComponent(upstreamModel))}`;
  // Gemini's SSE framing (data: {...} lines, matching the OpenAI/Anthropic
  // shape this gateway's SSE parsing loop already understands) is opt-in
  // via ?alt=sse -- without it, streamGenerateContent returns a bare JSON
  // array instead.
  return p === "gemini-generate" && (action || "generateContent") === "streamGenerateContent" ? `${url}?alt=sse` : url;
};
const headers = (r, p) => {
  const key = process.env[r.upstreamApiKeyEnv];
  const h = { "Content-Type": "application/json", ...(r.headers || {}) };
  if (r.authStyle === "x-api-key" || p === "anthropic-messages") h["x-api-key"] = key;
  // Google's Generative Language API rejects `Authorization: Bearer` for
  // API-key auth (401 API_KEY_SERVICE_BLOCKED) and doesn't accept
  // `x-api-key` either (403 PERMISSION_DENIED) -- it needs its own
  // `x-goog-api-key` header (or a `?key=` query param, which would leak
  // the key into logs/URLs, so the header is used instead). Confirmed via
  // live probe against generativelanguage.googleapis.com, 2026-08-13.
  else if (r.authStyle === "x-goog-api-key") h["x-goog-api-key"] = key;
  else h.Authorization = `Bearer ${key}`;
  if (p === "anthropic-messages" && r.anthropicVersion) h["anthropic-version"] = r.anthropicVersion;
  return h;
};
// Provider-native write TTL breakdowns are mutually exclusive. Do not
// infer writes from uncached prompt tokens. Official schemas:
// https://developers.openai.com/api/docs/guides/prompt-caching
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const reportedTokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function cacheWriteDetailsOf(u, promptDetails) {
  const openai = promptDetails.cache_write_tokens_details;
  const openaiShort = reportedTokenCount(openai?.ttl_30m_tokens);
  const openaiLong = reportedTokenCount(openai?.ttl_12h_tokens);
  if (openaiShort !== undefined && openaiLong !== undefined) return { "30m": openaiShort, "12h": openaiLong };
  const anthropic = u.cache_creation ?? promptDetails.cache_creation;
  const claudeShort = reportedTokenCount(anthropic?.ephemeral_5m_input_tokens);
  const claudeLong = reportedTokenCount(anthropic?.ephemeral_1h_input_tokens);
  if (claudeShort !== undefined && claudeLong !== undefined) return { "5m": claudeShort, "1h": claudeLong };
  return undefined;
}
const cacheWriteDetailTotal = details => details ? Object.values(details).reduce((sum, n) => sum + n, 0) : undefined;
const matchingCacheWriteDetails = (details, total) => cacheWriteDetailTotal(details) === total ? details : undefined;

const usageOf = x => {
  // Anthropic's streaming Messages API only reports cache_creation_input_tokens
  // and cache_read_input_tokens on the message_start event, and there they're
  // nested at message_start.message.usage -- NOT top-level x.usage like every
  // other event (message_delta) or non-streaming response. Without checking
  // x.message?.usage here, message_start's usage object was never found, so
  // every Claude cache_read/cache_write count was silently lost for ANY
  // streaming Claude call (confirmed 2026-08-18: claude-sonnet-4.5 showed
  // 30.5M input tokens but a flat 0 cache_read across all of it in
  // production /metrics, despite the app's own addCacheControl() correctly
  // requesting prompt caching on every request -- caching was genuinely
  // happening upstream, this gateway just never read the field reporting it).
  // Confirmed against Anthropic's docs: cache fields only ever appear on
  // message_start (streaming) or the single response.usage (non-streaming).
  const u = x?.usage || x?.response?.usage || x?.usageMetadata || x?.message?.usage;
  if (!u) return null;
  const promptDetails = u.prompt_tokens_details || u.input_tokens_details || {};
  const completionDetails = u.completion_tokens_details || u.output_tokens_details || {};
  // prompt_cache_hit_tokens/prompt_cache_miss_tokens is DeepSeek's own
  // field naming for the same concept (their OpenAI-compat endpoint
  // doesn't use cached_tokens) -- added 2026-08-17 alongside the
  // OpenAI-style fields already handled below, so any DeepSeek route
  // reports cache hits correctly too, not just OpenAI/Anthropic-shaped
  // ones.
  const rawRead = u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cached_tokens ?? promptDetails.cached_tokens ?? u.cachedContentTokenCount ?? u.prompt_cache_hit_tokens;
  const rawWrite = u.cache_creation_input_tokens ?? u.cache_write_input_tokens ?? u.cache_write_tokens ?? promptDetails.cache_write_tokens;
  const cacheRead = reportedTokenCount(rawRead) ?? 0;
  const writeDetails = cacheWriteDetailsOf(u, promptDetails);
  const cacheWrite = reportedTokenCount(rawWrite) ?? cacheWriteDetailTotal(writeDetails) ?? 0;
  const malformedCache = (rawRead !== undefined && reportedTokenCount(rawRead) === undefined) ||
    (rawWrite !== undefined && reportedTokenCount(rawWrite) === undefined && !writeDetails);
  const completeWriteDetails = matchingCacheWriteDetails(writeDetails, cacheWrite);
  return {
    input: reportedTokenCount(u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount),
    output: reportedTokenCount(u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount),
    cache_read: cacheRead,
    cache_write: cacheWrite,
    ...(malformedCache ? { input_breakdown_unverified: true } : {}),
    ...(completeWriteDetails ? { cache_write_details: completeWriteDetails } : {}),
    reasoning: u.reasoning_tokens ?? completionDetails.reasoning_tokens ?? u.thoughtsTokenCount ?? 0
  };
};

// Merges usage across SSE events instead of last-non-null-wins. Anthropic's
// message_start (has real cache_read/cache_creation, only output_tokens=1)
// arrives BEFORE message_delta (cumulative output_tokens, but no cache
// fields at all -- see usageOf's comment above), so simply overwriting with
// the latest non-null usageOf() result clobbered message_start's real cache
// counts with message_delta's zeroed-out ones. Every field only grows or
// stays flat across one response's events, so taking the max per-field
// across all events seen is always correct and never double-counts.
function mergeUsage(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  const cacheWrite = Math.max(prev.cache_write || 0, next.cache_write || 0);
  // Later sparse usage events do not erase a complete earlier breakdown.
  // Never combine different snapshots into invented lifetime counts.
  const details = matchingCacheWriteDetails(next.cache_write_details, cacheWrite) ?? matchingCacheWriteDetails(prev.cache_write_details, cacheWrite);
  const maxKnown = (a, b) => a === undefined ? b : b === undefined ? a : Math.max(a, b);
  return {
    input: maxKnown(prev.input, next.input),
    output: maxKnown(prev.output, next.output),
    cache_read: Math.max(prev.cache_read || 0, next.cache_read || 0),
    cache_write: cacheWrite,
    ...(prev.input_breakdown_unverified || next.input_breakdown_unverified ? { input_breakdown_unverified: true } : {}),
    ...(details ? { cache_write_details: details } : {}),
    reasoning: Math.max(prev.reasoning || 0, next.reasoning || 0),
  };
}

// Fallback cache-pricing MULTIPLIERS (relative to a route's own `cost.input`)
// for model families that support prompt caching but don't have explicit
// cost.cache_read/cost.cache_write set in the MODEL_ROUTES_JSON* route
// config. Added 2026-08-17: found gpt-5.6-sol/terra/luna's usage responses
// already report real cache hits via prompt_tokens_details.cached_tokens
// (OpenAI's standard automatic prompt-caching field, parsed by usageOf
// above), but the routes had no cost.cache_read/cache_write set, so those
// cached tokens were being silently billed at the FULL input rate --
// caching was working upstream, we just weren't passing the discount
// through. Ratios below are OpenAI's own official cached-token pricing
// ratio, confirmed by cross-checking developers.openai.com/api/docs/pricing
// against openai.com's gpt-5.6-sol prices ($5.00 input / $0.50 cached
// input / $6.25 cache write / $30.00 output -- 0.50/5.00 = 0.1x,
// 6.25/5.00 = 1.25x) and independently corroborated on the OpenAI
// community forum for gpt-5.6-luna post price-cut ("1.25x for write
// cache and 0.1x for read cache"). Only applied when the route's own
// static cost config doesn't already specify a rate, so any
// intentionally-configured route (e.g. Claude's, which already has real
// cost.cache_read/cache_write) is completely unaffected.
const CACHE_RATE_MULTIPLIERS_BY_PREFIX = [
  ["gpt-5.6-", { cacheRead: 0.1, cacheWrite: 1.25 }],
  // Added 2026-08-18: Gemini models on OpenCode Zen bill cached reads at a
  // flat 10% of the input rate across every variant (3.7/3.6/3.5/3.5-lite/
  // 3.1-pro/3-flash all show this exact ratio on opencode.ai/docs/zen's own
  // pricing table), and never report cache_write tokens at all (Gemini's
  // caching is automatic/implicit -- there's no explicit cache-creation
  // step like Anthropic's, so u.cache_write is always 0 for this family
  // regardless of what rate we'd apply to it). This is a safety-net
  // default for any gemini-*/gemma-* route that doesn't have its own
  // explicit cost.cache_read set in MODEL_ROUTES_JSON*; routes that
  // already carry a real cache_read are unaffected (same precedence rule
  // as the gpt-5.6- entry above).
  ["gemini-", { cacheRead: 0.1, cacheWrite: 0 }],
  ["gemma-", { cacheRead: 0.1, cacheWrite: 0 }],
];
// Native list-price ratios must not be inferred from a client alias or
// reseller label. A reseller can explicitly configure its negotiated rates.
const NATIVE_GPT_WRITE_MODEL = /^gpt-(?:5\.6|6(?:\.\d+)?)-(?:astra|sol|terra|luna)(?:-\d{4}-\d{2}-\d{2})?$/;
function nativeWritePricingFamily(route) {
  let url;
  try { url = new URL(route.upstreamBaseURL); } catch { return null; }
  if (url.protocol !== "https:") return null;
  const host = url.hostname;
  const upstreamModel = route.upstreamModel || route.id || "";
  if (host === "api.openai.com" && ["openai-responses", "openai-chat"].includes(route.protocol) && NATIVE_GPT_WRITE_MODEL.test(upstreamModel)) return "openai";
  if (host === "api.anthropic.com" && route.protocol === "anthropic-messages" && upstreamModel.startsWith("claude-")) return "anthropic";
  return null;
}
function cacheRateMultipliersFor(route) {
  const upstreamModel = route.upstreamModel || route.id || "";
  const nativePricing = nativeWritePricingFamily(route);
  if (nativePricing === "anthropic") return { cacheRead: 0.1, cacheWrite: 1.25 };
  if (nativePricing === "openai") {
    const highReadDiscount = /^gpt-6(?:\.3-astra|\.2-(?:astra|sol)|\.1-(?:sol|terra))(?:-|$)/.test(upstreamModel);
    return { cacheRead: highReadDiscount ? 0.05 : 0.1, cacheWrite: 1.25 };
  }
  // Preserve existing operator-established legacy route fallbacks.
  for (const [prefix, multipliers] of CACHE_RATE_MULTIPLIERS_BY_PREFIX) {
    if (route.id && route.id.startsWith(prefix)) return multipliers;
  }
  return null;
}

// One resolver for request estimates and catalog prices. It receives
// already-applied time/context config so inherited explicit rates are never
// overwritten merely because a higher-context band changes input price.
function resolvedCacheRates(route, cost) {
  const nativePricing = nativeWritePricingFamily(route);
  const fallback = cacheRateMultipliersFor(route);
  const input = cost.input;
  const fromInput = multiplier => validMeterRate(input) ? input * multiplier : undefined;
  const nativeShort = nativePricing === "openai" ? cost.cache_write_30m :
    nativePricing === "anthropic" ? cost.cache_write_5m : undefined;
  const rates = {
    cache_read: cost.cache_read ?? fromInput(fallback?.cacheRead ?? 1),
    // Aggregate-only usage has no lifetime information. Preserve the
    // configured flat rate or native default; an unknown reseller uses
    // the same input-rate estimate disclosed in its catalog.
    cache_write: cost.cache_write ?? nativeShort ?? fromInput(fallback?.cacheWrite ?? 1),
  };
  for (const key of ["cache_write_30m", "cache_write_12h", "cache_write_5m", "cache_write_1h"]) {
    if (cost[key] !== undefined) rates[key] = cost[key];
  }
  if (nativePricing === "openai") {
    rates.cache_write_30m ??= cost.cache_write ?? fromInput(1.25);
    // Extended write latency/price is documented for Responses, not Chat
    // Completions. Never invent a reseller or unsupported protocol rate.
    if (route.protocol === "openai-responses") rates.cache_write_12h ??= fromInput(2.5);
  } else if (nativePricing === "anthropic") {
    rates.cache_write_5m ??= cost.cache_write ?? fromInput(1.25);
    rates.cache_write_1h ??= fromInput(2);
  }
  return rates;
}

// Matches cost-object keys like "context_over_200k" or "context_over_272k".
// Added 2026-08-18: found this convention already present in live route
// data (grok-4.5's context_over_200k) but costOf() below never actually
// read it -- so that tier was configured and completely inert since
// whenever it was added. Generalized here instead of hardcoding one
// model's threshold, since gpt-5.6-sol/terra/luna need the same treatment
// at a different cutoff (272K, per opencode.ai/docs/zen's own pricing
// table) and any future tiered model can just add its own
// context_over_Nk key to cost{} with no code change.
const CONTEXT_TIER_KEY_RE = /^context_over_(\d+)k$/i;
function tieredCost(baseCost, totalInputTokens) {
  let winningThreshold = -1;
  let winningTier = null;
  for (const key of Object.keys(baseCost)) {
    const m = CONTEXT_TIER_KEY_RE.exec(key);
    if (!m) continue;
    const thresholdTokens = Number(m[1]) * 1000;
    if (totalInputTokens > thresholdTokens && thresholdTokens > winningThreshold) {
      winningThreshold = thresholdTokens;
      winningTier = baseCost[key];
    }
  }
  // Tier objects only need to override what changes (e.g. just input/output);
  // anything they omit (like cache_read) falls back to the base rate.
  return winningTier ? { ...baseCost, ...winningTier } : baseCost;
}

// Normalizes a route's raw usageOf() output into TRUE, mutually-exclusive
// buckets: uncachedInput (never includes cache_read/cache_write),
// cacheRead, cacheWrite. CORRECTED 2026-08-18: this used to assume
// input_tokens is the TOTAL prompt size with cache_read/cache_write as a
// SUBSET of it, for every protocol. That's true for OpenAI/DeepSeek/Gemini
// (confirmed against DeepSeek's real 89.94% hit rate and Gemini's own
// context-caching docs: promptTokenCount already includes
// cachedContentTokenCount), but FALSE for Anthropic -- its Messages API
// reports input_tokens, cache_creation_input_tokens, and
// cache_read_input_tokens as three mutually exclusive, ADDITIVE buckets
// (confirmed via Anthropic's own prompt-caching docs). This was dormant
// and harmless while cache_read/cache_write were always captured as 0 for
// Anthropic (see the usageOf() fix above) -- now that real cache counts
// are captured, the old Math.min(cache_read, input) clamp would have
// thrown away almost the entire cache_read/cache_write count whenever the
// new turn's uncached input was small, which is the common case for a
// coding agent (most of the prompt is cached system/tool defs). Confirmed
// against real production data: claude-opus-5 showed input=8,
// cache_read=12684 -- the old clamp would bill for 8 cached tokens
// instead of 12684.
//
// Both costOf() (billing) and recordRequest() (metrics/cacheHitRate) now
// consume THIS normalized breakdown instead of raw usage, so the two
// never disagree and metrics-store.js's cacheHitRate formula can stay a
// single, protocol-agnostic cacheRead/(uncachedInput+cacheRead+cacheWrite)
// without re-deriving protocol assumptions at read time.
function cacheBreakdownOf(r, u) {
  if (!u) return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0 };
  const isAnthropic = r.protocol === "anthropic-messages";
  if (isAnthropic) {
    return { uncachedInput: u.input || 0, cacheRead: u.cache_read || 0, cacheWrite: u.cache_write || 0 };
  }
  const cacheRead = Math.min(u.cache_read || 0, u.input || 0);
  const cacheWrite = Math.min(u.cache_write || 0, Math.max(0, (u.input || 0) - cacheRead));
  const uncachedInput = Math.max(0, (u.input || 0) - cacheRead - cacheWrite);
  return { uncachedInput, cacheRead, cacheWrite };
}

function inputBreakdownKnown(r, usage) {
  return !usage.input_breakdown_unverified && (r.protocol === "anthropic-messages" || usage.input === undefined ||
    (usage.cache_read || 0) + (usage.cache_write || 0) <= usage.input);
}

function normalizedUsageOf(r, usage) {
  if (!usage) return usage;
  if (!inputBreakdownKnown(r, usage) || (usage.input === undefined && r.protocol !== "anthropic-messages")) {
    const { cache_write_details: _details, ...base } = usage;
    return { ...base, input: undefined, cache_read: undefined, cache_write: undefined, input_breakdown_unverified: true };
  }
  const { uncachedInput, cacheRead, cacheWrite } = cacheBreakdownOf(r, usage);
  const { cache_write_details: details, ...base } = usage;
  const completeDetails = matchingCacheWriteDetails(details, cacheWrite);
  return { ...base, input: usage.input === undefined ? undefined : uncachedInput, cache_read: cacheRead, cache_write: cacheWrite, ...(completeDetails ? { cache_write_details: completeDetails } : {}) };
}

// costOf accepts an optional 3rd arg (the request-start timestamp) so the
// time tier is evaluated as of REQUEST START, not response completion: a long
// stream that crosses a peak boundary mid-flight bills at the regime the
// upstream actually charged for when the request began. Callers that omit it
// get Date.now() via applyTimeTier's default.
const validMeterRate = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
function costObservation(r, u, atMs, terminal = true) {
  const unknown = { estimatedCost: null, costBasis: "unverified" };
  if (!u || !r.cost) return unknown;
  const breakdownKnown = inputBreakdownKnown(r, u);
  const inputKnown = breakdownKnown && reportedTokenCount(u.input) !== undefined;
  const outputKnown = reportedTokenCount(u.output) !== undefined;
  if (!inputKnown && !outputKnown) return unknown;
  const multiplier = r.billingMultiplier ?? 1;
  if (!validMeterRate(multiplier)) return unknown;
  const { uncachedInput, cacheRead, cacheWrite } = cacheBreakdownOf(r, u);
  const timeApplied = applyTimeTier(r.cost, scheduleOfRoute(r), atMs).cost;
  // Unknown input cannot select a context-dependent tariff. Never price a
  // partial receipt using the wrong tier (which could overstate the bound).
  if (!inputKnown && Object.keys(timeApplied).some(key => CONTEXT_TIER_KEY_RE.test(key))) return unknown;
  const cost = tieredCost(timeApplied, uncachedInput + cacheRead + cacheWrite);
  const rates = resolvedCacheRates(r, cost);
  const writeDetails = matchingCacheWriteDetails(u.cache_write_details, cacheWrite);
  let total = 0, known = false, complete = terminal && inputKnown && outputKnown && validMeterRate(cost.input) && validMeterRate(cost.output);
  const add = (tokens, rate, observed = true) => {
    if (!observed || !validMeterRate(rate)) { complete = false; return; }
    known = true;
    total += tokens * rate / 1e6;
  };
  add(uncachedInput, cost.input, inputKnown);
  // Zero optional cache tokens need not have an explicit rate; no hidden
  // cache-write charge is inferred from prompt tokens.
  if (breakdownKnown && cacheRead > 0) add(cacheRead, rates.cache_read, inputKnown || r.protocol === "anthropic-messages");
  if (breakdownKnown && cacheWrite > 0) {
    if (writeDetails) for (const [ttl, tokens] of Object.entries(writeDetails)) {
      if (tokens > 0) add(tokens, rates[`cache_write_${ttl}`] ?? rates.cache_write, inputKnown || r.protocol === "anthropic-messages");
    }
    else add(cacheWrite, rates.cache_write, inputKnown || r.protocol === "anthropic-messages");
  }
  add(u.output ?? 0, cost.output, outputKnown);
  const estimatedCost = total * multiplier;
  if (!known || !validMeterRate(estimatedCost)) return unknown;
  return { estimatedCost, costBasis: complete ? "complete_estimate" : "partial_lower_bound" };
}
const costOf = (r, u, atMs) => costObservation(r, u, atMs).estimatedCost;

// ─── Metrics + circuit breakers ──────────────────────────────────────────────
//
// Durable, cross-instance state now lives in metrics-store.js (Postgres/
// Neon via GATEWAY_METRICS_DATABASE_URL when set, otherwise an in-memory
// fallback for local dev -- migrated off Upstash Redis entirely
// 2026-08-27, see that file's HISTORY note). See that file for why a
// shared external store is needed at all: this process runs as stateless
// Vercel serverless functions, so a plain module-level object here would
// only ever reflect one instance's slice of traffic instead of the
// gateway's real, aggregate usage.

const startTime = Date.now();

// ─── Logging ─────────────────────────────────────────────────────────────────

const log = x => process.env.REQUEST_LOG !== "false" && console.log(JSON.stringify({ type: "request", at: new Date().toISOString(), ...x }));

// Client-facing upstream failure detail. The 502/503 `failures` array is the
// only place upstream response content is relayed verbatim into a caller's
// payload, so it is redacted (credential-shaped strings stripped) and
// tightened from 500 to 200 chars. Server-side logs keep the fuller detail
// via upstream_failure lines, and request credentials are never logged.
const CLIENT_ERROR_SNIPPET_MAX = 200;
// Exported for unit tests (see marin-deepseek.test.js): the billing
// resolvers are otherwise reachable only through a live proxy + DB round
// trip. Exporting pure functions does not change any runtime behavior --
// costOf/resolvedCostFor/tieredCost keep their exact existing call sites.
export { costOf, tieredCost, resolvedCostFor };

// Provider errors are untrusted bodies. Read only a bounded diagnostic
// prefix, rather than buffering an arbitrarily large 5xx/429 in a Worker.
async function readUpstreamErrorSnippet(response, maxBytes = 8192) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = maxBytes, text = "";
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, remaining);
      text += decoder.decode(take, { stream: true });
      remaining -= take.byteLength;
    }
    text += decoder.decode();
  } catch {} finally {
    try { await reader.cancel(); } catch {}
  }
  return text;
}

export function redactUpstreamDetail(text) {
  return String(text)
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(x-api-key|api-key|apikey|api_key|access-token|token)\s*[=:]\s*[^\s,;"']{8,}/gi, "$1=[redacted]")
    .slice(0, CLIENT_ERROR_SNIPPET_MAX);
}

// Per-request cache summary attached to the request log line (see the
// call site in handle() below) -- input already includes cache_read as a
// subset (every provider's usage schema reports it that way, see the
// comment in usageOf above), so cacheRatio is share-of-total-input, not
// share-of-uncached-input. Returns null when there's no usage at all
// (failed/aborted requests) so log lines for those don't carry a
// misleading cache: {ratio: 0} that looks like a real cache miss.
function cacheSummary(usage) {
  if (!usage || usage.input === undefined) return null;
  // BUGFIX 2026-09-21: this divided cache_read by `usage.input` alone, which
  // is only correct while `input` still INCLUDES cache_read as a subset. The
  // caller passes the ALREADY-NORMALIZED usage from cacheBreakdownOf(), whose
  // `input` is uncached-only and whose cache_read/cache_write are separate,
  // mutually-exclusive buckets (true for every protocol after normalization).
  // So a request with uncached input 100 and cache_read 900 produced
  // cacheRatio: 9 -- i.e. 900% -- meaningless as "share of prompt served from
  // cache" and it breaks any dashboard rendering it as a percentage bar.
  // Measured live against a plain OpenAI-shaped route. Denominator is now the
  // same total-prompt figure metrics-store's cacheHitRateOf uses, so the two
  // can never disagree.
  const cacheRead = usage.cache_read || 0;
  const cacheWrite = usage.cache_write || 0;
  const denom = (usage.input || 0) + cacheRead + cacheWrite;
  const ratio = denom > 0 ? cacheRead / denom : 0;
  const input = usage.input || 0;
  return {
    inputTokens: input,
    cachedTokens: cacheRead,
    cacheWriteTokens: usage.cache_write || 0,
    cacheRatio: Number(ratio.toFixed(4)),
    // "hit" if any meaningful fraction of input came from cache, "miss" if
    // there was cacheable-looking input (i.e. any input at all) but none of
    // it hit, "n/a" for the (rare) zero-input case. Threshold is loose on
    // purpose -- this is a human-scannable log tag, not a billing figure.
    cacheStatus: input === 0 ? "n/a" : cacheRead > 0 ? "hit" : "miss",
  };
}


// Derive a stable-per-conversation `prompt_cache_key` for OpenAI-family
// routes. OpenAI's implicit/automatic caching for gpt-5.6+ models is
// best-effort and depends on repeat requests landing on the SAME backend
// machine that already holds the KV cache -- prompt_cache_key is OpenAI's
// own documented mechanism for that ("common values include session IDs
// and user IDs"), but nothing upstream of this gateway currently sends
// any session identifier at all, so every request relies purely on luck.
// Found via production usage data showing intermittent full-cache-misses
// on gpt-5.6-luna even between consecutive steps of the same session
// where the prior step's entire prefix should have been cacheable.
//
// We don't have a real session/chat id forwarded from the agent (nothing
// upstream sends one -- see packages/agent/models.ts attributionHeaders,
// which only carries app name/url, not anything session-scoped), so this
// derives a synthetic one from the conversation's own content instead:
// the first user-role message never changes for the life of a session
// (it's the original task/turn-1 prompt, always present at the same
// position in every subsequent request's message array since the agent
// resends full history each step) and differs across unrelated sessions.
// Hashing it gives a stable-per-session, differs-across-sessions key
// without requiring any agent-side plumbing changes.
//
// Deliberately NOT derived from the system message: that's byte-identical
// across EVERY session of the same agent type, so keying on it would
// collapse all concurrent unrelated sessions onto one shard instead of
// giving each session its own affinity.
// Hosts whose backend needs a stable prompt_cache_key to have a real
// chance of landing repeat requests on the same warm machine. Pure and
// exported so this decision is unit-testable without spinning up any
// network mock (see needs-session-affinity.test.js).
export const NEEDS_SESSION_AFFINITY_HOSTS = new Set(["api.b.ai"]);

export function needsSessionAffinity(provider, model, upstreamBaseURL) {
  if (provider === "freemodel" && typeof model === "string" && model.startsWith("gpt-5.6")) {
    return true;
  }
  let host = null;
  try {
    host = new URL(upstreamBaseURL).host;
  } catch {
    return false;
  }
  return NEEDS_SESSION_AFFINITY_HOSTS.has(host);
}

// AI SDK's openai-compatible client forwards unknown providerOptions as
// literal JSON keys, so Entry's `promptCacheKey` ends up camelCase on the
// wire. Mistral's Chat API accepts `prompt_cache_key` only; schema validation
// rejects the camelCase key (and its native schema has no `user` field).
// Scope this adapter to the provider/host, not the public model alias: a
// fallback to a third-party endpoint may have a different wire contract.
export function normalizeMistralCacheRequest(body, route, protocol) {
  if (protocol !== "openai-chat" || !body || typeof body !== "object") return body;
  let host;
  try { host = new URL(route.upstreamBaseURL).hostname; } catch {}
  const provider = typeof route.provider === "string" ? route.provider.toLowerCase() : undefined;
  // Conifer is a separate upstream contract. Production rejects the SDK's
  // camelCase key on its Mistral-family route; native Mistral's snake_case
  // support does not establish Conifer support. Do not invent a new field.
  // Preserve a deliberately supplied snake_case value and unrelated fields.
  const mistralFamily = [route.id, route.upstreamModel].some(value =>
    typeof value === "string" && /(?:^|\/)mistral(?:[-_.]|$)/i.test(value)
  );
  if (provider === "conifer" && mistralFamily) {
    const { promptCacheKey: _unsupported, ...rest } = body;
    return rest;
  }
  if (provider !== "mistral" && host !== "api.mistral.ai") return body;
  const { promptCacheKey, user: _user, ...rest } = body;
  if (typeof rest.prompt_cache_key !== "string" && typeof promptCacheKey === "string" && promptCacheKey.length > 0) {
    rest.prompt_cache_key = promptCacheKey;
  }
  return rest;
}

function derivePromptCacheKey(body) {
  try {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const firstUserMsg = messages.find(m => m?.role === "user");
    if (!firstUserMsg) return null;
    const raw = typeof firstUserMsg.content === "string"
      ? firstUserMsg.content
      : Array.isArray(firstUserMsg.content)
        ? firstUserMsg.content.map(part => (typeof part?.text === "string" ? part.text : "")).join("")
        : "";
    if (!raw) return null;
    // First 500 chars is plenty of entropy to disambiguate sessions while
    // staying cheap to hash on every request.
    return createHash("sha1").update(raw.slice(0, 500)).digest("hex").slice(0, 32);
  } catch {
    return null; // never let a derivation failure break the actual request
  }
}

// ─── Proxy ────────────────────────────────────────────────────────────────────

// Fire-and-forget a metrics/circuit-breaker write off the request hot path.
// metrics-store.js's own contract is that these are non-critical and "must
// never be able to block or slow down the actual proxy request", but every
// call used to be `await`ed inline -- so each proxied request paid ~9 serial
// Neon HTTP round-trips (gauge +/-, breaker read+write, 3-way bucket upserts)
// before the handler could return. Under load that dominates latency and
// hammers the metrics DB. These functions already never reject (they fail
// open internally), so the .catch here is just a belt-and-braces guard
// against an unhandled rejection ever surfacing. Circuit-breaker *reads*
// (isCircuitOpen) stay awaited -- they gate routing -- and metrics-store keeps
// a synchronous in-memory overlay so a deferred write still trips the breaker
// immediately on this instance.
//
// On Vercel the invocation may be frozen shortly after res.end() -- before
// plain fire-and-forget promises finish -- which silently dropped usage/
// spend records and, worse, half of every active-request gauge update (the
// direct cause of the phantom "1124 active requests"). When the platform's
// request context exposes waitUntil (the same Symbol.for("@vercel/request-
// context") contract @vercel/functions wraps -- used directly so no
// dependency is added), deferred work is registered with it so the runtime
// keeps the invocation alive until the writes settle. Outside Vercel (long-
// lived Docker/node processes) the old fire-and-forget path is correct.
const VERCEL_REQ_CONTEXT = Symbol.for("@vercel/request-context");
// Workers' imported waitUntil resolves the *current* invocation by itself.
// Inject the function (never a request's mutable ctx) from worker.js so
// Node/Vercel builds do not import the cloudflare:workers virtual module.
let cloudflareWaitUntil;
export function installCloudflareWaitUntil(register) { cloudflareWaitUntil = register; }
const defer = (p) => {
  if (!p || typeof p.catch !== "function") return;
  const guarded = p.catch(e => console.error(JSON.stringify({ type: "metrics_bg_error", error: e instanceof Error ? e.message : String(e) })));
  try {
    if (cloudflareWaitUntil) { cloudflareWaitUntil(guarded); return; }
    const ctx = globalThis[VERCEL_REQ_CONTEXT]?.get?.();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(guarded);
      return;
    }
  } catch (error) {
    console.error(JSON.stringify({ type: "metrics_waituntil_registration_failed", runtime: IS_WORKERS ? "cloudflare" : "node", error: error instanceof Error ? error.message : String(error) }));
  }
};

// Conifer documents this canonical receipt header on every response, including
// errors. Accept only its documented req_ + 26 character identifier shape;
// arbitrary provider headers, aliases and duplicate/comma-separated values
// never become log metadata. This is a correlation ID, not a cost receipt.
function coniferRequestId(provider, headers) {
  if (provider !== "conifer") return undefined;
  const value = headers.get("x-conifer-request-id");
  return typeof value === "string" && /^req_[A-Za-z0-9]{26}$/.test(value) ? value : undefined;
}

async function proxy(req, res, r, p, model, action, id, isFallback, cbProvider, circuitPrechecked = false, routeIndex = 0, evidenceIdentity = null) {
  const key = process.env[r.upstreamApiKeyEnv];
  if (!key) {
    // Config error, not an upstream failure: handle()'s catch skips breaker/
    // metrics recording for configError, so it must stay a bare "Missing
    // secret <ENV>" with no route detail -- env-var NAMES are internal and
    // this string is echoed to clients in the 502 `failures` array.
    const e = new Error(`Missing secret ${r.upstreamApiKeyEnv}`);
    e.configError = true;
    throw e;
  }
  if (!isHttpUpstream(r.upstreamBaseURL) || !upstreamHostAllowed(r.upstreamBaseURL)) {
    // SSRF guard: refuse non-http(s) upstreams (file:, data:, gopher:, ...)
    // and any host outside the optional UPSTREAM_HOST_ALLOWLIST before
    // fetch() ever sees the URL.
    const e = new Error("Invalid upstream configuration");
    e.configError = true;
    throw e;
  }
  const provider = r.provider || r.upstreamApiKeyEnv || "unknown";
  // All breaker state for this model flows through the single per-model
  // identity chosen by handle() (see cbProvider there) so a fallback chain
  // can't multiply one request's failures across several provider rows.
  const breakerId = cbProvider || provider;

  // Circuit breaker check. handle() pre-checks once per request and passes
  // circuitPrechecked=true so the fallback loop does not re-pay a DB read
  // per candidate; the check still runs here whenever proxy() is entered
  // without that pre-check (direct calls, single-candidate paths).
  if (!circuitPrechecked && (await isCircuitOpen(breakerId, model, breakerRequestOptions(res)))) {
    // Record the attempt (status 0 = rejected before any upstream response)
    // so it is visible in the model's own row, but do NOT count it as an
    // upstream error: nothing reached the provider, so inflating
    // upstream_errors here made provider health look worse than it is and
    // made the error total irreconcilable with actual upstream failures.
    // The rejection is surfaced to the client as a 503 (see handle()).
    recordRequest(provider, model, 0, null, null, null, null, isFallback);
    const e = new Error(`Circuit breaker open for ${provider}:${model}`);
    e.circuitOpen = true;
    throw e;
  }

  if (remainingRequestTime(res) <= 0) {
    const error = new Error("Gateway request deadline exceeded.");
    error.gatewayDeadlineExceeded = true;
    throw error;
  }
  if (req.aborted || (res.destroyed && !res.writableEnded)) {
    const error = new Error("Client disconnected.");
    error.clientDisconnected = true;
    throw error;
  }

  const started = Date.now();
  // Pricing follows the request-start regime, exactly like costOf(). An
  // unannotated/ambiguous route has no evidence and behaves unchanged.
  const routeEvidence = evidenceForRoute(r, evidenceIdentity, started);
  let ttft = null;
  let firstByteMs = null;
  let firstVisibleMs = null;
  let streamOutcome;
  let streamLease;
  let usage = null;
  let costMayHaveAdditionalEffects = false;
  let attemptRecorded = false;
  let upstreamStatus;
  let upstreamRequestIdForDiagnostics;
  // Self-healing in-flight tracking (see beginActiveLease in metrics-store):
  // the old +/- gauge permanently leaked +1 on every dropped decrement and
  // drifted into the thousands. The lease is begun immediately (not awaited
  // -- it must not delay the upstream call) and the end is CHAINED after the
  // begin settles so the DELETE can never race ahead of the INSERT.
  const leaseId = `${id}:${Math.random().toString(36).slice(2, 10)}`;
  const requestLease = beginActiveLease("requests", leaseId);
  // Register real in-flight leases before awaiting a long provider stream.
  defer(requestLease.then(() => scheduleWindowFlush()));
  const upstreamAbort = createUpstreamAbort({
    req, res, requestId: id, model, protocol: p, provider,
    timeoutMs: positiveTimeout(r.timeoutMs, DEFAULT_UPSTREAM_TIMEOUT_MS),
    gatewayDeadlineAt: gatewayDeadlineAt(res),
  });
  try {
    if (upstreamAbort.isAborted()) throw upstreamAbort.signal.reason;

    let outgoingBody;
    if (nativeRequest) {
      outgoingBody = nativeRequest.prepareNativeRequest({ route: r, protocol: p, model, body: req.body }, {
        applyReasoningConfig, normalizeMistralCacheRequest, needsSessionAffinity, derivePromptCacheKey,
      });
    } else {
      // CRITICAL: the client sends OUR public model id (e.g. "hy3", or an alias
      // such as "claude-haiku-5-5"), but the upstream provider may expose that
      // model under a different literal string (e.g. Opencode Zen's real id is
      // "hy3-free"). r.upstreamModel carries the real id when configured; when
      // absent, the route's own canonical id is the upstream id. Either way the
      // client-facing id must NEVER reach the upstream -- with an alias and no
      // upstreamModel, forwarding req.body unchanged used to 404 upstream with
      // the alias as the model. Substitute in every protocol that carries a
      // model in the body.
      const upstreamModel = r.upstreamModel || r.id;
      outgoingBody =
        p !== "gemini-generate" && upstreamModel !== req.body?.model
          ? { ...req.body, model: upstreamModel }
          : req.body;
      // Normalize the canonical reasoning_effort for this exact fallback route.
      outgoingBody = applyReasoningConfig(outgoingBody, r, p);
      outgoingBody = normalizeMistralCacheRequest(outgoingBody, r, p);

      // DPHN's OpenAI-compatible endpoint rejects an empty `tools` array and
      // rejects `tool_choice` when no tools are present. The AI SDK can emit
      // those fields for a normal text-only turn, so normalize the no-tools
      // shape before forwarding. Keep non-empty tool calls unchanged.
      if (p === "openai-chat" && Array.isArray(outgoingBody?.tools) && outgoingBody.tools.length === 0) {
        const { tools: _tools, tool_choice: _toolChoice, ...withoutEmptyTools } = outgoingBody;
        outgoingBody = withoutEmptyTools;
      }

      // Pin gpt-5.6-family FreeModel requests, AND every api.b.ai-hosted model
      // (deepseek-v4-flash-vision-exp, glm-5.3-flash, qwen3.8-flash -- added
      // 2026-08-28), to a stable per-session cache key so best-effort implicit
      // caching has a real chance of hitting on every step, not just when luck
      // lands us on the same backend machine.
      //
      // Found 2026-08-28: confirmed live (two sequential direct calls via the
      // admin reasoning-probe route, same >1024-token prefix) that all three
      // api.b.ai models DO cache correctly when repeat requests land on the
      // same backend -- cached_tokens went from 0 to ~2048/1920 on the second
      // call. So "these models don't cache in production" is the exact same
      // root cause as the gpt-5.6 bug this key was built for: nothing sent a
      // session-affinity hint, so concurrent real users' requests scatter
      // across api.b.ai's backend replicas instead of reliably landing warm.
      // Matched by upstreamBaseURL rather than by provider, since api.b.ai's
      // three routes are labelled with three different provider values
      // (deepseek/zai/qwen, matching each model's real creator for pricing
      // purposes) despite sharing one physical backend that needs the same
      // affinity treatment.
      //
      // Scoped to openai-chat only (not blanket-applied) since that protocol
      // label is also used for Claude routes proxied through a translation
      // layer that may not tolerate -- or even want -- an OpenAI-specific field.
      if (p === "openai-chat" && needsSessionAffinity(r.provider, model, r.upstreamBaseURL) && !outgoingBody.prompt_cache_key) {
        const cacheKey = derivePromptCacheKey(req.body);
        if (cacheKey) outgoingBody = { ...outgoingBody, prompt_cache_key: cacheKey };
      }

    }

    // Transparent Gemini explicit context caching (see gemini-cache.js for
    // the full rationale): if this request carries a systemInstruction big
    // enough to be cache-eligible, swap it out for a `cachedContent`
    // reference so the (large, byte-identical-every-turn) system prompt gets
    // Google's *guaranteed* cache-read discount instead of relying on
    // best-effort implicit caching. Any failure here is swallowed --
    // outgoingBody just falls back to the original, unmodified body.
    // The explicit cache endpoint is Google's native API, not the configured
    // gateway/reseller. Never send another provider's credential to Google.
    const upstreamOrigin = new URL(r.upstreamBaseURL);
    if (p === "gemini-generate" && outgoingBody?.systemInstruction && !outgoingBody.cachedContent && upstreamOrigin.protocol === "https:" && upstreamOrigin.hostname === "generativelanguage.googleapis.com") {
      // Cache creation can incur an independent provider effect even if
      // its response is lost: the token estimator cannot certify all cost.
      costMayHaveAdditionalEffects = true;
      try {
        const cachedContentName = await getOrCreateCachedContent({
          model: r.upstreamModel || model,
          systemInstruction: outgoingBody.systemInstruction,
          apiKey: key,
          signal: upstreamAbort.signal,
          // Optional caching may use at most a quarter of this attempt's
          // remaining time, preserving the generation budget on short routes.
          maxWaitMs: Math.floor(Math.min(remainingRequestTime(res), positiveTimeout(r.timeoutMs, DEFAULT_UPSTREAM_TIMEOUT_MS) - (Date.now() - started)) / 4),
        });
        if (cachedContentName) {
          const { systemInstruction: _drop, ...rest } = outgoingBody;
          outgoingBody = { ...rest, cachedContent: cachedContentName };
        }
      } catch (e) {
        console.error(JSON.stringify({ type: "gemini_cache_wire_error", model, message: e.message }));
      }
    }

    if (upstreamAbort.isAborted()) throw upstreamAbort.signal.reason;
    const response = await fetch(nativeRequest ? nativeRequest.nativeRequestURL(r, p, model, action) : upstreamUrl(r, p, model, action), {
      method: "POST",
      headers: nativeRequest ? nativeRequest.nativeRequestHeaders(r, p, process.env[r.upstreamApiKeyEnv]) : headers(r, p),
      body: JSON.stringify(outgoingBody),
      signal: upstreamAbort.signal,
    });

    // Capture before any early HTTP-error throw or body read. The header is
    // retained only for this attempt's structured server-side diagnostic.
    upstreamStatus = response.status;
    upstreamRequestIdForDiagnostics = coniferRequestId(provider, response.headers);

    if (response.status >= 500 || response.status === 429) {
      const text = await readUpstreamErrorSnippet(response);
      defer(recordBreakerFailure(breakerId, model));
      // Record the real upstream status against this model (not just an
      // anonymous provider-level error) so failed attempts on one model
      // (e.g. a circuit-tripping route) don't show up as unexplained
      // provider errors sitting next to a different model's clean 2xx row.
      recordUpstreamError(provider, model);
      recordRequest(provider, model, response.status, Date.now() - started, ttft, null, null, isFallback);
      attemptRecorded = true;
      const e = new Error(`Upstream ${response.status}: ${redactUpstreamDetail(text)}`);
      e.retryable = true;
      throw e;
    }

    res.status(response.status).set("x-gateway-request-id", id);
    // Staged until the real response commits. A failed pre-commit attempt
    // clears these headers before another route can send its own evidence.
    setRouteEvidenceHeaders(res, routeEvidence);
    for (const [k, v] of response.headers)
      if (forwardableResponseHeader(k))
        res.setHeader(k, v);
    // The upstream's own request id is useful for provider-side support
    // tickets, but it must not share the gateway's header name -- an operator
    // reading `x-gateway-request-id` has to be able to trust it identifies OUR
    // request, and a provider echoing back a value of its choosing would let a
    // hostile upstream forge correlation ids (and poison log joins).
    const upstreamRequestId = response.headers.get("x-request-id");
    if (upstreamRequestId) res.setHeader("x-upstream-request-id", upstreamRequestId);
    // "x-request-id" is deliberately NOT in the allowlist: it is read here and
    // re-emitted under the gateway's own name above, so it can never arrive at
    // the client under a header that looks like it might be ours.

    if (forwardNativeResponse) {
      await forwardNativeResponse({
        response, protocol: p, action, outgoingBody, sink: res, abort: upstreamAbort,
        ...(res.locals.v2IngressCleanup ? { cleanup: res.locals.v2IngressCleanup, maxNonstreamBytes: localIngressModule.OUTPUT_CAP, maxSseEventChars: localIngressModule.OUTPUT_CAP, maxStreamBytes: localIngressModule.OUTPUT_CAP } : {}),
        onNonstreamValue(parsed) {
          try { usage = usageOf(parsed); } catch {}
          if (p === "openai-responses" && ["queued", "in_progress"].includes(parsed?.status)) costMayHaveAdditionalEffects = true;
        },
        onStreamValue(value) { try { usage = mergeUsage(usage, usageOf(value)); } catch {} },
        onStreamStart() {
          streamLease = beginActiveLease("streams", `${leaseId}:s`);
          defer(streamLease.then(() => scheduleWindowFlush()));
        },
        onOutcome(outcome) { streamOutcome = outcome; },
        onProgress(progress) {
          firstByteMs = progress.firstByteAt === null ? null : progress.firstByteAt - started;
          ttft = progress.firstProgressAt === null ? null : progress.firstProgressAt - started;
          firstVisibleMs = progress.firstVisibleAt === null ? null : progress.firstVisibleAt - started;
        },
      });
    } else {
      const contentType = (response.headers.get("content-type") || "").toLowerCase();

      const expectsSse = p === "gemini-generate" ? action === "streamGenerateContent" : outgoingBody.stream === true;
      if (response.ok && expectsSse && !contentType.includes("text/event-stream")) {
        // HTTP200 JSON/HTML in response to an SSE request is not a successful
        // token stream. Cancel without handing an invalid response to the SDK.
        await response.body?.cancel().catch(() => {});
        const error = new Error("upstream_stream_unexpected_content_type");
        error.streamOutcome = error.message;
        throw error;
      }
      if (response.ok && expectsSse && !response.body) {
        const error = new Error("upstream_stream_no_body");
        error.streamOutcome = error.message;
        throw error;
      }
      if (!response.body || !contentType.includes("text/event-stream")) {
        const text = await response.text();
        if (upstreamAbort.isAborted()) throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
        let parsed, parseFailure = false;
        try { parsed = JSON.parse(text); } catch { parseFailure = true; }
        // Preserve genuine reported usage even when the provider returned an
        // error payload under HTTP 2xx. Do not invent usage for truncated JSON.
        if (!parseFailure) { try { usage = usageOf(parsed); } catch {} }
        if (p === "openai-responses" && ["queued", "in_progress"].includes(parsed?.status)) costMayHaveAdditionalEffects = true;
        if (response.ok) {
          const failure = !text.trim() ? "upstream_nonstream_empty_body" : parseFailure ? "upstream_nonstream_invalid_json" : nonstreamFailure(p, parsed, outgoingBody);
          if (failure) {
            // The body has already been fully consumed (or is absent), and no
            // bytes have escaped to the caller. Ordinary fallback and the
            // existing catch can record this as one upstream/breaker failure.
            const error = new Error(failure);
            error.streamOutcome = failure;
            throw error;
          }
        }
        if (upstreamAbort.isAborted()) throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
        res.send(text);
      } else {
        streamLease = beginActiveLease("streams", `${leaseId}:s`);
        defer(streamLease.then(() => scheduleWindowFlush()));
        const expectedCandidates = p === "gemini-generate" ? outgoingBody.generationConfig?.candidateCount : outgoingBody.n;
        streamOutcome = createStreamOutcome(p, Date.now, expectedCandidates, value => {
          // Use the same complete event for metering and outcome classification;
          // individual data lines are not necessarily standalone JSON.
          try { usage = mergeUsage(usage, usageOf(value)); } catch {}
        });
        const reader = response.body.getReader();
        const lineDecoder = createSseLineDecoder(line => streamOutcome.observeLine(line), MAX_SSE_EVENT_CHARS);
        while (true) {
          if (upstreamAbort.isAborted()) {
            // Client is gone: cancel the reader so the upstream connection is
            // released immediately instead of draining the rest of the stream.
            try { await reader.cancel(upstreamAbort.signal.reason); } catch {}
            // A stopped stream is not a successful response. Let the shared
            // catch classify the first cause rather than reset a breaker or
            // count an incomplete attempt as a clean completion.
            throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
          }
          const { done, value } = await reader.read();
          if (done) break;
          streamOutcome.observeBytes();
          try { lineDecoder.push(value); } catch (error) {
            try { await reader.cancel(error); } catch {}
            throw error;
          }
          const progress = streamOutcome.snapshot();
          firstByteMs = progress.firstByteAt === null ? null : progress.firstByteAt - started;
          ttft = progress.firstProgressAt === null ? null : progress.firstProgressAt - started;
          firstVisibleMs = progress.firstVisibleAt === null ? null : progress.firstVisibleAt - started;
          // Do not deliver a false success marker for a role/usage-only
          // response or an unfinished choice in a multi-choice response. If no bytes escaped, the ordinary fallback loop can
          // safely try another candidate; otherwise the transport fails closed.
          // OpenAI-compatible APIs can send a final usage-only event AFTER
          // finish_reason=stop but BEFORE [DONE]. Read it before classifying
          // failure, so the user's actual provider-reported spend is retained.
          const terminalFailure = response.ok && progress.doneMarker ? streamOutcome.failure() : null;
          if (terminalFailure) {
            const error = new Error(terminalFailure);
            error.streamOutcome = error.message;
            try { await reader.cancel(error); } catch {}
            throw error;
          }
          // Parsing a large ready chunk can itself consume the remaining budget.
          // Do not commit the chunk after expiration while timers are waiting.
          if (upstreamAbort.isAborted()) {
            try { await reader.cancel(upstreamAbort.signal.reason); } catch {}
            throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
          }
          // In-band errors are forwarded unchanged but marked failed at EOF.

          // Backpressure: if the client socket is saturated, wait for drain
          // instead of buffering the whole stream in memory. Without this a
          // slow client + fast provider turns into unbounded heap growth on
          // long generations. isAborted above still cuts the loop promptly;
          // drain also resolves on close so a gone client cannot hang us.
          if (!res.write(value)) {
            try {
              await waitForResponseDrain(res, upstreamAbort.signal);
            } catch (error) {
              try { await reader.cancel(error); } catch {}
              throw error;
            }
          }
        }
        if (upstreamAbort.isAborted()) {
          throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
        }
        // Preserve reported usage from a trailing event, but don't fabricate
        // a blank delimiter from an empty buffer: a partial terminal event at
        // EOF was never dispatched to the client's SSE parser.
        lineDecoder.finish();
        streamOutcome.finish();
        const progress = streamOutcome.snapshot();
        firstByteMs = progress.firstByteAt === null ? null : progress.firstByteAt - started;
        ttft = progress.firstProgressAt === null ? null : progress.firstProgressAt - started;
        firstVisibleMs = progress.firstVisibleAt === null ? null : progress.firstVisibleAt - started;
        const failure = response.ok ? streamOutcome.failure() : null;
        if (failure) {
          const error = new Error(failure);
          error.streamOutcome = failure;
          throw error;
        }
        if (upstreamAbort.isAborted()) throw upstreamAbort.signal.reason ?? new Error("Upstream request aborted");
        res.end();
      }

    }

    const latencyMs = Date.now() - started;
    // Bill at the pricing regime in force when the request STARTED (see
    // costOf's 3rd arg), and stamp the matched time-tier name on the log line
    // so a peak/off-peak dispute can be settled from logs alone.
    const { estimatedCost, costBasis } = costObservation(r, usage, started, response.ok && !costMayHaveAdditionalEffects);
    const pricingTier = r.cost ? applyTimeTier(r.cost, scheduleOfRoute(r), started).tierName : null;
    // Feed metrics the SAME normalized (protocol-corrected) token
    // breakdown costOf() just billed against, not the raw usageOf()
    // output -- otherwise metrics-store's cacheHitRate would need to
    // re-derive the Anthropic-additive-vs-subset distinction itself at
    // read time with no protocol info available, which is exactly the
    // bug that regressed DeepSeek's hit rate (89.94% -> 47.35%) when
    // cacheHitRate's formula was first generalized. See cacheBreakdownOf().
    const normalizedUsage = normalizedUsageOf(r, usage);

    if (response.ok) defer(recordBreakerSuccess(breakerId, model));
    recordRequest(provider, model, response.status, latencyMs, ttft, normalizedUsage, estimatedCost, isFallback, costBasis);
    log({ requestId: id, model, protocol: p, provider, routeIndex, ...(routeEvidence ? { routeEvidence } : {}), upstreamStatus, upstreamRequestId: upstreamRequestIdForDiagnostics, status: response.status, latencyMs, ttftMs: ttft, firstByteMs, firstVisibleMs, streamTerminal: streamOutcome?.snapshot().terminal, streamFinishReason: streamOutcome?.snapshot().finishReason, usage: normalizedUsage, cache: cacheSummary(normalizedUsage), estimatedCost, costBasis, pricingTier, isFallback });
  } catch (e) {
    // The 5xx/429 branch records the failure before throwing so it can retain
    // the real upstream status. Only network-level failures reach this catch
    // unrecorded; counting retryable responses again would trip the breaker
    // twice per failed attempt and double the upstream-error metric.
    // If a provider already returned real usage before truncation, account
    // for those reported tokens even though the response itself failed.
    const failedUsage = normalizedUsageOf(r, usage) ?? null;
    const { estimatedCost: failedCost, costBasis: failedCostBasis } = costObservation(r, usage, started, false);
    const abortReason = upstreamAbort.reason();
    if (abortReason === "client") {
      if (e instanceof Error) e.clientDisconnected = true;
      // The CALLER hung up (abandoned request or mid-stream disconnect).
      // Record the attempt (status 0) so volume still reconciles, but no
      // breaker failure and no upstream error: the provider did nothing
      // wrong, and counting client aborts against it opened breakers on
      // healthy providers and polluted upstream_errors.
      if (!attemptRecorded) recordRequest(provider, model, 0, Date.now() - started, ttft, failedUsage, failedCost, isFallback, failedCostBasis);
    } else if (abortReason === "deadline") {
      // The shared fallback-chain budget expired, not the provider's own
      // allotted timeout. Keep any real usage and the attempt count, but do
      // not trip the breaker or mark a healthy provider as an upstream error.
      if (e instanceof Error) e.gatewayDeadlineExceeded = true;
      if (!attemptRecorded) recordRequest(provider, model, 0, Date.now() - started, ttft, failedUsage, failedCost, isFallback, failedCostBasis);
    } else if (!e.retryable && !e.configError) {
      defer(recordBreakerFailure(breakerId, model));
      recordUpstreamError(provider, model);
      recordRequest(provider, model, 0, Date.now() - started, ttft, failedUsage, failedCost, isFallback, failedCostBasis);
    } else if (e.configError) {
      // Config errors are deterministic GATEWAY-side problems (missing
      // secret / invalid upstream URL): count the attempt for observability
      // but neither the breaker nor upstream_errors -- the provider was
      // never validly called (handle()'s catch skips the breaker for
      // configError too, so exactly one recordRequest lands per attempt).
      recordRequest(provider, model, 0, Date.now() - started, ttft, null, null, isFallback);
    }
    // Staged upstream headers must not contaminate fallback/JSON error
    // responses when an attempt failed before writing any bytes.
    if (!res.headersSent) {
      for (const name of res.getHeaderNames()) if (forwardableResponseHeader(name) || name === "x-upstream-request-id" || ROUTE_EVIDENCE_HEADERS.includes(name)) res.removeHeader(name);
    }
    console.error(JSON.stringify({ type: "upstream_attempt_failed", requestId: id, model, protocol: p, provider, routeIndex, ...(routeEvidence ? { routeEvidence } : {}), upstreamStatus, upstreamRequestId: upstreamRequestIdForDiagnostics, elapsedMs: Date.now() - started, firstByteMs, ttftMs: ttft, firstVisibleMs, abortReason, streamOutcome: e.streamOutcome ?? null, headersSent: res.headersSent, estimatedCost: failedCost, costBasis: failedCostBasis }));
    throw e;
  } finally {
    upstreamAbort.cleanup();
    // End only after the upstream lifetime is over, then flush metrics on
    // BOTH success and failure; handle() returns early after success.
    defer(Promise.all([
      requestLease.then(() => endActiveLease("requests", leaseId)),
      streamLease?.then(() => endActiveLease("streams", `${leaseId}:s`)),
    ]).then(() => scheduleWindowFlush()));
  }
}

async function handle(req, res) {
  // Reuse the id minted by the request-id middleware so the header the client
  // already received and every log line from here on agree. Falling back to a
  // fresh id keeps this correct even if handle() is ever invoked without that
  // middleware (e.g. mounted directly in a test).
  requestIdCounter = (requestIdCounter + 1) >>> 0;
  const id = res.locals?.requestId || `gw_${Date.now()}_${requestIdCounter.toString(36).padStart(6, "0")}`;
  const p = protocol(req.path);
  const isPlainText = typeof req.body === "string" && req.is("text/*");
  let model = modelFor(req, p);
  if (isPlainText) {
    // A model can be supplied as ?model=... or X-Model. If omitted, use the
    // first enabled route for this protocol, making a bare text prompt useful
    // without forcing callers to construct a provider-specific JSON body.
    const requestedModel = req.query?.model || req.get("x-model") || req.get("x-gateway-model");
    model = requestedModel || routes().find(r => r.protocol === p && r.enabled !== false)?.id;
    if (p === "openai-chat") req.body = { model, messages: [{ role: "user", content: req.body }] };
    else if (p === "openai-responses") req.body = { model, input: req.body };
    else if (p === "anthropic-messages") req.body = { model, max_tokens: 4096, messages: [{ role: "user", content: req.body }] };
    else if (p === "gemini-generate") req.body = { contents: [{ role: "user", parts: [{ text: req.body }] }] };
  }
  // Resolve using the raw requested ID before canonicalizing it for metrics.
  // Explicit free-only intent must survive every fallback attempt.
  const requestedModel = model;
  model = publicModelId(model);
  const action = actionFor(req, p);
  if (!model) return res.status(400).json({ error: { type: "ModelError", message: "A model is required." } });
  const available = candidates(requestedModel, p);
  // Capture the same candidate-index snapshot, before any awaited breaker or
  // provider work. A later TTL refresh cannot relabel an active attempt.
  const routeEvidenceRegistry = candidateIndexCache.evidence;
  if (!available.length) {
    const freeOnly = typeof requestedModel === "string" && FREE_ID_SUFFIX_RE.test(requestedModel);
    return res.status(404).json({ error: { type: "ModelError", message: freeOnly
      ? "No eligible zero-priced route is configured for this model."
      : `No ${p} route is configured for ${model}.` } });
  }
  // SECURITY: reject a non-object JSON body (e.g. `"hi"` or `[1,2]`, which
  // express.json happily parses) before it reaches proxy(). There, the model
  // substitution does `{ ...req.body, model }` -- spreading a string explodes
  // into {"0":"h","1":"i"} and sends garbage upstream; worse, a huge array
  // body would be re-serialized per candidate. A clean 400 keeps this
  // OpenAI-compatible endpoint behaving like one.
  if (req.body !== undefined && (typeof req.body !== "object" || req.body === null || Array.isArray(req.body))) {
    return res.status(400).json({ error: { type: "InvalidRequestError", message: "Request body must be a JSON object or text/plain prompt." } });
  }
  const failures = [];
  // Exact pre-dispatch configurations known-bad for THIS request.
  // Provider labels are not account identities: another route with the same
  // label can have a different credential reference or endpoint.
  const brokenRouteConfigs = new Set();
  // Rejection accounting so the final status can distinguish "every route
  // was refused locally by its circuit breaker" (gateway-side: 503) from
  // "we really called upstream and it failed" (502), per the counting rules
  // in the README.
  let openCircuitRejections = 0;
  let otherFailures = 0;
  let deadlineExceeded = false;
  // STABILITY: one breaker/metrics identity per model id, regardless of how
  // many provider routes serve it. Every failure path in this handler and in
  // proxy() records against THIS key rather than the individual candidate's
  // provider label -- otherwise a fallback chain of N failing providers
  // counts N failures against a threshold tuned for one-per-request, and a
  // primary outage silently opens the backup's circuit too (cascading
  // failover death). A single-route model behaves exactly as before.
  const cbProvider = `model:${model}`;
  // Breaker identity is per-model, so one check guards the whole chain.
  // breakerChecked flips on the first viable candidate (see below); until
  // then proxy() still performs its own check per attempt.
  let breakerChecked = false;
  let firstViableIndex = -1;
  for (let i = 0; i < available.length; i++) {
    // A previous candidate already sent headers (and possibly streamed
    // partial body bytes) to the real client before failing mid-stream.
    // Retrying here would call res.setHeader() on an already-sent
    // response and throw ERR_HTTP_HEADERS_SENT, which used to get
    // silently swallowed by the catch below as "just another failure" --
    // leaving the client connection half-written and never closed. Fail
    // closed instead: stop trying candidates and cleanly end the stream.
    if (req.aborted || (res.destroyed && !res.writableEnded) || remainingRequestTime(res) <= 0) break;
    if (res.headersSent) {
      console.error(JSON.stringify({ type: "upstream_mid_stream_failure", requestId: id, model, protocol: p, failures }));
      break;
    }
    const r = available[i];
    const provider = r.provider || r.upstreamApiKeyEnv || "unknown";
    const configIdentity = JSON.stringify([r.upstreamApiKeyEnv ?? null, r.upstreamBaseURL]);
    if (brokenRouteConfigs.has(configIdentity)) {
      failures.push(`${provider}: skipped (known-bad configuration)`);
      otherFailures += 1;
      continue;
    }
    // Single breaker check per fallback chain, lazily on first viable
    // candidate: identity is per-model (cbProvider), so re-checking per
    // candidate only re-paid a DB read. isCircuitOpen() never throws
    // (fails open internally); existing comment below explains why this
    // bare await must stay throw-safe.
    if (available.length > 1 && !breakerChecked) {
      breakerChecked = true;
      firstViableIndex = i;
      // isCircuitOpen() is guaranteed to never throw (fails open internally
      // in metrics-store.js) -- this bare await used to be the actual cause
      // of real requests hanging until Vercel's 300s function timeout during
      // a 2026-08-27 Upstash rate-limit incident, since it sat outside the
      // try/catch below with nothing to catch a raw Redis error escaping it.
      if (await isCircuitOpen(cbProvider, model, breakerRequestOptions(res))) {
        openCircuitRejections += available.length - i;
        break; // all remaining candidates share this open breaker
      }
    }
    // Breaker lookup may itself use the remaining request budget. Do not
    // claim an attempt or do further provider preparation after expiration.
    if (remainingRequestTime(res) <= 0) {
      deadlineExceeded = true;
      break;
    }
    try {
      const skipProxyCheck = breakerChecked && i === firstViableIndex;
      await proxy(req, res, r, p, model, action, id, i > 0, cbProvider, skipProxyCheck, i, routeEvidenceRegistry?.get(r));
      return;
    } catch (e) {
      if (res.locals.v2IngressCleanup?.pending()) {
        // A previous reader's cleanup may still own its local envelope.
        // No concurrent fallback attempt is permitted in the staged path.
        await Promise.race([res.locals.v2IngressCleanup.wait(), new Promise(resolve => setTimeout(resolve, 25))]);
        if (res.locals.v2IngressCleanup.pending()) {
          otherFailures += 1;
          failures.push("Local fixture previous attempt cleanup pending.");
          break;
        }
      }
      if (e.clientDisconnected || req.aborted || (res.destroyed && !res.writableEnded)) {
        // No caller remains to receive a fallback. Do not contact another
        // provider, even when no headers were sent by this attempt.
        break;
      }
      if (e.gatewayDeadlineExceeded) {
        deadlineExceeded = true;
        // There is no time left to try another provider. No breaker checks
        // (which may await a metrics read) after the shared deadline expired.
        break;
      }
      // proxy() owns ALL breaker/metrics recording for real upstream failures
      // (5xx/429 inline, network/stream errors in its own catch, circuit-open
      // before the try). This handler must NOT re-record them or every failure
      // would count twice against the breaker and metrics. What stays here is
      // only bookkeeping proxy() couldn't do: the client-facing failure line
      // and marking the exact known-bad configuration to skip duplicates.
      if (e.configError) {
        // Deterministic config error (missing secret / invalid upstream URL):
        // never counted against the breaker, and the env-var name stays
        // server-side only -- the client-facing list gets a generic line.
        failures.push(`${provider}: configuration error`);
        console.error(JSON.stringify({ type: "upstream_config_error", requestId: id, model, protocol: p, provider, error: e.message }));
        brokenRouteConfigs.add(configIdentity);
        otherFailures += 1;
      } else {
        failures.push(`${provider}: ${redactUpstreamDetail(e.message)}`);
        console.error(JSON.stringify({ type: "upstream_failure", requestId: id, model, protocol: p, provider, error: redactUpstreamDetail(e.message) }));
        if (e.circuitOpen) {
          openCircuitRejections += 1;
        } else {
          otherFailures += 1;
          // Stop the chain the moment this attempt trips the shared
          // per-model breaker. recordBreakerFailure is deferred but the
          // local overlay updates synchronously; give it a few microtask
          // turns to land, then re-read (cache-served) before spending
          // another candidate. Preserves the exact threshold semantics:
          // the attempt that reaches CB_THRESHOLD is the last upstream call.
          if (available.length > 1 && i + 1 < available.length) {
            // The provider timeout may have been the first cause even if the
            // gateway budget expired before this catch got CPU time. Preserve
            // the real failure accounting above, but never spend the remaining
            // chain budget probing breaker state or starting another attempt.
            for (let spin = 0; spin < 5; spin += 1) {
              await Promise.resolve();
              if (remainingRequestTime(res) <= 0) {
                deadlineExceeded = true;
                break;
              }
              if (await isCircuitOpen(cbProvider, model, breakerRequestOptions(res))) {
                openCircuitRejections += available.length - (i + 1);
                break;
              }
            }
            if (deadlineExceeded || remainingRequestTime(res) <= 0) {
              deadlineExceeded = true;
              break;
            }
            if (openCircuitRejections > 0 && otherFailures > 0) {
              // Chain just tripped mid-request: remaining candidates would
              // only be circuit-rejected. Account them and stop; final
              // status stays 502 because real upstream failures occurred.
              break;
            }
          }
        }
      }
    }
  }
  // Persist this request's queued metrics. On Vercel this registers the
  // window flush with the invocation's waitUntil so the runtime stays alive
  // until the batch containing this request's events is written; on
  // long-lived Rimbra processes scheduleWindowFlush() coalesces concurrent
  // requests into one flush per METRICS_FLUSH_MS window instead of a full
  // bucket write per request. See metrics-store.js's micro-batcher.
  defer(scheduleWindowFlush());
  if (req.aborted || (res.destroyed && !res.writableEnded)) return;
  if (!res.headersSent) {
    if (deadlineExceeded || remainingRequestTime(res) <= 0) {
      res.status(504).json({ error: { type: "GatewayTimeoutError", message: "Gateway request deadline exceeded.", requestId: id, failures } });
    } else if (openCircuitRejections > 0 && otherFailures === 0) {
      // Every candidate was refused locally by its circuit breaker -- no
      // upstream was contacted on this request, so a 502 "All compatible
      // upstream routes failed" would misattribute a gateway-side rejection
      // to the providers. 503 + Retry-After matched to the breaker cooldown
      // is the honest classification (and what retry-aware clients expect).
      res.setHeader("Retry-After", String(Math.ceil(CB_COOLDOWN_MS / 1000)));
      res.status(503).json({ error: { type: "ServiceUnavailableError", message: `All routes for ${model} are temporarily unavailable: circuit breaker open after repeated upstream failures.`, requestId: id, failures } });
    } else {
      res.status(502).json({ error: { type: "UpstreamError", message: "All compatible upstream routes failed.", requestId: id, failures } });
    }
  } else if (!res.writableEnded) {
    // A normal EOF looks like a successful HTTP200 stream to SDKs. Once
    // any bytes have escaped we must not retry another route or append a
    // possibly malformed frame. Terminate the transport as failed instead.
    res.destroy();
  }
}

// Customer-safe image errors; no raw provider details or automatic retries.
function imageError(res, status, code, message) {
  if (res.headersSent || res.destroyed) return;
  res.setHeader("X-Should-Retry", "false");
  res.status(status).json({ error: {
    type: "ImageGenerationError", code, message, requestId: res.locals.requestId,
  } });
}
function imageAuth(req, res, next) {
  if (!keyHashes().size) return imageError(res, 503, "image_unavailable", "Image generation is currently unavailable.");
  return auth(req, res, next);
}
const imageUnavailable = res => imageError(res, 503, "image_unavailable", "Image generation is currently unavailable.");
const imageFailed = res => imageError(res, 502, "image_generation_failed", "Image generation could not be completed.");

async function handleImageGeneration(req, res) {
  const request = parseImageRequest(req.body, req.get("Idempotency-Key"));
  if (!request) return imageError(res, 400, "invalid_image_request", "Invalid image generation request.");
  const route = enabledImageRoutes().find(route => route.id === request.model);
  if (!route) return imageUnavailable(res);
  const quote = resolveImageQuote(route, request);
  if (quote.error === "image_price_changed") return imageError(res, 409, "image_price_changed", "Image generation price changed. Please try a new request.");
  if (quote.error === "unsupported_image_size") return imageError(res, 400, "unsupported_image_size", "The selected image size is unavailable.");
  if (quote.error === "unsupported_image_quality") return imageError(res, 400, "unsupported_image_quality", "The selected image quality is unavailable.");
  if (quote.error === "unsupported_image_tariff") return imageError(res, 400, "unsupported_image_tariff", "The selected image size and quality combination is unavailable.");
  if (quote.error || quote.tariffMicros === null || quote.providerBudgetMicros === null) return imageUnavailable(res);
  const tariffMicros = quote.tariffMicros;
  const key = process.env[route.upstreamApiKeyEnv];
  if (!key || !imageUpstreamAllowed(route)) return imageUnavailable(res);

  // UUID unique across gateway replicas, matching returned correlation header.
  const id = "gwi_" + randomUUID();
  res.locals.requestId = id;
  res.setHeader("x-gateway-request-id", id);
  const model = request.model;
  const provider = route.provider;
  const breakerId = `image:${model}`;
  const started = Date.now();
  const abort = createUpstreamAbort({ req, res, requestId: id, model, protocol: IMAGE_PROTOCOL, provider,
    timeoutMs: Math.min(positiveTimeout(route.timeoutMs, DEFAULT_UPSTREAM_TIMEOUT_MS), 240_000), gatewayDeadlineAt: gatewayDeadlineAt(res) });
  let claimed = false, dispatched = false, settled = false, valid = false, refusalAttempted = false;
  let status = 0, evidence = null, failureKind = null, lease;
  try {
    if (abort.isAborted()) return imageUnavailable(res);
    if (await isCircuitOpen(breakerId, model, breakerRequestOptions(res))) return imageUnavailable(res);
    if (abort.isAborted()) return imageUnavailable(res);
    try {
      claimed = await claimImageOperation({ operationId: request.operationId, requestId: id, model, tariffMicros, signal: abort.signal, quote });
    } catch {
      // The insert may have committed despite a lost acknowledgment.
      // No outbound call/alternative claim follows an uncertain insert.
      failureKind = "claim_unconfirmed";
      return imageUnavailable(res);
    }
    if (!claimed) return imageError(res, 409, "image_operation_already_claimed", "This image generation request cannot be replayed.");
    if (abort.isAborted()) return imageUnavailable(res);
    const upstream = imageUpstreamRequest(route, request, key, quote);
    lease = beginActiveLease("requests", id);
    defer(lease.then(() => scheduleWindowFlush()));
    // Exactly ONE outbound attempt; no redirects, retries or fallback model,
    // including provider 429/5xx and larger-than-replayable image responses.
    if (abort.isAborted()) return imageUnavailable(res);
    dispatched = true;
    const response = await fetch(upstream.url, {
      method: "POST", headers: upstream.headers, body: JSON.stringify(upstream.body),
      // "manual" is portable to workerd without an extra compatibility
      // flag; every non-2xx (including redirect) is rejected below.
      signal: abort.signal, redirect: "manual",
    });
    status = response.status;
    evidence = coniferEvidence(response, route, undefined, quote);
    if (!response.ok) {
      const refusal = await coniferPreflightRefusal(response, route, quote, () => abort.isAborted());
      if (refusal) {
        // Only this explicit canonical preflight refusal proves the external
        // provider was not contacted and no provider-side hold was created.
        // Persist it before sending a usable proof. A lost ACK is ambiguous
        // to Entry and may be resolved only by the metadata status route.
        evidence = refusal;
        refusalAttempted = true;
        failureKind = "provider_preflight_refused";
        try {
          await settleImagePreflightRefusal({ operationId: request.operationId, requestId: id, model, quote, evidence });
          settled = true;
        } catch {
          failureKind = "refusal_settlement_unconfirmed";
          return imageFailed(res);
        }
        if (abort.isAborted()) return imageUnavailable(res);
        const receipt = imagePreflightReceipt({ operationId: request.operationId, model, ...quote }, id);
        return res.status(422).json({
          error: {
            type: "ImageGenerationError", code: "image_preflight_refused",
            message: "Image generation could not be started.", requestId: id,
          },
          receipt,
        });
      }
      if (response.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
      failureKind = "provider_rejected";
      return imageFailed(res);
    }
    const body = await readLimitedImageResponse(response, () => abort.isAborted());
    evidence = coniferEvidence(response, route, body, quote);
    // Vercel's non-streamed function response body ceiling is 4.5 MB;
    // keep JSON well below it rather than settle an undeliverable receipt.
    const maxBase64Chars = process.env.VERCEL && !IS_WORKERS ? 4_000_000 : undefined;
    const result = evidence.incompatible ? null : normalizeImageResponse(body, route, request, id, Date.now(), maxBase64Chars, quote);
    if (!result) {
      failureKind = "invalid_image_response";
      return imageFailed(res);
    }
    valid = true;
    // Persist exact operation success before returning any priced receipt.
    // Lost settlement acknowledgment is uncertainty, not reason to replay.
    try {
      await settleImageOperation({ operationId: request.operationId, requestId: id, success: true, evidence });
      settled = true;
    } catch {
      failureKind = "settlement_unconfirmed";
      return imageFailed(res);
    }
    if (abort.isAborted()) return imageUnavailable(res);
    res.json(result);
  } catch {
    failureKind = abort.reason() ?? "dispatch_or_response_uncertain";
    imageFailed(res);
  } finally {
    // Never reset/remove a claim. Preserve unknown separately from success.
    if (claimed && !settled && !valid && !refusalAttempted) {
      defer(settleImageOperation({ operationId: request.operationId, requestId: id, success: false, evidence }).catch(() => {
        console.error(JSON.stringify({ type: "image_settlement_unconfirmed", requestId: id }));
      }));
    }
    if (dispatched) {
      const aborted = abort.reason();
      const successResponse = valid && settled && !aborted && res.writableEnded && res.statusCode === 200;
      const countedStatus = aborted === "client" ? 0 : successResponse ? 200 : status && status >= 400 ? status : 502;
      // Retain known provider charges, or a conservative operator-configured
      // budget estimate for every dispatched attempt (including uncertainty).
      // Do NOT count retail customer tariff as provider spend.
      const estimatedCost = evidence?.costNano != null ? evidence.costNano / 1_000_000_000
         : quote.providerBudgetMicros / 1_000_000;
      recordRequest(provider, model, countedStatus, Date.now() - started, null, null, estimatedCost, false);
      if (valid) defer(recordBreakerSuccess(breakerId, model));
      else if (aborted !== "client" && (status === 0 || status >= 500 || status === 429 || status === 200)) {
        recordUpstreamError(provider, model);
        defer(recordBreakerFailure(breakerId, model));
      }
      log({ requestId: id, model, provider, protocol: IMAGE_PROTOCOL, status: countedStatus,
        upstreamStatus: status || null, latencyMs: Date.now() - started,
        images: valid ? 1 : 0, estimatedCost,
        estimatedCostBasis: refusalAttempted ? "provider_preflight_refusal" : evidence?.costNano != null ? "provider_receipt"
          : quote.providerBudgetBasis === "cap" ? "provider_cap_budget_estimate" : "configured_provider_estimate",
        imageSize: quote.size, imageQuality: quote.quality ?? undefined, imageQuoteVersion: quote.version ?? undefined,
        validProviderImage: valid, successResponse,
        providerRequestId: evidence?.requestId ?? undefined,
        receiptSettled: settled, failureKind });
    } else if (failureKind) {
      console.error(JSON.stringify({ type: "image_dispatch_not_admitted", requestId: id, reason: failureKind }));
    }
    abort.cleanup();
    if (lease) defer(lease.then(() => endActiveLease("requests", id)));
    defer(scheduleWindowFlush());
  }
}

// ─── Endpoints ───────────────────────────────────────────────────────────────

// LIVENESS: is this process alive and able to serve? Must be a pure
// in-process check -- no database, no network, no upstream. An orchestrator's
// liveness probe restarts the container when this fails, so a slow or
// unavailable metrics DB must never be able to take down a gateway that is
// otherwise serving traffic perfectly well. Previously /health was the only
// probe and it did live Postgres reads first, which is exactly the coupling
// that turns a metrics outage into a restart loop.
app.get("/health/live", (_req, res) => {
  res.json({
    ok: true,
    status: "alive",
    uptime: Math.floor((Date.now() - startTime) / 1000),
  });
});

// READINESS: can this instance usefully serve proxied traffic? Distinguishes
// "process is up" from "process has a usable route table", so an orchestrator
// can hold traffic until configuration has loaded instead of burning user
// requests on 404s during a cold start. Deliberately does NOT probe providers
// or the metrics DB: both are allowed to be degraded without the instance
// being unable to do its job, and the circuit breakers already handle that at
// request time.
app.get("/health/ready", (_req, res) => {
  const allRoutes = allOperationalRoutes();
  const load = gatewayLoadSnapshot();
  // Autoscale signal: an instance at its concurrency ceiling reports not
  // ready so the platform routes NEW work to a fresher replica instead of
  // continuing to pile onto this one. In-flight requests are unaffected
  // (readiness only gates admission). Inert unless MAX_CONCURRENT_REQUESTS set.
  const saturated = load.saturated;
  const ready = allRoutes.length > 0 && !saturated;
  res.status(ready ? 200 : 503).json({
    ok: ready,
    status: saturated ? "saturated" : ready ? "ready" : "no-routes",
    routes: allRoutes.length,
    routedModels: [...new Set(allRoutes.map(r => r.id))].length,
    load,
    // Build identity so an operator can tell which deploy is actually serving
    // instead of matching timestamps by hand. GIT_SHA / VERCEL_GIT_COMMIT_SHA
    // are injected by the platform; the rest fall back rather than lying.
    version: process.env.GATEWAY_VERSION || undefined,
    gitSha: process.env.GIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || undefined,
    bootedAt: new Date(startTime).toISOString(),
  });
});

// Detailed health (unchanged shape, still does live reads). Kept at /health so
// existing dashboards and uptime checks keep working.
app.get("/health", async (_req, res) => {
  const allRoutes = allOperationalRoutes();
  const configuredProviders = [...new Set(allRoutes.map(r => r.provider || r.upstreamApiKeyEnv || "unknown"))];
  const [activeRequests, activeStreams, cbDetails] = await Promise.all([
    countActiveLeases("requests"),
    countActiveLeases("streams"),
    getAllCircuitBreakers(),
  ]);
  const circuitBreakers = {};
  for (const [key, cb] of Object.entries(cbDetails)) circuitBreakers[key] = cb.state;
  res.json({
    ok: true,
    status: "ok",
    uptime: Math.floor((Date.now() - startTime) / 1000),
    routes: allRoutes.length,
    routedModels: [...new Set(allRoutes.map(r => r.id))],
    providers: configuredProviders,
    circuitBreakers,
    // Leases alive right now: genuinely in-flight upstream attempts /
    // streams, self-healing (see beginActiveLease) -- the old +/- gauge
    // drifted to thousands on dropped decrements.
    activeRequests,
    activeStreams,
    metricsBackend: usingDb() ? "postgres" : "in-memory (single instance only)",
    runtime: IS_WORKERS ? "cloudflare" : process.env.VERCEL ? "vercel" : "node",
    load: gatewayLoadSnapshot(),
    version: process.env.GATEWAY_VERSION || undefined,
    gitSha: process.env.GIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || undefined,
    bootedAt: new Date(startTime).toISOString(),
  });
});

app.get("/metrics", metricsAuth, async (req, res) => {
  const allRoutes = allOperationalRoutes();
  const configuredProviders = [...new Set(allRoutes.map(r => r.provider || r.upstreamApiKeyEnv || "unknown"))];
  const configuredModels = [...new Set(allRoutes.map(r => r.id))];

  // ?daily=global trims the daily-history payload to the scope the built-in
  // dashboard renders (the entry-agents dashboard consumes the unfiltered
  // shape and does not pass this param, so its behavior is unchanged).
  const dailyScope = ["global", "provider", "model"].includes(req.query.daily) ? req.query.daily : undefined;
  const snapshot = await getMetricsSnapshot(configuredProviders, configuredModels, { dailyScope });

  // Attach estimatedCacheSavingsUsd per model: what those cacheRead tokens
  // WOULD have cost at the route's full input rate, minus what they
  // actually cost at the route's real cache-read rate (same precedence --
  // explicit cost.cache_read first, else the CACHE_RATE_MULTIPLIERS_BY_PREFIX
  // fallback, else full input rate / no discount at all) -- reuses
  // cacheRateMultipliersFor so this can never drift from what costOf()
  // actually billed. Only meaningful per-model (a single, known cost
  // config); global/byProvider mix models with different rates, so no
  // savings figure is attached there.
  for (const [modelId, bucket] of Object.entries(snapshot.byModel)) {
    const route = allRoutes.find(r => r.id === modelId);
    const cacheRead = bucket.tokens.cacheRead || 0;
    if (!route?.cost?.input || cacheRead === 0) {
      bucket.estimatedCacheSavingsUsd = 0;
      continue;
    }
    const fallback = cacheRateMultipliersFor(route.id);
    const cacheReadRate = route.cost.cache_read ?? (fallback ? route.cost.input * fallback.cacheRead : route.cost.input);
    bucket.estimatedCacheSavingsUsd = Number((((route.cost.input - cacheReadRate) * cacheRead) / 1e6).toFixed(6));
  }

  res.json({
    uptime: Math.floor((Date.now() - startTime) / 1000),
    ...snapshot,
    metricsBackend: usingDb() ? "postgres" : "in-memory (single instance only)",
    // Explicit metric definitions so every consumer (and operator) reads
    // these numbers the same way they are produced. Additive metadata only.
    definitions: {
      upstreamTimeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
      gatewayRequestTimeoutMs: Number.isFinite(GATEWAY_REQUEST_TIMEOUT_MS) ? GATEWAY_REQUEST_TIMEOUT_MS : null,
      ttft: "first semantic generation progress (reasoning, text, refusal, tool), not first raw SSE byte; request logs also include firstByteMs and firstVisibleMs",
      requests: "upstream attempts, one record per candidate tried (fallback attempts included); a client request that exhausted N routes counts N - use requests minus fallbacks for an approximation of client-visible requests",
      status0: "status code 0 marks an attempt that produced no upstream response: client disconnect, timeout, circuit-open rejection, or gateway config error",
      upstreamErrors: "attempts that failed against an actual upstream: 5xx/429 responses, transport errors, and timeouts - excludes client disconnects, circuit-open rejections, and gateway config errors",
      activeRequests: "upstream attempts with a live lease right now (self-healing; see ACTIVE_LEASE_TTL_MS)",
      activeStreams: "streaming responses with a live lease right now",
      latency: `percentiles (nearest-rank) plus arithmetic mean (avg), over the most recent ${500} recorded attempts per bucket`,
      tokens: "input is uncached-only input; cacheRead/cacheWrite are separate buckets; total = input + cacheRead + cacheWrite + output",
      estimatedSpend: "estimate from configured token prices; images use provider receipt when available, otherwise configured provider estimate or provider cap budget estimate (including uncertain dispatch); not a provider invoice",
      dayBoundary: "Africa/Lagos (WAT, UTC+1, no DST) - daily rollups start at 12am WAT",
      dailyRetention: "unbounded (gw_metrics_daily rows are never deleted)",
    },
  });
});

// Resolves a route's exposed `cost` so cache_read/cache_write are never
// left undefined when a route only qualifies for the FALLBACK multiplier
// (see CACHE_RATE_MULTIPLIERS_BY_PREFIX above) instead of its own explicit
// rate. CRITICAL FIX 2026-08-19: this endpoint used to return `r.cost`
// completely raw -- costOf() (real billing, this file) resolves the
// fallback internally, but the entry-agents app's OWN cost estimator
// (apps/web/lib/models.ts, `estimateModelUsageCost`) fetches this exact
// /v1/models response as its pricing source, for BOTH the UI's displayed
// "Usage breakdown" estimate AND the actual credit-ledger debit
// (apps/web/app/workflows/chat-post-finish.ts, debitForModelUsage) --
// there is no separate real-billing path on the app side. With
// cache_read left undefined for gpt-5.6-*, its estimator's own
// `costTier?.cache_read ?? inputPrice` fallback silently billed 100% of
// cached tokens at the FULL input rate, for real, out of users' actual
// credit balance -- not just a display glitch. Confirmed against real
// usage data: an 88-step gpt-5.6-luna session with 9.5M of 11.9M input
// tokens cache-hit was billed ~$2.43 (full-price-equivalent) instead of
// the correct ~$0.75 with the discount applied. Baking the resolved rate
// in here fixes both call sites (display + real debit) with one change,
// without touching either of the app's cost-estimation functions.
// Optional evidence must not make an existing route unavailable if metadata
// or pricing is malformed; ordinary routing and billing own their checks.
function evidenceForRoute(route, identity, atMs) {
  if (!identity) return null;
  try { return routeEvidenceForTariff(identity, resolvedCostFor(route, atMs), route.billingMultiplier ?? 1); }
  catch { return null; }
}

function resolvedCostFor(r, atMs) {
  if (!r.cost) return r.cost;
  // TIME tier first, exactly as costOf() bills: the exposed /v1/models price
  // must be the price in force NOW, not the static base, or the app-side
  // estimator above re-introduces the 2026-08-19 class of bug for every
  // scheduled route (display AND real debit would use peak rates off-peak).
  const timeApplied = applyTimeTier(r.cost, scheduleOfRoute(r), atMs).cost;
  const resolved = { ...timeApplied, ...resolvedCacheRates(r, timeApplied) };
  // Context overrides inherit rates from the raw, time-applied base before
  // fallback pricing is derived. Reuse costOf's exact precedence.
  for (const key of Object.keys(resolved)) {
    if (!CONTEXT_TIER_KEY_RE.test(key)) continue;
    const tier = timeApplied[key];
    if (!tier || typeof tier !== "object") continue;
    resolved[key] = { ...tier, ...resolvedCacheRates(r, { ...timeApplied, ...tier }) };
  }
  return resolved;
}

app.get("/v1/models", modelsAuth, (_req, res) => {
  const allRoutes = routes();
  const now = Date.now();
  const images = enabledImageRoutes(allRoutes).map(imageCatalogEntry);
  const withImages = payload => images.length ? { ...payload, data: [...payload.data, ...images] } : payload;
  if (modelsPayloadCache.source === allRoutes && modelsPayloadCache.payload && now < modelsPayloadCache.validUntil) {
    return res.json(withImages(modelsPayloadCache.payload));
  }
  // Earliest upcoming tier boundary across scheduled routes bounds this
  // payload's lifetime (60s cap; see the cache declaration above). Routes
  // without a schedule contribute nothing and keep identity-cache behavior.
  let validUntil = Infinity;
  for (const route of allRoutes) {
    const schedule = scheduleOfRoute(route);
    if (!schedule) continue;
    const boundary = nextPricingBoundaryMs(schedule, now);
    if (boundary !== null) validUntil = Math.min(validUntil, boundary);
    else validUntil = Math.min(validUntil, now + 60_000);
  }
  if (validUntil !== Infinity) validUntil = Math.min(validUntil, now + 60_000);
  const grouped = new Map();
  const routeEvidenceRegistry = buildRouteEvidenceRegistry(allRoutes);
  // An alias is a separate CATALOG entry (clients must be able to discover
  // it) but NOT a separate route object. Add it to the same entry's
  // protocol-specific route lists so reasoning/cost metadata is inherited.
  const addToCatalog = (publicId, route) => {
    let entry = grouped.get(publicId);
    if (!entry) {
      entry = { id: publicId, object: "model", name: publicId === route.id ? route.name || route.id : route.name || publicId, owned_by: route.provider || "gateway", protocols: [], context_window: route.context_window, cost: resolvedCostFor(route, now), _routesByProtocol: new Map(), _allRoutes: [] };
      grouped.set(publicId, entry);
    }
    if (!entry.protocols.includes(route.protocol)) entry.protocols.push(route.protocol);
    const protocolRoutes = entry._routesByProtocol.get(route.protocol) || [];
    protocolRoutes.push(route);
    entry._routesByProtocol.set(route.protocol, protocolRoutes);
    entry._allRoutes.push(route);
  };
  for (const route of allRoutes.filter((route) => route.enabled !== false)) {
    addToCatalog(route.id, route);
    for (const alias of aliasStrings(route.aliases)) if (alias !== route.id) addToCatalog(alias, route);
  }
  const data = [...grouped.values()].map((entry) => {
    const reasoning_by_protocol = Object.fromEntries([...entry._routesByProtocol].map(([protocolName, protocolRoutes]) => [protocolName, aggregateReasoningMetadata(protocolRoutes)]));
    const { _routesByProtocol, _allRoutes, ...publicEntry } = entry;
    // A fallback chain is not a prediction of its winning provider. Only a
    // single eligible, explicitly annotated route for a protocol can supply
    // catalog evidence; a completed response can still identify its actual
    // annotated winner via headers even if the catalog was ambiguous.
    const route_evidence_by_protocol = Object.fromEntries([..._routesByProtocol].flatMap(([protocolName, protocolRoutes]) => {
      if (protocolRoutes.length !== 1) return [];
      const route = protocolRoutes[0];
      const evidence = evidenceForRoute(route, routeEvidenceRegistry.get(route), now);
      return evidence ? [[protocolName, evidence]] : [];
    }));
    return { ...publicEntry, reasoning: aggregateReasoningMetadata(_allRoutes), reasoning_by_protocol,
      ...(Object.keys(route_evidence_by_protocol).length ? { route_evidence_by_protocol } : {}) };
  });
  const payload = { object: "list", data };
  modelsPayloadCache = { source: allRoutes, payload, validUntil };
  res.json(withImages(payload));
});

// Image JSON/base64 buffers need a stricter per-instance concurrency ceiling
// than token streaming. Release only when the entire handler finishes, not
// at an early client disconnect while upstream/settlement is still pending.
const configuredImageConcurrency = Number(process.env.MAX_CONCURRENT_IMAGE_REQUESTS || (IS_WORKERS ? 1 : 2));
const maxConcurrentImages = Number.isInteger(configuredImageConcurrency) && configuredImageConcurrency > 0
  ? Math.min(configuredImageConcurrency, IS_WORKERS ? 1 : 4) : 1;
let inFlightImages = 0;
async function imageConcurrencyHandler(req, res) {
  if (inFlightImages >= maxConcurrentImages) return imageUnavailable(res);
  inFlightImages++;
  try { await handleImageGeneration(req, res); }
  catch { imageFailed(res); }
  finally { inFlightImages--; }
}
app.post("/v1/images/generations", imageAuth, concurrencyGuard, spendLimitGuard, imageConcurrencyHandler);
// Read-only narrow affirmative refusal lookup (never regenerates, never
// retrieves images, and does not disclose other operation outcomes).
app.post("/v1/images/operation-status", imageAuth, async (req, res) => {
  const request = parseImageStatusRequest(req.body, req.get("Idempotency-Key"));
  if (!request) return imageError(res, 400, "invalid_image_request", "Invalid image operation request.");
  try {
    const id = await lookupImagePreflightRefusal(request);
    if (id) {
      // Match the original durable receipt identity, not this lookup's
      // transport correlation ID; callers validate both header and body.
      res.setHeader("x-gateway-request-id", id);
      return res.json({ receipt: imagePreflightReceipt(request, id) });
    }
  } catch {
    // DB unavailable or an unconfirmed read is unresolved, not zero.
  }
  return imageError(res, 409, "image_operation_unresolved", "Image generation outcome is not confirmed.");
});
app.get("/v1/decision-models", auth, decisionCatalogHandler);
app.post("/v1/systemone", auth, concurrencyGuard, spendLimitGuard, createDecisionHandler({
  deadlineAt: gatewayDeadlineAt,
  onAttempt: ({ requestId, provider, model, status, latency, usage, estimatedCost, costBasis }) => {
    recordRequest(provider, model, status, latency, null, usage ? {
      input: usage.input_tokens, output: 0, cache_read: 0, cache_write: 0, reasoning: 0,
    } : null, usage ? estimatedCost : null, false);
    log({ type: "decision_meter", requestId, provider, model, status, estimatedCost, costBasis });
    defer(scheduleWindowFlush());
  },
}));
// Staged v2 bootstrap. An explicit feature flag alone cannot authorize
// inference: without a successfully installed trusted runtime, fail closed.
// The default Worker entry/config remains unchanged and v1 is untouched.
let stagedNativeHandler = null, stagedNativeInstalling=false;
export async function installGatewayV2NativeRuntime(config) {
  if (!v2RuntimeEnabled()) return false;
  if (stagedNativeHandler||stagedNativeInstalling) throw Error("v2_runtime_already_installed");
  if(!upstreamHostAllowlist().size)throw Error("v2_runtime_requires_upstream_allowlist");
  const ingress=nativeIngressConfig();
  const responseLimit=config.maxResponseBytes??ingress.responseBudgetBytes;
  if(responseLimit>ingress.responseBudgetBytes)throw Error("v2_response_exceeds_ingress_envelope");
  stagedNativeInstalling=true;
  try {
  const {createV2NativeRuntime}=await import("./v2/native-runtime.js");
  const {createV2NativeHttpHandler}=await import("./v2/native-http.js");
  const runtime=createV2NativeRuntime({...config,enabled:true,maxResponseBytes:responseLimit,
    verifyInferenceBearer:async supplied=>inHashSet(keyHashes(),supplied),
    allowUpstream:url=>isHttpUpstream(url)&&upstreamHostAllowed(url),readUsage:usageOf,mergeUsage});
  stagedNativeHandler=createV2NativeHttpHandler({runtime,deadlineAt:gatewayDeadlineAt,
    resolveNativeContext:req=>{
      if(req.params?.modelAction!==undefined){
        const raw=req.params.modelAction,idx=raw.lastIndexOf(":");
        return {protocol:"gemini-generate",model:idx<0?"":raw.slice(0,idx),action:idx<0?null:raw.slice(idx+1)};
      }
      const p=protocol(req.path);return {protocol:p,model:modelFor(req,p),action:null};
    }});
  return true;
  } finally {stagedNativeInstalling=false;}
}
const routeNative=async(req,res,next,admittedNative=false)=>{
  if(!v2RuntimeEnabled())return admittedNative?nativeUnavailable(res):handle(req,res,next);
  // An enable transition after the legacy parser is not an admitted v2
  // envelope. Refuse rather than parse or dispatch outside its accounting.
  if(!admittedNative)return nativeUnavailable(res);
  const refused=()=>nativeUnavailable(res);
  // Runs only after the existing auth, concurrency, spend and body guards.
  // Never initialize trusted authorities or read dedicated bindings for an
  // unauthenticated request. Check the hook's state even if a late/uncertain
  // installer created a handler; ambiguous installation cannot reopen it.
  if(workerV2Bootstrap){
    try{if(req.aborted||res.destroyed)return;if(await workerV2Bootstrap.ensure({waitUntil:cloudflareWaitUntil,cleanup:res.locals.v2IngressCleanup})!=="installed")return res.destroyed?undefined:refused();}
    catch{return res.destroyed?undefined:refused();}
  }
  if(req.aborted||res.destroyed)return;
  if(!stagedNativeHandler)return refused();
  return stagedNativeHandler(req,res,next);
};
app.post("/v1/chat/completions", auth, concurrencyGuard, spendLimitGuard, bodySizeGuard, routeNative);
app.post("/v1/responses", auth, concurrencyGuard, spendLimitGuard, bodySizeGuard, routeNative);
app.post("/v1/messages", auth, concurrencyGuard, spendLimitGuard, bodySizeGuard, routeNative);
app.post("/v1beta/models/:modelAction", auth, concurrencyGuard, spendLimitGuard, bodySizeGuard, routeNative);

app.get("/v1/debug/routes", metricsAuth, (_req, res) => {
  res.json({
    routes: [...routes(), ...configuredImageRoutes()].map(r => ({
      id: r.id,
      aliases: aliasStrings(r.aliases),
      protocol: r.protocol,
      provider: r.provider,
      upstreamBaseURL: r.upstreamBaseURL,
      upstreamModel: r.upstreamModel || r.id,
      upstreamApiKeyEnv: r.upstreamApiKeyEnv,
      priority: r.priority ?? 100,
      enabled: r.protocol === IMAGE_PROTOCOL ? enabledImageRoutes().some(route => route.id === r.id) : r.enabled !== false,
      cost: r.protocol === IMAGE_PROTOCOL ? imageCatalogEntry(r).cost : r.cost,
      ...(r.protocol === IMAGE_PROTOCOL ? {
        image_sizes: imageCatalogEntry(r).image_sizes, image_default_size: r.image_default_size,
        image_default_quality: r.image_default_quality, image_tariffs: r.image_tariffs,
        image_quote_version: imageCatalogEntry(r).image_quote_version,
        image_quality: r.image_quality, image_output_estimates_usd: r.image_output_estimates_usd,
        provider_max_cost_usd: r.provider_max_cost_usd, estimated_provider_cost_usd: r.estimated_provider_cost_usd, image_provider_profile: r.image_provider_profile,
      } : {}),
      context_window: r.context_window,
      reasoning: r.reasoning,
      source: discovered.includes(r) ? "discovered" : "configured",
    })),
  });
});

// ─── Dashboard + landing paths ────────────────────────────────────────────────
// The gateway is an API surface only. The dashboard and public landing page
// live in a separate application, so these paths must never redirect visitors
// or issue cookies. Return an explicit JSON response instead.
const gatewayHtmlRemoved = (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(410).json({
    error: {
      type: "GoneError",
      message: "The gateway HTML dashboard has been removed. Use the API routes instead.",
    },
  });
};

app.get("/", gatewayHtmlRemoved);
app.get("/admin", gatewayHtmlRemoved);

// Catch-all 404 in JSON: no route serves HTML anymore, so Express's default
// HTML 404 page must never appear on this API surface.
app.use((_req, res) => {
  res.status(404).json({ error: { type: "NotFoundError", message: "Unknown API route." } });
});


// ─── Error handling ─────────────────────────────────────────────────────────
// Express's default error handler returns an HTML page (with a stack trace
// when NODE_ENV != production) for anything that reaches it -- malformed JSON
// from express.json, unexpected middleware throws, etc. Everything else in
// this API answers with OpenAI-shaped JSON errors, so normalize here and
// never leak internals to clients. Must be registered AFTER all routes.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (res.headersSent) return res.end();
  const status = Number(err?.status || err?.statusCode) || 500;
  // Body-too-large is a real, expected condition on a proxy accepting big
  // prompts; report it as a clean 413 instead of a generic 500.
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: { type: "InvalidRequestError", message: "Request body exceeds the maximum allowed size." } });
  }
  if (status === 400 && (err?.type === "entity.parse.failed" || err instanceof SyntaxError)) {
    return res.status(400).json({ error: { type: "InvalidRequestError", message: "Request body is not valid JSON." } });
  }
  console.error(JSON.stringify({ type: "unhandled_error", error: err instanceof Error ? err.message : String(err) }));
  res.status(status === 400 ? 400 : 500).json({ error: { type: "GatewayError", message: status === 400 ? "Bad request." : "Internal gateway error." } });
});

// ─── Discovery ───────────────────────────────────────────────────────────────

async function discover() {
  const sources = parseJson("MODEL_DISCOVERY_JSON", []);
  if (!Array.isArray(sources)) return;
  const fresh = [];
  for (const s of sources) try {
    if (!s || typeof s.url !== "string" || !isHttpUpstream(s.url)) {
      console.error(`Discovery skipped for ${s?.provider || String(s?.url)}: url must be a valid http(s) URL`);
      continue; // never let one malformed source entry abort the whole round
    }
    const key = process.env[s.apiKeyEnv]; if (!key) continue;
    const response = await fetch(s.url, { headers: { Authorization: `Bearer ${key}`, "x-api-key": key }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json(), list = Array.isArray(body) ? body : body.data || body.models || [];
    for (const item of list) {
      const upstreamModel = typeof item === "string" ? item : item.id || item.name;
      if (!upstreamModel) continue;
      for (const p of s.protocols || ["openai-chat"])
        fresh.push(normalizeRouteFreeId({ id: s.aliases?.[upstreamModel] || upstreamModel, upstreamModel, protocol: p, provider: s.provider, upstreamBaseURL: s.baseURL, upstreamApiKeyEnv: s.apiKeyEnv, priority: s.priority ?? 100, cost: s.cost, context_window: item.context_window || s.context_window, reasoning: item.reasoning ?? s.reasoning }));
    }
  } catch (e) { console.error(`Discovery failed for ${s.provider || s.url}: ${e.message}`); }
  // STABILITY: if EVERY source errored this round, treat it as a transient
  // discovery-endpoint outage and keep the previous catalog instead of
  // atomically wiping every discovered route until the next refresh window.
  const allFailed = sources.length > 0 && fresh.length === 0;
  if (allFailed && discovered.length > 0) {
    console.error(JSON.stringify({ type: "discovery_all_sources_failed", keeping: discovered.length }));
    return;
  }
  discovered = fresh;
  console.log(`Discovered ${fresh.length} model/protocol routes`);
}

if (!IS_WORKERS) {
  await discover();
  setInterval(discover, Number(process.env.DISCOVERY_REFRESH_MS || 21600000)).unref();
}

// Validate the operator's route/discovery configuration once at startup.
// Deliberately runs AFTER the first discover() so the report covers the full
// effective route set, and deliberately does not throw: a malformed route
// must not stop the gateway from booting and serving the routes that are
// valid. Everything it reports is a problem that would otherwise only ever
// surface as a user-visible 502 on the first request that hits it.
configuredImageRoutes();
validateStartupConfig({
  routeSources: [
    ["MODEL_ROUTES_JSON", parseRouteList("MODEL_ROUTES_JSON")],
    ["EXTRA_MODEL_ROUTES_JSON", parseRouteList("EXTRA_MODEL_ROUTES_JSON")],
    ["EXTRA_MODEL_ROUTES_JSON_2", parseRouteList("EXTRA_MODEL_ROUTES_JSON_2")],
    ["EXTRA_MODEL_ROUTES_JSON_3", parseRouteList("EXTRA_MODEL_ROUTES_JSON_3")],
    ["EXTRA_MODEL_ROUTES_JSON_4", parseRouteList("EXTRA_MODEL_ROUTES_JSON_4")],
    ["EXTRA_MODEL_ROUTES_JSON_5", parseRouteList("EXTRA_MODEL_ROUTES_JSON_5")],
    ["EXTRA_MODEL_ROUTES_JSON_6", parseRouteList("EXTRA_MODEL_ROUTES_JSON_6")],
    ["EXTRA_MODEL_ROUTES_JSON_7", parseRouteList("EXTRA_MODEL_ROUTES_JSON_7")],
    ["EXTRA_MODEL_ROUTES_JSON_8", parseRouteList("EXTRA_MODEL_ROUTES_JSON_8")],
    ["EXTRA_MODEL_ROUTES_JSON_9", parseRouteList("EXTRA_MODEL_ROUTES_JSON_9")],
    ["EXTRA_MODEL_ROUTES_JSON_10", parseRouteList("EXTRA_MODEL_ROUTES_JSON_10")],
    ["EXTRA_MODEL_ROUTES_JSON_11", parseRouteList("EXTRA_MODEL_ROUTES_JSON_11")],
    ["EXTRA_MODEL_ROUTES_JSON_12", parseRouteList("EXTRA_MODEL_ROUTES_JSON_12")],
    ["EXTRA_MODEL_ROUTES_JSON_13", parseRouteList("EXTRA_MODEL_ROUTES_JSON_13")],
    ["EXTRA_MODEL_ROUTES_JSON_14", parseRouteList("EXTRA_MODEL_ROUTES_JSON_14")],
    ["EXTRA_MODEL_ROUTES_JSON_15", parseRouteList("EXTRA_MODEL_ROUTES_JSON_15")],
    ["EXTRA_MODEL_ROUTES_JSON_16", parseRouteList("EXTRA_MODEL_ROUTES_JSON_16")],
    ["EXTRA_MODEL_ROUTES_JSON_17", parseRouteList("EXTRA_MODEL_ROUTES_JSON_17")],
    ["EXTRA_MODEL_ROUTES_JSON_18", parseRouteList("EXTRA_MODEL_ROUTES_JSON_18")],
    ["EXTRA_MODEL_ROUTES_JSON_19", parseRouteList("EXTRA_MODEL_ROUTES_JSON_19")],
    ["EXTRA_MODEL_ROUTES_JSON_20", parseRouteList("EXTRA_MODEL_ROUTES_JSON_20")],
    ["EXTRA_MODEL_ROUTES_JSON_21", parseRouteList("EXTRA_MODEL_ROUTES_JSON_21")],
    ["EXTRA_MODEL_ROUTES_JSON_22", parseRouteList("EXTRA_MODEL_ROUTES_JSON_22")],
  ],
  discoverySources: parseJson("MODEL_DISCOVERY_JSON", []),
});

if (!process.env.VERCEL && !IS_WORKERS) {
  const server = app.listen(PORT, () => console.log(`Entry Gateway listening on :${PORT}; models=${[...new Set(routes().map(r => r.id))].join(",") || "none"}`));
  // LONG STREAMS: Node's default requestTimeout (300s) kills legitimately
  // long streaming completions (max-reasoning turns can run longer). The
  // upstream hard timeout (route timeoutMs / UPSTREAM_TIMEOUT_MS) already
  // governs every proxied request, so the HTTP server layer must not impose
  // a second, tighter ceiling. headersTimeout stays at its default so slow
  // clients cannot hold headers forever; an idle keep-alive socket still
  // times out normally. Vercel enforces its own maxDuration regardless.
  server.requestTimeout = 0;
  // Keep-alive tuning for autoscaled Rimbra replicas behind a load balancer:
  // reuse inbound sockets instead of paying a TCP+TLS handshake per request,
  // and bound how long an idle socket is held. headersTimeout stays default.
  server.keepAliveTimeout = Math.max(1000, Number(process.env.SERVER_KEEPALIVE_MS || 65000));
  server.headersTimeout = Math.max(server.keepAliveTimeout + 1000, Number(process.env.SERVER_HEADERS_TIMEOUT_MS || 66000));

  // STABILITY: graceful shutdown for the self-hosted/Docker path. On SIGTERM
  // (docker stop, orchestrator rollout) stop accepting new connections, give
  // in-flight proxied requests a bounded window to finish -- these can be
  // long streaming calls -- then force-close so the process never hangs the
  // container's kill timeout.
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ type: "shutdown_start", signal }));
    const forceTimer = setTimeout(() => {
      console.error(JSON.stringify({ type: "shutdown_force_close" }));
      server.closeAllConnections?.();
      process.exit(0);
    }, Number(process.env.SHUTDOWN_GRACE_MS || 30000)).unref();
    server.close(async (err) => {
      clearTimeout(forceTimer);
      if (err) { console.error(JSON.stringify({ type: "shutdown_error", error: err.message })); process.exit(1); }
      // Drain the final metrics window before exit so a rolling deploy /
      // scale-in does not lose the last batch of usage+spend records.
      try { await flushPendingWrites(); } catch {}
      console.log(JSON.stringify({ type: "shutdown_complete" }));
      process.exit(0);
    });
    server.closeIdleConnections?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Crash loudly rather than limping along in an undefined state: Node 20
  // already throws on unhandled rejections by default, but that surfaces as
  // an opaque stack trace; log a structured line and exit non-zero so
  // supervisors/containers restart cleanly with full context in the logs.
  process.on("unhandledRejection", (reason) => {
    console.error(JSON.stringify({ type: "unhandled_rejection", error: reason instanceof Error ? reason.message : String(reason) }));
    process.exit(1);
  });
}
export default app;
