import test from "node:test";
import assert from "node:assert/strict";
import { classifyProviderOutcome as classify, createProviderHealthPolicy as createPolicy,
  createRouteHealth, claimProviderHealthAttempt as claim,
  settleProviderHealthAttempt as settle, decideProviderAttempt as decide } from "./v2/provider-health.js";

const policy = createPolicy({ transientThreshold: 2, transientCooldownMs: 10, rateCooldownMs: 20,
  creditCooldownMs: 40, authCooldownMs: 50, maxCooldownMs: 100, maxInFlight: 4 });
const createHealth = (routeKey, authorityId="authority-1") => createRouteHealth(routeKey,authorityId);
const result = (kind, extra = {}) => ({ kind, attemptReleased: true, ...extra });
const route = (routeKey, extra = {}) => ({ routeKey, snapshotId: "snapshot-1", routeRevision: 1, routeAuthorityId: "authority-1", modelId: "logical", protocol: "openai-chat",
  eligible: true, budgetAuthorized: true, configuredFree: true, probeAuthorized: true, health: createHealth(routeKey), ...extra });
const base = () => ({ requestKey: "request-1", snapshotId: "snapshot-1", modelId: "logical",
  protocol: "openai-chat", freeOnly: false, nowMs: 1, deadlineMs: 10_000, maxAttempts: 4,
  requestAuthorized: true, priorHistoryComplete: true, fallbackAllowed:true, clientConnected: true, downstream: "uncommitted", toolEffects: "none",
  candidates: [route("provider-a:credential-1"), route("provider-a:credential-2"), route("provider-b")], history: [] });
const prior = (extra = {}) => ({ routeKey: "provider-a:credential-1", requestKey: "request-1", snapshotId: "snapshot-1",
  modelId: "logical", protocol: "openai-chat", freeOnly: false, outcome: "transient",
  routeRevision:1, routeAuthorityId:"authority-1", grantState:"never_granted", dispatchState:"verified_not_dispatched",
  dispatchProofKind:"durable_no_dispatch",dispatchProofId:"proof-1",
  attemptReleased: true, charge: "verified_none", providerEffects: "verified_none",
  downstream: "uncommitted", toolEffects: "none", ...extra });
const plan = extra => decide({ ...base(), ...extra }, policy);

test("structured provider classification does not guess credit or authentication from text", () => {
  const cases = [
    [{ origin: "provider", status: 402, disposition: "provider_credit" }, "provider_credit"],
    [{ origin: "provider", status: 429, disposition: "provider_credit" }, "provider_credit"],
    [{ origin: "provider", status: 401, disposition: "provider_auth" }, "provider_auth"],
    [{ origin: "provider", status: 403 }, "unknown"],
    [{ origin: "provider", status: 402, message: "insufficient credit" }, "unknown"],
    [{ origin: "provider", status: 429, message: "insufficient credit" }, "rate_limit"],
    [{ origin: "provider", status: 400, disposition: "provider_credit" }, "unknown"],
    [{ origin: "provider", status: 429, disposition: "request_error" }, "request_error"],
    [{ origin: "provider", status: 408 }, "transient"],
    [{ origin: "provider", status: 503 }, "transient"],
    [{ origin: "provider", transport: "timeout" }, "transient"],
    [{ origin: "provider", transport: "network" }, "transient"],
    [{ origin: "provider", status: 422 }, "request_error"],
    [{ origin: "provider", status: 200, disposition: "provider_credit" }, "unknown"],
    [{ origin: "client", status: 429, disposition: "provider_credit" }, "cancelled"],
    [{ origin: "gateway_deadline" }, "cancelled"],
    [{ origin: "request_validation", status: 401 }, "request_error"],
    [{ origin: "local_admission",disposition:"provider_budget" }, "local_excluded"],
    [{ origin: "local_admission",disposition:"provider_availability" }, "local_excluded"],
    [{ origin: "local_admission",disposition:"provider_auth" }, "unknown"],
    [{ origin: "unverified", status: 503 }, "unknown"],
    [{ origin: "provider", status: "429" }, "unknown"],
    [{ origin: "provider", status: 429, disposition: "freeform" }, "unknown"],
  ];
  for (const [input, kind] of cases) assert.equal(classify(input).kind, kind);
  assert.deepEqual(classify({ origin: "provider", status: 429, retryAfterMs: 1234 }), { kind: "rate_limit", retryAfterMs: 1234 });
  assert.deepEqual(classify({ origin: "provider", status: 429, retryAfterMs: -1 }), { kind: "rate_limit" });
  assert.throws(() => createPolicy({ transientThreshold: 0 }));
  assert.throws(() => createPolicy({ unknown: 1 }));
  assert.throws(() => createHealth(""));
});

