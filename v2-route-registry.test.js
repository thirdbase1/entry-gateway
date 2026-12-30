import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createRouteRegistry } from "./v2/route-registry.js";
import { installLoopbackDispatcher } from "./v2/test-loopback-dispatcher.js";

const protocols = ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"];
const rates = { input: 1, output: 2, cache_read: 0.1, cache_write: 1 };
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const route = (overrides = {}) => ({ id: "example", aliases: ["alias", " alias ", "alias:free"], provider: "synthetic", protocol: "openai-chat", upstreamBaseURL: "http://127.0.0.1:1234", upstreamApiKeyEnv: "FIXTURE", priority: 100, enabled: true, cost: rates, ...overrides });

test("1000 deterministic registry scenarios preserve strict free and correct protocol/priority", () => {
  for (let i = 0; i < 1000; i++) {
    const protocol = protocols[i % 4];
    const p = route({ protocol, priority: i % 19, upstreamModel: "paid" });
    const f = route({ protocol, id: "example:free", upstreamModel: "native:free", priority: 19 - i % 19, cost: { ...zero }, enabled: i % 7 !== 0 });
    const disabled = route({ protocol, upstreamModel: "disabled", priority: 0, enabled: false });
    const other = route({ protocol: protocols[(i + 1) % 4], upstreamModel: "other" });
    const invalid = route({ protocol, upstreamModel: "not-free:free", cost: { ...zero, cache_write: i + 1 } });
    const registry = createRouteRegistry([p, f, disabled, other, invalid]);
    const expected = [p, f, invalid].filter(r => r.enabled).sort((a,b) => a.priority - b.priority).map(r => r.upstreamModel);
    assert.deepEqual(registry.select("alias", protocol).map(r => r.upstreamModel), expected, `case ${i}`);
    assert.deepEqual(registry.select("alias:free", protocol).map(r => r.upstreamModel), f.enabled ? ["native:free"] : [], `free ${i}`);
    assert.equal(registry.select("alias", protocols[(i+1)%4]).length, 1);
    assert.equal(registry.select("missing", protocol).length, 0);
    assert.ok(Object.isFrozen(registry.routes) && Object.isFrozen(registry.select("alias", protocol)));
    p.cost.input = 999; // original configuration object must not alter existing snapshot
    assert.equal(registry.select("alias", protocol).find(r => r.upstreamModel === "paid").cost.input, 1);
    p.cost.input = 1;
  }
});

test("dedup last wins, separate account bindings survive, snapshot retains old evidence across refresh", () => {
  const a = route({ upstreamModel:"same", upstreamApiKeyEnv:"KEY_A", evidenceRouteId:"12345678-1234-1234-1234-123456789abc", evidenceRevision:1 });
  const b = route({ ...a, priority: 40, upstreamApiKeyEnv:"KEY_B", evidenceRouteId:"12345678-1234-1234-1234-123456789abd" });
  const snapshot = createRouteRegistry([a, b, {...a, priority:2}]);
  assert.deepEqual(snapshot.select("example", "openai-chat").map(r => [r.upstreamApiKeyEnv,r.priority]), [["KEY_A",2],["KEY_B",40]]);
  const old = snapshot.select("example", "openai-chat")[0];
  const oldEvidence = snapshot.evidence.get(old);
  const next = createRouteRegistry([{...a,evidenceRevision:2}]);
  assert.notEqual(oldEvidence.revision,next.evidence.get(next.routes[0]).revision);
  assert.deepEqual(snapshot.evidence.get(old),oldEvidence);
  const duplicate = createRouteRegistry([a,{...b, enabled:false,evidenceRouteId:a.evidenceRouteId}]);
  assert.equal(duplicate.evidence.get(duplicate.select("example","openai-chat")[0]),undefined);
  assert.throws(()=>{old.cost.input=7},TypeError);
});

test("local v2 entry rejects non-loopback config before starting a server", () => {
  const child = spawnSync(process.execPath,["--input-type=module","-e","await import('./v2/local-server.js')"],{
    cwd:new URL(".",import.meta.url), env:{ NODE_ENV:"test",VERCEL:"1",MODEL_DISCOVERY_JSON:"[]",UPSTREAM_HOST_ALLOWLIST:"127.0.0.1",MODEL_ROUTES_JSON:JSON.stringify([route({upstreamBaseURL:"https://example.invalid/v1"})])}, encoding:"utf8",timeout:5000,
  });
  assert.notEqual(child.status,0);
  assert.match(child.stderr,/permits only explicit loopback/);
});

