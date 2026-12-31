// Native SSE wire framing for the staged settlement fence. Preserve exact
// event bytes (including CRLF, comments and whitespace) without reserializing.
// Reject bare CR/invalid UTF-8/incomplete trailing frames rather than let the
// client's event decoder observe a different boundary than the gateway.
export function createSseWireFramer(maxBytes) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw Error("invalid_sse_wire_bound");
  let buffer=new Uint8Array(Math.min(4096,maxBytes)),size=0,lineLength=0,pendingCR=false;
  const decoder=new TextDecoder("utf-8",{fatal:true});
  const append=byte=>{
    if(size>=maxBytes)throw Error("upstream_stream_frame_too_large");
    if(size===buffer.length){
      const next=new Uint8Array(Math.min(maxBytes,buffer.length*2));next.set(buffer);buffer=next;
    }
    buffer[size++]=byte;
  };
  return Object.freeze({
    *push(chunk){
      for(const byte of chunk){
        if(pendingCR&&byte!==10)throw Error("upstream_stream_bare_cr");
        append(byte);
        if(byte===13){pendingCR=true;continue;}
        if(byte===10){
          pendingCR=false;
          if(lineLength===0){
            const bytes=buffer.slice(0,size);
            const text=decoder.decode(bytes); // strict UTF-8 framing, no rewriting
            size=0;
            yield {bytes,text};
          }
          lineLength=0;
        }else lineLength++;
      }
    },
    finish(){if(size!==0||pendingCR)throw Error("upstream_stream_incomplete_wire_frame");},
  });
}

/** The existing protocol outcome parser remains the model-event authority.
 * Additional wire event names and provider-style completion/usage hints are
 * conservatively retained before a client could interpret them as terminal. */
export function retainSseEvent(protocol,event,progress,text) {
  if(event?.kind==="malformed")throw Error("upstream_stream_malformed_event");
  if(event?.kind==="done"||progress.terminal||progress.doneMarker||progress.explicitError||progress.finishReason!==null)return true;
  if(text.split(/\r?\n/).some(line=>line.startsWith("event:")&&["message_delta","message_stop","response.completed","response.incomplete","response.failed","response.done","done","error"].includes(line.slice(6).trim())))return true;
  const v=event?.value;
  if(!v)return false; // heartbeat/comments
  if(v.error||["error","message_stop","response.completed","response.incomplete","response.failed","response.done"].includes(v.type))return true;
  if(protocol==="openai-chat")return Array.isArray(v.choices)&&v.choices.some(c=>c?.finish_reason!=null)||
    Boolean(v.usage);
  if(protocol==="anthropic-messages")return ["message_delta","message_stop"].includes(v.type);
  if(protocol==="openai-responses")return ["response.completed","response.incomplete","response.failed","response.done","response.usage"].includes(v.type)||
    Boolean(v.usage||v.response?.usage);
  if(protocol==="gemini-generate")return Boolean(v.promptFeedback?.blockReason)||
    (Array.isArray(v.candidates)&&v.candidates.some(c=>c?.finishReason&&c.finishReason!=="FINISH_REASON_UNSPECIFIED"))||
    Boolean(v.usageMetadata&&(!Array.isArray(v.candidates)||v.candidates.length===0));
  return true; // unknown wire protocol is never emitted
}
