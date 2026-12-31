// Dormant named-model prepaid-only Conifer contract primitives. The caller
// must attest that the exact workspace cannot spend on its own provider keys.
// No legacy route enrollment, provider dispatch or retry authority here.
const ID_FIELDS=["route","revision","tariff","providerAccount","credentialGeneration","transportGeneration","adapterId","protocol"];
const HEX=/^[0-9a-f]{64}$/;
const KEY=/^key_[A-Z0-9]{26}$/;
const REQUEST=/^req_[A-Z0-9]{26}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const decimal=/^(0|[1-9][0-9]{0,18})$/;
const MAX=9223372036854775807n;
const LIMIT=256*1024;
const plain=x=>x!==null&&typeof x==="object"&&Object.getPrototypeOf(x)===Object.prototype;
const only=(x,fields)=>plain(x)&&Object.keys(x).every(k=>fields.includes(k));
const nonnegative=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>nonnegative(x)&&x>0;
const matches=(r,k)=>typeof r==="string"&&k.test(r);
const nano=x=>matches(x,decimal)&&BigInt(x)<=MAX?BigInt(x):null;
const sameIdentity=(a,b)=>plain(a)&&ID_FIELDS.every(k=>a[k]===b[k]);
const validModel=x=>typeof x==="string"&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(x)&&
 !/^(?:auto|beta-auto|manual-router|custom-router-.*)$/i.test(x);
const refusal=Object.freeze({ok:false,status:"unresolved",allowRetry:false});
const ISSUED=new WeakSet();
function deepFreeze(root) {
  // JSON parsed from a bounded response; iterative walk for deep nesting.
  const pending=[root];while(pending.length){const item=pending.pop();if(item&&typeof item==="object"){Object.freeze(item);for(const value of Object.values(item))pending.push(value);}}
  return root;
}
export const isConiferNamedPrepaidContract=value=>ISSUED.has(value);
function directBody(native,model) {
  if(!plain(native)||native.ok!==true||native.protocol!=="openai-chat"||native.adapterId!=="native-openai-chat-v1"||
     native.action!=null||native.upstreamModel!==model||native.url!=="https://gateway-api.conifer.build/v1/chat/completions")return false;
  const b=native.body;
  if(!only(b,["model","messages","max_tokens","stream","stream_options","reasoning_effort","temperature","top_p","stop"])||
     b.model!==model||!positive(b.max_tokens)||!Array.isArray(b.messages)||!b.messages.length||
     !b.messages.every(m=>only(m,["role","content"])&&["system","user","assistant"].includes(m.role)&&typeof m.content==="string")||
     (b.stream!==undefined&&typeof b.stream!=="boolean"))return false;
  if(b.stream_options!==undefined&&(b.stream!==true||!only(b.stream_options,["include_usage"])||typeof b.stream_options.include_usage!=="boolean"))return false;
  return new TextEncoder().encode(JSON.stringify(b)).byteLength<=LIMIT;
}
function canonicalRequestHeader(headers) {
  // fetch Headers combines duplicates with commas; exact anchored match
  // rejects them. No fallback to x-request-id or client-supplied IDs.
  if(!headers||typeof headers.get!=="function")return null;
  const id=headers.get("x-conifer-request-id");
  if(!matches(id,REQUEST))return null;
  if(headers.has("x-conifer-replayed")||headers.has("x-conifer-replay-of")||headers.has("x-conifer-own-key")||headers.has("x-conifer-router"))return null;
  return id;
}
function postedReceipt(data,{requestId,keyId,model,maximum}) {
  if(!plain(data)||data.id!==requestId||data.key!==keyId||data.requested!==model||data.model!==model||
     data.own_key!==false||data.funding!=="prepaid"||data.estimated!==false||data.family!=="chat"||
     data.status!==200||data.outcome!=="completed"||data.tier!=="standard"||
     !positive(data.at_ms)||!positive(data.settled_at_ms)||data.settled_at_ms<data.at_ms||
     !nonnegative(data.input_tokens)||!nonnegative(data.output_tokens)||
     !nonnegative(data.charged_nanousd)||!nonnegative(data.cost_nanousd)||!nonnegative(data.list_cost_nanousd)||
     data.discount_bps!==0||data.cost_nanousd!==data.charged_nanousd||data.list_cost_nanousd!==data.cost_nanousd||
     !Array.isArray(data.lines)||!data.lines.length||data.lines.length>8||
     !Array.isArray(data.unpriced)||data.unpriced.length!==0||!Array.isArray(data.attempts)||data.attempts.length!==0||
     ["router","router_version","fallback_step","passed_nanousd"].some(k=>Object.hasOwn(data,k))||
     !validModel(data.provider))return null;
  let amount=0n,input=0n,output=0n;
  const seen=new Set();
  for(const line of data.lines){
    if(!only(line,["meter","variant","units","price_nanousd","cost_nanousd"])||
       !["input_tokens","cache_read_tokens","cache_write_tokens","output_tokens"].includes(line.meter)||
       !nonnegative(line.units)||!nonnegative(line.price_nanousd)||!nonnegative(line.cost_nanousd))return null;
    const isWrite=line.meter==="cache_write_tokens";
    if(isWrite?!["5m","1h"].includes(line.variant):Object.hasOwn(line,"variant"))return null;
    const key=line.meter+":"+(line.variant??"");
    if(seen.has(key))return null;seen.add(key);
    const product=BigInt(line.units)*BigInt(line.price_nanousd);
    // Nearest nano; ties have two nearest integers. Do not invent the
    // provider's undocumented tie convention; accept either exact nearest.
    const floor=product/1000000n,remainder=product%1000000n,observed=BigInt(line.cost_nanousd);
    if(remainder<500000n?observed!==floor:remainder>500000n?observed!==floor+1n:observed!==floor&&observed!==floor+1n)return null;
    amount+=observed;
    if(line.meter==="output_tokens")output+=BigInt(line.units);
    else input+=BigInt(line.units);
  }
  if(input!==BigInt(data.input_tokens)||output!==BigInt(data.output_tokens)||amount!==BigInt(data.charged_nanousd)||amount<=0n||amount>maximum)return null;
  // This is Conifer posted prepaid debit only, not Conifer's own vendor
  // invoice nor an estimate from model usage or the response header.
  return {providerNano:amount.toString(),chargeNano:amount.toString()};
}
/** Server-owned account/key attestation is an explicit bootstrap prerequisite.
 * The caller must prove prepaid exclusivity independently; fields alone do
 * not establish account configuration or authorize a live route. */