test("v2 entry exercises real authenticated Express routes against loopback fixtures (2000 paired requests)", { timeout: 60000 }, async () => {
  const listen = server => new Promise(resolve => server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
  const close = server => { server?.closeAllConnections?.(); server?.close?.(); };
  let attempts = 0, paidFreeAttempts = 0, forbiddenRedirectHits = 0;
  const upstream = http.createServer((req,res) => {
    let text = ""; req.on("data", c=>text+=c); req.on("end",()=>{
      attempts++;
      if (req.url.startsWith("/redirect/")) {
        res.writeHead(302,{location:`http://127.0.0.1:${upstream.address().port}/redirect-target`});res.end();return;
      }
      if (req.url === "/redirect-target") { forbiddenRedirectHits++; res.end("should not reach"); return; }
      const input = JSON.parse(text || "{}");
      if (input.model === "free-primary:free") { res.writeHead(503,{"content-type":"application/json"}); res.end('{"error":{"message":"fixture refusal"}}'); return; }
      if (input.model === "paid-forbidden") paidFreeAttempts++;
      if (input.stream && req.url.includes("chat/completions")) {
        res.writeHead(200,{"content-type":"text/event-stream"});
        res.end('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n');return;
      }
      if (req.url.includes(":streamGenerateContent")) {res.writeHead(200,{"content-type":"text/event-stream"});res.end('data: {"candidates":[{"index":0,"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}\n\n');return;}
      res.writeHead(200,{"content-type":"application/json"});
      const native = req.url.endsWith("/messages") ? {content:[{type:"text",text:"ok"}]} : req.url.endsWith("/responses") ? {output:[{type:"message",content:[{type:"output_text",text:"ok"}]}]} : req.url.includes(":generateContent") ? {candidates:[{content:{parts:[{text:"ok"}]},finishReason:"STOP"}]} : {choices:[{message:{content:"ok"},finish_reason:"stop"}]};
      res.end(JSON.stringify({...native,usage:{input_tokens:10,output_tokens:2}}));
    });
  });
  let v1,v2,restoreDispatcher;
  try {
    const port = await listen(upstream), base = `http://127.0.0.1:${port}`;
    // This test worker has its own process. Discard inherited provider and
    // deployment configuration before importing either Gateway entry.
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env,{NODE_ENV:"test",VERCEL:"1",GATEWAY_API_KEYS:"v2-local-fixture-key-0123456789", METRICS_BEARER_KEY:"v2-local-metrics-key-123456789", FIXTURE:"fixture", MODEL_DISCOVERY_JSON:"[]", UPSTREAM_HOST_ALLOWLIST:"127.0.0.1",UPSTREAM_POOL_DISABLE:"1", REQUEST_LOG:"false", RATE_LIMIT_RPS:"10000",RATE_LIMIT_BURST:"10000",GATEWAY_IMAGE_GENERATION_ENABLED:"0",GATEWAY_DECISIONS_ENABLED:"0",MAX_CONCURRENT_REQUESTS:"0",MODEL_ROUTES_JSON:JSON.stringify([
      ...protocols.map((protocol,i)=>route({id:`proto${i}`,aliases:[`alias${i}`],protocol,upstreamBaseURL:base,upstreamModel:`target${i}`,evidenceRouteId:`12345678-1234-1234-1234-123456789ab${i}`,evidenceRevision:1})),
      route({id:"free-check:free",aliases:[],upstreamBaseURL:base,upstreamModel:"free-primary:free",priority:1,cost:zero}),
      route({id:"free-check",aliases:[],upstreamBaseURL:base,upstreamModel:"paid-forbidden",priority:2,cost:rates}),
      route({id:"redirect-test",aliases:[],upstreamBaseURL:base+"/redirect",upstreamModel:"redirect-test"}),
    ])});
    restoreDispatcher=installLoopbackDispatcher();
    // Explicit v2 entry reuses v1's actual auth/proxy framework, only the
    // immutable candidate registry differs. No production-switch flag.
    v1=http.createServer((await import("./server.js?v1-parity-test")).default);
    v2=http.createServer((await import("./v2/local-server.js")).default);
    const ports=[await listen(v1),await listen(v2)];
    const auth={authorization:"Bearer "+process.env.GATEWAY_API_KEYS,"content-type":"application/json"};
    for (const p of ports) {
      const unauth = await fetch(`http://127.0.0.1:${p}/v1/models`);
      assert.equal(unauth.status,401); await unauth.text();
      const metrics = await fetch(`http://127.0.0.1:${p}/metrics`,{headers:auth});
      assert.ok([401,403].includes(metrics.status)); await metrics.text();
    }
    assert.equal(attempts,0);
    const cases=[
      ["/v1/chat/completions",{model:"alias0",messages:[{role:"user",content:"fixture"}]}],
      ["/v1/responses",{model:"alias1",input:"fixture"}],
      ["/v1/messages",{model:"alias2",max_tokens:16,messages:[{role:"user",content:"fixture"}]}],
      ["/v1beta/models/alias3:generateContent",{contents:[{role:"user",parts:[{text:"fixture"}]}]}],
      ["/v1/chat/completions",{model:"alias0",stream:true,messages:[{role:"user",content:"fixture"}]}],
      ["/v1beta/models/alias3:streamGenerateContent",{contents:[{role:"user",parts:[{text:"fixture"}]}]}],
    ];
    async function run(p, c){const response=await fetch(`http://127.0.0.1:${p}${c[0]}`,{method:"POST",headers:auth,body:JSON.stringify(c[1]),signal:AbortSignal.timeout(15000)});return {status:response.status,text:await response.text(),evidence:["x-gateway-route-identity","x-gateway-route-revision","x-gateway-tariff-identity"].map(k=>response.headers.get(k))}}
    const start=performance.now();
    for(let n=0;n<1000;n+=25) await Promise.all(Array.from({length:25},(_,i)=>cases[(n+i)%cases.length]).map(async c=>{const [a,b]=await Promise.all(ports.map(p=>run(p,c)));assert.equal(a.status,200,a.text);assert.deepEqual(a,b)}));
    assert.equal(attempts,2000);
    console.log(`v1/v2 2000 loopback completions in ${Math.round(performance.now()-start)}ms (concurrency 25 pairs; synthetic latency only)`);
    // Explicit free request must not fall through to a paid route regardless
    // of provider rejection. One request through each local entry.
    for(const p of ports){const result=await run(p,["/v1/chat/completions",{model:"free-check:free",messages:[{role:"user",content:"fixture"}]}]);assert.notEqual(result.status,200)}
    assert.equal(paidFreeAttempts,0);
    assert.equal(attempts,2002);
    const redirected = await run(ports[1],["/v1/chat/completions",{model:"redirect-test",messages:[{role:"user",content:"fixture"}]}]);
    assert.notEqual(redirected.status,200); assert.equal(forbiddenRedirectHits,0); assert.equal(attempts,2003);
  } finally {close(v1);close(v2);close(upstream);await restoreDispatcher?.()}
});
test("loopback test dispatcher remains direct under inherited startup proxy",()=>{
  const child=spawnSync(process.execPath,["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import http from "node:http";
    import {once} from "node:events";
    import {installLoopbackDispatcher} from "./v2/test-loopback-dispatcher.js";
    // Mimic the test workers: Node already initialized its fetch dispatcher.
    for(const key of Object.keys(process.env))delete process.env[key];
    const restore=installLoopbackDispatcher();
    const server=http.createServer((req,res)=>res.end("fixture-direct"));
    try{
      server.listen(0,"127.0.0.1");await once(server,"listening");
      const response=await fetch("http://127.0.0.1:"+server.address().port);
      assert.equal(await response.text(),"fixture-direct");
      // No DNS or remote connection: the dispatcher rejects this origin.
      await assert.rejects(fetch("https://example.invalid/"),e=>
        /test dispatcher permits only explicit loopback/.test(String(e.cause??e)));
    }finally{
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
      await restore();
    }
  `],{cwd:new URL(".",import.meta.url),env:{NODE_USE_ENV_PROXY:"1",HTTP_PROXY:"http://127.0.0.1:1",HTTPS_PROXY:"http://127.0.0.1:1",NO_PROXY:"127.0.0.1"},encoding:"utf8",timeout:10000});
  assert.equal(child.status,0,child.stderr);
});
