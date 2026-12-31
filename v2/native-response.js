import { createStreamOutcome, MAX_SSE_EVENT_CHARS } from "../stream-outcome.js";
import { createSseLineDecoder } from "../sse-line-decoder.js";
import { nonstreamFailure } from "../nonstream-outcome.js";
import { createSseWireFramer, retainSseEvent } from "./sse-settlement-fence.js";
import { waitForResponseDrain } from "../upstream-abort.js";

export const MAX_NATIVE_JSON_RESPONSE_BYTES = 32 * 1024 * 1024;
function failure(reason) {
  const error = new Error(reason);
  error.streamOutcome = reason;
  return error;
}
function checkAbort(abort) {
  if (abort.isAborted()) throw abort.signal.reason ?? new Error("Upstream request aborted");
}
// The real fetch reader receives the upstream signal; also observe the
// signal explicitly so a stalled reader/pull cannot keep this local
// forwarding operation alive after the request has been aborted.
function readWithAbort(reader, abort, cleanupTracker) {
  checkAbort(abort);
  return new Promise((resolve, reject) => {
    const cleanup = () => abort.signal.removeEventListener("abort", onAbort);
    const onAbort = () => { cleanup(); reject(abort.signal.reason ?? new Error("Upstream request aborted")); };
    abort.signal.addEventListener("abort", onAbort, { once: true });
    if (abort.signal.aborted) { onAbort(); return; }
    const reading=reader.read();
    cleanupTracker?.track(reading);
    reading.then(value => {cleanup();resolve(value);}, error => {cleanup();reject(error);});
  });
}
function cancelReader(reader, error, cleanupTracker) {
  // Initiate cancellation but do not wait indefinitely for a broken source's
  // cancellation acknowledgment. This is not proof of provider non-execution.
  const cancelling=reader.cancel(error);
  cleanupTracker?.track(cancelling);
  void cancelling.catch(() => {});
}
async function readBoundedText(response, abort, maxBytes, cleanupTracker) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      checkAbort(abort);
      const { done, value } = await readWithAbort(reader, abort, cleanupTracker);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw failure("upstream_nonstream_body_too_large");
      text += decoder.decode(value, { stream: true });
    }
    checkAbort(abort);
    return text + decoder.decode();
  } catch (error) {
    cancelReader(reader, error, cleanupTracker);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Native body forwarding only; auth, provider dispatch, headers, retry
 * policy, metrics and durable billing stay in the caller. All usage and
 * progress are observed incrementally so truncated streams retain evidence.
 * The client sink receives original bytes, not SSE reserialization. */
export async function forwardNativeResponse({
  response, protocol, action, outgoingBody, sink, abort,
  onNonstreamValue, onStreamValue, onStreamStart, onOutcome, onProgress,
  now = Date.now, maxNonstreamBytes = MAX_NATIVE_JSON_RESPONSE_BYTES, maxSseEventChars = MAX_SSE_EVENT_CHARS, maxStreamBytes = Infinity, cleanup: cleanupTracker, terminalFence,
}) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const expectsSse = protocol === "gemini-generate" ? action === "streamGenerateContent" : outgoingBody.stream === true;
  if (response.ok && expectsSse && !contentType.includes("text/event-stream")) {
    const cancelling=response.body?.cancel();
    if(cancelling){cleanupTracker?.track(cancelling);void cancelling.catch(() => {});}
    throw failure("upstream_stream_unexpected_content_type");
  }
  if (response.ok && expectsSse && !response.body) throw failure("upstream_stream_no_body");
  if (!response.body || !contentType.includes("text/event-stream")) {
    const text = await readBoundedText(response, abort, maxNonstreamBytes, cleanupTracker);
    let parsed, parseFailure = false;
    try { parsed = JSON.parse(text); } catch { parseFailure = true; }
    if (!parseFailure) onNonstreamValue(parsed);
    if (response.ok) {
      const problem = !text.trim() ? "upstream_nonstream_empty_body" : parseFailure ? "upstream_nonstream_invalid_json" : nonstreamFailure(protocol, parsed, outgoingBody);
      if (problem) throw failure(problem);
    }
    checkAbort(abort);
    sink.send(text);
    return;
  }

  onStreamStart();
  const expectedCandidates = protocol === "gemini-generate" ? outgoingBody.generationConfig?.candidateCount : outgoingBody.n;
  let observedEvent=null,retaining=false;
  const outcome = createStreamOutcome(protocol, now, expectedCandidates, onStreamValue,event=>{observedEvent=event;});
  onOutcome(outcome);
  const reader = response.body.getReader();
  const lineDecoder = createSseLineDecoder(line => outcome.observeLine(line), maxSseEventChars);
  const wireFramer=terminalFence?createSseWireFramer(maxStreamBytes):null;
  let streamBytes=0;
  try {
    for (;;) {
      checkAbort(abort);
      const { done, value } = await readWithAbort(reader, abort, cleanupTracker);
      if (done) break;
      streamBytes += value.byteLength;
      if(streamBytes>maxStreamBytes)throw failure("upstream_stream_body_too_large");
      outcome.observeBytes();
      if(wireFramer){
        for(const frame of wireFramer.push(value)){
          observedEvent=null;
          lineDecoder.push(frame.bytes);
          const progress=outcome.snapshot();onProgress(progress);
          const terminalFailure=response.ok&&progress.doneMarker?outcome.failure():null;
          if(terminalFailure)throw failure(terminalFailure);
          retaining=retainSseEvent(protocol,observedEvent,progress,frame.text)||retaining;
          checkAbort(abort);
          if(retaining)terminalFence.hold(frame.bytes);
          else if(!sink.write(frame.bytes))await waitForResponseDrain(sink,abort.signal);
        }
      }else{
        lineDecoder.push(value);
        const progress = outcome.snapshot();
        onProgress(progress);
        const terminalFailure = response.ok && progress.doneMarker ? outcome.failure() : null;
        if (terminalFailure) throw failure(terminalFailure);
        checkAbort(abort);
        if (!sink.write(value)) await waitForResponseDrain(sink, abort.signal);
      }
    }
    checkAbort(abort);
    wireFramer?.finish();
    lineDecoder.finish();
    outcome.finish();
    onProgress(outcome.snapshot());
    const problem = response.ok ? outcome.failure() : null;
    if (problem) throw failure(problem);
    checkAbort(abort);
    sink.end();
  } catch (error) {
    // The callback already recorded completed events; cancel remaining input
    // without inventing terminal success or retrying the provider.
    cancelReader(reader, error, cleanupTracker);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
