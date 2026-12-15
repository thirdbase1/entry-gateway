// Guards the Fireworks Nexus registration in providers/fireworks-nexus.json:
// Nexus Pro/Team only accept the `auto` router ID for Fireworks-hosted
// models (pinning a specific open model, e.g. glm-latest, returns 403).
// Only the openai-chat route is registered (role: "chat response" only), so
// clients call model "auto" against POST /v1/chat/completions.
// The key itself is never committed -- routes reference it by env-var name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateRoute } from "./config-validation.js";

process.env.FIREWORKS_API_KEY = process.env.FIREWORKS_API_KEY || "test-placeholder-not-a-real-key";

const raw = readFileSync(new URL("./providers/fireworks-nexus.json", import.meta.url), "utf8");
const routes = JSON.parse(raw);

test("fireworks nexus registers chat-only auto route", () => {
  assert.equal(routes.length, 1);
  assert.equal(routes[0].protocol, "openai-chat");
  const route = routes[0];
  assert.equal(route.id, "auto");
  assert.equal(route.upstreamModel, "auto");
  assert.equal(route.provider, "fireworks");
  assert.equal(route.upstreamBaseURL, "https://api.fireworks.ai/inference/v1");
  assert.equal(route.upstreamApiKeyEnv, "FIREWORKS_API_KEY");
  assert.deepEqual(route.cost, { input: 0.1, output: 0.2, cache_read: 0.003 });
  assert.equal(route.context_window, 1048576);
  assert.deepEqual(validateRoute(route, 0), []);
});

test("fireworks route json carries no literal secret", () => {
  assert.ok(!/fw_[A-Za-z0-9]{10,}/.test(raw), "route JSON must reference the key by env-var name only");
});
