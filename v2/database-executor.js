// Dormant, bounded dedicated v2 database transport. Never reuse the legacy
// fail-open metrics role, and never accept SQL text from HTTP input.
import { neon } from "@neondatabase/serverless";
import { V2_SQL } from "./database-statements.js";
import { isolatedRoleStatement } from "./isolated-role-statements.js";
import {reconciliationFields,parseConiferReconciliationTarget,parseConiferReconciliationRecord} from "./conifer-reconciliation-record.js";
const counts=new Map([[V2_SQL.runtimeCohort,0],[V2_SQL.claim,13],[V2_SQL.grant,4],[V2_SQL.lookup,3],[V2_SQL.settle,8],[V2_SQL.claimProviderBound,15],[V2_SQL.claimReconcilableProviderBound,17],[V2_SQL.grantReconcilableProviderBound,6],[V2_SQL.bindReconcilableProviderRequest,10],[V2_SQL.lookupReconcilableProviderRequest,6],[V2_SQL.settleReconcilableProviderBound,19],[V2_SQL.lookupConiferReconciliation,4],[V2_SQL.grantProviderBound,4],[V2_SQL.bindProviderRequest,8],[V2_SQL.lookupProviderRequest,4],[V2_SQL.settleProviderBound,17],[V2_SQL.logicalClaim,3],[V2_SQL.publish,9],[V2_SQL.restore,1]]);
const token=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const providerKey=v=>typeof v==="string"&&/^key_[A-Z0-9]{26}$/.test(v);
const providerRequest=v=>typeof v==="string"&&/^req_[A-Z0-9]{26}$/.test(v);
const nativeModel=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)&&! /^(auto|beta-auto|manual-router|custom-router-.*)$/i.test(v);
const positiveNano=v=>typeof v==="string"&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
const providerStatements=new Set([V2_SQL.claimProviderBound,V2_SQL.claimReconcilableProviderBound,V2_SQL.grantReconcilableProviderBound,V2_SQL.bindReconcilableProviderRequest,V2_SQL.lookupReconcilableProviderRequest,V2_SQL.settleReconcilableProviderBound,V2_SQL.lookupConiferReconciliation,V2_SQL.grantProviderBound,V2_SQL.bindProviderRequest,V2_SQL.lookupProviderRequest,V2_SQL.settleProviderBound]);
const MAX_RESULT=512*1024;
function invalid(){return Error("v2_database_invalid_query");}
function unavailable(){return Error("v2_database_unconfirmed");}
// Copy by bounded own data indexes, never by a caller's iterator, getter,
// Array subclass or array-like conversion. Reject extra own string/symbol
// properties. This is a structural bound, not a total process memory bound.
function denseArray(value,min,max,fail){
  if(!Array.isArray(value)||Object.getPrototypeOf(value)!==Array.prototype)throw fail();
  const length=Object.getOwnPropertyDescriptor(value,"length")?.value;
  if(!integer(length,min,max)||Reflect.ownKeys(value).length!==length+1||Object.getOwnPropertySymbols(value).length!==0)throw fail();
  const clean=[];
  for(let i=0;i<length;i++){
    const d=Object.getOwnPropertyDescriptor(value,String(i));
    if(!d||!Object.hasOwn(d,"value"))throw fail();
    clean.push(d.value);
  }
  return clean;
}
function record(value,fields,fail){
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length!==fields.length)throw fail();
  const clean={};
  for(const field of fields){
    const d=Object.getOwnPropertyDescriptor(value,field);
    if(!d||!Object.hasOwn(d,"value"))throw fail();
    clean[field]=d.value;
  }
  return clean;
}
function cleanWitnesses(routes,fail){
  const fields=["routeId","routeRevision","providerAccount","credentialGeneration","transportGeneration","bindingCommitment","transportCommitment"];
  const clean=[],ids=new Set();
  for(const value of denseArray(routes,0,256,fail)){
    const route=record(value,fields,fail);
    if(!uuid(route.routeId)||!integer(route.routeRevision,1,Number.MAX_SAFE_INTEGER)||!fields.slice(2).every(k=>token(route[k]))||ids.has(route.routeId))throw fail();
    ids.add(route.routeId);clean.push(route);
  }
  return clean;
}
function serializeWitnesses(routes){
  // Neon HTTP encodes JS arrays as PostgreSQL array parameters, not JSONB.
  // Send canonical JSON text for this one explicitly typed jsonb placeholder.
  return JSON.stringify(cleanWitnesses(routes,invalid));
}
function parameters(statement,args){
  if(!counts.has(statement))throw invalid();
  const values=denseArray(args,counts.get(statement),counts.get(statement),invalid),params=[];
  for(let i=0;i<values.length;i++){
    const value=values[i];
    if(statement===V2_SQL.publish&&i===8){params.push(serializeWitnesses(value));continue;}
    if(typeof value!=="string"||value.length===0||value.length>512||/[\u0000-\u001f\u007f]/.test(value))throw invalid();
    params.push(value);
  }
  if(providerStatements.has(statement)){
    if(!token(params[0])||!token(params[1])||!uuid(params[2])||!token(params[3]))throw invalid();
    if((statement===V2_SQL.claimProviderBound||statement===V2_SQL.claimReconcilableProviderBound)&&(
      params[4]!=="conifer"||!params.slice(5,9).every(token)||params[9]!=="paid"||
      !positiveNano(params[10])||params[10]!==params[11]||!token(params[12])||!providerKey(params[13])||!nativeModel(params[14])
    ))throw invalid();
    if([V2_SQL.claimReconcilableProviderBound,V2_SQL.grantReconcilableProviderBound,V2_SQL.bindReconcilableProviderRequest,V2_SQL.lookupReconcilableProviderRequest,V2_SQL.settleReconcilableProviderBound].includes(statement)&&!params.slice(-2).every(token))throw invalid();
    if((statement===V2_SQL.bindProviderRequest||statement===V2_SQL.bindReconcilableProviderRequest)&&(params[4]!=="conifer"||!token(params[5])||!providerKey(params[6])||!providerRequest(params[7])))throw invalid();
    if((statement===V2_SQL.settleProviderBound||statement===V2_SQL.settleReconcilableProviderBound)&&(
      params[4]!=="conifer"||!token(params[5])||!providerKey(params[6])||!providerRequest(params[7])||
      !nativeModel(params[8])||!token(params[9])||!positiveNano(params[10])||params[10]!==params[11]||
      params[12]!=="succeeded"||!params.slice(13,17).every(token)
    ))throw invalid();
  }
  return params;
}
const results=new Map([
  [V2_SQL.claim,new Set(["invalid","provider_unenrolled","unenrolled","conflict","duplicate","provider_budget","provider_availability","provider_capacity","budget"])],
  [V2_SQL.grant,new Set(["not_reserved"])],
  [V2_SQL.settle,new Set(["invalid","unresolved","conflict","settled"])],
  [V2_SQL.claimReconcilableProviderBound,new Set(["invalid","provider_unenrolled","unenrolled","conflict","duplicate","provider_budget","provider_availability","provider_capacity","budget"])],
  [V2_SQL.claimProviderBound,new Set(["invalid","provider_unenrolled","unenrolled","conflict","duplicate","provider_budget","provider_availability","provider_capacity","budget"])],
  [V2_SQL.grantReconcilableProviderBound,new Set(["not_reserved"])],
  [V2_SQL.bindReconcilableProviderRequest,new Set(["unresolved","conflict","bound"])],
  [V2_SQL.settleReconcilableProviderBound,new Set(["invalid","unresolved","conflict","settled"])],
  [V2_SQL.grantProviderBound,new Set(["not_reserved"])],
  [V2_SQL.bindProviderRequest,new Set(["unresolved","conflict","bound"])],
  [V2_SQL.settleProviderBound,new Set(["invalid","unresolved","conflict","settled"])],
  [V2_SQL.logicalClaim,new Set(["claimed","duplicate","conflict","unenrolled","unresolved","invalid"])],
  [V2_SQL.publish,new Set(["published","invalid","unenrolled","stale","identity_conflict"])],
]);
const revisionText=v=>typeof v==="string"&&/^(0|[1-9][0-9]{0,15})$/.test(v)&&integer(Number(v),0,Number.MAX_SAFE_INTEGER);
const textField=name=>[name,25];
const resultColumns=new Map([
  [V2_SQL.runtimeCohort,["scope","providerAccount","authority"].map(textField)],
  [V2_SQL.lookup,[textField("attempt"),textField("quoteDigest"),textField("state"),["dispatchGranted",16]]],
  [V2_SQL.lookupConiferReconciliation,reconciliationFields.map(textField)],
  [V2_SQL.lookupReconcilableProviderRequest,["provider_request_id","authority","provider_account","expected_key_id"].map(textField)],
  [V2_SQL.lookupProviderRequest,["provider_request_id","authority","provider_account","expected_key_id"].map(textField)],
  [V2_SQL.restore,[...['publicationRevision','bindingRevision','snapshotId','commitmentKeyId','commitmentKeyCheck'].map(textField),["routeWitnesses",3802]]],
]);
function checkedResult(statement,params,result){
  const columns=resultColumns.get(statement)??[textField("result")];
  if(!result||typeof result!=="object")throw unavailable();
  const fields=denseArray(Object.getOwnPropertyDescriptor(result,"fields")?.value,columns.length,columns.length,unavailable);
  for(let i=0;i<fields.length;i++){
    const f=fields[i];
    if(!f||typeof f!=="object"||Object.getOwnPropertyDescriptor(f,"name")?.value!==columns[i][0]||Object.getOwnPropertyDescriptor(f,"dataTypeID")?.value!==columns[i][1])throw unavailable();
  }
  return checkedRows(statement,params,Object.getOwnPropertyDescriptor(result,"rows")?.value);
}
function checkedRows(statement,params,rows){
  const optional=statement===V2_SQL.runtimeCohort||statement===V2_SQL.lookup||statement===V2_SQL.restore||statement===V2_SQL.lookupProviderRequest||statement===V2_SQL.lookupReconcilableProviderRequest||statement===V2_SQL.lookupConiferReconciliation;
  const clean=denseArray(rows,optional?0:1,1,unavailable);
  if(!clean.length)return clean;
  if(statement===V2_SQL.runtimeCohort){const row=record(clean[0],["scope","providerAccount","authority"],unavailable);if(!Object.values(row).every(token))throw unavailable();return [row];}
  if(statement===V2_SQL.lookup){
    const row=record(clean[0],["attempt","quoteDigest","state","dispatchGranted"],unavailable);
    if(!uuid(row.attempt)||!token(row.quoteDigest)||row.quoteDigest!==params[2]||typeof row.dispatchGranted!=="boolean"||
       !["held","succeeded","failed_known","refused_before_dispatch"].includes(row.state)||
       (row.state==="refused_before_dispatch"&&row.dispatchGranted)||(row.state!=="held"&&row.state!=="refused_before_dispatch"&&!row.dispatchGranted))throw unavailable();
    return [row];
  }
  if(statement===V2_SQL.lookupConiferReconciliation){
    const target=parseConiferReconciliationTarget({scope:params[0],operationHash:params[1],attempt:params[2],quoteDigest:params[3]});
    const row=parseConiferReconciliationRecord(clean[0],target);
    if(!row)throw unavailable();
    return [row];
  }
  if(statement===V2_SQL.lookupProviderRequest||statement===V2_SQL.lookupReconcilableProviderRequest){
    const row=record(clean[0],["provider_request_id","authority","provider_account","expected_key_id"],unavailable);
    if(!providerRequest(row.provider_request_id)||row.authority!=="conifer"||!token(row.provider_account)||!providerKey(row.expected_key_id))throw unavailable();
    return [row];
  }
  if(statement===V2_SQL.restore){
    const row=record(clean[0],["publicationRevision","bindingRevision","snapshotId","commitmentKeyId","commitmentKeyCheck","routeWitnesses"],unavailable);
    row.routeWitnesses=cleanWitnesses(row.routeWitnesses,unavailable);
    if(!revisionText(row.publicationRevision)||!revisionText(row.bindingRevision)||!token(row.commitmentKeyId)||!token(row.commitmentKeyCheck)||
      (row.publicationRevision==="0"?(row.snapshotId!==null||row.bindingRevision!=="0"||row.routeWitnesses.length!==0):!token(row.snapshotId)))throw unavailable();
    return [row];
  }
  const row=record(clean[0],["result"],unavailable);
  if(typeof row.result!=="string"||(!results.get(statement)?.has(row.result)&&
    !((statement===V2_SQL.claim||statement===V2_SQL.grant||statement===V2_SQL.claimProviderBound||statement===V2_SQL.claimReconcilableProviderBound||statement===V2_SQL.grantReconcilableProviderBound||statement===V2_SQL.grantProviderBound)&&uuid(row.result)&&row.result===params[2])))throw unavailable();
  return [row];
}
const ROLE_MODES=Object.freeze({
  "isolated-conifer-runtime-v1":Object.freeze({login:"gw_v2_runtime",statements:new Set([V2_SQL.runtimeCohort,V2_SQL.logicalClaim,V2_SQL.claimReconcilableProviderBound,V2_SQL.grantReconcilableProviderBound,V2_SQL.bindReconcilableProviderRequest,V2_SQL.lookup,V2_SQL.lookupReconcilableProviderRequest,V2_SQL.settle,V2_SQL.settleReconcilableProviderBound,V2_SQL.restore])}),
  "isolated-conifer-publisher-v1":Object.freeze({login:"gw_v2_publisher",statements:new Set([V2_SQL.publish,V2_SQL.restore])}),
  "isolated-conifer-reconciler-v1":Object.freeze({login:"gw_v2_reconciler",statements:new Set([V2_SQL.lookupConiferReconciliation,V2_SQL.settleReconcilableProviderBound])}),
});
function roleConnectionValid(value,role){
  if(!connectionValid(value))return false;
  try{
    const u=new URL(value);
    if(u.username!==role||u.port&&u.port!=="5432"||!u.hostname.endsWith(".neon.tech")||u.hostname==="neon.tech"||!/^\/[A-Za-z0-9_.-]+$/.test(u.pathname))return false;
    const seen=new Set();
    for(const [name,v] of u.searchParams){
      if(seen.has(name)||!((name==="sslmode"&&["require","verify-full"].includes(v))||(name==="channel_binding"&&v==="require")))return false;
      seen.add(name);
    }
    return true;
  }catch{return false;}
}
function connectionValid(value){
  if(typeof value!=="string"||value.length>4096)return false;
  try{const u=new URL(value);return ["postgres:","postgresql:"].includes(u.protocol)&&!!u.username&&!!u.password&&!!u.hostname&&u.pathname.length>1&&!u.hash;}catch{return false;}
}
/** All calls are independent Neon HTTP single-statement requests. The SQL
 * functions own their atomic transaction; role-side statement/lock timeouts
 * are required separately. A transport timeout never implies SQL rollback.
 * No client-abort signal is used for receipts or publication reconciliation.
 */
