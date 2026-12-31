import {test} from "node:test";
import assert from "node:assert/strict";
import {createRouteRegistry} from "./v2/route-registry.js";
import {selectCompatibleProviderRoutes,prepareCapabilityBoundRequest} from "./v2/provider-capability-contract.js";

const rates={input:1,output:2,cache_read:0.1,cache_write:1};
const adapter={
 "openai-chat":"native-openai-chat-v1",
 "openai-responses":"native-openai-responses-v1",
 "anthropic-messages":"native-anthropic-messages-v1",
 "gemini-generate":"native-gemini-generate-v1"
};
const reasoning=protocol=>({supported:true,efforts:["low","high"],mapping:protocol==="openai-chat"?{type:"openai_effort",values:{high:"very_high"}}:protocol==="openai-responses"?{type:"openai_responses_effort",values:{high:"xhigh"}}:protocol==="anthropic-messages"?{type:"anthropic_budget",budgets:{low:10,high:40}}:{type:"gemini_level",levels:{low:"LOW",high:"HIGH"}}});
const route=(protocol,id,overrides={})=>({
 id:"logical",aliases:["alias"],provider:`provider-${id}`,protocol,
 upstreamBaseURL:"https://fixture.invalid/v1",upstreamModel:`upstream-${id}`,upstreamApiKeyEnv:"FIXTURE",
 cost:{...rates},context_window:200,priority:100,
 evidenceRouteId:`12345678-1234-1234-1234-${String(id).padStart(12,"0")}`,evidenceRevision:1,
 reasoning:reasoning(protocol),
 v2Capabilities:{version:1,adapterId:adapter[protocol],maxOutputTokens:80,stream:true,tools:true,toolChoice:true,parallelTools:true,imageInput:true,
 cache:protocol==="anthropic-messages"?["anthropic-ephemeral-5m","anthropic-ephemeral-1h"]:protocol==="gemini-generate"?[]:["openai-prompt-key","openai-retention-24h","openai-retention-in_memory"]},
 ...overrides,
});
const atMs=Date.UTC(2026,11,31,12);
const init=(registry,protocol,body,extra={})=>({registry,model:"alias",protocol,action:protocol==="gemini-generate"?"streamGenerateContent":undefined,body,inputTokenUpperBound:100,maxOutputTokens:60,atMs,...extra});
const functionTool={name:"inspect",description:"fixture",parameters:{type:"object"}};
const sample={
 "openai-chat":{model:"alias",stream:true,max_tokens:50,messages:[{role:"user",content:[{type:"text",text:"fixture"},{type:"image_url",image_url:{url:"data:image/png;base64,AA=="}}]}],tools:[{type:"function",function:functionTool}],tool_choice:"auto",reasoning_effort:"high",prompt_cache_key:"fixture"},
 "openai-responses":{model:"alias",stream:true,max_output_tokens:50,input:[{role:"user",content:[{type:"input_text",text:"fixture"},{type:"input_image",image_url:"https://fixture.invalid/img"}]}],tools:[{type:"function",...functionTool}],tool_choice:"required",reasoning_effort:"high",prompt_cache_retention:"24h"},
 "anthropic-messages":{model:"alias",stream:true,max_tokens:50,messages:[{role:"user",content:[{type:"text",text:"fixture",cache_control:{type:"ephemeral",ttl:"1h"}},{type:"image",source:{type:"base64",media_type:"image/png",data:"AA=="}}]}],tools:[{name:"inspect",input_schema:{type:"object"}}],tool_choice:{type:"auto"},reasoning_effort:"high"},
 "gemini-generate":{contents:[{role:"user",parts:[{text:"fixture"},{inlineData:{mimeType:"image/png",data:"AA=="}}]}],tools:[{functionDeclarations:[functionTool]}],toolConfig:{functionCallingConfig:{mode:"AUTO"}},generationConfig:{maxOutputTokens:50},reasoning_effort:"high"}
};
for(const [i,protocol] of Object.keys(sample).entries()){
 test(`${protocol}: same model chooses compatible upstream by priority, not provider alias, and binds exact native wire`,()=>{
   const full=route(protocol,i*10+1,{priority:3,cost:{...rates,input:3}});
   const unsupported=route(protocol,i*10+2,{priority:1,v2Capabilities:{...full.v2Capabilities,imageInput:false}});
   const fallback=route(protocol,i*10+3,{priority:5,cost:{...rates,input:5}});
   const other=route(Object.keys(sample)[(i+1)%4],i*10+4,{priority:0});
   const registry=createRouteRegistry([unsupported,fallback,other,full]);
   const body=structuredClone(sample[protocol]);
   const selected=selectCompatibleProviderRoutes(init(registry,protocol,body));
   assert.equal(selected.ok,true,JSON.stringify(selected));
   assert.deepEqual(selected.candidates.map(c=>c.upstreamModel),[full.upstreamModel,fallback.upstreamModel]);
   assert.equal(selected.publicModel,"alias");
   assert.equal(selected.requirements.stream,true);
   assert.equal(selected.requirements.tools,true);
   assert.equal(selected.requirements.imageInput,true);
   assert.equal(selected.requirements.reasoning.value,"high");
   assert.deepEqual(selected.candidates.map(c=>c.tariff.effectiveCost.input),[3,5]);
   assert.notEqual(selected.candidates[0].tariff.evidence.tariff_identity,selected.candidates[1].tariff.evidence.tariff_identity);
   const prepared=prepareCapabilityBoundRequest(selected.candidates[0],body);
   assert.equal(prepared.ok,true);
   assert.equal(prepared.publicModel,"alias");
   assert.equal(prepared.upstreamModel,full.upstreamModel);
   if(protocol==="gemini-generate") {assert.equal(prepared.body.model,undefined);assert.match(prepared.url,new RegExp(`/models/${full.upstreamModel}:streamGenerateContent\\?alt=sse$`));assert.equal(prepared.body.generationConfig.thinkingConfig.thinkingLevel,"HIGH");}
   else {assert.equal(prepared.body.model,full.upstreamModel);if(protocol==="openai-chat") assert.equal(prepared.body.reasoning_effort,"very_high"); if(protocol==="openai-responses")assert.equal(prepared.body.reasoning.effort,"xhigh");if(protocol==="anthropic-messages")assert.equal(prepared.body.thinking.budget_tokens,40);}
   assert.deepEqual(body,sample[protocol]);
   assert.equal(prepareCapabilityBoundRequest({...selected.candidates[0]},body).code,"unbound-provider-candidate");
   assert.equal(prepareCapabilityBoundRequest(selected.candidates[0],{...body,reasoning_effort:"low"}).code,"request-binding-mismatch");
 });
}

