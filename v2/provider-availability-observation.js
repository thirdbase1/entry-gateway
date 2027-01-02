// Dormant observation boundary. Direct-vendor error semantics are not
// inherited from an OpenAI-compatible protocol or a model/provider label.
// No I/O, durable state mutation, balance estimation, retry or dispatch proof.
import { parseUniqueBoundedJson } from "./unique-bounded-json.js";
const PROFILES = Object.freeze({
  "openai-direct-v1": {host:"api.openai.com",protocols:["openai-chat","openai-responses"]},
  "anthropic-direct-v1": {host:"api.anthropic.com",protocols:["anthropic-messages"]},
  "gemini-generate-direct-v1": {host:"generativelanguage.googleapis.com",protocols:["gemini-generate"]},
  "deepseek-direct-v1": {host:"api.deepseek.com",protocols:["openai-chat"]},
  "fireworks-nexus-direct-v1": {host:"api.fireworks.ai",protocols:["openai-chat"]},
});
const plain = x=>x!==null&&typeof x==="object"&&Object.getPrototypeOf(x)===Object.prototype;
const digest = x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const uuid = x=>typeof x==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const pos = x=>Number.isSafeInteger(x)&&x>0;
const knownCode = (value,allowed)=>typeof value==="string"&&allowed.includes(value);
const MAX_ERROR_BYTES=32*1024;
const UNKNOWN=Object.freeze({origin:"provider",disposition:"unknown",reason:"unverified_provider_error",charge:"unknown",dispatch:"unknown",allowRetry:false});
const openaiSpendCodes=["organization_spend_limit_exceeded","project_spend_limit_exceeded","api_key_spend_limit_exceeded","organization_usage_limit_exceeded"];
function exactURL(raw,allowSseQuery=false) {
  if(typeof raw!=="string"||raw.length>2048)return null;
  try {
    const url=new URL(raw);
    if(url.protocol!=="https:"||url.username||url.password||url.port||(url.search&&!(allowSseQuery&&url.search==="?alt=sse"))||url.hash)return null;
    return url;
  } catch{return null;}
}
function expectedPath(protocol,base,url,upstreamModel) {
  if(protocol==="gemini-generate") {
    const prefix=base+"/models/"+encodeURIComponent(upstreamModel)+":";
    return (url.pathname===prefix+"generateContent"&&url.search==="") ||
      (url.pathname===prefix+"streamGenerateContent"&&url.search==="?alt=sse");
  }
  return !url.search && url.pathname===base+({ "openai-chat":"/chat/completions","openai-responses":"/responses","anthropic-messages":"/messages" }[protocol]);
}
function retryDelay(value) {
  // Bounded numeric delta-seconds only. Unknown/ambiguous date is left
  // to the policy; do not truncate a known longer wait into a shorter one.
  if(typeof value!=="string"||!/^\d{1,10}$/.test(value))return undefined;
  const ms=Number(value)*1000;
  return Number.isSafeInteger(ms)?ms:undefined;
}
function typeMatches(error,allowed) {
  return error.type===undefined||error.type===null||knownCode(error.type,allowed);
}
function hasNoStructuredDiscriminator(error) {
  // The direct status-only contracts do not document machine-code variants.
  // Refuse structured alternatives rather than overriding a potentially
  // contradictory provider classification with its HTTP status.
  return ["type","code","status"].every(key=>error[key]===undefined||error[key]===null);
}
function describe(profile,status,data,retryAfter) {
  if(!plain(data)||!plain(data.error))return null;
  const e=data.error;
  if(typeof e.message!=="string"||!e.message.length)return null;
  if(profile==="openai-direct-v1"){
    if(status===429&&e.code==="credit_balance_exhausted"&&typeMatches(e,["insufficient_quota"]))return ["provider_credit","balance_exhausted"];
    if(status===429&&knownCode(e.code,openaiSpendCodes)&&typeMatches(e,["insufficient_quota"]))return ["provider_credit","spend_or_usage_limit"];
    if(status===429&&knownCode(e.code,["rate_limit_exceeded","slow_down"])&&typeMatches(e,["rate_limit_error"]))return ["rate_limit","rate_limit",retryDelay(retryAfter)];
    if(status===401&&e.code==="invalid_api_key"&&typeMatches(e,["invalid_request_error","authentication_error"]))return ["provider_auth","authentication"];
    // insufficient_quota type alone deliberately not a balance assertion.
  } else if(profile==="anthropic-direct-v1") {
    if(data.type!=="error")return null;
    if(status===402&&e.type==="billing_error")return ["provider_credit","billing_problem"];
    if(status===401&&e.type==="authentication_error")return ["provider_auth","authentication"];
    if(status===403&&e.type==="permission_error")return ["provider_auth","permission"];
    if(status===429&&e.type==="rate_limit_error"&&plain(e.details)){
      if(e.details.error_code==="enforced_spend_limit_reached")return ["provider_credit","spend_or_usage_limit"];
      if(e.details.error_code==="schema_compilation_rate_limit_exceeded")return ["rate_limit","rate_limit",retryDelay(retryAfter)];
    }
    // Bare rate_limit_error is ambiguous: tier cap, rate limit or ramp.
  } else if(profile==="gemini-generate-direct-v1") {
    if(e.code!==status)return null;
    if(status===401&&e.status==="UNAUTHENTICATED")return ["provider_auth","authentication"];
    if(status===403&&e.status==="PERMISSION_DENIED")return ["provider_auth","permission"];
    // GenerateContent uses RPC envelope, not Interactions API error
    // schema. RESOURCE_EXHAUSTED alone cannot distinguish quota/spend.
  } else if(profile==="deepseek-direct-v1"&&hasNoStructuredDiscriminator(e)){
    // Official first-party HTTP status contract, not transferable to Marin.
    if(status===402)return ["provider_credit","balance_exhausted"];
    if(status===401)return ["provider_auth","authentication"];
    if(status===429)return ["rate_limit","rate_limit",retryDelay(retryAfter)];
  } else if(profile==="fireworks-nexus-direct-v1"&&hasNoStructuredDiscriminator(e)){
    // Nexus-specific usage cap; neither top-up balance nor generic
    // Fireworks inference is inferred. Requires explicit Nexus enrollment.
    if(status===402)return ["provider_credit","spend_or_usage_limit"];
  }
  return null;
}
/** Inputs must come from the trusted, immutable route/account registry,
 * never the public model or client body. Caller owns credential generation
 * mapping and attestation that this is a direct first-party product account. */
