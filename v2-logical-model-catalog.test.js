import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLogicalModelCatalog, catalogFromLegacyRoutes } from "./v2/logical-model-catalog.js";
import { createRouteRegistry } from "./v2/route-registry.js";

const uuid = n => `12345678-1234-1234-1234-${n.toString(16).padStart(12,"0")}`;
const cost = { input: 1, output: 2, cache_read: 0.1, cache_write: 1 };
const cap = (overrides = {}) => ({version:1,adapterId:"native-openai-chat-v1",maxOutputTokens:80,stream:true,tools:true,toolChoice:true,parallelTools:true,imageInput:false,cache:["openai-prompt-key"],...overrides});
const base = (n, overrides = {}) => ({
  routeId: uuid(n), revision: 1, provider: `provider-${n}`, protocol:"openai-chat",
  upstreamBaseURL:`https://provider-${n}.example.invalid/v1`, upstreamModel:`native/model-${n}`,
  upstreamApiKeyEnv:`FIXTURE_KEY_${n}`, cost:{...cost}, ...overrides,
});
const model = (id, aliases, routes) => ({id, aliases, routes});
const config = (...models) => ({version:1, models});
const one = route => config(model("logical-model",["public-alias"],[route]));

test("exact route identities with multiple providers, protocol scoped aliases, defaults and immutable metadata", () => {
  const raw = config(model("logical-model",["public-alias"],[
    base(1,{priority:10,weight:2,health:{circuitScope:"provider-a",maxFailureCount:3,cooldownMs:100},budget:{scope:"account-a",maxAttemptCostNanoUsd:"50000",maxConcurrent:2},context_window:200,v2Capabilities:cap({tools:false,toolChoice:false,parallelTools:false})}),
    base(2,{priority:1}),base(3,{priority:0,enabled:false}),base(4,{protocol:"anthropic-messages"}),
  ]),model("different-model",["public-alias"],[base(5,{protocol:"gemini-generate"})]));
  const catalog = parseLogicalModelCatalog(raw);
  assert.deepEqual(catalog.select("public-alias","openai-chat").map(r=>r.upstreamModel),["native/model-2","native/model-1"]);
  assert.deepEqual(catalog.select("logical-model","anthropic-messages").map(r=>r.upstreamModel),["native/model-4"]);
  assert.deepEqual(catalog.select("public-alias","gemini-generate").map(r=>r.upstreamModel),["native/model-5"]);
  assert.equal(catalog.select("native/model-1","openai-chat").length,0);
  assert.equal(catalog.select(uuid(1),"openai-chat").length,0);
  const first = catalog.getExactRoute(uuid(1));
  assert.equal(catalog.getExactRoute(uuid(3)).enabled,false);
  assert.ok(catalog.evidence.get(first));
  assert.equal(catalog.getMetadata(first).weight,2);
  assert.equal(first.v2Capabilities.tools,false);
  assert.equal(first.v2Capabilities.imageInput,false);
  assert.ok(Object.isFrozen(first.v2Capabilities) && Object.isFrozen(first.v2Capabilities.cache));
  assert.equal(catalog.getExactRoute(uuid(2)).v2Capabilities,undefined);
  assert.equal(catalog.getMetadata(catalog.getExactRoute(uuid(2))).health,null);
  assert.equal(catalog.getMetadata({...first}),undefined);
  assert.throws(()=>{catalog.getMetadata(first).health.maxFailureCount=0},TypeError);
  assert.throws(()=>{first.cost.input=0},TypeError);
  raw.models[0].routes[0].cost.input=99;
  assert.equal(first.cost.input,1);
  const newer = parseLogicalModelCatalog(raw);
  assert.notEqual(newer.getExactRoute(uuid(1)),first);
  assert.equal(newer.getMetadata(first),undefined);
});

test("explicit free requests cannot select a paid, disabled or unverified fallback", () => {
  const zero={input:0,output:0,cache_read:0,cache_write:0};
  const catalog=parseLogicalModelCatalog(config(model("logical-model",["public-alias"],[
    base(1,{priority:0,upstreamModel:"paid"}),base(2,{priority:1,upstreamModel:"free:free",cost:zero}),
    base(3,{priority:2,upstreamModel:"paid-cache:free",cost:{...zero,cache_write:1}}),
    base(4,{priority:3,upstreamModel:"disabled:free",cost:zero,enabled:false}),
    base(5,{priority:4,upstreamModel:"free-looking",cost:zero}),
  ])));
  assert.deepEqual(catalog.select("public-alias:free","openai-chat").map(r=>r.upstreamModel),["free:free"]);
  assert.deepEqual(catalog.select("logical-model","openai-chat").map(r=>r.upstreamModel),["paid","free:free","paid-cache:free","free-looking"]);
});

