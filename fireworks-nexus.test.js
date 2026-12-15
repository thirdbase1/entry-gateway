// Guards the Fireworks Nexus registration in providers/fireworks-nexus.json:
// Nexus Pro/Team only accept the `auto` router ID for Fireworks-hosted
// models (pinning a specific open model, e.g. glm-latest, returns 403), and
// the same ID must stay registered once per native protocol so clients can
// call model "auto" against whichever gateway endpoint they already use.
// The key itself is never committed -- routes reference it by env-var name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateRoute } from "./config-validation.js";

process.env.FIREWORKS_API_KEY = process.env.FIREWORKS_API_KEY || "test-placeholder-not-a-real-key";

const raw = readFileSync(new URL("./providers/fireworks-nexus.json", import.meta.url), "utf8");
const routes = JSON.parse(raw);

test("fireworks nexus registers auto on all three native protocols", () => {
  assert.equal(routes.length, 3);
  assert.deepEqual(
    routes.map((r) => r.protocol).sort(),
    ["anthropic-messages", "openai-chat", "openai-responses"],
  );
  for (const route of routes) {
    assert.equal(route.id, "auto");
    assert.equal(route.upstreamModel, "auto");
    assert.equal(route.provider, "fireworks");
    assert.equal(route.upstreamBaseURL, "https://api.fireworks.ai/inference/v1");
    assert.equal(route.upstreamApiKeyEnv, "FIREWORKS_API_KEY");
    assert.deepEqual(validateRoute(route, 0), []);
  }
});

test("fireworks route json carries no literal secret", () => {
  assert.ok(!/fw_[A-Za-z0-9]{10,}/.test(raw), "route JSON must reference the key by env-var name only");
});
