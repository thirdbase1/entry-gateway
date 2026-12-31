// Dormant v2 capability admission. No dispatch, credentials, network, provider
// enrollment, cross-wire translation, public catalog mutation or billing.
import { applyReasoningConfig, validateReasoningConfig } from "../reasoning.js";
import { applyTimeTier, RATE_KEYS, scheduleOfRoute, validatePricingSchedule } from "../pricing-schedule.js";
import { routeEvidenceForTariff } from "../route-evidence.js";
import { prepareNativeRequest, nativeRequestURL } from "./native-request.js";
import { PROVIDER_ADAPTER_IDS as ADAPTERS, PROVIDER_CAPABILITY_FEATURES as CAP_FEATURES, validateProviderCapabilityDeclaration } from "./provider-capability-declaration.js";

const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const present = x => x !== undefined;
const positive = x => Number.isSafeInteger(x) && x > 0;
const nonnegative = x => Number.isSafeInteger(x) && x >= 0;
const string = x => typeof x === "string" && x.length > 0;
const rate = x => typeof x === "number" && Number.isFinite(x) && x >= 0;
const own = (o,k) => Object.hasOwn(o,k);
const only = (value,keys) => object(value) && Object.keys(value).every(k=>keys.includes(k));
const list = (value, fn) => Array.isArray(value) && value.every(fn);
const fail = code => Object.freeze({ok:false,code});
const freeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze); Object.freeze(value);
  }
  return value;
};

// Existing ingress byte admission stays authoritative. This dormant proof
// additionally bounds JSON traversal and avoids recursive work on deeply
// nested tool schemas or non-JSON values before inspecting features.
function boundedJson(root) {
  const pending=[[root,0]];
  const seen=new Set();
  let visited=0;
  while(pending.length){
    const [value,depth]=pending.pop();
    if(++visited>50000||depth>64)return false;
    if(value===null||typeof value==="string"||typeof value==="boolean")continue;
    if(typeof value==="number"){if(!Number.isFinite(value))return false;continue;}
    if(typeof value!=="object"||seen.has(value))return false;
    seen.add(value);
    const proto=Object.getPrototypeOf(value);
    if(!Array.isArray(value)&&proto!==Object.prototype&&proto!==null)return false;
    const children=Object.values(value);
    if(children.length+pending.length+visited>50000)return false;
    for(const child of children)pending.push([child,depth+1]);
  }
  return true;
}
const byteLength=value=>new TextEncoder().encode(value).byteLength;

