// Node local-v2 fixture only. No production parser, provider or billing changes.
import { createWeightedAdmission, estimateReservationBytes } from "./weighted-admission.js";
import { createIngressOwnership } from "./ingress-ownership.js";
import { registerCleanupWork } from "./cleanup-registration.js";
export const INPUT_CAP=256*1024, OUTPUT_CAP=256*1024;
const LIMITS={decodedInputBytes:INPUT_CAP,responseBudgetBytes:OUTPUT_CAP,inputMultiplier:5,outputMultiplier:5,fixedBytes:128*1024};


function cleanupTracker(parent){
  const pending=new Set();
  return Object.freeze({
    track(promise){
      const work=Promise.resolve(promise).then(()=>{},()=>{});
      pending.add(work);
      // Install local release before forwarding: a rejecting parent cannot
      // leave this child permanently pending after the tracked work settles.
      void work.then(()=>pending.delete(work));
      // Forward the same native promise, never re-assimilate a thenable.
      registerCleanupWork(parent,work);
    },
    pending:()=>pending.size,
    async wait(){while(pending.size)await Promise.all([...pending]);},
  });
}
export {cleanupTracker};
function disconnected(req,res){return req.aborted||(res.destroyed&&!res.writableFinished);}
// Early rejection never drains indefinitely. Ask HTTP to close after the
// error is sent, force local destruction after a bounded cleanup grace, and
// retain ownership until the request actually ends/closes. The timer is a
// cancellation action, never permission to release a reservation.
function closeInputAfterReply(req,res,cleanupMs){
  if(req.readableEnded||req.closed)return Promise.resolve();
  req.pause();if(!res.headersSent&&!res.destroyed)res.setHeader("Connection","close");
  return new Promise(resolve=>{
    let done=false;
    const destroy=()=>{if(!req.readableEnded&&!req.closed)req.destroy();};
    const ignoreInputError=()=>{};
    const finish=()=>{
      if(done)return;done=true;clearTimeout(timer);
      req.removeListener("end",finish);req.removeListener("close",finish);req.removeListener("error",ignoreInputError);
      res.removeListener("close",destroy);resolve();
    };
    const timer=setTimeout(destroy,cleanupMs);
    req.once("end",finish);req.once("close",finish);req.on("error",ignoreInputError);res.once("close",destroy);
    if(req.readableEnded||req.closed)finish();
    else if(res.destroyed)destroy();
  });
}
function decode(req,readMs){
  const encoding=String(req.headers["content-encoding"]||"identity").toLowerCase();
  const rawType=String(req.headers["content-type"]||"").toLowerCase();
  const contentType=rawType.split(";")[0].trim();
  const isText=contentType.startsWith("text/");
  const isJson=contentType==="application/json"||contentType.endsWith("+json")||contentType==="";
  const charset=rawType.match(/(?:^|;)\s*charset\s*=\s*"?([^";\s]+)"?/i)?.[1];
  if(encoding!=="identity"||(!isText&&!isJson)||(charset&&charset!=="utf-8"&&charset!=="utf8"))
    return Promise.resolve({status:415,message:"Unsupported request encoding or content type.",early:true});
  if(req.aborted||req.closed)return Promise.resolve({status:400,message:"Request input interrupted.",early:true});
  return new Promise(resolve=>{
    let chunks=[],size=0,done=false;
    const complete=result=>{
      if(done)return;done=true;clearTimeout(timer);
      req.removeListener("data",onData);req.removeListener("end",onEnd);
      req.removeListener("aborted",onAbort);req.removeListener("error",onAbort);req.removeListener("close",onAbort);
      chunks=[];
      if(result.early){
        req.pause();
        // An abort can emit an error before the async continuation installs
        // its terminal readback listener. Keep this handoff safe until close.
        if(!req.closed){
          const ignore=()=>{};
          req.once("error",ignore);
          req.once("close",()=>req.removeListener("error",ignore));
        }
      }
      resolve(result);
    };
    const onAbort=()=>complete({status:400,message:"Request input interrupted.",early:true});
    const onData=chunk=>{
      size+=chunk.length;
      if(size>INPUT_CAP){complete({status:413,message:"Request body exceeds the local fixture limit.",early:true});return;}
      chunks.push(chunk);
    };
    const onEnd=()=>{
      let value;
      try{value=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));}
      catch{complete({status:400,message:"Request body is not valid UTF-8."});return;}
      if(isText){complete({value});return;}
      if(!value){complete({value:{}});return;}
      try{
        const parsed=JSON.parse(value);
        if(parsed===null||typeof parsed!=="object")throw Error("strict JSON body");
        complete({value:parsed});
      }catch{complete({status:400,message:"Request body is not valid JSON."});}
    };
    const timer=setTimeout(()=>complete({status:408,message:"Request input deadline exceeded.",early:true}),readMs);
    req.once("end",onEnd);req.once("aborted",onAbort);req.once("error",onAbort);req.once("close",onAbort);
    req.on("data",onData);
    if(req.readableEnded)onEnd();else if(req.aborted||req.closed)onAbort();
  });
}
// Restricted to the existing known guards, all return synchronously or
// return their own async work. This is not an adapter for arbitrary middleware.
async function invoke(guard,req,res){
  let proceed=false,err;
  await guard(req,res,e=>{if(e)err=e;else proceed=true;});
  if(err)throw err;
  return proceed;
}
function error(res,status,type,message){
  if(!res.destroyed&&!res.headersSent)res.status(status).json({error:{type,message}});
}
// The actual native server calls this before reading optional private gate
// configuration. This uses the existing synchronous bearer/rate guard once.
export function closeRejectedIngressInput(req,res,{cleanupMs=500,holdWork}={}){
 const closed=closeInputAfterReply(req,res,cleanupMs);
 if(holdWork)holdWork(closed);
 void closed.catch(()=>{});
}
export function authenticateIngress(req,res,authenticate,options){
 let admitted=false;
 try{authenticate(req,res,()=>{admitted=true;});}
 catch{error(res,503,"ServiceUnavailableError","No verified native route is available.");}
 if(admitted&&!res.headersSent&&!res.destroyed)return true;
 if(!res.headersSent&&!res.destroyed)error(res,503,"ServiceUnavailableError","No verified native route is available.");
 closeRejectedIngressInput(req,res,options);
 return false;
}
export function createLocalIngress({maxLeases=64,readMs=2000,cleanupMs=500,responseBudgetBytes=OUTPUT_CAP,maxEnvelopeBytes=Number.MAX_SAFE_INTEGER,guards,handle,headers,holdWork,capacityMessage="Local fixture capacity unavailable.",closeRejectedInput=false,hideInternalErrors=false}){
  if(!Number.isSafeInteger(maxLeases)||maxLeases<1||maxLeases>64)throw Error("invalid local fixture lease count");
  if(!Number.isSafeInteger(readMs)||readMs<100||readMs>10000||!Number.isSafeInteger(cleanupMs)||cleanupMs<100||cleanupMs>2000)throw Error("invalid local fixture input deadlines");
  if(!Number.isSafeInteger(responseBudgetBytes)||responseBudgetBytes<1024||responseBudgetBytes>32*1024*1024)throw Error("invalid local response envelope");
  const limits={...LIMITS,responseBudgetBytes};
  const weight=estimateReservationBytes(limits),budgetBytes=weight*maxLeases;
  if(!Number.isSafeInteger(maxEnvelopeBytes)||maxEnvelopeBytes<budgetBytes)throw Error("local envelope estimate exceeds configured bound");
  const gate=createWeightedAdmission({budgetBytes,maxLeases});
  const ownership=createIngressOwnership(gate,limits);
  return Object.freeze({
    snapshot:()=>gate.snapshot(),
    middleware(req,res,next){
      headers(req,res);
      const lease=ownership.acquire();
      if(!lease){
        // No parsing or native dispatch is attempted. Close the unused input
        // connection instead of materializing any rejected request body.
        res.setHeader("Connection","close");res.setHeader("Retry-After","1");
        if(closeRejectedInput){
          const closed=closeInputAfterReply(req,res,cleanupMs);
          error(res,503,"ServiceUnavailableError",capacityMessage);
          if(holdWork)holdWork(closed);
          void closed.catch(()=>{});
        }else{
          error(res,503,"ServiceUnavailableError",capacityMessage);
          req.resume();
        }
        return;
      }
      const cleanup=cleanupTracker();
      res.locals.v2IngressCleanup=cleanup;
      res.once("finish",()=>lease.finishSink());res.once("close",()=>lease.finishSink());
      const work=(async()=>{
        try{
          const decoded=await decode(req,readMs);
          if(decoded.early)cleanup.track(closeInputAfterReply(req,res,cleanupMs));
          if(disconnected(req,res))return;
          if(decoded.status){error(res,decoded.status,"InvalidRequestError",decoded.message);return;}
          req.body=decoded.value;
          for(const guard of guards()){
            if(disconnected(req,res)||!await invoke(guard,req,res))return;
          }
          if(!disconnected(req,res))await handle(req,res);
        }catch(e){
          if(!disconnected(req,res)){
            if(hideInternalErrors)error(res,503,"ServiceUnavailableError","No verified native route is available.");
            else next(e);
          }
        }
        finally{
          // Do not end admission on transport close alone. Keep ownership
          // while cancelled reader promises still own local resources.
          delete req.body;
          await cleanup.wait();
          delete res.locals.v2IngressCleanup;
          lease.finishWork();
        }
      })();
      // Workerd may keep the actual request cleanup alive through its
      // waitUntil lifecycle. This is not a distributed lease or a guarantee
      // that an isolate survives its platform limit.
      if(holdWork)holdWork(work);
      void work.catch(()=>{});
    },
  });
}
