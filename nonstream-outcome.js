// These four model-generation endpoints return native JSON objects outside SSE.
// Keep the boundary deliberately shallow: compatible providers can add fields,
// omit optional metadata, return tools/refusals/structured modalities, or report
// a legitimate token cap. Do not enforce a single vendor's complete schema.
export function nonstreamFailure(protocol, value, request = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "upstream_nonstream_invalid_payload";
  if (value.error || value.type === "error" || value.object === "error") return "upstream_nonstream_error";
  if (protocol === "openai-chat") {
    if (!Array.isArray(value.choices)) return "upstream_nonstream_wrong_protocol";
    if (value.choices.some(choice => choice?.finish_reason === "error")) return "upstream_nonstream_error";
    return null;
  }
  if (protocol === "anthropic-messages") return Array.isArray(value.content) ? null : "upstream_nonstream_wrong_protocol";
  if (protocol === "openai-responses") {
    if (value.status === "failed") return "upstream_nonstream_error";
    // Background requests intentionally return a pollable response before
    // generation completes. Require a real id for this documented exception.
    if (value.status === "queued" || value.status === "in_progress")
      return (request.background === true || value.background === true) && typeof value.id === "string" && value.id.length > 0 ? null : "upstream_nonstream_incomplete";
    return Array.isArray(value.output) ? null : "upstream_nonstream_wrong_protocol";
  }
  if (protocol === "gemini-generate") {
    const blocked = value.promptFeedback?.blockReason;
    if (typeof blocked === "string" && blocked.length > 0 && blocked !== "BLOCK_REASON_UNSPECIFIED") return null;
    return Array.isArray(value.candidates) ? null : "upstream_nonstream_wrong_protocol";
  }
  return "upstream_nonstream_wrong_protocol";
}