test("credit, authentication, rate and transient failures cool the exact route; sibling survives", () => {
  for (const [kind, duration] of [["provider_credit",40], ["provider_auth",50], ["rate_limit",20]]) {
    const first = claim(createHealth("provider-a:credential-1"), 0, policy);
    const failed = settle(first.state, first.lease, result(kind), 1, policy);
    assert.equal(failed.retryAtMs, 1 + duration);
    assert.equal(failed.mode, "cooldown");
    assert.equal(claim(failed, 1 + duration - 1, policy).kind, "denied");
    assert.equal(plan({ candidates: [route(first.lease.routeKey, {health:failed}), route("provider-a:credential-2")] }).routeKey, "provider-a:credential-2");
  }
  let first = claim(createHealth("provider-a:credential-1"), 0, policy);
  let state = settle(first.state, first.lease, result("transient"), 1, policy);
  assert.equal(state.mode, "healthy");
  assert.equal(state.failures, 1);
  first = claim(state, 2, policy);
  state = settle(first.state, first.lease, result("request_error"), 2, policy);
  assert.equal(state.failures, 1);
  first = claim(state, 3, policy);
  state = settle(first.state, first.lease, result("transient"), 4, policy);
  assert.equal(state.retryAtMs, 14);
  assert.equal(state.mode, "cooldown");
});

test("provider retry-after is honored, even above the configured default maximum", () => {
  const first = claim(createHealth("r"), 0, policy);
  const state = settle(first.state, first.lease, result("rate_limit", { retryAfterMs: 5000 }), 1, policy);
  assert.equal(state.retryAtMs, 5001);
  assert.equal(claim(state, 101, policy, {probeAuthorized:true}).kind, "denied");
  assert.equal(claim(state, 5001, policy).reason, "probe_not_authorized");
  assert.equal(claim(state, 5001, policy, {probeAuthorized:true}).kind, "claimed");
});

test("one exclusive probe, no overlapping unfinished attempt, stale and duplicate lease cannot mutate health", () => {
  const a = claim(createHealth("r"), 0, policy);
  const b = claim(a.state, 0, policy);
  const cooled = settle(b.state, b.lease, result("provider_credit"), 1, policy);
  assert.equal(claim(cooled, 100, policy, {probeAuthorized:true}).reason, "busy");
  assert.equal(settle(cooled, a.lease, { kind: "success", attemptReleased: false }, 100, policy), cooled);
  const cleared = settle(cooled, a.lease, result("success"), 100, policy);
  assert.equal(cleared.mode, "cooldown");
  assert.equal(cleared.retryAtMs, cooled.retryAtMs);
  assert.equal(settle(cleared, a.lease, result("success"), 100, policy), cleared);
  const probe = claim(cleared, 100, policy, { probeAuthorized: true });
  assert.equal(probe.state.mode, "probing");
  assert.equal(probe.lease.probe, true);
  assert.equal(claim(probe.state, 100000, policy, {probeAuthorized:true}).reason, "busy");
  assert.equal(settle(probe.state, {...probe.lease, routeKey:"another"}, result("success"), 101, policy), probe.state);
  assert.equal(settle(probe.state, a.lease, result("success"), 101, policy), probe.state);
  const failed = settle(probe.state, probe.lease, result("cancelled"), 102, policy);
  assert.equal(failed.mode, "cooldown");
  assert.equal(failed.retryAtMs, 112);
  const secondProbe = claim(failed, 112, policy, {probeAuthorized:true});
  assert.notEqual(secondProbe.lease.sequence, probe.lease.sequence);
  const healthy = settle(secondProbe.state, secondProbe.lease, result("success"), 113, policy);
  assert.equal(healthy.mode, "healthy");
  assert.equal(healthy.pending.length, 0);
  assert.equal(settle(healthy, probe.lease, result("provider_auth"), 114, policy), healthy);
  const restart=claim(createHealth("r","authority-2"),114,policy);
  assert.equal(settle(restart.state,a.lease,result("success"),114,policy),restart.state);
  assert.ok(Object.isFrozen(healthy) && Object.isFrozen(healthy.pending) && Object.isFrozen(probe.lease));
});