test("malformed, ambiguous or duplicate configurations refuse atomically without echoing raw values", () => {
  const cases = [null,[],{}, {version:"1",models:[]}, {version:1,models:null}, {version:1,models:[],secret:"VALUE_MUST_NOT_ECHO"},
    config(model("m:free",[],[base(1)])),config(model("m\n",[],[base(1)])),config(model("m",null,[base(1)])),config(model("m",["m"],[base(1)])),config(model("m",["a","a"],[base(1)])),config(model("m",["a:free"],[base(1)])),
    config(model("m",[],[])),config(model("m",[],[base(1)]),model("m",[],[base(2)])),
    config(model("m",["alias"],[base(1)]),model("n",["alias"],[base(2)])),config(model("m",["n"],[base(1)]),model("n",[],[base(2)])),
    config(model("m",[],[base(1),base(2,{routeId:uuid(1),enabled:false})])),
    config(model("m",[],[base(1),base(1,{routeId:uuid(2),upstreamBaseURL:"https://PROVIDER-1.example.invalid/v1/",enabled:false})])),
    config(model("m",[],[base(1)]),model("n",[],[base(1,{routeId:uuid(2),upstreamPath:"/chat/completions"})])),
    ...[
      {routeId:"bad"},{revision:0},{revision:1.5},{provider:"a\n"},{protocol:"unknown"},{upstreamModel:""},
      {upstreamBaseURL:"https://VALUE_MUST_NOT_ECHO@x.invalid/v1"},{upstreamBaseURL:"https://x.invalid/v1?key=VALUE_MUST_NOT_ECHO"},
      {upstreamBaseURL:"http://x.invalid"},{upstreamBaseURL:"https://x.invalid/v1#fragment"},{upstreamBaseURL:"https://x.invalid\\v1"},
      {upstreamApiKeyEnv:"VALUE_MUST_NOT_ECHO secret"},{upstreamPath:"//other.invalid"},{unknown:"VALUE_MUST_NOT_ECHO"},
      {priority:"1"},{priority:-1},{priority:null},{weight:0},{weight:null},{weight:Infinity},{enabled:"false"},
      {health:null},{health:{circuitScope:"x",cooldownMs:0}},{health:{circuitScope:"x\n"}},{health:{circuitScope:"x",unknown:true}},
      {budget:{scope:"x",maxAttemptCostNanoUsd:"-1"}},{budget:{scope:"x",maxAttemptCostNanoUsd:50}},{budget:{scope:"x",maxAttemptCostNanoUsd:"9223372036854775808"}},{budget:{scope:"x",maxAttemptCostNanoUsd:"01"}},{budget:{scope:"x",maxConcurrent:0}},{budget:{scope:"x",maxConcurrent:0.5}},
      {compatibility:{streaming:true}},{v2Capabilities:null},{context_window:200,v2Capabilities:cap({adapterId:"native-gemini-generate-v1"})},{context_window:200,v2Capabilities:cap({cache:["anthropic-ephemeral-5m"]})},{context_window:200,v2Capabilities:cap({tools:false})},{context_window:50,v2Capabilities:cap()},{context_window:200,v2Capabilities:cap({unknown:true})},{timeoutMs:0},{context_window:1.5},
      {cost:{input:1}},{cost:{input:-1,output:0}},{cost:{input:0,output:0,cache_read:-1}},{cost:{input:0,output:0,context_over_1k:{input:1},context_over_01k:{input:2}}},
      {pricing_schedule:{tiers:[]}},{reasoning:{supported:true,efforts:7,mapping:{type:"anthropic_budget"}}},{upstreamModel:"subq-snap" ,upstreamPath:"/systemone"},
    ].map(overrides=>one(base(1,overrides))) ];
  for (const value of cases) {
    assert.throws(()=>parseLogicalModelCatalog(value),e=>e instanceof TypeError && e.message.startsWith("logical model catalog") && !e.message.includes("VALUE_MUST_NOT_ECHO"));
  }
});

