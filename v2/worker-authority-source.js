// Explicit reviewed production contract allowlist. No model/provider is
// enrolled by merely importing this module or enabling a runtime flag.
import { createOperatorOwnedWorkerAuthoritySource } from "./operator-authority-config.js";
import { createConiferNamedPrepaidContract } from "./conifer-named-prepaid-contract.js";
const unavailable=()=>Error("unverified_operator_provider_profile");
// Local provenance for the code-reviewed contract/bounds factory registry;
// a generic caller-supplied factory cannot issue this proposal source.
const REVIEWED_SOURCES=new WeakSet();
export const isReviewedWorkerAuthoritySource=value=>REVIEWED_SOURCES.has(value);
const token=v=>typeof v==="string"&&v.length===64&&/^[a-f0-9]{64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const exact=(value,fields)=>{if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==fields.length||!fields.every(k=>Object.hasOwn(value,k)))throw unavailable();return value;};
const keyId=v=>typeof v==="string"&&/^key_[A-Z0-9]{26}$/.test(v);
const positiveNano=v=>typeof v==="string"&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
const conifer=Object.freeze({
  validate(profile,{native,providerAccount,credentialGeneration}){
    exact(profile,["attestationId","expectedKeyId","nativeModel","maxProviderNano","prepaidOnlyWitness","chargePolicy"]);
    const witness=exact(profile.prepaidOnlyWitness,["providerAccount","credentialGeneration","expectedKeyId","nativeModel","prepaidOnly","ownProviderKeysDisabled","namedModelOnly"]);
    if(!token(profile.attestationId)||!keyId(profile.expectedKeyId)||!positiveNano(profile.maxProviderNano)||profile.chargePolicy!=="provider-pass-through"||
      typeof profile.nativeModel!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profile.nativeModel)||/^(?:auto|beta-auto|manual-router|custom-router-.*)$/i.test(profile.nativeModel)||
      native.protocol!=="openai-chat"||native.upstreamBaseURL.replace(/\/$/,"")!=="https://gateway-api.conifer.build/v1"||(native.upstreamPath!==undefined&&native.upstreamPath!=="/chat/completions")||
      native.upstreamModel!==profile.nativeModel||(native.authStyle!==undefined&&native.authStyle!=="bearer")||native.v2Capabilities?.adapterId!=="native-openai-chat-v1"||
      ["tools","toolChoice","parallelTools","imageInput"].some(k=>native.v2Capabilities[k]!==false)||native.v2Capabilities.cache.length!==0||
      witness.providerAccount!==providerAccount||witness.credentialGeneration!==credentialGeneration||witness.expectedKeyId!==profile.expectedKeyId||witness.nativeModel!==profile.nativeModel||
      witness.prepaidOnly!==true||witness.ownProviderKeysDisabled!==true||witness.namedModelOnly!==true)throw unavailable();
    // `attestationId` refers to an independently verified operator record.
    // The config proves declared intent only, not actual provider funding.
    return profile;
  },
  create({identity,profile}){return createConiferNamedPrepaidContract({identity,expectedKeyId:profile.expectedKeyId,nativeModel:profile.nativeModel,maxProviderNano:profile.maxProviderNano,prepaidOnlyWitness:profile.prepaidOnlyWitness,chargePolicy:profile.chargePolicy});},
});
function attestedTextBounds(profile,{routes,aliasesByModel}){
  exact(profile,["attestationId","models"]);
  if(!token(profile.attestationId)||!Array.isArray(profile.models)||!profile.models.length||profile.models.length>32)throw unavailable();
  const map=new Map(),all=new Set();
  for(const rule of profile.models){
    exact(rule,["modelId","maxInputUtf8Bytes","maxMessages","inputTokenUpperBound","maxOutputTokens"]);
    const candidates=routes.filter(r=>r.enabled&&r.modelId===rule.modelId);
    if(typeof rule.modelId!=="string"||all.has(rule.modelId)||!candidates.length||!integer(rule.maxInputUtf8Bytes,1,256*1024)||!integer(rule.maxMessages,1,128)||
      !integer(rule.inputTokenUpperBound,1,Number.MAX_SAFE_INTEGER)||!integer(rule.maxOutputTokens,1,Number.MAX_SAFE_INTEGER)||candidates.some(r=>r.protocol!=="openai-chat"||rule.inputTokenUpperBound>r.contextWindow-rule.maxOutputTokens))throw unavailable();
    all.add(rule.modelId);for(const id of [rule.modelId,...(aliasesByModel.get(rule.modelId)??[])]){if(map.has(id))throw unavailable();map.set(id,Object.freeze({...rule}));}
  }
  if(routes.some(r=>r.enabled&&!all.has(r.modelId)))throw unavailable();
  return ({request,protocol,model})=>{
    const rule=map.get(model);
    if(!rule||protocol!=="openai-chat"||!request||Object.getPrototypeOf(request)!==Object.prototype||request.model!==model||Object.keys(request).some(k=>!["model","messages","max_tokens","stream","stream_options","reasoning_effort","temperature","top_p","stop"].includes(k))||
      !Array.isArray(request.messages)||!request.messages.length||request.messages.length>rule.maxMessages||
      !request.messages.every(m=>m&&Object.getPrototypeOf(m)===Object.prototype&&Object.keys(m).length===2&&["system","user","assistant"].includes(m.role)&&typeof m.content==="string")||
      !integer(request.max_tokens,1,rule.maxOutputTokens)||Object.hasOwn(request,"max_completion_tokens")||Buffer.byteLength(JSON.stringify(request),"utf8")>rule.maxInputUtf8Bytes)throw unavailable();
    // Fixed upper bound supplied by the attested policy for the admitted
    // text-only envelope. Not a generic tokenizer or inferred price bound.
    return {inputTokenUpperBound:rule.inputTokenUpperBound,maxOutputTokens:request.max_tokens};
  };
}
export function createWorkerV2AuthoritySource(bindings){
  const load=createOperatorOwnedWorkerAuthoritySource({bindings,contractFactories:new Map([["conifer-named-prepaid-v1",conifer]]),boundsFactories:new Map([["attested-text-chat-bound-v1",attestedTextBounds]])});
  return async input=>{const source=await load(input);REVIEWED_SOURCES.add(source);return source;};
}
