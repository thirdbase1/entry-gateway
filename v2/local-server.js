// This entry is deliberately limited to local, synthetic fixture traffic.
// Production worker.js and npm start continue to use server.js.
if (process.env.NODE_ENV !== "test" || process.env.VERCEL !== "1") throw new Error("Gateway v2 local fixture requires NODE_ENV=test and VERCEL=1");
if (process.env.GATEWAY_METRICS_DATABASE_URL || process.env.GATEWAY_IMAGE_GENERATION_ENABLED === "1" || process.env.GATEWAY_DECISIONS_ENABLED === "1") throw new Error("Gateway v2 local fixture cannot activate durable metrics or paid media/decision lanes");
const discovery = JSON.parse(process.env.MODEL_DISCOVERY_JSON || "[]");
if (!Array.isArray(discovery) || discovery.length || process.env.UPSTREAM_HOST_ALLOWLIST !== "127.0.0.1") throw new Error("Gateway v2 local fixture requires loopback-only routing and no discovery");
for (const [key, raw] of Object.entries(process.env)) {
  if (!raw || (key !== "MODEL_ROUTES_JSON" && !/^EXTRA_MODEL_ROUTES_JSON(?:_\d+)?$/.test(key))) continue;
  const parsed = JSON.parse(raw);
  for (const route of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!route || typeof route.upstreamBaseURL !== "string") throw new Error("Invalid local fixture route");
    const url = new URL(route.upstreamBaseURL);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) throw new Error("Gateway v2 local fixture permits only explicit loopback HTTP upstreams");
  }
}
// Keep the entire disposable fixture process loopback-only even if a route
// changes during a TTL refresh or a fixture responds with a redirect.
const fixtureFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) throw new Error("Gateway v2 fixture blocked a non-loopback request");
  return fixtureFetch(input, { ...init, redirect: "error" });
};
const { default: app } = await import("../server.js?entry-gateway-v2-registry");
export default app;