test("private UUID-shaped public names and unsafe composed tariff components refuse; boundary rates remain valid", () => {
  const schedule = tier => ({tiers:[{windows:[{start:"00:00",end:"12:00"}],...tier}]});
  for(const name of [uuid(1),uuid(1).toUpperCase(),"ffffffff-ffff-ffff-ffff-ffffffffffff"]){
    assert.throws(()=>parseLogicalModelCatalog(config(model(name,[],[base(1)]))),/logical model catalog/);
    assert.throws(()=>parseLogicalModelCatalog(config(model("m",[name],[base(1)]))),/logical model catalog/);
  }
  for(const amount of [Number.MAX_VALUE, 1_000_000.01, Number.MIN_VALUE, 1e-10, NaN, Infinity]){
    for(const route of [base(1,{cost:{...cost,input:amount}}),base(1,{cost:{...cost,context_over_10k:{output:amount}}}),base(1,{pricing_schedule:schedule({rates:{input:amount}})}),base(1,{cost:{...cost,pricing_schedule:schedule({rates:{output:amount}})}})])
      assert.throws(()=>parseLogicalModelCatalog(one(route)),/logical model catalog/);
  }
  for(const multiplier of [Number.MAX_VALUE,1000.01,Number.MIN_VALUE,1e-7,NaN,Infinity]){
    for(const route of [base(1,{billingMultiplier:multiplier}),base(1,{pricing_schedule:schedule({multiplier})}),base(1,{cost:{...cost,pricing_schedule:schedule({multiplier})}})])
      assert.throws(()=>parseLogicalModelCatalog(one(route)),/logical model catalog/);
  }
  const accepted = parseLogicalModelCatalog(one(base(1,{cost:{input:1_000_000,output:1e-9,cache_read:0,context_over_10k:{output:1_000_000}},billingMultiplier:1000,pricing_schedule:schedule({multiplier:1000})})));
  assert.equal(accepted.routes[0].cost.input*accepted.routes[0].billingMultiplier*accepted.routes[0].pricing_schedule.tiers[0].multiplier,1e12);
  assert.ok(accepted.routes[0].cost.output*1e-6*1e-6>0);
  assert.equal(parseLogicalModelCatalog(one(base(1,{billingMultiplier:0}))).routes[0].billingMultiplier,0);
});

test("1000 multi-provider catalog scenarios retain exact identity, order and policy metadata across refresh", () => {
  for(let seed=1;seed<=1000;seed++){
    const providers=Array.from({length:5},(_,k)=>base(k+1,{priority:(seed+k*17)%23,weight:(seed+k)%11+1,enabled:(seed+k)%5!==0,health:{circuitScope:`circuit-${k+1}`},budget:{scope:`account-${k+1}`,maxAttemptCostNanoUsd:String(seed+k)},context_window:200,v2Capabilities:cap({tools:k%2===0,toolChoice:k%2===0,parallelTools:k%2===0})}));
    const catalog=parseLogicalModelCatalog(config(model("logical",["alias"],providers)));
    const expected=providers.filter(r=>r.enabled).sort((a,b)=>a.priority-b.priority);
    assert.deepEqual(catalog.select("alias","openai-chat").map(r=>r.evidenceRouteId),expected.map(r=>r.routeId));
    for(const provider of providers){const route=catalog.getExactRoute(provider.routeId);assert.equal(route.upstreamModel,provider.upstreamModel);assert.equal(catalog.getMetadata(route).weight,provider.weight);assert.equal(catalog.getMetadata(route).budget.maxAttemptCostNanoUsd,provider.budget.maxAttemptCostNanoUsd);assert.equal(!!catalog.evidence.get(route),provider.enabled);assert.deepEqual(route.v2Capabilities,provider.v2Capabilities)}
    const changed=parseLogicalModelCatalog(config(model("logical",["alias"],providers.map(r=>({...r,revision:2})))));
    assert.equal(changed.getMetadata(catalog.getExactRoute(providers[0].routeId)),undefined);
  }
});

test("existing checked-in legacy provider catalogs and legacy aliases preserve old registry behavior", () => {
  const legacy=[...JSON.parse(readFileSync(new URL("./providers/marin-deepseek.json",import.meta.url))),...JSON.parse(readFileSync(new URL("./providers/fireworks-nexus.json",import.meta.url))),
    {id:"old:free",aliases:{"old-alias":true},upstreamBaseURL:"https://example.invalid/v1",upstreamApiKeyEnv:"FIXTURE",cost:{input:0,output:0}},
  ];
  const old=createRouteRegistry(legacy.map(r=>({protocol:"openai-chat",priority:100,enabled:true,...r})));
  const next=catalogFromLegacyRoutes(legacy);
  assert.deepEqual(next.routes,old.routes);
  for(const name of ["deepseek-v4.1-flash-1214","auto","old-alias","old-alias:free","missing"]){assert.deepEqual(next.select(name,"openai-chat"),old.select(name,"openai-chat"))}
  assert.equal(next.getMetadata(next.routes[0]),undefined);
  assert.equal(next.getExactRoute(uuid(1)),undefined);
  assert.throws(()=>catalogFromLegacyRoutes({}),/expected route arrays/);
});
