import test from 'node:test';
import assert from 'node:assert/strict';
import {parseOpenRouterGenerationEvidence as parse} from './openrouter-generation-evidence.js';
const expected={operationHash:'a'.repeat(64),attempt:'12345678-1234-1234-1234-123456789012',providerAccount:'b'.repeat(64),credentialGeneration:'c'.repeat(64),transportGeneration:'d'.repeat(64),generationId:'gen-fixture123',model:'fixture/text-model',provider:'Fixture Provider'};
const data={id:expected.generationId,model:expected.model,provider_name:expected.provider,is_byok:false,api_type:'completions',cancelled:false,total_cost:0.0125,native_tokens_prompt:100,native_tokens_completion:20,native_tokens_cached:70,native_tokens_reasoning:0};
const run=(body=data,context=expected,observation=expected)=>parse({expected:context,observedBinding:observation,raw:JSON.stringify({data:body})});
test('reported cost is distinct observational metadata, not settlement',()=>{
  const actual=run();assert.equal(actual.ok,true);assert.equal(actual.kind,'openrouter_generation_metadata');assert.equal(actual.reportedCostUsd,0.0125);
  assert.deepEqual(actual.meters,{input:100,output:20,cachedInput:70,reasoning:0,cacheWrite:null});
  assert.ok(Object.isFrozen(actual)&&Object.isFrozen(actual.binding)&&Object.isFrozen(actual.meters));
  for(const field of ['receiptId','state','providerNano','chargeNano','maxProviderNano','allowRetry']) assert.equal(Object.hasOwn(actual,field),false);
  assert.equal(run({...data,total_cost:0}).reportedCostUsd,0);
});
test('exact independently supplied binding and provider metadata must agree',()=>{
  for(const [field,other] of Object.entries({operationHash:'e'.repeat(64),attempt:'12345678-1234-1234-1234-123456789013',providerAccount:'e'.repeat(64),credentialGeneration:'e'.repeat(64),transportGeneration:'e'.repeat(64),generationId:'gen-other',model:'fixture/other',provider:'Other'}))assert.equal(run(data,expected,{...expected,[field]:other}).ok,false);
  for(const change of [{id:'gen-other'},{model:'fixture/other'},{provider_name:'Other'},{is_byok:true},{is_byok:null},{is_byok:undefined},{api_type:'responses'},{cancelled:true},{cancelled:undefined}]) assert.equal(run({...data,...change}).ok,false);
  let read=0;const bad={...expected};Object.defineProperty(bad,'providerAccount',{get(){read++;return expected.providerAccount;}});assert.equal(run(data,bad).ok,false);assert.equal(read,0);
});
test('absent cost, invalid cost or counters fail closed; missing and nullable meters stay unknown',()=>{
  for(const total_cost of [undefined,null,-1,1e7,'0.1',NaN,Infinity])assert.equal(run({...data,total_cost}).ok,false);
  const wire=JSON.stringify({data});
  for(const cost of ['-0','1e-324','-1e-324'])assert.equal(parse({expected,observedBinding:expected,raw:wire.replace('"total_cost":0.0125','"total_cost":'+cost)}).ok,false);
  assert.equal(parse({expected,observedBinding:expected,raw:wire.replace('"total_cost":0.0125','"total_cost":0.0')}).reportedCostUsd,0);
  for(const raw of ['{','null','{"data":[]}','{"data":{"total_cost":1e999}}',' '.repeat(262145)])assert.equal(parse({expected,observedBinding:expected,raw}).ok,false);
  for(const field of ['native_tokens_prompt','native_tokens_completion','native_tokens_cached','native_tokens_reasoning']){
    for(const value of [-1,1.5,'1',Number.MAX_SAFE_INTEGER+1])assert.equal(run({...data,[field]:value}).ok,false);
  }
  const actual=run({...data,native_tokens_prompt:null,native_tokens_completion:undefined,native_tokens_cached:null,native_tokens_reasoning:null,native_tokens_cache_write:999});
  assert.equal(actual.ok,true);assert.deepEqual(actual.meters,{input:null,output:null,cachedInput:null,reasoning:null,cacheWrite:null});
});


test('wire lexemes and duplicate decoded keys cannot be rounded or overwritten',()=>{
  const wire=JSON.stringify({data});const call=raw=>parse({expected,observedBinding:expected,raw});
  for(const [field,existing] of [['native_tokens_prompt',100],['native_tokens_completion',20],['native_tokens_cached',70],['native_tokens_reasoning',0]]){
    for(const lexeme of ['1e-324','0.99999999999999999','9007199254740991.1','0.0','-0','1e0','9007199254740992'])assert.equal(call(wire.replace('"'+field+'":'+existing,'"'+field+'":'+lexeme)).ok,false);
    assert.equal(call(wire.replace('"'+field+'":'+existing,'"'+field+'":9007199254740991')).ok,true);
  }
  for(const replacement of ['"is_byok":true,"is_byok":false','"is_by\\u006fk":true,"is_byok":false','"is_byok":false,"is_byok":true'])assert.equal(call(wire.replace('"is_byok":false',replacement)).ok,false);
  for(const replacement of ['"total_cost":5,"total_cost":0.0125','"total_c\\u006fst":5,"total_cost":0.0125'])assert.equal(call(wire.replace('"total_cost":0.0125',replacement)).ok,false);
  assert.equal(call(wire.replace('"total_cost":0.0125','"total_cost":0.0125,"optional":{"x":1,"\\u0078":2}')).ok,false);
  assert.equal(call(wire.replace('"total_cost":0.0125','"total_cost":0.0125,"optional":[true,null,false,{"nested":42}]')).ok,true);
  assert.equal(call(wire.replace('"total_cost":0.0125','"total_cost":0.0125,"optional":'+ '['.repeat(40)+'0'+']'.repeat(40))).ok,false);
  assert.equal(call(wire.replace('"total_cost":0.0125','"total_cost":0.0125,"optional":['+Array(10001).fill('0').join(',')+']')).ok,false);
});


test('reported USD cap bounds its represented Number, not exact decimal wire cost',()=>{
  const wire=JSON.stringify({data});const call=cost=>parse({expected,observedBinding:expected,raw:wire.replace('"total_cost":0.0125','"total_cost":'+cost)});
  assert.equal(call('1000000.00000000001').reportedCostUsd,1000000);
  assert.equal(call('1000000.000001').ok,false);
  assert.equal(call('1000000').reportedCostUsd,1000000);
  assert.equal(Object.hasOwn(call('1000000.00000000001'),'maxProviderNano'),false);
});