function createExecutor({enabled,connectionString,timeoutMs=3000,maxInflight=4,role}={}){
  if(enabled!==true)return null;
  if(!(role?roleConnectionValid(connectionString,role.login):connectionValid(connectionString))||!integer(timeoutMs,100,10000)||!integer(maxInflight,1,4))throw unavailable();
  let sql;
  try{sql=neon(connectionString);}catch{throw unavailable();}
  let inflight=0;
  async function query(statement,args,{cleanup}={}){
    if(cleanup!==undefined&&typeof cleanup?.track!=="function")throw invalid();
    const params=parameters(statement,args);
    if(role&&!role.statements.has(statement))throw invalid();
    const wireStatement=role?isolatedRoleStatement(statement):statement;
    if(inflight>=maxInflight)throw unavailable();
    inflight++;
    const controller=new AbortController(),deadline=Date.now()+timeoutMs;
    let timer;
    const timedOut=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(unavailable());},timeoutMs);});
    // NeonQueryPromise is a thenable that executes on each assimilation.
    // Convert it to one native Promise exactly once, then retain this single
    // underlying I/O ownership until it actually settles, even after timeout.
    const work=Promise.resolve().then(()=>sql.query(wireStatement,params,{fullResults:true,fetchOptions:{signal:controller.signal,redirect:"manual"}})).then(result=>{
      const checked=checkedResult(statement,params,result);
      if(JSON.stringify(checked).length>MAX_RESULT||Date.now()>=deadline)throw unavailable();
      return checked;
    },()=>{throw unavailable();}).finally(()=>{inflight--;clearTimeout(timer);});
    // A caller's ingress envelope must retain the actual underlying I/O,
    // not merely this timeout-racing query Promise.
    cleanup?.track(work);
    try{return await Promise.race([work,timedOut]);}catch{throw unavailable();}
  }
  return Object.freeze({query,...(role?.login==="gw_v2_runtime"?{cohort:async cleanup=>{const rows=await query(V2_SQL.runtimeCohort,[],{cleanup});if(rows.length!==1)throw unavailable();return rows[0];}}:{})});
}
/** Explicit isolated-role executor for trusted admin/worker code only. */
export function createV2DatabaseExecutor({mode,...options}={}){
  if(options.enabled!==true)return null;
  if(typeof mode!=="string"||!Object.hasOwn(ROLE_MODES,mode))throw unavailable();
  return createExecutor({...options,role:ROLE_MODES[mode]});
}
/** Explicit disposable test transport. Not selectable via Worker bindings,
 * HTTP, operator config or the production bootstrap. */
export function createV2FixtureDatabaseExecutor(options){
  return createExecutor({...options,role:undefined});
}
/** Worker accepts ONLY the isolated runtime role. Publisher/reconciliation
 * credentials belong to separately authorized operator processes. */
export function createV2DatabaseExecutorFromBindings(env){
  if(env?.GATEWAY_V2_DATABASE_ENABLED!=="1")return null;
  const mode=env.GATEWAY_V2_DATABASE_ROLE_MODE;
  if(mode!=="isolated-conifer-runtime-v1")throw unavailable();
  const url=env.GATEWAY_V2_DATABASE_URL;
  if(url===env.GATEWAY_METRICS_DATABASE_URL)throw unavailable();
  const read=(v,fallback)=>v===undefined?fallback:typeof v==="string"&&/^[0-9]{1,5}$/.test(v)?Number(v):NaN;
  return createV2DatabaseExecutor({enabled:true,mode,connectionString:url,timeoutMs:read(env.GATEWAY_V2_DATABASE_QUERY_TIMEOUT_MS,3000),maxInflight:read(env.GATEWAY_V2_DATABASE_MAX_INFLIGHT,4)});
}