test("scope, exact authority, compatibility, free-only and budget do not broaden a fallback chain", () => {
  assert.equal(plan({}).routeKey, "provider-a:credential-1");
  for (const kind of ["provider_credit","provider_auth","rate_limit","transient"]) {
    assert.deepEqual(plan({history:[prior({outcome:kind})]}), {
      kind:"candidate",routeKey:"provider-a:credential-2",admission:"normal"
    });
  }
  assert.equal(plan({history:[prior({outcome:"request_error"})]}).reason, "request_rejected");
  assert.equal(plan({history:[prior({outcome:"unknown"})]}).reason, "non_retryable_outcome");
  assert.equal(plan({history:[prior({requestKey:"other"})]}).reason, "invalid_attempt_history");
  assert.equal(plan({history:[prior({snapshotId:"other"})]}).reason, "invalid_attempt_history");
  assert.equal(plan({history:[prior({routeKey:"other"})]}).reason, "invalid_attempt_history");
  assert.equal(plan({history:[prior(),prior()]}).reason, "invalid_attempt_history");
  assert.equal(plan({history:[prior()],fallbackAllowed:false}).reason,"fallback_not_authorized");
  assert.equal(plan({history:[prior()],fallbackAllowed:undefined}).reason,"fallback_not_authorized");
  for (const extra of [
    {modelId:"other"}, {protocol:"anthropic-messages"}, {eligible:false}, {budgetAuthorized:false},
    {routeRevision:2}, {routeAuthorityId:"other",health:createHealth("provider-a:credential-1","other")},
  ]) assert.equal(plan({history:[prior()],candidates:[route("provider-a:credential-1",extra),route("provider-b")]}).reason,"invalid_attempt_history");
  assert.equal(plan({freeOnly:true,history:[prior({freeOnly:true})],candidates:[route("provider-a:credential-1",{configuredFree:false}),route("provider-b")]}).reason,"invalid_attempt_history");
  for(const extra of [{grantState:"granted"},{grantState:"unknown"},{dispatchState:"possibly_dispatched"},{dispatchProofId:""},{dispatchProofKind:"provider_error"}]){
    assert.equal(plan({history:[prior(extra)]}).reason,"previous_dispatch_unverified");
  }
  assert.equal(plan({history:[prior(),prior({routeKey:"provider-a:credential-2"})]}).reason,"previous_dispatch_unverified");
  assert.equal(plan({history:[prior({dispatchProofKind:"pre_admission_excluded"})]}).reason,"previous_dispatch_unverified");
  assert.equal(plan({history:[prior()], maxAttempts:1}).reason, "attempt_budget_exhausted");
  assert.equal(plan({candidates:[route("same"),route("same")]}).reason, "invalid_route_snapshot");
  assert.equal(plan({candidates:[route("wrong",{snapshotId:"other"})]}).reason, "invalid_route_snapshot");
  assert.equal(plan({candidates:[route("wrong",{modelId:"other"}),route("wrong-protocol",{protocol:"anthropic-messages"}),route("no-budget",{budgetAuthorized:false})]}).reason, "no_eligible_routes");
  assert.equal(plan({freeOnly:true,candidates:[route("paid",{configuredFree:false}),route("unknown",{configuredFree:undefined}),route("free")]}).routeKey,"free");
  assert.equal(plan({freeOnly:true, history:[prior()]}).reason,"invalid_attempt_history");
  assert.equal(plan({deadlineMs:1}).reason,"deadline_exceeded");
  assert.equal(plan({clientConnected:false}).reason,"client_disconnected_or_unknown");
  assert.equal(plan({clientConnected:undefined}).reason,"client_disconnected_or_unknown");
  assert.equal(plan({requestAuthorized:false}).reason,"invalid_or_unverified_authority");
  assert.equal(plan({priorHistoryComplete:false}).reason,"invalid_or_unverified_authority");
  assert.deepEqual(plan({downstream:"committed"}),{kind:"stop",reason:"downstream_committed_or_unknown",response:"close_only"});
  const one = claim(createHealth("provider-a:credential-1"), 0, policy);
  const cooled = settle(one.state,one.lease,result("provider_credit"),1,policy);
  assert.deepEqual(plan({ candidates:[route(one.lease.routeKey,{health:cooled})] }),{kind:"stop",reason:"provider_routes_exhausted",response:"safe_error",status:503});
  assert.equal(plan({nowMs:41,candidates:[route(one.lease.routeKey,{health:cooled,probeAuthorized:false})]}).reason,"provider_routes_exhausted");
  assert.equal(plan({nowMs:41,candidates:[route(one.lease.routeKey,{health:cooled})]}).admission,"probe");
});

