// Trusted Worker startup composition. No provider-specific authority is
// enrolled by default. This module reads no credentials or bindings at import.
import { isConiferNamedPrepaidContract } from "./conifer-named-prepaid-contract.js";
import { createV2DatabaseExecutorFromBindings } from "./database-executor.js";
const token=v=>typeof v==="string"&&v.length===64&&/^[a-f0-9]{64}$/.test(v);
const unavailable=()=>Error("v2_worker_authority_unavailable");
// Dormant same-process provenance of the existing successfully verified
// bootstrap identity only. No grant or current DB attestation follows from
// this historical initialization evidence. It cannot authorize a request.
const verifiedCohorts=new WeakMap();
export function matchesVerifiedWorkerCohort(bootstrap,expected){
  const verified=verifiedCohorts.get(bootstrap);
  if(!verified)return false;
  try{
    const exact=record(expected,["scope","providerAccount","authority","commitmentKeyId"]);
    return Object.keys(verified).every(k=>token(exact[k])&&exact[k]===verified[k]);
  }catch{return false;}
}
function record(value,fields){
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length!==fields.length)throw unavailable();
  const clean={};
  for(const field of fields){const d=Object.getOwnPropertyDescriptor(value,field);if(!d||!Object.hasOwn(d,"value"))throw unavailable();clean[field]=d.value;}
  return clean;
}
function captureEnrollments(value){
  if(!Array.isArray(value)||Object.getPrototypeOf(value)!==Array.prototype)throw unavailable();
  const length=Object.getOwnPropertyDescriptor(value,"length")?.value;
  if(!Number.isSafeInteger(length)||length<1||length>1024||Reflect.ownKeys(value).length!==length+1||Object.getOwnPropertySymbols(value).length)throw unavailable();
  const clean=[],seen=new Set();
  for(let i=0;i<length;i++){
    const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!Object.hasOwn(d,"value"))throw unavailable();
    const row=record(d.value,["credentialHash","scope"]);
    if(!token(row.credentialHash)||!token(row.scope)||seen.has(row.credentialHash))throw unavailable();
    seen.add(row.credentialHash);clean.push(Object.freeze(row));
  }
  if(!clean.length||new Set(clean.map(row=>row.scope)).size!==1)throw unavailable();
  return Object.freeze(clean);
}
const contractIdentity=["route","revision","tariff","providerAccount","credentialGeneration","transportGeneration","adapterId","protocol"];
function captureAuthority(raw,authorityId,keyId,cohort){
  const source=record(raw,["authorityId","commitmentKeyId","cohort","enrollments","loadPublishedInput","resolveContract","resolveCredential","requestBounds"]);
  if(source.authorityId!==authorityId||source.commitmentKeyId!==keyId||![source.loadPublishedInput,source.resolveContract,source.resolveCredential,source.requestBounds].every(fn=>typeof fn==="function"))throw unavailable();
  const declared=record(source.cohort,["scope","providerAccount"]),enrollments=captureEnrollments(source.enrollments);
  if(!token(declared.scope)||!token(declared.providerAccount)||declared.scope!==cohort.scope||declared.providerAccount!==cohort.providerAccount||enrollments[0].scope!==cohort.scope)throw unavailable();
  return Object.freeze({enrollments,
    loadPublishedInput:source.loadPublishedInput,requestBounds:source.requestBounds,
    async resolveContract(identity){
      if(identity?.providerAccount!==cohort.providerAccount)throw unavailable();
      const returned=await source.resolveContract(identity);
      if(isConiferNamedPrepaidContract(returned)){
        if(!contractIdentity.every(k=>returned[k]===identity[k])||typeof returned.expectedKeyId!=="string"||!/^key_[A-Z0-9]{26}$/.test(returned.expectedKeyId))throw unavailable();
        return returned; // preserve provider-specific issued object brand
      }
      const contract=record(returned,[...contractIdentity,"authority","quotePrepared","extractReceipt","verifyReceipt"]);
      if(!contractIdentity.every(k=>contract[k]===identity[k])||typeof contract.authority!=="string"||contract.authority==="conifer"||![contract.quotePrepared,contract.extractReceipt,contract.verifyReceipt].every(fn=>typeof fn==="function"))throw unavailable();
      return Object.freeze(contract);
    },
    async resolveCredential(input){
      const {identity,expectedKeyId}=input;
      if(identity?.providerAccount!==cohort.providerAccount)throw unavailable();
      const verified=record(await source.resolveCredential(input),["providerAccount","credentialGeneration","transportGeneration","credential",...(expectedKeyId===undefined?[]:["expectedKeyId"])]);
      if(expectedKeyId!==undefined&&(typeof expectedKeyId!=="string"||!/^key_[A-Z0-9]{26}$/.test(expectedKeyId)||verified.expectedKeyId!==expectedKeyId))throw unavailable();
      if(verified.providerAccount!==identity.providerAccount||verified.credentialGeneration!==identity.credentialGeneration||verified.transportGeneration!==identity.transportGeneration||
        typeof verified.credential!=="string"||verified.credential.length<1||verified.credential.length>8192||!/^[\x21-\x7e]+$/.test(verified.credential))throw unavailable();
      // Actual key value crosses only the internal trusted dispatch boundary.
      return expectedKeyId===undefined?verified.credential:{key:verified.credential,providerAccount:verified.providerAccount,credentialGeneration:verified.credentialGeneration,expectedKeyId};
    },
  });
}
function bounded(work,ms,ctx){
  const controller=new AbortController();let timer;
  const actual=Promise.resolve().then(()=>work(controller.signal));
  // Request-owned tracker retains actual I/O even after a bounded await
  // gives up. Never store this promise in the shared isolate state.
  ctx?.cleanup?.track(actual);
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();
    // This is request-scoped cleanup only. A late result is never installed
    // by the bootstrap state machine after the timeout.
    try{ctx?.waitUntil(actual.catch(()=>{}));}catch{}
    reject(unavailable());},ms);});
  return Promise.race([actual,timeout]).finally(()=>clearTimeout(timer));
}
export function createWorkerV2Bootstrap({bindings,loadAuthority,installRuntime,createDatabase=createV2DatabaseExecutorFromBindings,timeoutMs=5000}={}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>15000||typeof installRuntime!=="function"||typeof createDatabase!=="function")throw unavailable();
  let state="uninstalled";
  const enabled=()=>bindings?.GATEWAY_V2_RUNTIME_ENABLED==="1";
  async function ensure(ctx){
    if(!enabled())return "disabled";
    if(state!=="uninstalled")return state;
    // Workerd cannot await another invocation's in-flight I/O. This state
    // is only an isolate-local marker; later requests fail closed, not wait.
    state="installing";
    try{
      if(typeof loadAuthority!=="function"||bindings?.GATEWAY_V2_DATABASE_ENABLED!=="1")throw unavailable();
      const db=createDatabase(bindings);
      const authorityId=bindings.GATEWAY_V2_PUBLICATION_AUTHORITY_ID,keyId=bindings.GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID;
      if(!db||typeof db.cohort!=="function"||!token(authorityId)||!token(keyId))throw unavailable();
      const cohort=record(await bounded(()=>db.cohort(ctx?.cleanup),timeoutMs,ctx),["scope","providerAccount","authority"]);
      if(!Object.values(cohort).every(token)||cohort.authority!==authorityId)throw unavailable();
      // Do not pass the dedicated DB URL, commitment key, arbitrary binding
      // values or environment object to a registry loader.
      const source=captureAuthority(await bounded(signal=>loadAuthority({authorityId,commitmentKeyId:keyId,signal}),timeoutMs,ctx),authorityId,keyId,cohort);
      const keyHex=bindings.GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX;
      if(!token(keyHex))throw unavailable();
      const key=Buffer.from(keyHex,"hex");
      const installed=await bounded(()=>installRuntime({query:db.query,publicationAuthority:{authority:authorityId,commitmentKeyId:keyId,privateCommitmentKey:key},...source}),timeoutMs,ctx);
      if(installed!==true)throw unavailable();
      // Both authenticated DB cohort and checked source enrollment were
      // copied and matched above. The bootstrap object is the opaque
      // process-local handle; neither scope nor key is exposed externally.
      verifiedCohorts.set(bootstrap,Object.freeze({...cohort,commitmentKeyId:keyId}));
      state="installed";
    }catch{
      // No repeated or ambiguous installer attempts in this isolate. Even
      // if a late installation finishes, this wrapper never forwards v2.
      state="unavailable";
    }
    return state;
  }
  const bootstrap=Object.freeze({enabled,ensure});
  return bootstrap;
}
