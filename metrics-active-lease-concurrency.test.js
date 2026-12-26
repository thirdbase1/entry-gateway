import { test } from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";

// Use the real Neon HTTP adapter and gateway store. Every query is intercepted
// before the module loads; the synthetic DB URL never receives network I/O.
process.env.RUNTIME = "cloudflare";
process.env.GATEWAY_METRICS_DATABASE_URL = "postgresql://fake:fake@metrics.invalid/db?sslmode=require";
process.env.GATEWAY_METRICS_QUERY_TIMEOUT_MS = "15000";
process.env.ACTIVE_LEASE_TTL_MS = "360000";
let instance = 0;
const defer = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
};
const array = (value) => value === "{}" ? [] : String(value).slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, ""));
const response = (fields = [], rows = []) => Response.json({
  fields: fields.map(([name, dataTypeID]) => ({ name, dataTypeID })),
  rows, rowCount: rows.length,
});
async function fixture() {
  const db = new Map();
  let gate;
  let failRead = false;
  let failBucket = false;
  neonConfig.fetchFunction = async (_url, init) => {
    const {query, params} = JSON.parse(init.body);
    const text = query.trim().replace(/\s+/g, " ");
    if (text.startsWith("CREATE TABLE") || text.startsWith("CREATE INDEX") || text.startsWith("ALTER TABLE")) return response();
    if (text.startsWith("INSERT INTO gw_active_leases")) {
      const current = gate;
      gate = undefined;
      if (current) {
        current.entered.resolve();
        await current.release.promise;
      }
      const ids = array(params[0]), kinds = array(params[1]), expires = array(params[2]);
      ids.forEach((id, i) => db.set(id, {kind:kinds[i], expires:Number(expires[i])}));
      return response();
    }
    if (text.startsWith("DELETE FROM gw_active_leases WHERE id")) {
      for (const id of array(params[0])) db.delete(id);
      return response();
    }
    if (text.startsWith("DELETE FROM gw_active_leases WHERE expires_at_ms")) {
      if (failRead) throw new Error("synthetic read unavailable");
      for (const [id, lease] of db) if (lease.expires <= Number(params[0])) db.delete(id);
      return response();
    }
    if (text.startsWith("SELECT count(*)::int AS n FROM gw_active_leases")) {
      if (failRead) throw new Error("synthetic read unavailable");
      const excluded = new Set(params[2] ? array(params[2]) : []);
      const count = [...db.entries()].filter(([id, l]) => l.kind === params[0] && l.expires > Number(params[1]) && !excluded.has(id)).length;
      return response([["n", 23]], [[String(count)]]);
    }
    if (text.startsWith("INSERT INTO gw_metrics_buckets") || text.startsWith("INSERT INTO gw_metrics_daily")) {
      if (failBucket) throw new Error("synthetic bucket write unavailable");
      return response();
    }
    if (text.startsWith("SELECT") && !text.includes("gw_active_leases")) return response();
    throw new Error(`Unexpected local test query: ${text}`);
  };
  const store = await import(`./metrics-store.js?active-lease-test=${++instance}`);
  return {store, db, blockNextInsert() {
    gate = {entered: defer(), release: defer()};
    return gate;
  }, setReadFailure: (value) => {failRead=value;}, setBucketFailure:(value)=>{failBucket=value;}};
}

test("health includes flushed-in-progress begins and local ends without duplicate counts across overlapping flushes", async () => {
  const {store, db, blockNextInsert} = await fixture();
  await store.beginActiveLease("requests","a");
  await store.beginActiveLease("streams","a:s");
  assert.equal(await store.countActiveLeases("requests"),1);
  const gate = blockNextInsert();
  const first = store.flushPendingWrites();
  await gate.entered.promise;
  try {
    assert.equal(await store.countActiveLeases("requests"),1,"snapshot must not hide an uncommitted live request");
    assert.equal(await store.countActiveLeases("streams"),1,"snapshot must not hide an uncommitted live stream");
    await store.beginActiveLease("requests","b");
    await store.endActiveLease("requests","a");
    await store.endActiveLease("streams","a:s");
    const second = store.scheduleWindowFlush();
    const third = store.flushPendingWrites();
    assert.equal(await store.countActiveLeases("requests"),1);
    assert.equal(await store.countActiveLeases("streams"),0);
    gate.release.resolve();
    await Promise.all([first,second,third]);
    assert.deepEqual([...db.keys()],["b"]);
    const snap = await store.getMetricsSnapshot([],[]);
    assert.equal(snap.activeRequests,1);
    assert.equal(snap.activeStreams,0);
    await store.endActiveLease("requests","b");
    assert.equal(await store.countActiveLeases("requests"),0,"pending delete must not show completed request");
    await store.flushPendingWrites();
    assert.equal(db.size,0);
  } finally {gate.release.resolve();await first;}
});

