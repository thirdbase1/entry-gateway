// Test-only native request assembly. Keep effects, credential lookup, deadlines,
// and accounting in the caller. Helpers retain the shared compatibility rules.
export function prepareNativeRequest({ route: r, protocol: p, model, body }, {
  applyReasoningConfig, normalizeMistralCacheRequest, needsSessionAffinity, derivePromptCacheKey,
}) {
  const upstreamModel = r.upstreamModel || r.id;
  let outgoingBody =
    p !== "gemini-generate" && upstreamModel !== body?.model
      ? { ...body, model: upstreamModel }
      : body;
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

  // Derive affinity from the original body, not the rewritten upstream alias.
  if (p === "openai-chat" && needsSessionAffinity(r.provider, model, r.upstreamBaseURL) && !outgoingBody.prompt_cache_key) {
    const cacheKey = derivePromptCacheKey(body);
    if (cacheKey) outgoingBody = { ...outgoingBody, prompt_cache_key: cacheKey };
  }

  return outgoingBody;
}

export const nativeRequestURL = (r, p, model, action) => {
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
export const nativeRequestHeaders = (r, p, key) => {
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
