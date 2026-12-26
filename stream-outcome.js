// Observe protocol progress without changing bytes forwarded to the client.
// Chat Completions commonly emits role/usage/heartbeat frames before tokens.
// A finish_reason or [DONE] is a terminal marker; a clean HTTP EOF alone
// is NOT a completion. Native protocols have distinct terminal/error events.
export const MAX_SSE_EVENT_CHARS = 8 * 1024 * 1024;

export function createStreamOutcome(protocol, now = Date.now) {
  let firstByteAt = null, firstProgressAt = null, firstVisibleAt = null;
  let terminal = false, doneMarker = false, explicitError = false, observedChat = false;
  let finishReason = null;
  let pendingData = [];
  let pendingChars = 0;
  const progress = (visible = false) => {
    firstProgressAt ??= now();
    if (visible) firstVisibleAt ??= now();
  };
  const nonempty = value => typeof value === "string" && value.length > 0;
  function observeData(data) {
    data = data.trim();
    if (data === "[DONE]") { terminal = true; doneMarker = true; return; }
    let value;
    try { value = JSON.parse(data); } catch { return; }
    if (!value || typeof value !== "object") return;
    if (value.error || value.type === "error" || value.type === "response.failed") explicitError = true;
    if (protocol === "openai-chat") {
      if (Array.isArray(value.choices)) observedChat = true;
      for (const choice of Array.isArray(value.choices) ? value.choices : []) {
        const d = choice?.delta ?? choice?.message ?? {};
        if (nonempty(d.reasoning_content) || nonempty(d.reasoning) || nonempty(d.thinking)) progress();
        if ((nonempty(d.content) || (Array.isArray(d.content) && d.content.length)) || nonempty(d.refusal) || (Array.isArray(d.tool_calls) && d.tool_calls.length) || d.function_call || d.audio) progress(true);
        if (choice?.finish_reason != null) { terminal = true; finishReason = String(choice.finish_reason); }
        if (choice?.finish_reason === "error") explicitError = true;
      }
    } else if (protocol === "anthropic-messages") {
      if (value.type === "message_stop") terminal = true;
      const block = value.content_block ?? value.delta;
      if (block?.type === "thinking" || block?.type === "thinking_delta") {
        if (nonempty(block.thinking)) progress();
      } else if (nonempty(block?.text) || block?.type === "tool_use" || nonempty(block?.partial_json)) progress(true);
    } else if (protocol === "openai-responses") {
      if (value.type === "response.completed" || value.type === "response.incomplete") terminal = true;
      if (typeof value.type === "string" && value.type.startsWith("response.reasoning") && nonempty(value.delta)) progress();
      if (["response.output_text.delta", "response.refusal.delta", "response.function_call_arguments.delta"].includes(value.type) && nonempty(value.delta)) progress(true);
      if (value.type === "response.output_item.added" && value.item?.type === "function_call") progress(true);
    } else if (protocol === "gemini-generate") {
      for (const candidate of Array.isArray(value.candidates) ? value.candidates : []) {
        if (candidate?.finishReason && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") terminal = true;
        for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
          if (nonempty(part.text)) progress(!part.thought);
          if (part.functionCall || part.inlineData || part.executableCode) progress(true);
        }
      }
    }
  }
  function flushEvent() {
    if (!pendingData.length) return;
    const data = pendingData.join("\n");
    pendingData = [];
    pendingChars = 0;
    observeData(data);
  }
  function observeLine(line) {
    // SSE frames end on a blank line; multiline data fields are joined.
    // Comments/event/id fields do not carry model-generation progress.
    line = line.replace(/\r$/, "");
    if (line === "") { flushEvent(); return; }
    const data = line === "data" ? "" : line.startsWith("data:") ? line.slice(5).replace(/^ /, "") : null;
    if (data === null) return;
    pendingChars += data.length + 1;
    if (pendingChars > MAX_SSE_EVENT_CHARS) {
      const error = new Error("upstream_stream_frame_too_large");
      error.streamOutcome = error.message;
      throw error;
    }
    pendingData.push(data);
  }
  return {
    observeBytes() { firstByteAt ??= now(); }, observeLine, finish: flushEvent,
    snapshot() { return { firstByteAt, firstProgressAt, firstVisibleAt, terminal, doneMarker, explicitError, finishReason, observedChat }; },
    // Enforce the known active OpenAI Chat contract. Do not impose a native
    // terminal shape on other providers until their exact wire is tested.
    failure() {
      if (explicitError) return "upstream_stream_error";
      if (protocol !== "openai-chat") return null;
      if (!terminal) return "upstream_stream_truncated";
      // A provider may intentionally end with a content filter or token cap.
      // Record empty/hidden-only stop accurately without punishing the
      // provider breaker for an explicitly reported policy/length outcome.
      if (firstVisibleAt === null && (finishReason === null || finishReason === "stop")) return "upstream_stream_no_output";
      return null;
    },
  };
}
