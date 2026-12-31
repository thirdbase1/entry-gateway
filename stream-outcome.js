// Observe protocol progress without changing bytes forwarded to the client.
// Chat Completions commonly emits role/usage/heartbeat frames before tokens.
// A finish_reason or [DONE] is a terminal marker; a clean HTTP EOF alone
// is NOT a completion. Native protocols have distinct terminal/error events.
export const MAX_SSE_EVENT_CHARS = 8 * 1024 * 1024;

export function createStreamOutcome(protocol, now = Date.now, expectedCandidates = 1, onData = () => {}, onEvent = () => {}) {
  // The API permits multiple Chat choices and Gemini candidates. Track only
  // observed indexes (never allocate the client-requested count) and require
  // all of them to finish. A STOP for one is not proof all others finished.
  const expected = Number.isSafeInteger(expectedCandidates) && expectedCandidates > 0 ? expectedCandidates : 1;
  const observedCandidates = new Set();
  const finishedCandidates = new Set();
  let promptBlocked = false;
  const indexOf = (candidate, position) => Number.isSafeInteger(candidate?.index) && candidate.index >= 0 ? candidate.index : position;
  function allCandidatesFinished() {
    return observedCandidates.size >= expected && [...observedCandidates].every(index => finishedCandidates.has(index));
  }
  function updateCandidateTerminal() {
    // A single Chat choice can terminate via the explicit global [DONE]
    // marker even if the compatible provider omitted its finish_reason.
    // Multi-choice completion requires a finish marker per choice.
    if (protocol === "openai-chat") terminal = allCandidatesFinished() || (doneMarker && expected === 1 && observedCandidates.size <= 1);
    else if (protocol === "gemini-generate") terminal = promptBlocked || allCandidatesFinished();
  }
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
  function observeData(data, dispatched = true) {
    data = data.trim();
    if (data === "[DONE]") {
      onEvent({kind:"done",dispatched});
      // [DONE] is the Chat Completions contract, not an Anthropic Messages,
      // Responses or Gemini native terminal event.
      if (dispatched && protocol === "openai-chat") { doneMarker = true; updateCandidateTerminal(); }
      return;
    }
    let value;
    try { value = JSON.parse(data); } catch { onEvent({kind:"malformed",dispatched});return; }
    if (!value || typeof value !== "object") {onEvent({kind:"malformed",dispatched});return;}
    onEvent(Array.isArray(value)?{kind:"malformed",dispatched}:{kind:"json",value,dispatched});
    // Parse the complete SSE event once, including legal multiline JSON, so
    // metering can retain all cumulative usage. EOF before the delimiter is
    // not an event the client's EventSource parser receives: preserve any
    // valid reported usage, but don't infer generation completion from it.
    onData(value);
    if (!dispatched) return;
    if (value.error || value.type === "error" || value.type === "response.failed") explicitError = true;
    if (protocol === "openai-chat") {
      if (Array.isArray(value.choices)) observedChat = true;
      for (const [position, choice] of (Array.isArray(value.choices) ? value.choices : []).entries()) {
        if (!choice || typeof choice !== "object") continue;
        const index = indexOf(choice, position);
        observedCandidates.add(index);
        const d = choice.delta ?? choice.message ?? {};
        if (nonempty(d.reasoning_content) || nonempty(d.reasoning) || nonempty(d.thinking) ||
            (Array.isArray(d.reasoning_details) && d.reasoning_details.some(detail =>
              (detail?.type === "reasoning.text" && nonempty(detail.text)) ||
              (detail?.type === "reasoning.summary" && nonempty(detail.summary)) ||
              (detail?.type === "reasoning.encrypted" && nonempty(detail.data))))) progress();
        if ((nonempty(d.content) || (Array.isArray(d.content) && d.content.length)) || nonempty(d.refusal) || (Array.isArray(d.tool_calls) && d.tool_calls.length) || d.function_call || d.audio) progress(true);
        if (choice.finish_reason != null) { finishedCandidates.add(index); finishReason = String(choice.finish_reason); }
        if (choice.finish_reason === "error") explicitError = true;
      }
      updateCandidateTerminal();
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
      // Google's documented explicit prompt rejection has no candidates.
      // A safety/policy refusal is terminal without generated tokens.
      const blocked = value.promptFeedback?.blockReason;
      if (nonempty(blocked) && blocked !== "BLOCK_REASON_UNSPECIFIED" && observedCandidates.size === 0 && (!Array.isArray(value.candidates) || value.candidates.length === 0)) {
        promptBlocked = true;
        finishReason = blocked;
      }
      for (const [position, candidate] of (Array.isArray(value.candidates) ? value.candidates : []).entries()) {
        if (!candidate || typeof candidate !== "object") continue;
        promptBlocked = false;
        const index = indexOf(candidate, position);
        observedCandidates.add(index);
        if (candidate.finishReason && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") {
          finishedCandidates.add(index);
          finishReason = candidate.finishReason;
        }
        for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
          if (nonempty(part.text)) progress(!part.thought);
          if (part.functionCall || part.inlineData || part.executableCode) progress(true);
        }
      }
      updateCandidateTerminal();
    }
  }
  function flushEvent(dispatched = true) {
    if (!pendingData.length) return;
    const data = pendingData.join("\n");
    pendingData = [];
    pendingChars = 0;
    observeData(data, dispatched);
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
    observeBytes() { firstByteAt ??= now(); }, observeLine, finish: () => flushEvent(false),
    snapshot() { return { firstByteAt, firstProgressAt, firstVisibleAt, terminal, doneMarker, explicitError, finishReason, observedChat }; },
    // Every supported SSE protocol has an explicit terminal contract. A
    // normal HTTP EOF alone is not proof the generation completed.
    failure() {
      if (explicitError) return "upstream_stream_error";
      if (!terminal) return "upstream_stream_truncated";
      if (protocol !== "openai-chat") return null;
      // A provider may intentionally end with a content filter or token cap.
      // Reasoning is semantic output even if no visible text follows. Fail
      // role/usage-only stops, not real reasoning or declared policy/limits.
      if (firstProgressAt === null && (finishReason === null || finishReason === "stop")) return "upstream_stream_no_output";
      return null;
    },
  };
}