test("unknown routes, missing enrollment, incompatible context, tariff and adapter never dispatch",()=>{
 const protocol="openai-chat",body=sample[protocol],base=route(protocol,1);
 const bad=[
   {...base,v2Capabilities:undefined}, {...base,upstreamModel:undefined},
   {...base,v2Capabilities:{...base.v2Capabilities,adapterId:"native-gemini-generate-v1"}},
   {...base,context_window:149}, {...base,v2Capabilities:{...base.v2Capabilities,maxOutputTokens:49}},
   {...base,v2Capabilities:{...base.v2Capabilities,stream:false}}, {...base,v2Capabilities:{...base.v2Capabilities,tools:false}},
   {...base,v2Capabilities:{...base.v2Capabilities,toolChoice:false}}, {...base,v2Capabilities:{...base.v2Capabilities,cache:[]}},
   {...base,reasoning:{supported:false}}, {...base,cost:{input:1,output:2}}, {...base,cost:{...rates,cache_write:-1}},
   {...base,evidenceRevision:undefined}, {...base,upstreamPath:"/unexpected"},
 ];
 let dispatches=0;
 for(const value of bad){
   const result=selectCompatibleProviderRoutes(init(createRouteRegistry([value]),protocol,body));
   if(result.ok)dispatches++;
   assert.deepEqual(result,{ok:false,code:"no-compatible-provider"});
 }
 assert.equal(dispatches,0);
});

