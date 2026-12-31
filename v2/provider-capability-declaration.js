// One private, static operator declaration schema shared by the dormant
// route catalog and native capability selector. Not proof of provider behavior.
export const PROVIDER_ADAPTER_IDS = Object.freeze({
  "openai-chat": "native-openai-chat-v1",
  "openai-responses": "native-openai-responses-v1",
  "anthropic-messages": "native-anthropic-messages-v1",
  "gemini-generate": "native-gemini-generate-v1",
});
export const PROVIDER_CAPABILITY_FEATURES = Object.freeze(["stream", "tools", "toolChoice", "parallelTools", "imageInput"]);
const CACHE_MODES = new Set(["openai-prompt-key", "openai-retention-in_memory", "openai-retention-24h", "anthropic-ephemeral-5m", "anthropic-ephemeral-1h"]);
const FIELDS = new Set(["version", "adapterId", "maxOutputTokens", "cache", ...PROVIDER_CAPABILITY_FEATURES]);
const positive = value => Number.isSafeInteger(value) && value > 0;
export function validateProviderCapabilityDeclaration(cap, protocol, contextWindow) {
  if (!cap || typeof cap !== "object" || Object.getPrototypeOf(cap) !== Object.prototype || !Object.hasOwn(PROVIDER_ADAPTER_IDS, protocol) ||
      Object.keys(cap).some(k => !FIELDS.has(k)) || [...FIELDS].some(k => !Object.hasOwn(cap, k)) || cap.version !== 1 || cap.adapterId !== PROVIDER_ADAPTER_IDS[protocol] ||
      !positive(contextWindow) || !positive(cap.maxOutputTokens) || cap.maxOutputTokens > contextWindow ||
      !PROVIDER_CAPABILITY_FEATURES.every(k => typeof cap[k] === "boolean") || ((cap.toolChoice || cap.parallelTools) && !cap.tools) ||
      !Array.isArray(cap.cache) || cap.cache.length > CACHE_MODES.size || new Set(cap.cache).size !== cap.cache.length) return false;
  for (const mode of cap.cache) {
    if (!CACHE_MODES.has(mode) || !(protocol === "anthropic-messages" ? mode.startsWith("anthropic-") : protocol === "gemini-generate" ? false : mode.startsWith("openai-"))) return false;
  }
  return true;
}
