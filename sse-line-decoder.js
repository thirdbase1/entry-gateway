// Decode fragmented SSE lines once, without repeatedly scanning the
// accumulated prefix. Line text remains observational; callers forward the
// original bytes. LF/CRLF splitting and EOF usage semantics are unchanged.
export function createSseLineDecoder(observeLine, maxLineChars) {
  const decoder = new TextDecoder();
  let blocks = [], fragments = [], pendingChars = 0;

  const append = fragment => {
    if (!fragment.length) return;
    pendingChars += fragment.length;
    if (pendingChars > maxLineChars) {
      const error = new Error("upstream_stream_frame_too_large");
      error.streamOutcome = error.message;
      throw error;
    }
    fragments.push(fragment);
    // Bound fragment metadata even for single-character transport chunks.
    // Fold only new fragments; never rescan previously accumulated blocks.
    if (fragments.length === 128) {
      blocks.push(fragments.join(""));
      fragments = [];
    }
  };

  const flush = () => {
    const line = blocks.concat(fragments).join("");
    blocks = [];
    fragments = [];
    pendingChars = 0;
    observeLine(line);
  };

  const scan = text => {
    let start = 0, end;
    while ((end = text.indexOf("\n", start)) !== -1) {
      append(text.slice(start, end));
      flush();
      start = end + 1;
    }
    append(text.slice(start));
  };

  return {
    push(bytes) { scan(decoder.decode(bytes, { stream: true })); },
    finish() {
      scan(decoder.decode());
      // No synthetic delimiter: the outcome observer distinguishes an
      // undelivered trailing event from a completed SSE event.
      if (pendingChars > 0) flush();
    },
  };
}
