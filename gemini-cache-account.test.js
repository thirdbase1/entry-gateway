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
    return Response.json({ name: `cachedContents/mock-${++calls}` });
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
