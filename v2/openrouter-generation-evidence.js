// Dormant observational metadata only, deliberately NOT a provider contract or
// settlement receipt. No HTTP, key access, authority, reservation, or dispatch.
// Public provider metadata schema: https://openrouter.ai/docs/api/api-reference/generations/get-request-%26-usage-metadata-for-a-generation
// Limits are estimates, not a per-dispatch debit proof: https://openrouter.ai/docs/api_reference/limits
// A future trusted reader must independently establish the account/generation
// binding and authenticate response origin before providing observations.
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const GENERATION = /^gen-[A-Za-z0-9_-]{1,123}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const MAX_BYTES = 256 * 1024;
// This caps the represented floating-point observation, not the exact wire
// decimal or a provider maximum charge. It cannot authorize any spend.
const MAX_REPRESENTED_REPORTED_USD = 1000000;
const INVALID = Object.freeze({ok:false,kind:"invalid_openrouter_observation"});
const fields = ["operationHash","attempt","providerAccount","credentialGeneration","transportGeneration","generationId","model","provider"];
const own = (object,key) => {
  if (!object || Object.getPrototypeOf(object) !== Object.prototype) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object,key);
  return descriptor && Object.hasOwn(descriptor,"value") ? descriptor.value : undefined;
};
function capture(input) {
  const bound = Object.fromEntries(fields.map(key=>[key,own(input,key)]));
  if (!["operationHash","providerAccount","credentialGeneration","transportGeneration"].every(key=>typeof bound[key]==="string"&&HEX.test(bound[key])) ||
      typeof bound.attempt!=="string"||!UUID.test(bound.attempt) ||
      typeof bound.generationId!=="string"||!GENERATION.test(bound.generationId) ||
      typeof bound.model!=="string"||!MODEL.test(bound.model) || /^openrouter\//i.test(bound.model) ||
      typeof bound.provider!=="string"||bound.provider.length<1||bound.provider.length>128||bound.provider.trim()!==bound.provider||/[\u0000-\u001f\u007f]/.test(bound.provider)) return null;
  return bound;
}
const NUMBER = Symbol("numberLexeme");
// Private bounded metadata decoder, following the Conifer observation parser's
// decoded-key and number-lexeme checks; support JSON literals and nested
// arrays/objects for documented optional metadata without interpreting them.
function strictMetadataJSON(source) {
  let i=0,nodes=0;
  const number=/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const space=()=>{while(i<source.length&&/[ \t\r\n]/.test(source[i]))i++;};
  function string(){
    if(source[i++]!=='"')throw Error("string");const start=i-1;
    while(i<source.length){const c=source[i++];if(c==='\\'){i++;continue;}if(c==='"')return JSON.parse(source.slice(start,i));}
    throw Error("string");
  }
  function value(depth){
    if(depth>32||++nodes>10000)throw Error("bounded JSON");
    space();const c=source[i];
    if(c==='"')return string();
    if(c==='{'){
      i++;space();const result=Object.create(null);
      if(source[i]==='}'){i++;return result;}
      while(i<source.length){
        space();const key=string();if(Object.hasOwn(result,key))throw Error("duplicate key");
        space();if(source[i++]!==':')throw Error("colon");result[key]=value(depth+1);
        space();const next=source[i++];if(next==='}')return result;if(next!==',')throw Error("object");
      }
      throw Error("object");
    }
    if(c==='['){
      i++;space();const result=[];
      if(source[i]===']'){i++;return result;}
      while(i<source.length){result.push(value(depth+1));space();const next=source[i++];if(next===']')return result;if(next!==',')throw Error("array");}
      throw Error("array");
    }
    for(const [lexeme,literal] of [["null",null],["true",true],["false",false]])if(source.startsWith(lexeme,i)){i+=lexeme.length;return literal;}
    number.lastIndex=i;const matched=number.exec(source)?.[0];
    if(matched){i=number.lastIndex;return {[NUMBER]:matched};}
    throw Error("value");
  }
  const result=value(0);space();if(i!==source.length)throw Error("trailing JSON");return result;
}
const meter=value=>{
  if(value==null)return null;
  const lexeme=value?.[NUMBER];
  if(typeof lexeme!=="string"||!/^(0|[1-9][0-9]{0,15})$/.test(lexeme))return undefined;
  const parsed=Number(lexeme);return Number.isSafeInteger(parsed)?parsed:undefined;
};
function reportedCost(value){
  const lexeme=value?.[NUMBER];
  if(typeof lexeme!=="string"||lexeme.startsWith("-"))return undefined;
  const parsed=Number(lexeme);
  if(!Number.isFinite(parsed)||parsed>MAX_REPRESENTED_REPORTED_USD)return undefined;
  if(parsed===0&&!/^0(?:\.0+)?(?:[eE][+-]?[0-9]+)?$/.test(lexeme))return undefined;
  return parsed;
}
/** Accepts one known generation only. `observedBinding` is external provenance,
 * not an assertion received from OpenRouter JSON. This validates consistency,
 * not authenticity or completeness; no output can be used as proof of debit. */
export function parseOpenRouterGenerationEvidence({expected,observedBinding,raw}={}) {
  try {
    const e=capture(expected), observed=capture(observedBinding);
    if(!e||!observed||!fields.every(k=>e[k]===observed[k]) ||
      typeof raw!=="string"||raw.length>MAX_BYTES||new TextEncoder().encode(raw).length>MAX_BYTES) return INVALID;
    const data=strictMetadataJSON(raw)?.data;
    if(!data||Object.getPrototypeOf(data)!==null ||
      data.id!==e.generationId||data.model!==e.model||data.provider_name!==e.provider||data.is_byok!==false ||
      data.api_type!=="completions" || data.cancelled!==false) return INVALID;
    const cost=reportedCost(data.total_cost);if(cost===undefined)return INVALID;
    const meters={input:meter(data.native_tokens_prompt),output:meter(data.native_tokens_completion),cachedInput:meter(data.native_tokens_cached),reasoning:meter(data.native_tokens_reasoning)};
    if(Object.values(meters).includes(undefined))return INVALID;
    // Lookup schema has no native cache-write meter. Do not synthesize zero,
    // derive a charge from usage, or call this reported cost a posted receipt.
    return Object.freeze({ok:true,kind:"openrouter_generation_metadata",binding:Object.freeze(e),reportedCostUsd:cost,meters:Object.freeze({...meters,cacheWrite:null})});
  } catch {return INVALID;}
}
