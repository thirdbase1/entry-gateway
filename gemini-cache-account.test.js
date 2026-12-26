import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.GATEWAY_METRICS_DATABASE_URL;
const { getOrCreateCachedContent } = await import("./gemini-cache.js");

test("explicit cache scope is keyed by Google credential and abort never starts a cache creation", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json({ name: `cachedContents/mock-${++calls}`, expireTime: new Date(Date.now() + 3600_000).toISOString() });
  };
  try {
    const shared = { model: "gemini-3.5-flash", systemInstruction: { parts: [{ text: "synthetic".repeat(1800) }] } };
    const a = await getOrCreateCachedContent({ ...shared, apiKey: "fake-google-project-a" });
    const b = await getOrCreateCachedContent({ ...shared, apiKey: "fake-google-project-b" });
    assert.equal(a, "cachedContents/mock-1");
    assert.equal(b, "cachedContents/mock-2");
    assert.equal(await getOrCreateCachedContent({ ...shared, apiKey: "fake-google-project-a" }), a);
    const canceled = AbortSignal.abort();
    assert.equal(await getOrCreateCachedContent({ ...shared, apiKey: "fake-google-project-c", signal: canceled }), null);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("Google-reported expireTime limits reuse; past or unsupported model doesn't create useless cache", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => Response.json({
    name: `cachedContents/expiry-${++calls}`,
    expireTime: new Date(Date.now() - 1000).toISOString(),
  });
  try {
    const input = { model: "gemini-3.5-flash", systemInstruction: { parts: [{ text: "synthetic".repeat(1800) }] }, apiKey: "expiry-test-key" };
    assert.equal(await getOrCreateCachedContent(input), null);
    assert.equal(await getOrCreateCachedContent({...input, model: "gemini-4-neon"}), null);
    assert.equal(calls, 1, "Gemini 4 supports implicit caching only");
  } finally { globalThis.fetch = originalFetch; }
});

test("shorter provider expiration refreshes the exact credential's cache before expiry", async () => {
  const originalFetch = globalThis.fetch;
  const realNow = Date.now;
  let offset = 0;
  let calls = 0;
  Date.now = () => realNow() + offset;
  globalThis.fetch = async () => Response.json({
    name: `cachedContents/short-expiry-${++calls}`,
    expireTime: new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  try {
    const input = {model: "gemini-3.5-flash", systemInstruction: {parts: [{text: "short-expiry-test".repeat(1000)}]}, apiKey: "synthetic-expiry-key"};
    assert.equal(await getOrCreateCachedContent(input), "cachedContents/short-expiry-1");
    offset += 4 * 60_000;
    assert.equal(await getOrCreateCachedContent(input), "cachedContents/short-expiry-1");
    offset += 2 * 60_000;
    assert.equal(await getOrCreateCachedContent(input), "cachedContents/short-expiry-2");
    assert.equal(calls, 2);
  } finally {
    Date.now = realNow;
    globalThis.fetch = originalFetch;
  }
});
