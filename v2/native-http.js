// Existing Express/Worker server can install this adapter only via explicit
// trusted bootstrap. HTTP input is intent, never financial or route authority.
const errors=Object.freeze({
  unauthorized:[401,"AuthError","Invalid or missing API key."],
  invalid_request:[400,"InvalidRequestError","Invalid native request or missing idempotency key."],
  duplicate:[409,"ConflictError","This operation was already accepted."],
  conflict:[409,"ConflictError","The operation key is bound to another request."],
  deadline:[504,"TimeoutError","Gateway request deadline exceeded."],
});
export function createV2NativeHttpHandler({runtime,resolveNativeContext,deadlineAt,maxRequestMs=120000}) {
  if(typeof runtime?.run!=="function"||typeof resolveNativeContext!=="function"||typeof deadlineAt!=="function"||
    !Number.isSafeInteger(maxRequestMs)||maxRequestMs<1000||maxRequestMs>285000)throw Error("invalid_v2_http_authority");
  return async function nativeHttp(req,res) {
    const controller=new AbortController();
    const deadline=Math.min(Date.now()+maxRequestMs,deadlineAt(res));
    if(!Number.isSafeInteger(deadline)||deadline<=Date.now())return res.status(504).json({error:{type:"TimeoutError",message:"Gateway request deadline exceeded."}});
    const abort=()=>controller.abort(new Error("client disconnected"));
    const close=()=>{if(!res.writableEnded)abort();};
    req.once("aborted",abort);res.once("close",close);
    if(req.aborted||res.destroyed)abort();
    const timer=setTimeout(()=>controller.abort(new Error("gateway deadline")),Math.max(1,deadline-Date.now()));
    timer.unref?.();
    let committed=false;
    const begin=(status,contentType)=>{
      if(committed)return;
      if(controller.signal.aborted||res.destroyed)throw Error("client disconnected");
      committed=true;
      // Only the protocol content type/status are forwarded. Provider headers
      // and identifiers never escape; no raw provider error body is returned.
      res.status(status);res.setHeader("Content-Type",contentType);
      if(contentType==="text/event-stream"){res.setHeader("Cache-Control","no-cache");res.setHeader("X-Accel-Buffering","no");}
    };
    const sink={
      commit(event){if(controller.signal.aborted||res.destroyed)throw Error("client disconnected");begin(event.status,event.contentType);return res.write(event.bytes);},
      once:(...args)=>res.once(...args),off:(...args)=>res.off(...args),
      get destroyed(){return res.destroyed;},get writableEnded(){return res.writableEnded;},
    };
    try{
      const native=resolveNativeContext(req);
      const result=await runtime.run({authorization:req.get("authorization"),operationId:req.get("idempotency-key"),
        protocol:native.protocol,nativeContext:{model:native.model,action:native.action,fallbackAllowed:req.get("x-entry-provider-fallback")==="1"},
        request:req.body,deadline,signal:controller.signal,sink,cleanup:res.locals?.v2IngressCleanup});
      if(res.destroyed)return;
      if(result.status==="succeeded"&&!controller.signal.aborted){
        if(committed){res.end();return;}
        if(result.value&&typeof result.value.body==="string"){
          begin(result.value.status,result.value.contentType);res.end(result.value.body);return;
        }
      }
      if(committed||res.headersSent){res.destroy();return;}
      if(controller.signal.aborted){if(!res.destroyed)res.destroy();return;}
      const budget=result.attempts?.some(a=>a.status==="budget");
      const [code,type,message]=budget?[429,"SpendLimitError","Account budget is unavailable."]:errors[result.status]??[503,"ServiceUnavailableError","No verified native route is available."];
      return res.status(code).json({error:{type,message}});
    } catch {
      // Never log or expose a raw provider exception or fall back to legacy
      // routing after an ambiguous admission/dispatch.
      if(committed||res.headersSent){if(!res.destroyed)res.destroy();return;}
      if(controller.signal.aborted){if(!res.destroyed)res.destroy();return;}
      if(!res.destroyed)return res.status(503).json({error:{type:"ServiceUnavailableError",message:"No verified native route is available."}});
    }finally{
      clearTimeout(timer);req.off("aborted",abort);res.off("close",close);
    }
  };
}