test("unsupported stateful native handles, image synthesis, malformed tools, and conflicting output limits fail closed",()=>{
 const reject=(protocol,body,extras={})=>assert.equal(selectCompatibleProviderRoutes(init(createRouteRegistry([route(protocol,1)]),protocol,body,extras)).ok,false);
 reject("openai-responses",{...sample["openai-responses"],previous_response_id:"response-prior-provider"});
 reject("gemini-generate",{...sample["gemini-generate"],cachedContent:"cachedContents/provider-resource"});
 reject("gemini-generate",{...sample["gemini-generate"],contents:[{parts:[{fileData:{mimeType:"image/png",fileUri:"fixture"}}]}]});
 reject("openai-responses",{...sample["openai-responses"],tools:[{type:"image_generation"}]});
 reject("openai-chat",{...sample["openai-chat"],max_completion_tokens:10});
 reject("openai-chat",{...sample["openai-chat"],tool_choice:{type:"function",function:{name:"invalid name"}}});
 reject("openai-chat",{...sample["openai-chat"],stream:"true"});
 reject("openai-chat",{...sample["openai-chat"],max_tokens:61});
 reject("openai-chat",{...sample["openai-chat"],model:"different"});
 reject("openai-chat",sample["openai-chat"],{inputTokenUpperBound:"100"});
 reject("anthropic-messages",{...sample["anthropic-messages"],thinking:{type:"enabled",budget_tokens:10}});
 reject("anthropic-messages",{...sample["anthropic-messages"],max_tokens:40});
 reject("gemini-generate",sample["gemini-generate"],{action:"delete"});
});

test("explicit free selector never falls back to paid compatible route; time tariff bound remains immutable",()=>{
 const protocol="openai-chat";
 const free=route(protocol,1,{id:"logical:free",upstreamModel:"free-native:free",cost:{input:0,output:0,cache_read:0,cache_write:0}});
 const paid=route(protocol,2,{priority:1});
 const registry=createRouteRegistry([free,paid]);
 const body={...sample[protocol],model:"alias:free"};
 const result=selectCompatibleProviderRoutes(init(registry,protocol,body,{model:"alias:free"}));
 assert.equal(result.ok,true);
 assert.deepEqual(result.candidates.map(c=>c.upstreamModel),["free-native:free"]);
 assert.equal(result.candidates[0].tariff.effectiveCost.input,0);
 assert.throws(()=>{result.candidates[0].tariff.effectiveCost.input=8},TypeError);
 assert.equal(prepareCapabilityBoundRequest(result.candidates[0],body).body.model,"free-native:free");
});

test("1,000 deterministic capability scenarios never dispatch an incompatible candidate or change public model",()=>{
 const protocols=Object.keys(sample);
 let admitted=0,rejected=0,dispatches=0;
 for(let i=0;i<1000;i++){
   const protocol=protocols[i%4],body=structuredClone(sample[protocol]);
   const capable=route(protocol,i*3+1,{priority:20,context_window:150});
   const missing=route(protocol,i*3+2,{priority:1,v2Capabilities:{...capable.v2Capabilities,imageInput:false}});
   const paidOther=route(protocols[(i+1)%4],i*3+3,{priority:0});
   const registry=createRouteRegistry([missing,paidOther,capable]);
   const input=init(registry,protocol,body,{inputTokenUpperBound:i%5===0?101:100});
   const selected=selectCompatibleProviderRoutes(input);
   if(i%5===0){assert.equal(selected.ok,false);rejected++;continue;}
   assert.equal(selected.ok,true);
   assert.equal(selected.candidates.length,1);
   const prepared=prepareCapabilityBoundRequest(selected.candidates[0],body);
   assert.equal(prepared.ok,true);
   assert.equal(prepared.publicModel,"alias");
   assert.equal(prepared.upstreamModel,capable.upstreamModel);
   assert.equal(prepared.protocol,protocol);
   // This is a synthetic dispatcher boundary, not a network request.
   dispatches++;admitted++;
 }
 assert.deepEqual({admitted,rejected,dispatches},{admitted:800,rejected:200,dispatches:800});
});

test("selected route binds effective tariff at trusted time, never a model-level price or future refresh",()=>{
 const protocol="openai-chat";
 const timed=route(protocol,1,{pricing_schedule:{timezone:"UTC",tiers:[{name:"fixture-off-peak",windows:[{start:"10:00",end:"14:00"}],multiplier:0.5}]}});
 const registry=createRouteRegistry([timed]);
 const body=sample[protocol];
 const first=selectCompatibleProviderRoutes(init(registry,protocol,body));
 const later=selectCompatibleProviderRoutes(init(registry,protocol,body,{atMs:Date.UTC(2026,11,31,16)}));
 assert.equal(first.ok,true);assert.equal(later.ok,true);
 assert.equal(first.candidates[0].tariff.effectiveCost.input,0.5);
 assert.equal(later.candidates[0].tariff.effectiveCost.input,1);
 assert.notEqual(first.candidates[0].tariff.evidence.tariff_identity,later.candidates[0].tariff.evidence.tariff_identity);
 assert.equal(prepareCapabilityBoundRequest(first.candidates[0],body).tariff.effectiveCost.input,0.5);
 const bad=route(protocol,2,{pricing_schedule:{timezone:"Not/AZone",tiers:[]}});
 assert.equal(selectCompatibleProviderRoutes(init(createRouteRegistry([bad]),protocol,body)).ok,false);
});

