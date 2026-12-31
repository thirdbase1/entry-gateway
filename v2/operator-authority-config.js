// Operator-owned private configuration loader. No HTTP input, legacy provider
// environment lookup or public configuration API is accepted here.
import { createHash } from "node:crypto";
import { createTrustedRoutePublicationAuthority,compileTrustedRouteTable } from "./trusted-route-table.js";
const unavailable=()=>Error("invalid_operator_authority_config");
const token=v=>typeof v==="string"&&v.length===64&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==="string"&&v.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const label=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const ref=v=>typeof v==="string"&&/^GATEWAY_V2_PROVIDER_SECRET_[A-Z0-9_]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const MAX_CHUNK=4096,MAX_CHUNKS=16,MAX_CONFIG=MAX_CHUNK*MAX_CHUNKS,MAX_ROUTES=32;
const byteLength=v=>Buffer.byteLength(v,"utf8");
const plain=v=>v!==null&&typeof v==="object"&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>{if(!plain(v)||Object.keys(v).length!==keys.length||!keys.every(k=>Object.hasOwn(v,k)))throw unavailable();return v;};
const array=(v,max)=>{if(!Array.isArray(v)||v.length>max)throw unavailable();return v;};
const clone=v=>structuredClone(v);

/** JSON.parse discards repeated keys. Lexically scan the bounded source first,
 * comparing decoded key strings (including escaped spelling) before parsing.
 * Depth/node bounds apply before object construction; this is not a total
 * runtime-memory guarantee. No source values are echoed in any error. */
export function parseUniqueOperatorJson(raw,maxBytes=MAX_CONFIG){
  if(typeof raw!=="string"||!raw.length||byteLength(raw)>maxBytes)throw unavailable();
  let i=0,nodes=0;
  const ws=()=>{while(i<raw.length&&/[ \t\r\n]/.test(raw[i]))i++;};
  function str(){
    if(raw[i]!=="\"")throw unavailable();const start=i++;
    while(i<raw.length){const c=raw[i++];if(c==="\"")return raw.slice(start,i);if(c==="\\"){if(i>=raw.length)throw unavailable();i++;}else if(c.charCodeAt(0)<32)throw unavailable();}
    throw unavailable();
  }
  function value(depth){
    if(depth>32||++nodes>20000)throw unavailable();ws();const c=raw[i];
    if(c==="{"){
      i++;ws();if(raw[i]==="}"){i++;return;}const keys=new Set();
      for(;;){ws();const key=JSON.parse(str());if(keys.has(key)||["__proto__","prototype","constructor"].includes(key))throw unavailable();keys.add(key);ws();if(raw[i++]!==":")throw unavailable();value(depth+1);ws();const end=raw[i++];if(end==="}")return;if(end!==",")throw unavailable();}
    }
    if(c==="["){i++;ws();if(raw[i]==="]"){i++;return;}for(;;){value(depth+1);ws();const end=raw[i++];if(end==="]")return;if(end!==",")throw unavailable();}}
    if(c==="\""){str();return;}
    const start=i;while(i<raw.length&&!/[ ,\t\r\n}\]]/.test(raw[i]))i++;if(i===start)throw unavailable();
  }
  try{value(0);ws();if(i!==raw.length)throw unavailable();return JSON.parse(raw);}catch{throw unavailable();}
}
function configText(bindings){
  const direct=bindings.GATEWAY_V2_AUTHORITY_CONFIG_JSON,manifestRaw=bindings.GATEWAY_V2_AUTHORITY_CONFIG_MANIFEST_JSON;
  if(direct!==undefined){if(manifestRaw!==undefined||typeof direct!=="string"||byteLength(direct)>MAX_CHUNK)throw unavailable();return direct;}
  const manifest=exact(parseUniqueOperatorJson(manifestRaw,1024),["version","chunks","bytes","sha256"]);
  if(manifest.version!==1||!integer(manifest.chunks,1,MAX_CHUNKS)||!integer(manifest.bytes,1,MAX_CONFIG)||!token(manifest.sha256))throw unavailable();
  const parts=[];let bytes=0;
  for(let i=1;i<=manifest.chunks;i++){
    const part=bindings["GATEWAY_V2_AUTHORITY_PART_"+String(i).padStart(2,"0")];
    if(typeof part!=="string"||!part.length||byteLength(part)>MAX_CHUNK)throw unavailable();bytes+=byteLength(part);if(bytes>manifest.bytes)throw unavailable();parts.push(part);
  }
  const raw=parts.join("");
  if(bytes!==manifest.bytes||byteLength(raw)!==bytes||createHash("sha256").update(raw).digest("hex")!==manifest.sha256)throw unavailable();
  return raw;
}
const bindingFields=["bindingId","providerId","protocol","approvedModels","contextWindow","v2Capabilities","configuredRateMicroUsdPerMillion","ready","providerAccount","credentialGeneration","transportGeneration","nativeRoutes"];
const principal=Object.freeze({authenticated:true,actorId:"operator-worker-authority",scopes:Object.freeze(["provider-routes:read","provider-routes:write"])});
const identityFields=["providerAccount","credentialGeneration","transportGeneration"];

