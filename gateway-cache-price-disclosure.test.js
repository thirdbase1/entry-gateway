// Local model-catalog and pure estimate fixture; no provider or metrics DB calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
const approx = (x,y) => assert.ok(Math.abs(x-y) < 1e-12, `expected ${y}, got ${x}`);
const route = (id, protocol, upstreamModel, upstreamBaseURL, cost) => ({
  id, protocol, upstreamModel, upstreamBaseURL, provider: "test-fixture", upstreamApiKeyEnv: "FIXTURE_KEY", cost
});
const routes = [
  route("native-responses", "openai-responses", "gpt-6.2-sol", "https://api.openai.com/v1", { input: 1, output: 2 }),
  route("native-claude", "anthropic-messages", "claude-sonnet-5", "https://api.anthropic.com/v1", { input: 1, output: 2, cache_read: .1 }),
  route("gpt-6.2-sol-reseller", "openai-responses", "gpt-6.2-sol", "https://reseller.example/v1", { input: 1, output: 2 }),
  route("configured-context", "openai-responses", "gpt-6.2-sol", "https://api.openai.com/v1", { input: 1, output: 2, cache_read: .2, cache_write: .9, context_over_10k: { input: 2, cache_write_12h: 4.2 } }),
  route("native-openai-chat", "openai-chat", "gpt-6.2-sol", "https://api.openai.com/v1", { input: 1, output: 2 }),
  route("haiku-reseller", "openai-chat", "claude-haiku-5", "https://reseller.example/v1", { input: .1, output: .5, cache_read: .01, context_over_100k: { input: .5, output: 2.5, cache_read: .05 } }),
];
const usage = {input:12000, output:10, cache_read:4000, cache_write:7000, cache_write_details:{"30m":3000,"12h":4000}};
const anth = {input:1000, output:10, cache_read:4000, cache_write:7000, cache_write_details:{"5m":3000,"1h":4000}};
function catalogCost(prices, raw, additive = false) {
  const uncached = additive ? raw.input : raw.input - raw.cache_read - raw.cache_write;
  const total = uncached + raw.cache_read + raw.cache_write;
  const band = Object.keys(prices).map(key=>({key,match:/^context_over_(\d+)k$/.exec(key)})).filter(({match})=>match && total>Number(match[1])*1000).sort((a,b)=>Number(b.match[1])-Number(a.match[1]))[0];
  const effective = band ? {...prices,...prices[band.key]} : prices;
  return (uncached * effective.input + raw.cache_read * effective.cache_read + raw.output * effective.output +
    (raw.cache_write_details ? Object.entries(raw.cache_write_details).reduce((sum,[ttl,n])=>sum+n*(effective[`cache_write_${ttl}`]??effective.cache_write),0) : raw.cache_write*effective.cache_write))/1e6;
}
test("actual local /v1/models discloses precisely the effective mixed TTL prices used by gateway estimation", async t => {
  delete process.env.GATEWAY_METRICS_DATABASE_URL; delete process.env.GATEWAY_METRICS_DATABASE_URL_UNPOOLED;
  process.env.VERCEL="1"; process.env.GATEWAY_API_KEYS="pricing-fixture-gateway-key"; process.env.FIXTURE_KEY="fixture";
  process.env.MODEL_DISCOVERY_JSON="[]"; process.env.MODEL_ROUTES_JSON=JSON.stringify(routes);
  const {default:app,costOf,resolvedCostFor}=await import("./server.js?price-disclosure-fixture");
  const server=http.createServer(app);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections?.();server.close()});
  const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/models`,{headers:{Authorization:"Bearer pricing-fixture-gateway-key"}});
  assert.equal(response.status,200);
  const byId = new Map((await response.json()).data.map(model=>[model.id,model.cost]));
  for (const r of routes) {
    const prices = byId.get(r.id);
    assert.ok(prices, r.id);
    const measured = r.protocol === "anthropic-messages" ? anth : usage;
    approx(catalogCost(prices, measured, r.protocol === "anthropic-messages"), costOf(r,measured));
    assert.deepEqual(prices,resolvedCostFor(r));
  }
  assert.equal(byId.get("native-responses").cache_write_12h,2.5);
  assert.equal(byId.get("native-claude").cache_write_1h,2);
  assert.equal(byId.get("gpt-6.2-sol-reseller").cache_write,1);
  assert.equal(byId.get("gpt-6.2-sol-reseller").cache_write_12h,undefined);
  assert.equal(byId.get("native-openai-chat").cache_write_12h,undefined);
  assert.equal(byId.get("configured-context").context_over_10k.cache_read,.2);
  const haiku=routes.find(r=>r.id==="haiku-reseller");
  const haikuPrices=byId.get("haiku-reseller");
  assert.equal(haikuPrices.cache_write,.1);
  assert.equal(haikuPrices.context_over_100k.cache_write,.5);
  assert.equal(haikuPrices.cache_write_5m,undefined);
  const actual= {input:2257,output:4,cache_read:0,cache_write:2244};
  const large= {input:100001,output:4,cache_read:0,cache_write:2244};
  approx(catalogCost(haikuPrices,actual),costOf(haiku,actual));
  approx(catalogCost(haikuPrices,actual),.0002277);
  approx(catalogCost(haikuPrices,large),costOf(haiku,large));
});