export function createConiferNamedPrepaidContract({identity,expectedKeyId,nativeModel,maxProviderNano,prepaidOnlyWitness,chargePolicy}={}) {
  const maximum=nano(maxProviderNano);
  if(!plain(identity)||!ID_FIELDS.slice(0,6).every(k=>matches(identity[k],HEX))||
     identity.protocol!=="openai-chat"||identity.adapterId!=="native-openai-chat-v1"||
     !matches(expectedKeyId,KEY)||!validModel(nativeModel)||identity.configuredFree!==false||
     maximum===null||maximum<=0n||chargePolicy!=="provider-pass-through"||
     !plain(prepaidOnlyWitness)||prepaidOnlyWitness.providerAccount!==identity.providerAccount||
     prepaidOnlyWitness.credentialGeneration!==identity.credentialGeneration||prepaidOnlyWitness.expectedKeyId!==expectedKeyId||
     prepaidOnlyWitness.nativeModel!==nativeModel||prepaidOnlyWitness.prepaidOnly!==true||prepaidOnlyWitness.ownProviderKeysDisabled!==true||prepaidOnlyWitness.namedModelOnly!==true)
     throw Error("unverified_conifer_contract");
  const scope=Object.freeze(Object.fromEntries(ID_FIELDS.map(k=>[k,identity[k]])));
  function exactQuote(q) {
    return plain(q)&&q.authority==="conifer"&&
      q.route===scope.route&&q.revision===scope.revision&&q.tariff===scope.tariff&&q.providerAccount===scope.providerAccount&&
      q.mode==="paid"&&q.maxProviderNano===maxProviderNano&&q.maxChargeNano===maxProviderNano&&matches(q.requestDigest,HEX)&&matches(q.quoteDigest,HEX);
  }
  function exactContext(context) {
    return context&&matches(context.attempt,UUID)&&matches(context.operationHash,HEX)&&exactQuote(context.quote);
  }
  const receipts=new WeakMap();
  function quotePrepared({native,identity,requestDigest,mode}={}) {
    if(!sameIdentity(identity,scope)||mode!=="paid"||!matches(requestDigest,HEX)||!directBody(native,nativeModel))throw Error("unsupported_conifer_quote");
    return Object.freeze({requestDigest,maxProviderNano,maxChargeNano:maxProviderNano});
  }
  function prepareProviderHeaders({attempt,quote}={}) {
    if(!matches(attempt,UUID)||!exactQuote(quote))throw Error("unbound_conifer_dispatch");
    return Object.freeze({"x-conifer-max-cost-nanousd":maxProviderNano,"Idempotency-Key":attempt});
  }
  function observeResponseBinding({headers,status,responseURL,redirected,identity,context}={}) {
    if(!sameIdentity(identity,scope)||!exactContext(context)||redirected!==false||
       responseURL!=="https://gateway-api.conifer.build/v1/chat/completions"||status!==200||
       headers?.get?.("x-conifer-model")!==nativeModel)return null;
    return canonicalRequestHeader(headers);
  }
  async function readPostedReceipt({boundRequestId,key,fetchImpl,signal,identity,context}={}) {
    if(!matches(boundRequestId,REQUEST)||!sameIdentity(identity,scope)||!exactContext(context))return null;
    // Copy exact scalar ownership before awaiting the provider. A late read
    // may not bind to a replacement attempt/quote via mutable caller refs.
    const captured={boundRequestId,attempt:context.attempt,operationHash:context.operationHash,quoteDigest:context.quote.quoteDigest};
    const result=await readConiferPostedReceipt({observation:{ok:true,requestId:boundRequestId},fetchImpl,credential:key,signal});
    if(!result.ok||!sameIdentity(identity,scope)||!exactContext(context)||captured.attempt!==context.attempt||
       captured.operationHash!==context.operationHash||captured.quoteDigest!==context.quote.quoteDigest)return null;
    const body=deepFreeze(result.body);
    receipts.set(body,captured);
    return body;
  }
  function verifyPostedReceipt({body,boundRequestId,identity,context,durableBinding}={}) {
    const proof=receipts.get(body);
    if(!proof||!matches(boundRequestId,REQUEST)||!sameIdentity(identity,scope)||!exactContext(context)||
       proof.boundRequestId!==boundRequestId||proof.attempt!==context.attempt||proof.operationHash!==context.operationHash||proof.quoteDigest!==context.quote.quoteDigest||
       !plain(durableBinding)||durableBinding.provider_request_id!==boundRequestId||durableBinding.expected_key_id!==expectedKeyId||
       durableBinding.provider_account!==scope.providerAccount||durableBinding.authority!=="conifer")return null;
    const verified=postedReceipt(body,{requestId:boundRequestId,keyId:expectedKeyId,model:nativeModel,maximum});
    if(!verified)return null;
    return Object.freeze({authority:"conifer",attempt:context.attempt,operationHash:context.operationHash,
      quoteDigest:context.quote.quoteDigest,receiptId:boundRequestId,state:"succeeded",...verified,allowRetry:false});
  }
  const issued=Object.freeze({...scope,authority:"conifer",expectedKeyId,nativeModel,quotePrepared,prepareProviderHeaders,observeResponseBinding,readPostedReceipt,verifyPostedReceipt});
  ISSUED.add(issued);
  return issued;
}