export function createProviderAvailabilityObserver(binding) {
  if(!plain(binding)||!Object.hasOwn(PROFILES,binding.profile)||!uuid(binding.routeId)||!pos(binding.routeRevision)||
      !digest(binding.providerAccount)||!digest(binding.credentialGeneration)||typeof binding.upstreamModel!=="string"||!binding.upstreamModel.length||binding.upstreamModel.length>512)throw new TypeError("invalid availability binding");
  const info=PROFILES[binding.profile], base=exactURL(binding.upstreamBaseURL);
  if(!base||base.hostname!==info.host||!info.protocols.includes(binding.protocol))throw new TypeError("unsupported availability profile");
  const basePath=base.pathname.replace(/\/$/,"");
  if(!((binding.profile==="openai-direct-v1"||binding.profile==="anthropic-direct-v1")?basePath==="/v1":
      binding.profile==="gemini-generate-direct-v1"?["/v1","/v1beta"].includes(basePath):
      binding.profile==="deepseek-direct-v1"?["","/v1"].includes(basePath):basePath==="/inference/v1"))throw new TypeError("unsupported availability endpoint");
  const enrolled=Object.freeze({profile:binding.profile,routeId:binding.routeId,routeRevision:binding.routeRevision,providerAccount:binding.providerAccount,credentialGeneration:binding.credentialGeneration,protocol:binding.protocol,upstreamModel:binding.upstreamModel});
  function observe(receipt) {
    if(!plain(receipt)||receipt.source!=="provider-http-response"||receipt.completeBody!==true||receipt.redirected!==false||
       !uuid(receipt.attemptId)||!Number.isSafeInteger(receipt.observedAtMs)||receipt.observedAtMs<0||
       !Object.entries(enrolled).every(([k,v])=>receipt[k]===v)||!Number.isInteger(receipt.status)||receipt.status<400||receipt.status>599||
       typeof receipt.body!=="string"||receipt.body.length>MAX_ERROR_BYTES||new TextEncoder().encode(receipt.body).byteLength>MAX_ERROR_BYTES||
       typeof receipt.contentType!=="string"||!/^application\/json(?:\s*;[^\r\n]*)?$/i.test(receipt.contentType))return UNKNOWN;
    const responseURL=exactURL(receipt.responseURL,enrolled.protocol==="gemini-generate");
    if(!responseURL||responseURL.hostname!==info.host||!expectedPath(enrolled.protocol,basePath,responseURL,enrolled.upstreamModel))return UNKNOWN;
    let data;
    // Duplicate decoded keys can conceal contradictory provider discriminators.
    // Ambiguous/deep receipts remain unknown; this is not retry authority.
    try{data=parseUniqueBoundedJson(receipt.body,MAX_ERROR_BYTES);}catch{return UNKNOWN;}
    const result=describe(enrolled.profile,receipt.status,data,receipt.retryAfter);
    if(!result)return UNKNOWN;
    const [disposition,reason,retryAfterMs]=result;
    // This is scoped future-request health evidence only. It never proves
    // provider account balance, zero charge, no external effects or safe retry.
    const {upstreamModel:_model,...scope}=enrolled;
    return Object.freeze({...scope,attemptId:receipt.attemptId,observedAtMs:receipt.observedAtMs,
      origin:"provider",status:receipt.status,disposition,reason,
      ...(retryAfterMs===undefined?{}:{retryAfterMs}),charge:"unknown",dispatch:"unknown",allowRetry:false});
  }
  return Object.freeze({observe});
}