test("native controls and required context are exact; unsupported shapes do not reach a provider",()=>{
 const protocol="openai-chat",body=sample[protocol];
 const registry=createRouteRegistry([route(protocol,1)]);
 const reject=mutated=>assert.equal(selectCompatibleProviderRoutes(init(registry,protocol,mutated)).ok,false);
 reject({...body,temperature:"hot"});
 reject({...body,tool_choice:{type:"function",function:{name:"unknown_tool"}}});
 reject({...body,tools:[body.tools[0],structuredClone(body.tools[0])]});
 reject({...body,tools:[{type:"function",function:{...functionTool,strict:true}}]});
 reject({...body,parallel_tool_calls:"false"});
 reject({...body,stream_options:{include_usage:"true"}});
 reject({...body,reasoning_effort:"ultra"});
 const schema={type:"object"};let nested=schema;
 for(let i=0;i<100;i++){nested.properties={p:{type:"object"}};nested=nested.properties.p;}
 reject({...body,tools:[{type:"function",function:{...functionTool,parameters:schema}}]});
 const finiteRoute=route(protocol,2,{maxBodyBytes:1});
 assert.equal(selectCompatibleProviderRoutes(init(createRouteRegistry([finiteRoute]),protocol,body)).ok,false);
 const untrustedPath=route(protocol,3,{upstreamBaseURL:"https://fixture.invalid/v1?secret=not-used"});
 assert.equal(selectCompatibleProviderRoutes(init(createRouteRegistry([untrustedPath]),protocol,body)).ok,false);
});

test("actual logical catalog and selector share exactly one private capability declaration", async()=>{
 const {parseLogicalModelCatalog}=await import("./v2/logical-model-catalog.js");
 const protocol="openai-chat",full=route(protocol,1,{priority:3}),unsupported=route(protocol,2,{priority:1,v2Capabilities:{...full.v2Capabilities,imageInput:false}}),unknown=route(protocol,3,{priority:0,v2Capabilities:undefined});
 function asConfig(value) {
   const {id,aliases,evidenceRouteId,evidenceRevision,v2Capabilities,...rest}=value;
   return {...rest,routeId:evidenceRouteId,revision:evidenceRevision,...(v2Capabilities?{v2Capabilities}:{})};
 }
 const registry=parseLogicalModelCatalog({version:1,models:[{id:"logical",aliases:["alias"],routes:[full,unsupported,unknown].map(asConfig)}]});
 assert.equal(registry.select("alias",protocol).length,3);
 const selected=selectCompatibleProviderRoutes(init(registry,protocol,sample[protocol]));
 assert.equal(selected.ok,true);
 assert.deepEqual(selected.candidates.map(c=>c.upstreamModel),[full.upstreamModel]);
 assert.equal(prepareCapabilityBoundRequest(selected.candidates[0],sample[protocol]).ok,true);
});

test("malformed Responses tools and operator reasoning reject without throwing, including no reasoning requested",()=>{
 const protocol="openai-responses";
 const basic={model:"alias",input:"fixture",max_output_tokens:10};
 for(const tool of [null,42,"function",[],{}, {type:"function",name:null}]) {
   const selected=selectCompatibleProviderRoutes(init(createRouteRegistry([]),protocol,{...basic,tools:[tool]}));
   assert.deepEqual(selected,{ok:false,code:"unsupported-request-shape"});
 }
 for(const invalid of [
   {supported:true,efforts:{},mapping:{type:"openai_responses_effort"}},
   {supported:true,efforts:[null],mapping:{type:"openai_responses_effort"}},
   {supported:true,efforts:["high"],mapping:{type:"anthropic_budget",budgets:{high:40}}},
   {supported:"yes",efforts:["high"],mapping:{type:"openai_responses_effort"}},
   null,
 ]){
   for(const body of [basic,{...basic,reasoning_effort:"high"}]) {
     const selected=selectCompatibleProviderRoutes(init(createRouteRegistry([route(protocol,1,{reasoning:invalid})]),protocol,body));
     assert.deepEqual(selected,{ok:false,code:"no-compatible-provider"});
   }
 }
});
