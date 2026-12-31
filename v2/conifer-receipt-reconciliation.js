// Dormant private one-shot reconciliation. No scheduler or public route,
// no inference POST/replay, no client success/stream, no guessed charge.
import {createAccountingStore} from "./accounting-store.js";
import {cleanupTracker} from "./local-ingress-adapter.js";
import {isConiferNamedPrepaidContract} from "./conifer-named-prepaid-contract.js";
import {parseConiferReconciliationTarget,parseConiferReconciliationRecord,coniferReconciliationQuote,coniferReceiptHash} from "./conifer-reconciliation-record.js";
const status=s=>Object.freeze({status:s});
const unresolved=status("unresolved"),busy=status("busy"),recorded=status("recorded"),already=status("already_recorded");
const identityFields=["route","revision","tariff","providerAccount","credentialGeneration","transportGeneration","adapterId","protocol"];
const positiveNano=v=>typeof v==="string"&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
function exactCredential(value,identity,expectedKeyId){
 const fields=["key","providerAccount","credentialGeneration","expectedKeyId"];
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length!==fields.length||
   !fields.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(value,k)??{},"value")))return null;
 if(value.providerAccount!==identity.providerAccount||value.credentialGeneration!==identity.credentialGeneration||
  value.expectedKeyId!==expectedKeyId||typeof value.key!=="string"||!value.key.length||value.key.length>1024)return null;
 return value.key;
}
function boundedAwait(work,signal,cleanup){
 if(signal.aborted)return Promise.reject(Error("reconciliation_deadline"));
 const actual=Promise.resolve().then(()=>{if(signal.aborted)throw Error("reconciliation_deadline");return work();});
 cleanup.track(actual);
 return new Promise((resolve,reject)=>{
  let finished=false;
  const finish=(callback,value)=>{if(finished)return;finished=true;signal.removeEventListener("abort",abort);callback(value);};
  const abort=()=>finish(reject,Error("reconciliation_deadline"));
  signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();
  actual.then(value=>finish(resolve,value),err=>finish(reject,err));
 });
}
/** The operator supplies a dedicated SQL executor, an independently
 * authenticated *historical* named-prepaid contract registry and an exact
 * generation-bound credential resolver. No current-route fallback or
 * key-by-provider-name lookup is allowed. Each call is one bounded GET max.
 * The caller passes a trusted internal exact work-item identity, not a
 * provider ID from an HTTP request. */
export function createConiferReceiptReconciler(options={}){
 if(options.enabled!==true)return null;
 const {query,resolveHistoricalContract,resolveCredential,fetchImpl=globalThis.fetch,timeoutMs=5000,maxActive=4}=options;
 if(![query,resolveHistoricalContract,resolveCredential,fetchImpl].every(f=>typeof f==="function")||
   !Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000||!Number.isSafeInteger(maxActive)||maxActive<1||maxActive>16)
   throw Error("invalid_reconciliation_authority");
 const active=new Set();
 async function reconcile(raw){
  const target=parseConiferReconciliationTarget(raw);
  if(!target)return unresolved;
  const localId=JSON.stringify(target);
  if(active.has(localId)||active.size>=maxActive)return busy;
  active.add(localId);
  const cleanup=cleanupTracker(),controller=new AbortController(),signal=controller.signal;
  const deadline=Date.now()+timeoutMs;
  const timer=setTimeout(()=>controller.abort(),timeoutMs);timer.unref?.();
  const call=work=>{
   if(Date.now()>=deadline)controller.abort();
   return boundedAwait(work,signal,cleanup);
  };
  const store=createAccountingStore((text,args)=>call(()=>query(text,args,{cleanup})));
  try{
   const row=parseConiferReconciliationRecord(await store.lookupConiferReconciliation(target),target);
   if(!row)return unresolved;
   // A lost settlement response is recognized by the durable terminal row
   // alone, without another provider observation or success to the old client.
   if(row.state==="succeeded")return already;
   const identity=Object.freeze({route:row.route,revision:row.revision,tariff:row.tariff,providerAccount:row.providerAccount,
    credentialGeneration:row.credentialGeneration,transportGeneration:row.transportGeneration,adapterId:"native-openai-chat-v1",protocol:"openai-chat"});
   const quote=coniferReconciliationQuote(row),context=Object.freeze({...target,quote});
   const contract=await call(()=>resolveHistoricalContract(Object.freeze({identity,expectedKeyId:row.expectedKeyId,nativeModel:row.nativeModel,maxProviderNano:row.maxProviderNano})));
   if(!isConiferNamedPrepaidContract(contract)||contract.authority!=="conifer"||
    !identityFields.every(k=>identity[k]===contract[k])||contract.expectedKeyId!==row.expectedKeyId||contract.nativeModel!==row.nativeModel)return unresolved;
   const credential=await call(()=>resolveCredential(Object.freeze({identity,expectedKeyId:row.expectedKeyId,nativeModel:row.nativeModel})));
   const key=exactCredential(credential,identity,row.expectedKeyId);
   if(key===null||signal.aborted)return unresolved;
   let requested=false;
   const fixedURL="https://gateway-api.conifer.build/v1/requests/"+row.providerRequestId;
   const safeFetch=(url,options)=>{
    if(requested||url!==fixedURL||options?.method!=="GET"||options.redirect!=="manual"||
      options.signal!==signal||signal.aborted||Date.now()>=deadline)throw Error("unbound_reconciliation_transport");
    requested=true;
    return fetchImpl(url,options);
   };
   const body=await call(()=>contract.readPostedReceipt({boundRequestId:row.providerRequestId,key,fetchImpl:safeFetch,signal,identity,context}));
   if(!body||signal.aborted)return unresolved;
   const durableBinding=Object.freeze({provider_request_id:row.providerRequestId,expected_key_id:row.expectedKeyId,
    provider_account:row.providerAccount,authority:"conifer"});
   const receipt=contract.verifyPostedReceipt({body,boundRequestId:row.providerRequestId,identity,context,durableBinding});
   if(!receipt||receipt.authority!=="conifer"||receipt.attempt!==row.attempt||receipt.operationHash!==row.operationHash||
    receipt.quoteDigest!==row.quoteDigest||receipt.receiptId!==row.providerRequestId||receipt.state!=="succeeded"||
    !positiveNano(receipt.providerNano)||receipt.providerNano!==receipt.chargeNano||
    BigInt(receipt.providerNano)>BigInt(row.maxProviderNano)||signal.aborted||Date.now()>=deadline)return unresolved;
   // The existing 0014 exact bound settle remains the only financial
   // transition. It rechecks all persisted identities and cap under lock.
   const settled=await store.settleReconcilableProviderBound({...target,providerAccount:row.providerAccount,credentialGeneration:row.credentialGeneration,transportGeneration:row.transportGeneration,expectedKeyId:row.expectedKeyId,
    providerRequestId:row.providerRequestId,nativeModel:row.nativeModel,receiptHash:coniferReceiptHash(receipt.receiptId),
    providerNano:receipt.providerNano,chargeNano:receipt.chargeNano,state:receipt.state,
    route:row.route,revision:row.revision,tariff:row.tariff,requestDigest:row.requestDigest});
   return settled==="settled"?recorded:unresolved;
  }catch{return unresolved;}
  finally{
   clearTimeout(timer);controller.abort();
   // A timeout or rejected caller result is not actual callback completion.
   // Retain local ownership of everything including ignored-abort I/O.
   void cleanup.wait().then(()=>active.delete(localId));
  }
 }
 return Object.freeze({reconcile});
}