test("exhaustive failover proof matrix: 17,496 cases", () => {
  let tested=0, allowed=0;
  for (const disposition of ["provider_credit","provider_auth","rate_limit","transient","request_error","unknown","cancelled","success"])
    for (const priorReleased of [true,false,undefined])
      for (const charge of ["verified_none","verified_charged","unknown"])
        for (const providerEffects of ["verified_none","observed","unknown"])
          for (const previousDownstream of ["uncommitted","committed","unknown"])
            for (const previousTools of ["none","observed","unknown"])
              for (const downstream of ["uncommitted","committed","unknown"])
                for (const toolEffects of ["none","observed","unknown"]) {
                  const decision=plan({ downstream, toolEffects,
                    history:[prior({outcome:disposition,attemptReleased:priorReleased, charge, providerEffects,
                      downstream:previousDownstream, toolEffects:previousTools})]});
                  const shouldAllow=["provider_credit","provider_auth","rate_limit","transient"].includes(disposition)
                    && priorReleased === true && charge==="verified_none" && providerEffects==="verified_none"
                    && previousDownstream==="uncommitted" && previousTools==="none"
                    && downstream==="uncommitted" && toolEffects==="none";
                  assert.equal(decision.kind==="candidate",shouldAllow);
                  if (shouldAllow) {
                    assert.equal(decision.routeKey,"provider-a:credential-2");
                    allowed++;
                  }
                  tested++;
                }
  assert.equal(tested,17_496); assert.equal(allowed,4);
});

test("explicit consent and durable pre-grant dispatch receipt matrix: 243 cases", () => {
  let total=0, permitted=0;
  for(const fallbackAllowed of [true,false,undefined])
    for(const grantState of ["never_granted","granted","unknown"])
      for(const dispatchState of ["verified_not_dispatched","possibly_dispatched","unknown"])
        for(const dispatchProofKind of ["pre_admission_excluded","durable_no_dispatch","provider_error"])
          for(const dispatchProofId of ["proof-1","",undefined]){
            const decision=plan({fallbackAllowed,history:[prior({grantState,dispatchState,dispatchProofKind,dispatchProofId})]});
            const allow=fallbackAllowed===true && grantState==="never_granted" && dispatchState==="verified_not_dispatched"
              && dispatchProofKind==="durable_no_dispatch" && dispatchProofId==="proof-1";
            assert.equal(decision.kind==="candidate",allow);
            total++; if(allow)permitted++;
          }
  assert.equal(total,243); assert.equal(permitted,1);
});

test("verified local SQL exclusion permits a sibling without provider health penalty", () => {
  for(const localExclusionReason of ["provider_availability","provider_budget"]) {
    const known=prior({outcome:"local_excluded",localExclusionReason,dispatchProofKind:"pre_admission_excluded"});
    const candidates=[route("provider-a:credential-1",{eligible:false,budgetAuthorized:false}),route("provider-b")];
    assert.equal(plan({history:[known],candidates}).routeKey,"provider-b");
    for(const altered of [
      {localExclusionReason:"unknown"},{dispatchProofKind:"durable_no_dispatch"},
      {grantState:"granted"},{dispatchState:"possibly_dispatched"},
      {charge:"unknown"},{providerEffects:"unknown"}
    ]) assert.equal(plan({history:[{...known,...altered}],candidates}).kind,"stop");
    assert.equal(plan({fallbackAllowed:false,history:[known],candidates}).reason,"fallback_not_authorized");
    assert.equal(plan({history:[known],candidates:[route("provider-a:credential-1",{modelId:"other"}),route("provider-b")]}).reason,"invalid_attempt_history");
    assert.equal(plan({history:[known],candidates:[route("provider-a:credential-1",{routeRevision:2}),route("provider-b")]}).reason,"invalid_attempt_history");
  }
  const normal=claim(createHealth("r"),0,policy);
  const excluded=settle(normal.state,normal.lease,result("local_excluded"),1,policy);
  assert.equal(excluded.mode,"healthy"); assert.equal(excluded.failures,0);
  const first=claim(excluded,1,policy);
  const cooled=settle(first.state,first.lease,result("provider_auth"),2,policy);
  const probe=claim(cooled,52,policy,{probeAuthorized:true});
  const released=settle(probe.state,probe.lease,result("local_excluded"),53,policy);
  assert.equal(released.mode,"cooldown"); assert.equal(released.retryAtMs,cooled.retryAtMs);
  assert.equal(released.failures,cooled.failures); assert.equal(released.pending.length,0);
  assert.equal(claim(released,53,policy,{probeAuthorized:true}).kind,"claimed");
});