/** Factory registries are code-owned allowlists, not values from the JSON.
 * A contract factory must validate its profile and supply exact provider
 * quote/receipt authority. A bounds factory must establish the supported
 * model/protocol-specific conservative request bound. Neither is inferred. */
export function createOperatorOwnedWorkerAuthoritySource({bindings,contractFactories,boundsFactories}={}){
  if(!bindings||!(contractFactories instanceof Map)||!(boundsFactories instanceof Map))throw unavailable();
  const contracts=new Map(contractFactories),bounds=new Map(boundsFactories);
  return async function load({authorityId,commitmentKeyId,signal}={}){
    if(signal?.aborted||!token(authorityId)||!token(commitmentKeyId))throw unavailable();
    try{
      const config=exact(parseUniqueOperatorJson(configText(bindings)),["version","authorityId","commitmentKeyId","publicationRevision","bindingRevision","enrollments","routes","bindings","aliases","contracts","requestBounds"]);
      if(config.version!==1||config.authorityId!==authorityId||config.commitmentKeyId!==commitmentKeyId||!integer(config.publicationRevision,1,Number.MAX_SAFE_INTEGER)||!integer(config.bindingRevision,1,Number.MAX_SAFE_INTEGER))throw unavailable();
      const enrollments=array(config.enrollments,256),seenKeys=new Set();
      if(!enrollments.length)throw unavailable();
      for(const row of enrollments){exact(row,["credentialHash","scope"]);if(!token(row.credentialHash)||!token(row.scope)||seenKeys.has(row.credentialHash))throw unavailable();seenKeys.add(row.credentialHash);}
      const scopes=new Set(enrollments.map(row=>row.scope));if(scopes.size!==1)throw unavailable();
      const routes=array(config.routes,MAX_ROUTES),registry=new Map(),privateRoutes=new Map(),refs=new Map(),accountGenerations=new Map(),accounts=new Set();
      if(!routes.length)throw unavailable();
      for(const raw of array(config.bindings,MAX_ROUTES)){
        exact(raw,bindingFields);if(!label(raw.bindingId)||registry.has(raw.bindingId)||!identityFields.every(k=>token(raw[k])))throw unavailable();
        accounts.add(raw.providerAccount);
        const nativeRoutes=new Map();
        for(const native of array(raw.nativeRoutes,MAX_ROUTES)){
          if(!plain(native)||!uuid(native.routeId)||privateRoutes.has(native.routeId)||!ref(native.upstreamApiKeyEnv)||native.upstreamApiKeyEnv!=="GATEWAY_V2_PROVIDER_SECRET_"+raw.credentialGeneration.toUpperCase()||!integer(native.revision,1,Number.MAX_SAFE_INTEGER))throw unavailable();
          const credentialRef=native.upstreamApiKeyEnv,canonical=JSON.stringify([raw.providerAccount,raw.credentialGeneration]);
          if((refs.has(credentialRef)&&refs.get(credentialRef)!==canonical)||(accountGenerations.has(canonical)&&accountGenerations.get(canonical)!==credentialRef))throw unavailable();
          refs.set(credentialRef,canonical);accountGenerations.set(canonical,credentialRef);
          privateRoutes.set(native.routeId,{native,binding:raw,credentialRef});nativeRoutes.set(native.routeId,native);
        }
        const {bindingId,nativeRoutes:_raw,...binding}=raw;
        registry.set(bindingId,{...binding,nativeRoutes});
      }
      if(accounts.size!==1)throw unavailable();
      const aliasesByModel=new Map();
      for(const row of array(config.aliases,MAX_ROUTES)){exact(row,["modelId","aliases"]);if(typeof row.modelId!=="string"||aliasesByModel.has(row.modelId))throw unavailable();aliasesByModel.set(row.modelId,array(row.aliases,64));}
      if(privateRoutes.size!==routes.length||routes.some(r=>!privateRoutes.has(r.routeId)))throw unavailable();
      for(const b of registry.values())if(!b.nativeRoutes.size||!Array.isArray(b.approvedModels)||b.approvedModels.length!==b.nativeRoutes.size||b.approvedModels.some(m=>!m||!b.nativeRoutes.has(m.routeId)))throw unavailable();
      const operatorPolicy={version:1,enrollments:clone(enrollments).sort((a,b)=>a.credentialHash.localeCompare(b.credentialHash)),contracts:clone(config.contracts).sort((a,b)=>a.routeId.localeCompare(b.routeId)),requestBounds:clone(config.requestBounds)};
      const input={principal,publication:{revision:config.publicationRevision,bindingRevision:config.bindingRevision,routes},bindings:registry,bindingRevision:config.bindingRevision,aliasesByModel,operatorPolicy};
      // Use the actual compiler for canonical private route validation; this
      // local witness is NOT trusted publication or dispatch authority.
      const issued=createTrustedRoutePublicationAuthority().publish(input);
      if(!issued.ok)throw unavailable();
      const table=compileTrustedRouteTable({principal,publicationWitness:issued.publicationWitness});
      if(!table.ok)throw unavailable();
      const routeSpecs=new Map(),keyIds=new Map();
      for(const spec of array(config.contracts,MAX_ROUTES)){
        exact(spec,["routeId","contractId","profile"]);
        const f=contracts.get(spec.contractId),route=privateRoutes.get(spec.routeId),draft=routes.find(r=>r.routeId===spec.routeId);
        if(!uuid(spec.routeId)||routeSpecs.has(spec.routeId)||!route||!draft||typeof f?.validate!=="function"||typeof f?.create!=="function"||!plain(spec.profile))throw unavailable();
        const profile=f.validate(clone(spec.profile),{native:clone(route.native),providerAccount:route.binding.providerAccount,credentialGeneration:route.binding.credentialGeneration,transportGeneration:route.binding.transportGeneration});
        if(!plain(profile))throw unavailable();
        const expectedKeyId=profile.expectedKeyId??null;
        if(expectedKeyId!==null&&(typeof expectedKeyId!=="string"||!/^key_[A-Z0-9]{26}$/.test(expectedKeyId)))throw unavailable();
        if(keyIds.has(route.credentialRef)&&keyIds.get(route.credentialRef)!==expectedKeyId)throw unavailable();keyIds.set(route.credentialRef,expectedKeyId);
        routeSpecs.set(spec.routeId,{factory:f,profile:clone(profile),route,draft});
      }
      if(routes.some(r=>r.enabled&&!routeSpecs.has(r.routeId))||!routes.some(r=>r.enabled))throw unavailable();
      const boundsSpec=exact(config.requestBounds,["id","profile"]),boundsFactory=bounds.get(boundsSpec.id);
      if(typeof boundsFactory!=="function"||!plain(boundsSpec.profile))throw unavailable();
      const requestBounds=boundsFactory(clone(boundsSpec.profile),{routes:routes.map(r=>({modelId:r.modelId,protocol:r.protocol,enabled:r.enabled,contextWindow:privateRoutes.get(r.routeId).binding.contextWindow})),aliasesByModel:clone(aliasesByModel)});
      if(typeof requestBounds!=="function")throw unavailable();
      // The runtime separately restores the current committed keyed witness.
      // Exact candidate identity includes its private UUID and snapshot ID.
      function resolve(identity){
        const spec=routeSpecs.get(identity?.routeId);
        if(!spec||!spec.draft.enabled||identity.snapshotId!==table.snapshotId||identity.routeRevision!==spec.route.native.revision||identity.modelId!==spec.draft.modelId||identity.protocol!==spec.route.native.protocol||identity.adapterId!==spec.route.native.v2Capabilities.adapterId||!identityFields.every(k=>identity[k]===spec.route.binding[k]))throw unavailable();
        return spec;
      }
      return Object.freeze({authorityId,commitmentKeyId,cohort:Object.freeze({scope:[...scopes][0],providerAccount:[...accounts][0]}),enrollments:Object.freeze(clone(enrollments).map(row=>Object.freeze(row))),loadPublishedInput:async()=>clone(input),requestBounds,
        async resolveContract(identity){const spec=resolve(identity);return spec.factory.create({identity,profile:clone(spec.profile)});},
        async resolveCredential({credentialRef,identity,expectedKeyId}){
          const spec=resolve(identity);
          if(credentialRef!==spec.route.credentialRef||expectedKeyId!==spec.profile.expectedKeyId)throw unavailable();
          // Read only the exact preapproved dedicated binding at dispatch,
          // never legacy process.env, arbitrary names or all Worker secrets.
          const credential=bindings[credentialRef];
          if(typeof credential!=="string"||!credential.length||credential.length>8192||!/^[\x21-\x7e]+$/.test(credential))throw unavailable();
          return {providerAccount:identity.providerAccount,credentialGeneration:identity.credentialGeneration,transportGeneration:identity.transportGeneration,credential,...(expectedKeyId===undefined?{}:{expectedKeyId})};
        },
      });
    }catch{throw unavailable();}
  };
}
