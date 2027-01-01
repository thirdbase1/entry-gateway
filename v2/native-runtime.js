// Feature-gated native runtime. No default provider is enrolled. All account,
// key, tariff, quote and receipt authority is supplied by trusted bootstrap.
import { createHash } from "node:crypto";
import { createDurableRoutePublicationAuthority } from "./durable-route-publication.js";
import { compileTrustedRouteTable } from "./trusted-route-table.js";
import { createNativeSelectionStep } from "./native-selection-step.js";
import { createServerAdmissionAuthority, createDurableLogicalOperationFence } from "./server-admission-authority.js";
import { createAccountingStore } from "./accounting-store.js";
import { isConiferNamedPrepaidContract } from "./conifer-named-prepaid-contract.js";
import { createBoundedRouteOrchestrator } from "./orchestration-harness.js";
import { createProviderHealthPolicy, createRouteHealth, decideProviderAttempt, claimProviderHealthAttempt, settleProviderHealthAttempt } from "./provider-health.js";
import { nativeRequestHeaders } from "./native-request.js";
import { forwardNativeResponse } from "./native-response.js";
import { waitForResponseDrain } from "../upstream-abort.js";
import { cleanupTracker } from "./local-ingress-adapter.js";

const unavailable=Object.freeze({status:"authority_unavailable"});
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const contractFields=["route","revision","tariff","providerAccount","credentialGeneration","transportGeneration","adapterId","protocol"];
const matches=(contract,id)=>contract&&contractFields.every(k=>contract[k]===id[k])&&
  typeof contract.authority==="string"&&typeof contract.quotePrepared==="function"&&
  (contract.authority==="conifer"?isConiferNamedPrepaidContract(contract):
    typeof contract.extractReceipt==="function"&&typeof contract.verifyReceipt==="function");
const coniferNative=prepared=>[null,"bearer"].includes(prepared?.authStyle)&&
  prepared?.native?.protocol==="openai-chat"&&prepared.native.url==="https://gateway-api.conifer.build/v1/chat/completions";

// Bound the await, not the underlying effect. Late callbacks remain in the
// local ownership set until they actually settle. A timeout can never imply
// no grant, no spend, or permission to start a fallback.
function createCallbackAwait(maxPending,maxCallbackMs) {
  const pending=new Set();
  function track(p,tracker){
    pending.add(p);tracker?.track(p);
    p.then(()=>pending.delete(p),()=>pending.delete(p));
    return p;
  }
  function bounded(work,{signal,tracker,timeoutMs=maxCallbackMs,onLateValue}={}) {
    if(pending.size>=maxPending||signal?.aborted)return Promise.reject(Error("runtime_callback_unavailable"));
    let abandoned=false;
    const actual=track(Promise.resolve().then(()=>{if(signal?.aborted)throw Error("runtime_callback_unavailable");return work();}),tracker);
    return new Promise((resolve,reject)=>{
      let done=false;
      const finish=(callback,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);callback(value);};
      const abort=()=>{abandoned=true;finish(reject,Error("runtime_callback_unconfirmed"));};
      const timer=setTimeout(abort,timeoutMs);
      signal?.addEventListener("abort",abort,{once:true});
      if(signal?.aborted)abort();
      actual.then(value=>{
        if(abandoned&&onLateValue){
          // Even when a broken transport returns after its timeout, cancel
          // that reader and retain cleanup ownership until it completes.
          const cleanup=track(Promise.resolve().then(()=>onLateValue(value)),tracker);
          void cleanup.catch(()=>{});
        }
        finish(resolve,value);
      },err=>finish(reject,err));
    });
  }
  bounded.hasCapacity=()=>pending.size<maxPending;
  bounded.trackIssued=(promise,tracker)=>{const actual=track(Promise.resolve(promise),tracker);void actual.catch(()=>{});};
  return bounded;
}

/** No live default. Bootstrap must provide an independent durable query
 * executor, authenticated publication loader, exact provider contract registry,
 * credential resolver and bounded token estimator. Catalog rates alone are
 * never used as enforceable quotes or provider receipt evidence. */