test("deterministic concurrent claim/settle schedule: 30,000 transitions", () => {
  let x=0x137bb55, nowMs=0, state=createHealth("r");
  const next=()=>{x^=x<<13; x^=x>>>17; x^=x<<5; return x>>>0;};
  const issued = new Set(), retired=[];
  for(let i=0;i<30_000;i++){
    nowMs+=next()%10;
    const action=next()%4;
    if(action===0 || action===1){
      const before=state;
      const attempt=claim(state,nowMs,policy,{probeAuthorized:true});
      if(attempt.kind==="claimed"){
        assert.ok(!issued.has(attempt.lease.sequence)); issued.add(attempt.lease.sequence);
        if(attempt.lease.probe){
          assert.equal(before.pending.length,0);
          assert.ok(nowMs>=before.retryAtMs); assert.equal(before.mode,"cooldown");
        } else assert.equal(before.mode,"healthy");
        state=attempt.state;
      } else assert.equal(attempt.state,before);
    } else if (action===2 && state.pending.length){
      const lease=state.pending[next()%state.pending.length];
      const kind=["success","transient","rate_limit","provider_credit","provider_auth","request_error","cancelled","unknown"][next()%8];
      const priorState=state;
      state=settle(state,lease,result(kind),nowMs,policy);
      if(lease.epoch!==priorState.epoch) {
        assert.equal(state.mode,priorState.mode); assert.equal(state.retryAtMs,priorState.retryAtMs); assert.equal(state.failures,priorState.failures);
      }
      retired.push(lease);
    } else if(retired.length){
      const lease=retired[next()%retired.length];
      assert.equal(settle(state,lease,result("success"),nowMs,policy),state);
    }
    assert.ok(state.pending.length<=policy.maxInFlight);
    assert.equal(new Set(state.pending.map(lease=>lease.sequence)).size,state.pending.length);
    if(state.mode==="probing") {
      assert.equal(state.pending.length,1); assert.equal(state.pending[0].probe,true);
      assert.equal(state.pending[0].epoch,state.epoch);
    } else if(state.mode==="healthy") {
      assert.ok(state.pending.every(lease=>!lease.probe && lease.epoch===state.epoch));
    } else {
      assert.ok(state.pending.every(lease=>!lease.probe && lease.epoch===state.epoch-1));
    }
  }
  assert.ok(issued.size>1000);
});