const COMMON = ["model", "stream", "reasoning_effort", "temperature", "top_p"];
const TOP = {
  "openai-chat": [...COMMON,"stop","messages","max_tokens","max_completion_tokens","tools","tool_choice","parallel_tool_calls","prompt_cache_key","prompt_cache_retention","stream_options"],
  "openai-responses": [...COMMON,"input","instructions","max_output_tokens","tools","tool_choice","parallel_tool_calls","prompt_cache_key","prompt_cache_retention","reasoning"],
  "anthropic-messages": [...COMMON,"messages","system","max_tokens","tools","tool_choice","thinking","stop_sequences"],
  "gemini-generate": ["contents","systemInstruction","tools","toolConfig","generationConfig","reasoning_effort"],
};
const IMAGE_TYPES = new Set(["image/png","image/jpeg","image/webp","image/gif"]);
const role = (x, allowed) => allowed.includes(x);
const name = x => typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const opaque = x => typeof x === "string" && x.length > 0 && x.length <= 1024;
const features = () => ({stream:false, tools:false, toolChoice:false, parallelTools:false, imageInput:false, cache:[], reasoning:null});
function cache(f, kind) { if (!f.cache.includes(kind)) f.cache.push(kind); }
function text(x) { return typeof x === "string"; }
function imageURL(x) {
  // Opaque provider input, never fetched or resolved by this contract.
  return string(x) && (/^https:\/\//i.test(x) || /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(x));
}
function imageSource(x) {
  if (!object(x)) return false;
  if (x.type === "base64") return only(x,["type","media_type","data"]) && IMAGE_TYPES.has(x.media_type) && string(x.data);
  if (x.type === "url") return only(x,["type","url"]) && imageURL(x.url);
  return false;
}
function ephemeral(x) { return only(x,["type","ttl"]) && x.type==="ephemeral" && (!present(x.ttl) || ["5m","1h"].includes(x.ttl)); }
function anthropicCache(value,f) {
  if (!present(value)) return true;
  if (!ephemeral(value)) return false;
  cache(f, value.ttl==="1h" ? "anthropic-ephemeral-1h" : "anthropic-ephemeral-5m"); return true;
}
function chatContent(content,f,allowImages=true) {
  if (text(content)) return true;
  return list(content, part=>{
    if (!object(part)) return false;
    if (part.type==="text") return only(part,["type","text"]) && text(part.text);
    if (allowImages && part.type==="image_url" && only(part,["type","image_url"]) && only(part.image_url,["url","detail"]) &&
        imageURL(part.image_url.url) && (!present(part.image_url.detail)||["auto","low","high"].includes(part.image_url.detail))) {
      f.imageInput=true; return true;
    }
    return false;
  });
}
function toolCall(value) {
  return only(value,["id","type","function"]) && opaque(value.id) && value.type==="function" &&
    only(value.function,["name","arguments"]) && name(value.function.name) && text(value.function.arguments);
}
function chatMessages(messages,f) {
  return Array.isArray(messages) && messages.length>0 && messages.every(message=>{
    if (!only(message,["role","content","name","tool_calls","tool_call_id"]) || !role(message.role,["system","developer","user","assistant","tool"])) return false;
    if (present(message.name) && !name(message.name)) return false;
    if (message.role==="tool") {
      if (!opaque(message.tool_call_id) || present(message.tool_calls) || !text(message.content)) return false;
      f.tools=true; return true;
    }
    if (present(message.tool_call_id)) return false;
    if (present(message.tool_calls)) {
      if (message.role!=="assistant" || !Array.isArray(message.tool_calls) || !message.tool_calls.length || !message.tool_calls.every(toolCall)) return false;
      f.tools=true;
    }
    if ((message.content===null || message.content===undefined) && message.role==="assistant" && present(message.tool_calls)) return true;
    return chatContent(message.content,f,message.role==="user");
  });
}
function responseContent(content,f,allowImages=true) {
  if (text(content)) return true;
  return list(content,part=>{
    if (!object(part)) return false;
    if (["input_text","output_text"].includes(part.type)) return only(part,["type","text"]) && text(part.text);
    if (allowImages && part.type==="input_image" && only(part,["type","image_url","detail"]) && imageURL(part.image_url) &&
        (!present(part.detail)||["auto","low","high"].includes(part.detail))) { f.imageInput=true; return true; }
    return false;
  });
}
function responseInput(input,f) {
  if (text(input)) return true;
  return Array.isArray(input) && input.length>0 && input.every(item=>{
    if (!object(item)) return false;
    if (item.type==="function_call" && only(item,["type","call_id","name","arguments"]) && opaque(item.call_id) && name(item.name) && text(item.arguments)) { f.tools=true; return true; }
    if (item.type==="function_call_output" && only(item,["type","call_id","output"]) && opaque(item.call_id) && text(item.output)) { f.tools=true; return true; }
    return only(item,["type","role","content"]) && (!present(item.type)||item.type==="message") &&
      role(item.role,["system","developer","user","assistant"]) && responseContent(item.content,f,item.role==="user");
  });
}
function anthropicContent(content,f,allowed=["text","image","tool_use","tool_result"]) {
  if (text(content)) return true;
  return list(content,part=>{
    if (!object(part) || !allowed.includes(part.type) || !anthropicCache(part.cache_control,f)) return false;
    if (part.type==="text") return only(part,["type","text","cache_control"]) && text(part.text);
    if (part.type==="image" && only(part,["type","source","cache_control"]) && imageSource(part.source)) {f.imageInput=true;return true;}
    if (part.type==="tool_use" && only(part,["type","id","name","input","cache_control"]) && opaque(part.id) && name(part.name) && object(part.input)) {f.tools=true;return true;}
    if (part.type==="tool_result" && only(part,["type","tool_use_id","content","is_error","cache_control"]) && opaque(part.tool_use_id) && text(part.content) && (!present(part.is_error)||typeof part.is_error==="boolean")) {f.tools=true;return true;}
    // Native thinking signatures and other provider-bound state need an
    // adapter with a verified continuity contract, not stateless fallback.
    return false;
  });
}
function geminiContents(contents,f) {
  return Array.isArray(contents)&&contents.length>0&&contents.every(content=>{
    if (!only(content,["role","parts"]) || (present(content.role)&&!role(content.role,["user","model"]))) return false;
    return Array.isArray(content.parts)&&content.parts.length>0&&content.parts.every(part=>{
      if (only(part,["text"]) && text(part.text)) return true;
      if (only(part,["inlineData"]) && only(part.inlineData,["mimeType","data"]) && IMAGE_TYPES.has(part.inlineData.mimeType) && string(part.inlineData.data)) {f.imageInput=true;return true;}
      // fileData/fileUri, cachedContent, thoughtSignature and other
      // provider-bound handles are deliberately unsupported across routes.
      if (only(part,["functionCall"]) && only(part.functionCall,["name","args"]) && name(part.functionCall.name) && object(part.functionCall.args)) {f.tools=true;return true;}
      if (only(part,["functionResponse"]) && only(part.functionResponse,["name","response"]) && name(part.functionResponse.name) && object(part.functionResponse.response)) {f.tools=true;return true;}
      return false;
    });
  });
}

function declaration(value, keys, schemaKey) {
  return only(value,keys) && name(value.name) && (!present(value.description)||text(value.description)) &&
    (!present(value[schemaKey])||object(value[schemaKey]));
}
function inspectTools(body,protocol,f) {
  if (!present(body.tools)) {
    if (present(body.tool_choice)||present(body.toolConfig)||present(body.parallel_tool_calls)) return false;
    return true;
  }
  if (!Array.isArray(body.tools)) return false;
  if (body.tools.length) f.tools=true;
  const valid=body.tools.every(tool=>{
    if (protocol==="openai-chat") return only(tool,["type","function"])&&tool.type==="function"&&declaration(tool.function,["name","description","parameters","strict"],"parameters")&&(!present(tool.function.strict)||tool.function.strict===false);
    if (protocol==="openai-responses") return object(tool)&&tool.type==="function"&&declaration(tool,["type","name","description","parameters","strict"],"parameters")&&(!present(tool.strict)||tool.strict===false);
    if (protocol==="anthropic-messages") return declaration(tool,["name","description","input_schema","cache_control"],"input_schema")&&object(tool.input_schema)&&anthropicCache(tool.cache_control,f);
    return only(tool,["functionDeclarations"])&&Array.isArray(tool.functionDeclarations)&&tool.functionDeclarations.length>0&&tool.functionDeclarations.every(d=>declaration(d,["name","description","parameters","parametersJsonSchema"],"parameters")&&(!present(d.parametersJsonSchema)||object(d.parametersJsonSchema))&&!(present(d.parameters)&&present(d.parametersJsonSchema)));
  });
  if (!valid) return false;
  const names=body.tools.flatMap(tool=>protocol==="openai-chat"?[tool.function.name]:protocol==="gemini-generate"?tool.functionDeclarations.map(d=>d.name):[tool.name]);
  if(new Set(names).size!==names.length)return false;
  if (present(body.parallel_tool_calls)) {
    if (typeof body.parallel_tool_calls!=="boolean"||!body.tools.length) return false;
    f.parallelTools=true;
  }
  if (present(body.tool_choice)) {
    if (!body.tools.length) return false;
    const value=body.tool_choice;
    const supported=protocol==="openai-chat"
      ? ["auto","none","required"].includes(value)||(only(value,["type","function"])&&value.type==="function"&&only(value.function,["name"])&&name(value.function.name))
      : protocol==="openai-responses"
        ? ["auto","none","required"].includes(value)||(only(value,["type","name"])&&value.type==="function"&&name(value.name))
        : only(value,["type","name","disable_parallel_tool_use"])&&["auto","any","tool","none"].includes(value.type)&&(value.type==="tool"?name(value.name):!present(value.name))&&(!present(value.disable_parallel_tool_use)||typeof value.disable_parallel_tool_use==="boolean");
    if (!supported) return false;
    const target=object(value)?(protocol==="openai-chat"?value.function?.name:value.name):undefined;
    if(present(target)&&!names.includes(target))return false;
    f.toolChoice=true;
    if (object(value)&&present(value.disable_parallel_tool_use)) f.parallelTools=true;
  }
  if (present(body.toolConfig)) {
    const config=body.toolConfig;
    if (!body.tools.length||!only(config,["functionCallingConfig"])||!only(config.functionCallingConfig,["mode","allowedFunctionNames"])||
        !["AUTO","ANY","NONE"].includes(config.functionCallingConfig.mode)|| (present(config.functionCallingConfig.allowedFunctionNames)&&(config.functionCallingConfig.mode!=="ANY"||!list(config.functionCallingConfig.allowedFunctionNames,n=>name(n)&&names.includes(n))))) return false;
    f.toolChoice=true;
  }
  return true;
}
function explicitOutput(body,protocol) {
  if (protocol==="openai-chat") {
    if (present(body.max_tokens)&&present(body.max_completion_tokens)) return undefined;
    return body.max_completion_tokens??body.max_tokens;
  }
  if (protocol==="openai-responses") return body.max_output_tokens;
  if (protocol==="anthropic-messages") return body.max_tokens;
  return body.generationConfig?.maxOutputTokens;
}
function inspectReasoning(body,protocol,f) {
  const canonical=body.reasoning_effort;
  let native;
  if (protocol==="openai-responses"&&present(body.reasoning)) {
    if (!only(body.reasoning,["effort"])||!string(body.reasoning.effort)) return false;
    native={kind:"native-effort",value:body.reasoning.effort};
  }
  if (protocol==="anthropic-messages"&&present(body.thinking)) {
    if (!only(body.thinking,["type","budget_tokens"])||body.thinking.type!=="enabled"||!positive(body.thinking.budget_tokens)) return false;
    native={kind:"native-budget",value:body.thinking.budget_tokens};
  }
  if (protocol==="gemini-generate"&&present(body.generationConfig?.thinkingConfig)) {
    const thinking=body.generationConfig.thinkingConfig;
    if (!only(thinking,["thinkingLevel"])||!string(thinking.thinkingLevel)) return false;
    native={kind:"native-level",value:thinking.thinkingLevel};
  }
  if (present(canonical)) {
    if (!string(canonical)||native) return false;
    f.reasoning={kind:"canonical",value:canonical};
  } else f.reasoning=native??null;
  return true;
}
function validSampling(body,protocol) {
  const settings=protocol==="gemini-generate"?body.generationConfig:body;
  const finite=(x,min,max)=>typeof x==="number"&&Number.isFinite(x)&&x>=min&&x<=max;
  const topP=protocol==="gemini-generate"?settings?.topP:settings?.top_p;
  if(present(settings?.temperature)&&!finite(settings.temperature,0,protocol==="anthropic-messages"?1:2))return false;
  if(present(topP)&&!finite(topP,0,1))return false;
  if(present(settings?.topK)&&!positive(settings.topK))return false;
  const stops=protocol==="gemini-generate"?settings?.stopSequences:protocol==="anthropic-messages"?body.stop_sequences:body.stop;
  return !present(stops)||(protocol==="openai-chat"&&string(stops))||list(stops,string);
}
function nativePathCompatible(route,protocol,action) {
  try {
    const base=new URL(route.upstreamBaseURL);
    if(!["http:","https:"].includes(base.protocol)||base.username||base.password||base.search||base.hash)return false;
  } catch {return false;}
  if(!present(route.upstreamPath)) return true;
  const expected=protocol==="openai-chat"?"/chat/completions":protocol==="openai-responses"?"/responses":protocol==="anthropic-messages"?"/messages":`/models/{model}:${action}`;
  return route.upstreamPath===expected;
}
function inspectRequest({model,protocol,action,body,inputTokenUpperBound,maxOutputTokens}) {
  if (!own(ADAPTERS,protocol)||!opaque(model)||!boundedJson(body)||!only(body,TOP[protocol])||!nonnegative(inputTokenUpperBound)||!positive(maxOutputTokens)) return fail("unsupported-request-shape");
  const f=features();
  if (protocol==="gemini-generate") {
    if (!["generateContent","streamGenerateContent"].includes(action)||!geminiContents(body.contents,f)) return fail("unsupported-request-shape");
    f.stream=action==="streamGenerateContent";
    if (!only(body.generationConfig,["maxOutputTokens","temperature","topP","topK","stopSequences","thinkingConfig"])) return fail("unsupported-request-shape");
    if (present(body.systemInstruction)&&(!only(body.systemInstruction,["parts"])||!Array.isArray(body.systemInstruction.parts)||!body.systemInstruction.parts.length||!body.systemInstruction.parts.every(part=>only(part,["text"])&&text(part.text)))) return fail("unsupported-request-shape");
  } else {
    if (present(action)||body.model!==model||(present(body.stream)&&typeof body.stream!=="boolean")) return fail("unsupported-request-shape");
    f.stream=body.stream===true;
    if (protocol==="openai-chat"&&!chatMessages(body.messages,f)) return fail("unsupported-request-shape");
    if (protocol==="openai-responses"&&(!responseInput(body.input,f)||(present(body.instructions)&&!text(body.instructions)))) return fail("unsupported-request-shape");
    if (protocol==="anthropic-messages") {
      if (!Array.isArray(body.messages)||!body.messages.length||!body.messages.every(m=>only(m,["role","content"])&&role(m.role,["user","assistant"])&&anthropicContent(m.content,f,m.role==="user"?["text","image","tool_result"]:["text","tool_use"])) ||
        (present(body.system)&&!anthropicContent(body.system,f,["text"]))) return fail("unsupported-request-shape");
    }
  }
  if (present(body.stream_options)&&(!f.stream||!only(body.stream_options,["include_usage"])||typeof body.stream_options.include_usage!=="boolean")) return fail("unsupported-request-shape");
  if (present(body.prompt_cache_key)) {
    if (!opaque(body.prompt_cache_key)) return fail("unsupported-request-shape");
    cache(f,"openai-prompt-key");
  }
  if (present(body.prompt_cache_retention)) {
    if (!["in_memory","24h"].includes(body.prompt_cache_retention)) return fail("unsupported-request-shape");
    cache(f,"openai-retention-"+body.prompt_cache_retention);
  }
  if (!validSampling(body,protocol)||!inspectTools(body,protocol,f)||!inspectReasoning(body,protocol,f)) return fail("unsupported-request-shape");
  const output=explicitOutput(body,protocol);
  if (!positive(output)||output>maxOutputTokens||!Number.isSafeInteger(inputTokenUpperBound+output)) return fail("unbounded-context");
  return Object.freeze({ok:true, requirements:freeze({...f,cache:f.cache.sort(),inputTokenUpperBound,maxOutputTokens:output})});
}

function validCapabilities(route,protocol,req) {
  const cap=route.v2Capabilities;
  if (!Object.isFrozen(route)||!Object.isFrozen(route.cost)||!Object.isFrozen(cap)||!validateProviderCapabilityDeclaration(cap,protocol,route.context_window)||!Object.isFrozen(cap.cache)) return false;
  if (route.enabled===false||route.protocol!==protocol||!opaque(route.upstreamModel)||req.maxOutputTokens>cap.maxOutputTokens||req.inputTokenUpperBound+req.maxOutputTokens>route.context_window) return false;
  return CAP_FEATURES.every(k=>!req[k]||cap[k])&&req.cache.every(mode=>cap.cache.includes(mode));
}
function compatibleReasoning(route,protocol,req) {
  const config=route.reasoning;
  // Validate even when no reasoning was requested: the native adapter
  // validates an enrolled configuration during assembly regardless.
  if (config!==undefined) {
    if (!object(config)|| (config.supported!==false&&(!Array.isArray(config.efforts)||!config.efforts.every(e=>typeof e==="string")))) return false;
    try { if (validateReasoningConfig(config,protocol).length) return false; } catch { return false; }
  }
  if (!req.reasoning) return true;
  if (!config?.supported) return false;
  const {kind,value}=req.reasoning, mapping=config.mapping;
  if (kind==="canonical") return config.efforts.includes(value)&&
    (protocol!=="anthropic-messages"||mapping.budgets[value]<req.maxOutputTokens);
  if (kind==="native-effort") return mapping.type==="openai_responses_effort"&&config.efforts.some(e=>(mapping.values?.[e]??e)===value);
  if (kind==="native-budget") return mapping.type==="anthropic_budget"&&value<req.maxOutputTokens&&config.efforts.some(e=>mapping.budgets[e]===value);
  if (kind==="native-level") return mapping.type==="gemini_level"&&config.efforts.some(e=>(mapping.levels?.[e]??e.toUpperCase())===value);
  return false;
}
function tariffFor(registry,route,atMs) {
  if (!object(route.cost)||!["input","output","cache_read","cache_write"].every(k=>rate(route.cost[k]))) return null;
  for(const [key,value] of Object.entries(route.cost)) {
    if (RATE_KEYS.includes(key)) {if (!rate(value)) return null;}
    else if (/^context_over_\d+k$/i.test(key)) {if (!object(value)||!Object.keys(value).length||!Object.entries(value).every(([k,v])=>RATE_KEYS.includes(k)&&rate(v))) return null;}
    else if (key!=="pricing_schedule") return null;
  }
  if (present(route.pricing_schedule)&&present(route.cost.pricing_schedule)) return null;
  const schedule=scheduleOfRoute(route);
  if (schedule!==null&&validatePricingSchedule(schedule,"fixture tariff").length) return null;
  const multiplier=route.billingMultiplier??1;
  if(!rate(multiplier))return null;
  const effective=applyTimeTier(route.cost,schedule,atMs);
  const evidence=routeEvidenceForTariff(registry.evidence.get(route),effective.cost,multiplier);
  if (!evidence) return null;
  return freeze({effectiveCost:structuredClone(effective.cost),billingMultiplier:multiplier,tierName:effective.tierName??null,atMs,evidence});
}

const BINDINGS=new WeakMap();
/** Registry and token bounds are trusted server inputs, not a decoded client
 * request. Only same-protocol, explicitly enrolled native adapter candidates
 * are returned. Candidate list remains registry priority ordered. */
export function selectCompatibleProviderRoutes({registry,model,protocol,action,body,inputTokenUpperBound,maxOutputTokens,atMs}) {
  if (!registry||typeof registry.select!=="function"||typeof registry.evidence?.get!=="function"||!nonnegative(atMs)||atMs>8.64e15) return fail("invalid-admission-input");
  const inspected=inspectRequest({model,protocol,action,body,inputTokenUpperBound,maxOutputTokens});
  if(!inspected.ok)return inspected;
  let snapshot;
  try {snapshot=JSON.stringify(body);}catch{return fail("unsupported-request-shape");}
  const candidates=[];
  for(const route of registry.select(model,protocol)) {
    if(!validCapabilities(route,protocol,inspected.requirements)||!compatibleReasoning(route,protocol,inspected.requirements)||!nativePathCompatible(route,protocol,action))continue;
    if(present(route.maxBodyBytes)&&(!positive(route.maxBodyBytes)||byteLength(snapshot)>route.maxBodyBytes))continue;
    const tariff=tariffFor(registry,route,atMs);
    if(!tariff)continue;
    const candidate=Object.freeze({route,adapterId:ADAPTERS[protocol],upstreamModel:route.upstreamModel,tariff,requirements:inspected.requirements,publicModel:model});
    BINDINGS.set(candidate,{snapshot,action,protocol});
    candidates.push(candidate);
  }
  return candidates.length ? Object.freeze({ok:true,publicModel:model,requirements:inspected.requirements,candidates:Object.freeze(candidates)}) : fail("no-compatible-provider");
}

/** Native assembly only. A candidate cannot be manufactured or reused with
 * another request. The output is for an internal transport, not a public API
 * response. No cross-wire request/response conversion is implemented. */
export function prepareCapabilityBoundRequest(candidate,body) {
  const binding=BINDINGS.get(candidate);
  if(!binding)return fail("unbound-provider-candidate");
  let serialized;
  try{serialized=JSON.stringify(body);}catch{return fail("request-binding-mismatch");}
  if(serialized!==binding.snapshot)return fail("request-binding-mismatch");
  const {route,publicModel,upstreamModel}=candidate, {protocol,action}=binding;
  const outgoing=prepareNativeRequest({route,protocol,model:publicModel,body:JSON.parse(serialized)},{
    applyReasoningConfig,
    // No provider-specific normalization or session-affinity derivation is
    // enrolled by this stateless contract. Explicit native cache fields
    // are retained; provider-specific transforms are a separate proof.
    normalizeMistralCacheRequest:value=>value,
    needsSessionAffinity:()=>false,
    derivePromptCacheKey:()=>undefined,
  });
  if(protocol!=="gemini-generate"&&outgoing.model!==upstreamModel)return fail("adapter-shape-mismatch");
  if(present(route.maxBodyBytes)&&byteLength(JSON.stringify(outgoing))>route.maxBodyBytes)return fail("adapter-body-limit");
  return freeze({ok:true,adapterId:candidate.adapterId,publicModel,protocol,upstreamModel,action,body:outgoing,url:nativeRequestURL(route,protocol,publicModel,action),tariff:candidate.tariff});
}
