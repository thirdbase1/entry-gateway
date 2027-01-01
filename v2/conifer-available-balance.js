import {registerCleanupWork} from "./cleanup-registration.js";
// Dormant read-only evidence for future requests, never settlement or retry.
// All transports and witnesses must be supplied by trusted server enrollment.
const HEX=/^[0-9a-f]{64}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQ=/^req_[A-Z0-9]{26}$/;
const KEY=/^key_[A-Z0-9]{26}$/;
const INTEGER=/^(0|-?[1-9][0-9]*)$/;
const MAX=9007199254740991n;
const MAX_PG_BIGINT=9223372036854775807n;
const MAX_READ_TIMEOUT_MS=10000;
const NUMBER=Symbol("numberLexeme");
const URL="https://gateway-api.conifer.build/v1/balance";
const POST="https://gateway-api.conifer.build/v1/chat/completions";
const LIMIT=32768;
const unresolved=Object.freeze({observed:false,allowRetry:false,charge:"unknown"});
// Only a completed result from this verifier is accepted by the in-process
// observer executor. This provenance is not provider authentication by itself.
const OBSERVATIONS=new WeakSet();
export const isConiferNoSpendableObservation=value=>OBSERVATIONS.has(value);
const valid=(x,r)=>typeof x==="string"&&r.test(x);

// Parse only JSON values in the documented flat balance and error shapes.
// JSON.parse alone cannot expose duplicate decoded keys or number lexemes.
function strictJSON(source) {
 if(typeof source!=="string"||new TextEncoder().encode(source).length>LIMIT)return null;
 let i=0;
 const space=()=>{while(/[ \t\r\n]/.test(source[i]??"")&&i<source.length)i++;};
 function string(){
  if(source[i++]!=='"')throw Error();
  const start=i-1;
  while(i<source.length){const c=source[i++];if(c==='\\'){i++;continue;}if(c==='"')return JSON.parse(source.slice(start,i));}
  throw Error();
 }
 function value(depth){
  if(depth>3)throw Error();
  space();if(source[i]==='"')return string();
  if(source[i]==="{"){
   i++;space();const result=Object.create(null);
   if(source[i]==="}"){i++;return result;}
   while(i<source.length){space();const key=string();if(Object.hasOwn(result,key))throw Error();space();if(source[i++]!==":")throw Error();
    result[key]=value(depth+1);space();const next=source[i++];if(next==="}")return result;if(next!==",")throw Error();}
   throw Error();
  }
  const token=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i))?.[0];
  if(token){i+=token.length;return {[NUMBER]:token};}
  throw Error();
 }
 try{const result=value(0);space();return i===source.length&&result&&Object.getPrototypeOf(result)===null?result:null;}catch{return null;}
}
function safeInteger(value){
 const raw=value?.[NUMBER];
 if(!valid(raw,INTEGER)||raw.length>17)return null;
 const n=BigInt(raw);return n>=-MAX&&n<=MAX?n:null;
}
export function parseConiferAvailableBalance(source){
 const obj=strictJSON(source);
 if(!obj||Object.keys(obj).some(k=>!["available_nanousd","month_spent_nanousd","spend_limit_nanousd"].includes(k)))return null;
 const amount=safeInteger(obj.available_nanousd),month=safeInteger(obj.month_spent_nanousd);
 if(amount===null||month===null||month<0n)return null;
 if(Object.hasOwn(obj,"spend_limit_nanousd")){const cap=safeInteger(obj.spend_limit_nanousd);if(cap===null||cap<0n)return null;}
 return amount;
}
function exactRefusal(receipt,attempt){
 if(!receipt||receipt.source!=="provider-http-response"||receipt.status!==402||receipt.responseURL!==POST||
 receipt.redirected!==false||receipt.completeBody!==true||receipt.attempt!==attempt.attempt||receipt.authority!==attempt.authority||
 receipt.expectedKeyId!==attempt.expectedKeyId||fields.some(k=>receipt[k]!==attempt[k])||
 !valid(receipt.requestId,REQ)||receipt.headerRequestId!==receipt.requestId||receipt.replayed!==false||!/^application\/json(?:\s*;|$)/i.test(receipt.contentType??""))return false;
 const data=strictJSON(receipt.body),error=data?.error;
 return !!error&&Object.getPrototypeOf(error)===null&&error.type==="invalid_request_error"&&
 error.code==="insufficient_balance"&&error.request_id===receipt.requestId&&typeof error.message==="string";
}
const fields=["scope","operationHash","quoteDigest","providerAccount","credentialGeneration","transportGeneration"];
const validPgBigint=(value,pattern)=>valid(value,pattern)&&
 BigInt(value)<=MAX_PG_BIGINT;