test("DB outage preserves already-persisted live leases and recovers outage begins/deletes", async () => {
  const {store,db,setReadFailure} = await fixture();
  const realNow=Date.now;
  let now=realNow();
  Date.now=()=>now;
  try {
    await store.beginActiveLease("requests","persisted");
    await store.flushPendingWrites();
    assert.equal(db.size,1);
    setReadFailure(true);
    assert.equal(await store.countActiveLeases("requests"),1,"persisted live lease must remain visible locally during DB failure");
    await store.beginActiveLease("requests","during-outage");
    await store.endActiveLease("requests","persisted");
    assert.equal(await store.countActiveLeases("requests"),1);
    await store.flushPendingWrites();
    setReadFailure(false);
    now += 15001;
    assert.equal(await store.countActiveLeases("requests"),1,"recovery must include pending live begin and exclude ended persisted lease");
    await store.flushPendingWrites();
    assert.deepEqual([...db.keys()],["during-outage"]);
    await store.endActiveLease("requests","during-outage");
    await store.flushPendingWrites();
    assert.equal(db.size,0);
  } finally {Date.now=realNow;}
});

test("failed in-flight lease flush cannot resurrect an ended request or lose a concurrent begin", async () => {
  const {store,db,blockNextInsert} = await fixture();
  const realNow=Date.now;
  let now=realNow();
  Date.now=()=>now;
  const gate=blockNextInsert();
  await store.beginActiveLease("requests","ending");
  const first=store.flushPendingWrites();
  await gate.entered.promise;
  try {
    await store.beginActiveLease("requests","still-running");
    await store.endActiveLease("requests","ending");
    const next=store.flushPendingWrites();
    gate.release.reject(new Error("synthetic insert failure"));
    await Promise.all([first,next]);
    assert.equal(await store.countActiveLeases("requests"),1);
    now+=15001;
    await store.flushPendingWrites();
    assert.deepEqual([...db.keys()],["still-running"]);
    assert.equal(await store.countActiveLeases("requests"),1);
  } finally {gate.release.resolve();await first;Date.now=realNow;}
});

test("a fast counter failure cannot settle a flush while a lease INSERT is still dispatched", async () => {
  const {store,db,blockNextInsert,setBucketFailure}=await fixture();
  const realNow=Date.now;
  let now=realNow();
  Date.now=()=>now;
  const gate=blockNextInsert();
  setBucketFailure(true);
  await store.beginActiveLease("requests","finishing");
  store.recordRequest("provider","model",200,1,1,null,0,false);
  let settled=false;
  const first=store.flushPendingWrites().then(()=>{settled=true;});
  await gate.entered.promise;
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(settled,false,"flush must wait for in-flight lease write even when counter query rejected");
    await store.endActiveLease("requests","finishing");
    const next=store.flushPendingWrites();
    gate.release.resolve();
    await Promise.all([first,next]);
    setBucketFailure(false);
    now+=15001;
    await store.flushPendingWrites();
    assert.equal(db.size,0,"delete must land after uncertain insert");
    assert.equal(await store.countActiveLeases("requests"),0);
  } finally {gate.release.resolve();await first;Date.now=realNow;}
});

test("remote leases plus locally persisted leases count once, and unflushed short attempts cancel", async () => {
  const {store,db}=await fixture();
  db.set("other-instance",{kind:"requests",expires:Date.now()+60_000});
  await store.beginActiveLease("requests","local");
  await store.beginActiveLease("requests","short");
  await store.endActiveLease("requests","short");
  assert.equal(await store.countActiveLeases("requests"),2);
  await store.flushPendingWrites();
  assert.deepEqual([...db.keys()].sort(),["local","other-instance"]);
  assert.equal(await store.countActiveLeases("requests"),2);
  await store.endActiveLease("requests","local");
  assert.equal(await store.countActiveLeases("requests"),1);
  await store.flushPendingWrites();
  assert.deepEqual([...db.keys()],["other-instance"]);
});

test("expired pending/uncertain leases cannot replay after recovery", async () => {
  const {store,db,setReadFailure}=await fixture();
  const realNow=Date.now;
  let now=realNow();
  Date.now=()=>now;
  const previousTtl=process.env.ACTIVE_LEASE_TTL_MS;
  process.env.ACTIVE_LEASE_TTL_MS="1000";
  try {
    await store.beginActiveLease("streams","expiring");
    await store.flushPendingWrites();
    setReadFailure(true);
    assert.equal(await store.countActiveLeases("streams"),1);
    await store.endActiveLease("streams","expiring");
    await store.beginActiveLease("streams","never-persisted");
    await store.flushPendingWrites();
    now+=15001;
    setReadFailure(false);
    await store.flushPendingWrites();
    assert.equal(await store.countActiveLeases("streams"),0);
    assert.equal(db.size,0);
  } finally {
    process.env.ACTIVE_LEASE_TTL_MS=previousTtl;
    Date.now=realNow;
  }
});