/** Read-only receipt retrieval from the fixed documented endpoint using an
 * explicitly supplied transport and authorized scoped credential. No POST,
 * redirect, retry, public/id-from-user selection or external I/O by default. */
async function readConiferPostedReceipt({observation,fetchImpl,credential,signal}={}) {
  if(!observation||observation.ok!==true||!matches(observation.requestId,REQUEST)||typeof fetchImpl!=="function"||
     typeof credential!=="string"||!credential.length||credential.length>1024||!signal||typeof signal.addEventListener!=="function"||signal.aborted)return refusal;
  try {
    const url="https://gateway-api.conifer.build/v1/requests/"+observation.requestId;
    const response=await fetchImpl(url,{method:"GET",redirect:"manual",cache:"no-store",headers:{Authorization:"Bearer "+credential,Accept:"application/json"},signal});
    if(response.status!==200||response.redirected!==false||response.url!==url||!response.body||
       !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??"")){
      // Keep cancellation inside the tracked receipt callback, including
      // rejected headers. An unacknowledged cancel never releases ownership.
      if(response.body)await response.body.cancel().catch(()=>{});
      return refusal;
    }
    const reader=response.body.getReader();let bytes=0;const chunks=[];
    try {
      for(;;){if(signal?.aborted)throw Error("receipt_aborted");const {done,value}=await reader.read();if(done)break;
        bytes+=value.byteLength;if(bytes>LIMIT)throw Error("receipt_too_large");chunks.push(value);}
    } catch{await reader.cancel().catch(()=>{});return refusal;} finally{reader.releaseLock();}
    if(signal?.aborted)return refusal;
    const full=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){full.set(chunk,offset);offset+=chunk.byteLength;}
    const body=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(full));
    return plain(body)?{ok:true,body}:refusal;
  }catch{return refusal;}
}