function validAttempt(a){
 return a&&fields.every(k=>valid(a[k],HEX))&&valid(a.attempt,UUID)&&valid(a.expectedKeyId,KEY)&&
 validPgBigint(a.enrollmentLifetime,/^[1-9][0-9]{0,18}$/)&&validPgBigint(a.availabilityRevision,/^(0|[1-9][0-9]{0,18})$/)&&
 a.authority==="conifer"&&a.dispatchGranted===true&&a.state==="held";
}
export async function observeConiferNoSpendable({attempt,receipt,witness,readCredential,fetchImpl,signal,cleanup,timeoutMs=5000}={}){
 if(!validAttempt(attempt)||!exactRefusal(receipt,attempt)||!witness||witness.sameWorkspace!==true||
 witness.readOnly!==true||witness.prepaidOnly!==true||witness.ownProviderKeysDisabled!==true||
 witness.providerAccount!==attempt.providerAccount||witness.credentialGeneration!==attempt.credentialGeneration||
 witness.transportGeneration!==attempt.transportGeneration||witness.expectedKeyId!==attempt.expectedKeyId||
 !valid(witness.observerKeyId,KEY)||witness.observerKeyId===attempt.expectedKeyId||
 typeof readCredential!=="string"||!readCredential.length||readCredential.length>1024||
 typeof fetchImpl!=="function"||!signal||signal.aborted||typeof signal.addEventListener!=="function"||
 typeof signal.removeEventListener!=="function"||typeof cleanup?.track!=="function"||
 !Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>MAX_READ_TIMEOUT_MS)return unresolved;
 // Snapshot exact scalar identity before asynchronous transport.
 const bound=Object.freeze(Object.fromEntries([...fields,"attempt","expectedKeyId","enrollmentLifetime","availabilityRevision","authority"].map(k=>[k,attempt[k]])));
 const controller=new AbortController(),deadline=Date.now()+timeoutMs;
 const active=()=>!controller.signal.aborted&&!signal.aborted&&Date.now()<deadline;
 let cancelResult;
 const timedOut=new Promise(resolve=>{cancelResult=()=>resolve(unresolved);});
 const cancel=()=>{controller.abort();cancelResult();};
 const timer=setTimeout(cancel,timeoutMs);
 signal.addEventListener("abort",cancel,{once:true});if(signal.aborted)cancel();
 // The timeout bounds the returned evidence, not completion of external I/O.
 // Track the actual callback including cleanup, so ignored abort cannot be
 // mistaken for a released owner. No additional GET or dispatch is issued.
 const work=Promise.resolve().then(async()=>{
  if(!active())return unresolved;
  try{
   const response=await fetchImpl(URL,{method:"GET",redirect:"manual",cache:"no-store",headers:{Authorization:"Bearer "+readCredential,Accept:"application/json"},signal:controller.signal});
   if(!active()||response.status!==200||response.redirected!==false||response.url!==URL||!response.body||
   !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??"")){
    await response.body?.cancel().catch(()=>{});return unresolved;
   }
   const reader=response.body.getReader();let bytes=0;const chunks=[];
   try{for(;;){if(!active())throw Error();const {done,value}=await reader.read();if(done)break;
     bytes+=value.byteLength;if(bytes>LIMIT)throw Error();chunks.push(value);}}
   catch{await reader.cancel().catch(()=>{});return unresolved;}finally{reader.releaseLock();}
   if(!active()||!validAttempt(attempt)||Object.entries(bound).some(([k,v])=>attempt[k]!==v))return unresolved;
   const body=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
   const amount=parseConiferAvailableBalance(new TextDecoder("utf-8",{fatal:true}).decode(body));
   if(!active()||amount===null||amount>0n)return unresolved;
   return Object.freeze({...bound,observed:true,availableNano:amount.toString(),allowRetry:false,charge:"unknown"});
  }catch{return unresolved;}
 });
 try{
  registerCleanupWork(cleanup,work);
  const result=await Promise.race([work,timedOut]);
  if(!active()||result.observed!==true)return unresolved;
  OBSERVATIONS.add(result);return result;
 }catch{return unresolved;}
 finally{clearTimeout(timer);signal.removeEventListener("abort",cancel);controller.abort();}
}