export function createV2NativeRuntime({enabled=false,query,publicationAuthority,loadPublishedInput,enrollments,verifyInferenceBearer,
  resolveContract,resolveCredential,allowUpstream,requestBounds,fetchImpl=globalThis.fetch,readUsage,mergeUsage,
  maxResponseBytes=256*1024,maxCallbackMs=5000,maxProviderHeaderMs=120000,maxPendingCallbacks=128,now=Date.now}={}) {
  if(enabled!==true)return null;
  if(![query,loadPublishedInput,verifyInferenceBearer,resolveContract,resolveCredential,allowUpstream,requestBounds,fetchImpl,readUsage,mergeUsage].every(fn=>typeof fn==="function")||
    !Number.isSafeInteger(maxResponseBytes)||maxResponseBytes<1024||maxResponseBytes>32*1024*1024||!Number.isSafeInteger(maxCallbackMs)||maxCallbackMs<50||maxCallbackMs>30000||
    !Number.isSafeInteger(maxProviderHeaderMs)||maxProviderHeaderMs<50||maxProviderHeaderMs>285000||!Number.isSafeInteger(maxPendingCallbacks)||maxPendingCallbacks<8||maxPendingCallbacks>1024)throw Error("invalid_v2_runtime_authority");
  const bounded=createCallbackAwait(maxPendingCallbacks,maxCallbackMs);
  const policy=createProviderHealthPolicy(),health=new Map();
  const admission=createServerAdmissionAuthority({enrollments,verifyInferenceBearer:(token,cleanup)=>bounded(()=>verifyInferenceBearer(token),{tracker:cleanup}),runAuthorized:async context=>{
    const {scope,operationId,protocol,request,deadline,signal,sink,nativeContext,cleanup}=context;
    // Independent bounded SQL deadlines retain the actual callback in this
    // request's envelope, even after the client disconnects.
    const boundedQuery=(text,args)=>bounded(()=>query(text,args,{cleanup}),{tracker:cleanup});
    const durable=createAccountingStore(boundedQuery),fence=createDurableLogicalOperationFence(boundedQuery);
    if(!nativeContext||!signal||signal.aborted||now()>=deadline)return unavailable;
    if(Buffer.byteLength(JSON.stringify(request))>256*1024)return {status:"invalid_request"};
    // Restore the exact durable head per admission. A freshly constructed
    // local witness not positively confirmed by SQL cannot enter runtime.
    const input=await bounded(loadPublishedInput,{signal,tracker:cleanup});
    const confirmed=await bounded(()=>createDurableRoutePublicationAuthority({...publicationAuthority,query:boundedQuery}).restore(input),{signal,tracker:cleanup});
    if(!confirmed.ok)return unavailable;
    const table=compileTrustedRouteTable({principal:input.principal,publicationWitness:confirmed.publicationWitness});
    if(!table.ok||signal?.aborted||now()>=deadline)return unavailable;
    const captured=Object.freeze({scope,operationId,protocol,request,nativeContext,signal,cleanup});
    const boundsPromise=selectionStep.requestBounds(context,captured);
    const bound=await boundsPromise;
    const mode=/:free$/i.test(nativeContext.model)?"free":"paid";
    const nativeIntent=Object.freeze({model:nativeContext.model,protocol,action:nativeContext.action});
    const selection=selectionStep.select(context,captured,table,confirmed.publicationWitness,boundsPromise,bound);
    if(!selection.ok)return {status:"invalid_request"};
    const eligible=[];
    for(const handle of selection.candidates.slice(0,nativeContext.fallbackAllowed?8:1)){
      const id=table.inspect(handle),prepared=table.prepare(handle,request);
      if(!id||!prepared.ok)return unavailable;
      const contract=await bounded(()=>resolveContract(id),{signal,tracker:cleanup});
      // Conifer is a distinct provider-bound lane; arbitrary ordinary
      // receipt callbacks cannot bypass its authenticated correlation.
      const conifer=contract?.authority==="conifer";
      if(!matches(contract,id)||allowUpstream(prepared.native.url)!==true||
        (new URL(prepared.native.url).hostname==="gateway-api.conifer.build"&&!conifer)||
        (conifer&&(!coniferNative(prepared)||mode!=="paid")))return unavailable;
      const enrolled=conifer?contract:Object.freeze({...Object.fromEntries(contractFields.map(k=>[k,contract[k]])),authority:contract.authority,quotePrepared:contract.quotePrepared,extractReceipt:contract.extractReceipt,verifyReceipt:contract.verifyReceipt});
      if(!health.has(id.healthKey)&&health.size>=1024)return unavailable;
      if(!health.has(id.healthKey))health.set(id.healthKey,createRouteHealth(id.healthKey,id.credentialGeneration));
      const candidate={snapshotId:id.snapshotId,modelId:id.modelId,protocol:id.protocol,routeKey:id.healthKey,routeRevision:id.routeRevision,
        routeAuthorityId:id.credentialGeneration,eligible:true,budgetAuthorized:true,configuredFree:id.configuredFree,health:health.get(id.healthKey)};
      eligible.push({handle,id,prepared,enrolled,candidate,conifer,boundRequestId:null,cleanup:cleanupTracker(cleanup),lease:null,settled:false,invoked:false,terminalTail:[],streamCompleted:false});
    }
    if(!eligible.length||eligible.some(r=>r.id.modelId!==eligible[0].id.modelId))return unavailable;
    const common={requestKey:operationId,snapshotId:table.snapshotId,modelId:eligible[0].id.modelId,protocol,freeOnly:mode==="free",
      deadlineMs:deadline,maxAttempts:eligible.length,requestAuthorized:true,priorHistoryComplete:true,fallbackAllowed:nativeContext.fallbackAllowed,clientConnected:true,downstream:"uncommitted",toolEffects:"none"};
    const current=r=>({...r.candidate,health:health.get(r.id.healthKey)});
    // A local health snapshot may exclude a route before admission; never
    // claim a different route without the caller's explicit fallback intent.
    const routes=eligible.filter(r=>decideProviderAttempt({...common,nowMs:now(),candidates:[current(r)],history:[]},policy).kind==="candidate");
    if(!routes.length)return unavailable;
    const history=[],attemptRoutes=new Map();
    const store={...durable,async claim(x){
      const r=routes.find(item=>item.id.route===x.quote.route);
      if(!r||x.quote.providerAccount!==r.id.providerAccount||x.quote.revision!==r.id.revision||x.quote.tariff!==r.id.tariff)return "invalid";
      const decision=decideProviderAttempt({...common,nowMs:now(),candidates:routes.map(current),history,clientConnected:!signal?.aborted},policy);
      if(decision.kind!=="candidate"||decision.routeKey!==r.id.healthKey)return "health_unavailable";
      const local=claimProviderHealthAttempt(health.get(r.id.healthKey),now(),policy);
      if(local.kind!=="claimed")return "health_unavailable";
      health.set(r.id.healthKey,local.state);r.lease=local.lease;
      const status=r.conifer?await durable.claimReconcilableProviderBound({...x,expectedKeyId:r.enrolled.expectedKeyId,nativeModel:r.enrolled.nativeModel,credentialGeneration:r.id.credentialGeneration,transportGeneration:r.id.transportGeneration}):await durable.claim(x);
      if(["provider_availability","provider_budget"].includes(status)){
        r.candidate.budgetAuthorized=false;
        health.set(r.id.healthKey,settleProviderHealthAttempt(health.get(r.id.healthKey),r.lease,{kind:"local_excluded",attemptReleased:true},now(),policy));
        r.lease=null;
        history.push({requestKey:operationId,snapshotId:table.snapshotId,modelId:r.id.modelId,protocol,freeOnly:mode==="free",
          routeKey:r.id.healthKey,routeRevision:r.id.routeRevision,routeAuthorityId:r.id.credentialGeneration,outcome:"local_excluded",localExclusionReason:status,
          dispatchProofKind:"pre_admission_excluded",dispatchProofId:hash(x.operationHash),grantState:"never_granted",dispatchState:"verified_not_dispatched",
          attemptReleased:true,charge:"verified_none",providerEffects:"verified_none",downstream:"uncommitted",toolEffects:"none"});
      } else if(status===x.attempt){r.claimQuote=x.quote;attemptRoutes.set(x.attempt,r);}
      // Definite caller-budget/duplicate refusal occurred before reservation
      // but cannot authorize another route. Uncertain acknowledgments retain lease.
      else if(["budget","duplicate","conflict","unenrolled","provider_unenrolled","provider_capacity","invalid"].includes(status)){
        health.set(r.id.healthKey,settleProviderHealthAttempt(health.get(r.id.healthKey),r.lease,{kind:"cancelled",attemptReleased:true},now(),policy));r.lease=null;
      }
      return status;
    },async grantDispatch(x){
      const r=attemptRoutes.get(x.attempt);
      if(!r)return "not_reserved";
      return r.conifer?durable.grantReconcilableProviderBound({...x,credentialGeneration:r.id.credentialGeneration,transportGeneration:r.id.transportGeneration}):durable.grantDispatch(x);
    },async settle(x){
      const r=attemptRoutes.get(x.attempt);
      if(!r)return "unresolved";
      const status=r.conifer?await durable.settleReconcilableProviderBound({...x,providerAccount:r.id.providerAccount,credentialGeneration:r.id.credentialGeneration,transportGeneration:r.id.transportGeneration,
        expectedKeyId:r.enrolled.expectedKeyId,providerRequestId:r.boundRequestId,nativeModel:r.enrolled.nativeModel,route:r.id.route,revision:r.id.revision,tariff:r.id.tariff,requestDigest:r.claimQuote?.requestDigest}):await durable.settle(x);
      if(status==="settled")r.settled=x.state;
      return status;
    }};
    const contracts=routes.map(r=>({authority:r.enrolled.authority,route:r.id.route,revision:r.id.revision,tariff:r.id.tariff,providerAccount:r.id.providerAccount,model:r.id.modelId,protocol,
      quote(raw){if(!bounded.hasCapacity())throw Error("runtime_callback_unavailable");const prepared=table.prepare(r.handle,raw);if(!prepared.ok)throw Error("unbound_native_quote");const quote=r.enrolled.quotePrepared({native:prepared.native,identity:r.id,requestDigest:hash([raw,nativeIntent]),mode});
        if(quote&&typeof quote.then==="function"){bounded.trackIssued(quote,r.cleanup);throw Error("async_native_quote_unsupported");}
        return quote;},
      async dispatch(raw,ctx){
        r.invoked=true;
        const prepared=table.prepare(r.handle,raw);
        if(!prepared.ok||signal?.aborted||now()>=deadline||allowUpstream(prepared.native.url)!==true)throw Error("unavailable_native_dispatch");
        // The credential value exists only inside this dispatch. Do not log
        // it, expose provider headers, or accept a caller's key as provider key.
        const credential=await bounded(()=>resolveCredential({credentialRef:prepared.credentialRef,identity:r.id,
          ...(r.conifer?{expectedKeyId:r.enrolled.expectedKeyId}:{})}),{signal,tracker:r.cleanup});
        let key=credential;
        if(r.conifer){
          // A generic string has no proven association to the prepaid key
          // generation. Require the exact trusted resolver record instead.
          const fields=["key","providerAccount","credentialGeneration","expectedKeyId"];
          if(!credential||Object.getPrototypeOf(credential)!==Object.prototype||
            Reflect.ownKeys(credential).length!==fields.length||
            !fields.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(credential,k)??{},"value"))||
            credential.providerAccount!==r.id.providerAccount||credential.credentialGeneration!==r.id.credentialGeneration||
            credential.expectedKeyId!==r.enrolled.expectedKeyId)throw Error("unbound_conifer_credential");
          key=credential.key;
        }
        if(typeof key!=="string"||key.length===0||signal?.aborted||now()>=deadline)throw Error("unavailable_provider_credential");
        const headers=nativeRequestHeaders({authStyle:prepared.authStyle,anthropicVersion:prepared.anthropicVersion},protocol,key);
        if(r.conifer){
          if(!coniferNative(prepared))throw Error("unbound_conifer_native_request");
          const extra=r.enrolled.prepareProviderHeaders({attempt:ctx.attempt,quote:ctx.quote});
          const cap=extra?.["x-conifer-max-cost-nanousd"],idempotency=extra?.["Idempotency-Key"];
          if(cap!==ctx.quote.maxProviderNano||idempotency!==ctx.attempt)throw Error("unbound_conifer_quote_headers");
          headers["x-conifer-max-cost-nanousd"]=cap;
          headers["Idempotency-Key"]=idempotency;
        }
        const response=await bounded(()=>fetchImpl(prepared.native.url,{method:"POST",headers,body:JSON.stringify(prepared.native.body),signal,redirect:"manual"}),{signal,tracker:r.cleanup,timeoutMs:maxProviderHeaderMs,onLateValue:late=>late?.body?.cancel()});
        const providerContext=Object.freeze({scope,attempt:ctx.attempt,operationHash:ctx.operationHash,quote:ctx.quote,quoteDigest:ctx.quote.quoteDigest});
        const readConiferReceipt=async()=>{
          const boundRequestId=r.boundRequestId;
          if(!boundRequestId||signal.aborted)return null;
          // The read-only callback has its own bounded transport abort.
          // An abandoned reader/cancellation remains tracked until it settles.
          const controller=new AbortController();
          const abort=()=>controller.abort();
          signal.addEventListener("abort",abort,{once:true});
          const timer=setTimeout(abort,Math.min(maxCallbackMs,Math.max(1,deadline-now())));
          timer.unref?.();
          if(signal.aborted)abort();
          const safeReceiptFetch=(url,options)=>{
            if(url!=="https://gateway-api.conifer.build/v1/requests/"+boundRequestId||
              allowUpstream(url)!==true||options?.method!=="GET"||options?.redirect!=="manual"||
              options.signal!==controller.signal)throw Error("invalid_conifer_receipt_transport");
            return fetchImpl(url,options);
          };
          try{
            const body=await bounded(()=>r.enrolled.readPostedReceipt({boundRequestId,key,fetchImpl:safeReceiptFetch,signal:controller.signal,identity:r.id,context:providerContext}),{signal:controller.signal,tracker:r.cleanup});
            return Object.freeze({body,boundRequestId});
          }finally{
            clearTimeout(timer);signal.removeEventListener("abort",abort);
            // On timeout either bounded's timer or our abort can win. Both
            // close the receipt reader without releasing unresolved ownership.
            controller.abort();
          }
        };
        if(r.conifer){
          const requestId=r.enrolled.observeResponseBinding({headers:response.headers,status:response.status,responseURL:response.url,redirected:response.redirected,identity:r.id,context:providerContext});
          let acknowledged;
          try {
            if(typeof requestId!=="string"||!/^req_[A-Z0-9]{26}$/.test(requestId))throw Error("conifer_binding_missing");
            acknowledged=await durable.bindReconcilableProviderRequest({...providerContext,authority:"conifer",providerAccount:r.id.providerAccount,credentialGeneration:r.id.credentialGeneration,transportGeneration:r.id.transportGeneration,
              expectedKeyId:r.enrolled.expectedKeyId,providerRequestId:requestId});
            if(acknowledged!=="bound")throw Error("conifer_binding_unconfirmed");
            r.boundRequestId=requestId;
          } catch {
            if(response.body)r.cleanup.track(response.body.cancel().catch(()=>{}));
            throw Error("conifer_binding_unconfirmed");
          }
        }
        if(!response.ok){
          if(response.body)r.cleanup.track(response.body.cancel().catch(()=>{}));
          // HTTP status is not proof of no provider execution or charge.
          throw Error("unverified_provider_failure");
        }
        let usage=null,outcome=null,buffered=null,streamEnded=false;
        const contentType=(response.headers.get("content-type")||"").toLowerCase().includes("text/event-stream")?"text/event-stream":"application/json";
        const collect=value=>{try{usage=mergeUsage(usage,readUsage(value));}catch{ /* incomplete evidence remains unknown */ }};
        const nativeSink={
          send(text){buffered=text;}, // nonstream waits for exact settlement
          write(bytes){return ctx.commit({status:response.status,contentType,bytes});},
          end(){streamEnded=true;}, // actual socket ends only after settlement
          once:(...args)=>sink.once(...args),off:(...args)=>sink.off(...args),
          get destroyed(){return sink.destroyed;},get writableEnded(){return sink.writableEnded;},
        };
        await forwardNativeResponse({response,protocol,action:prepared.native.action,outgoingBody:prepared.native.body,sink:nativeSink,
          abort:{signal,isAborted:()=>signal?.aborted||now()>=deadline},
          cleanup:r.cleanup,maxNonstreamBytes:maxResponseBytes,maxSseEventChars:maxResponseBytes,maxStreamBytes:maxResponseBytes,
          terminalFence:{hold(bytes){r.terminalTail.push({status:response.status,contentType,bytes});}},
          onStreamValue:collect,onNonstreamValue:collect,onStreamStart(){},onOutcome(value){outcome=value;},onProgress(){}});
        r.streamCompleted=streamEnded;
        const rawReceipt=r.conifer?await readConiferReceipt():await bounded(()=>r.enrolled.extractReceipt({headers:response.headers,status:response.status,usage,
          streamOutcome:outcome?.snapshot()??null,streamEnded,body:buffered,identity:r.id,context:{attempt:ctx.attempt,operationHash:ctx.operationHash,quote:ctx.quote}}),{tracker:r.cleanup});
        return {receipt:rawReceipt,value:buffered===null?undefined:{status:response.status,contentType,body:buffered}};
      },
      verify:async(raw,ctx)=>{
        if(!r.conifer)return bounded(()=>r.enrolled.verifyReceipt(raw,{...ctx,identity:r.id}),{tracker:r.cleanup});
        if(!raw||raw.boundRequestId!==r.boundRequestId)return null;
        const durableBinding=await durable.lookupReconcilableProviderRequest({...ctx,credentialGeneration:r.id.credentialGeneration,transportGeneration:r.id.transportGeneration});
        if(!durableBinding||durableBinding.provider_request_id!==r.boundRequestId||
          durableBinding.expected_key_id!==r.enrolled.expectedKeyId||durableBinding.provider_account!==r.id.providerAccount||
          durableBinding.authority!=="conifer")return null;
        return bounded(()=>r.enrolled.verifyPostedReceipt({body:raw.body,boundRequestId:r.boundRequestId,
          identity:r.id,context:ctx,durableBinding}),{tracker:r.cleanup});
      },
      async cleanupComplete(){
        await Promise.resolve();
        if(r.cleanup.pending())return false;
        if(r.lease&&r.settled){
          health.set(r.id.healthKey,settleProviderHealthAttempt(health.get(r.id.healthKey),r.lease,{kind:r.settled==="succeeded"?"success":"unknown",attemptReleased:true},now(),policy));r.lease=null;
        }
        // An unresolved accounting/cleanup witness is not fallback authority.
        return true;
      },
    }));
    const orchestrator=createBoundedRouteOrchestrator({contracts,accountingStore:store,fence,publicationId:table.snapshotId,nativeIntent,now});
    const result=await orchestrator.run({...context,model:common.modelId,explicitRoutes:routes.map(r=>r.id.route),fallbackAllowed:nativeContext.fallbackAllowed,mode});
    // The adapter commit callback is closed. A distinct runtime finalizer
    // may release the exact held native terminal suffix ONLY on the positive
    // durable settlement result; no unverified terminal event escapes.
    if(result.status==="succeeded"){
      const successful=routes.find(r=>r.id.route===result.attempts.at(-1)?.route);
      if(successful?.streamCompleted){
        if(!successful.terminalTail.length)return {status:"interrupted_after_commit"};
        try{
          for(const frame of successful.terminalTail){
            if(signal.aborted||now()>=deadline)throw Error("terminal_release_aborted");
            if(!sink.commit(frame))await waitForResponseDrain(sink,signal);
          }
          successful.terminalTail=[];
          return {...result,committed:true};
        }catch{return {status:"interrupted_after_commit"};}
      }
    }
    return result;
  }});
  const selectionStep=createNativeSelectionStep({admissionAuthority:admission,requestBounds,bounded,now});
  return Object.freeze({run:input=>admission.run(input)});
}