test("malformed persisted health state stops selection, claim and settlement without throwing", () => {
  const initial=createHealth("provider-a:credential-1");
  const first=claim(initial,0,policy);
  const valid=first.state;
  const corrupt = [
    {...valid,pending:null}, {...valid,pending:{}}, {...valid,pending:[null]},
    {...valid,pending:[first.lease,first.lease]},
    {...valid,pending:[{...first.lease,routeKey:"other"}]},
    {...valid,pending:[{...first.lease,authorityId:"other"}]},
    {...valid,pending:[{...first.lease,sequence:valid.nextSequence}]},
    {...valid,pending:[{...first.lease,epoch:valid.epoch+1}]},
    {...valid,pending:[{...first.lease,probe:true}]},
    {...valid,nextSequence:undefined}, {...valid,nextSequence:0}, {...valid,nextSequence:1.5},
    {...valid,nextSequence:NaN}, {...valid,nextSequence:Infinity}, {...valid,nextSequence:"2"},
    {...valid,epoch:undefined}, {...valid,epoch:-1}, {...valid,epoch:0.5},
    {...valid,failures:undefined}, {...valid,failures:-1}, {...valid,failures:100},
    {...valid,mode:"unknown"}, {...valid,retryAtMs:1},
    {...valid,mode:"cooldown",retryAtMs:null},
    {...valid,mode:"probing",retryAtMs:1,pending:[]},
    {...valid,epoch:valid.epoch+1}, // healthy cannot contain a retired normal lease
    {...valid,mode:"cooldown",retryAtMs:1}, // current normal lease is not cooled
    {...valid,mode:"cooldown",retryAtMs:1,epoch:valid.epoch+2}, // no two retired generations may overlap
  ];
  for (const health of corrupt) {
    assert.deepEqual(plan({candidates:[route(initial.routeKey,{health}),route("provider-b")]}),
      {kind:"stop",reason:"invalid_route_snapshot",response:"safe_error",status:503});
    assert.deepEqual(claim(health,1,policy),{kind:"denied",reason:"unavailable",state:health});
    assert.equal(settle(health,first.lease,result("success"),1,policy),health);
  }
  assert.equal(settle(null,first.lease,result("success"),1,policy),null);
  assert.equal(claim(valid,1,policy).kind,"claimed");
});
test("valid exhausted counters deny new leases but still allow definitive cleanup", () => {
  const h=createHealth("r"), max=Number.MAX_SAFE_INTEGER;
  const sequence=claim({...h,nextSequence:max-1},0,policy);
  assert.equal(sequence.state.nextSequence,max);
  assert.equal(claim(sequence.state,1,policy).reason,"unavailable");
  const done=settle(sequence.state,sequence.lease,result("success"),1,policy);
  assert.equal(done.pending.length,0);
  assert.equal(done.nextSequence,max);

  // A probe can legitimately claim the last epoch and then settle; no new
  // probe or normal attempt may enter either terminal circuit mode.
  const probe=claim({...h,mode:"cooldown",retryAtMs:1,epoch:max-1},1,policy,{probeAuthorized:true});
  assert.equal(probe.lease.epoch,max);
  for (const kind of ["success","transient","local_excluded"]) {
    assert.equal(claim(probe.state,2,policy,{probeAuthorized:true}).reason,"unavailable");
    const settled=settle(probe.state,probe.lease,result(kind),2,policy);
    assert.equal(settled.epoch,max);
    assert.equal(settled.mode,kind==="success"?"healthy":"cooldown");
    assert.equal(settled.pending.length,0);
    assert.equal(claim(settled,3,policy,{probeAuthorized:true}).reason,"unavailable");
  }

  // Cooling at the penultimate epoch retires outstanding normal attempts.
  const first=claim({...h,epoch:max-1},0,policy);
  const second=claim(first.state,0,policy);
  const cooled=settle(second.state,first.lease,result("provider_credit"),1,policy);
  assert.equal(cooled.epoch,max);
  assert.equal(cooled.mode,"cooldown");
  assert.equal(cooled.pending.length,1);
  const cleared=settle(cooled,second.lease,result("success"),2,policy);
  assert.equal(cleared.pending.length,0);
  assert.equal(cleared.mode,"cooldown");
  assert.equal(cleared.retryAtMs,cooled.retryAtMs);
});

test("synthetic saturated cooldown allows only retired lease cleanup", () => {
  const h=createHealth("r"), max=Number.MAX_SAFE_INTEGER;
  const a=claim(h,0,policy), b=claim(a.state,0,policy);
  // Synthetic exhausted state only: no normal claim can mint at max. A
  // saturated cooldown must still definitively remove prior leases without
  // declaring recovery or extending the already-retired generation.
  const saturated={...b.state,epoch:max,pending:b.state.pending.map(lease=>({...lease,epoch:max}))};
  const cooled=settle(saturated,saturated.pending[0],result("provider_credit"),1,policy);
  assert.equal(cooled.mode,"cooldown");
  assert.equal(cooled.epoch,max);
  assert.equal(cooled.pending.length,1);
  assert.equal(claim(cooled,100,policy,{probeAuthorized:true}).reason,"unavailable");
  for(const kind of ["success","provider_credit","rate_limit","transient","unknown"]){
    const done=settle(cooled,cooled.pending[0],result(kind),50,policy);
    assert.equal(done.mode,"cooldown");
    assert.equal(done.retryAtMs,cooled.retryAtMs);
    assert.equal(done.epoch,max);
    assert.equal(done.pending.length,0);
    assert.equal(claim(done,100,policy,{probeAuthorized:true}).reason,"unavailable");
  }
});
