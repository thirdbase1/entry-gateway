// Staged internal compiler. Caller supplies independently authenticated,
// atomically published control-plane state and a server-owned binding registry.
// No environment reads, key resolution, database access, provider calls, or
// publication/dispatch authority are established by this module.
import { createHash, createHmac } from "node:crypto";
import { readProviderRouteDraft } from "./admin-provider-config.js";
import { parseLogicalModelCatalog } from "./logical-model-catalog.js";
import { selectCompatibleProviderRoutes, prepareCapabilityBoundRequest } from "./provider-capability-contract.js";
import { PROVIDER_CAPABILITY_FEATURES } from "./provider-capability-declaration.js";

const token=value=>typeof value==="string" && /^[0-9a-f]{64}$/.test(value);
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const digest=(domain,value)=>createHash("sha256").update(JSON.stringify(["gateway-v2-published-route-v1",domain,value])).digest("hex");
const fail=code=>Object.freeze({ok:false,code});
const profile=cap=>JSON.stringify([cap.version,cap.adapterId,cap.maxOutputTokens,...PROVIDER_CAPABILITY_FEATURES.map(k=>cap[k]),[...cap.cache].sort()]);
const flatKeys=["input","output","cache_read","cache_write"];
const costsFrom=rate=>({input:rate.input/1e6,output:rate.output/1e6,cache_read:rate.cacheRead/1e6,cache_write:rate.cacheWrite/1e6});
const matchesCosts=(native,expected)=>native.cost && Object.keys(native.cost).length===flatKeys.length &&
  flatKeys.every(key=>Object.hasOwn(native.cost,key)&&native.cost[key]===expected[key]) &&
  native.pricing_schedule===undefined && (native.billingMultiplier===undefined||native.billingMultiplier===1);

const INVALID=Symbol("invalid");
const ownData=(object,key)=>{
  if(!object||typeof object!=="object")return INVALID;
  const descriptor=Object.getOwnPropertyDescriptor(object,key);
  return descriptor && Object.hasOwn(descriptor,"value") ? descriptor.value : INVALID;
};
function jsonData(value,depth=0,budget={nodes:0}) {
  if(++budget.nodes>50000||depth>64)return false;
  if(value===null||typeof value==="string"||typeof value==="boolean")return true;
  if(typeof value==="number")return Number.isFinite(value);
  if(!value||typeof value!=="object")return false;
  const array=Array.isArray(value);
  if(Object.getPrototypeOf(value)!==(array?Array.prototype:Object.prototype))return false;
  const keys=Reflect.ownKeys(value);
  if(array && keys.length!==value.length+1)return false;
  for(const key of keys) {
    if(array&&key==="length")continue;
    if(typeof key!=="string"||(array&&(!/^(0|[1-9][0-9]*)$/.test(key)||Number(key)>=value.length)))return false;
    const d=Object.getOwnPropertyDescriptor(value,key);
    if(!d?.enumerable||!Object.hasOwn(d,"value")||!jsonData(d.value,depth+1,budget))return false;
  }
  return true;
}
const cloneJson=v=>{if(!jsonData(v))throw Error("invalid_data_descriptor");return structuredClone(v);};
const mapData=v=>v instanceof Map&&Object.getPrototypeOf(v)===Map.prototype&&Reflect.ownKeys(v).length===0;
function authorizedPrincipal(input,write=false) {
  try {
    const principal=ownData(input,"principal");
    // Only read declared authorization descriptors. No private publication
    // or binding data has been inspected at this point.
    const projected={authenticated:ownData(principal,"authenticated"),actorId:ownData(principal,"actorId"),scopes:ownData(principal,"scopes")};
    if(!jsonData(projected)||!Array.isArray(projected.scopes)||(write&&!projected.scopes.includes("provider-routes:write")))return null;
    return readProviderRouteDraft({principal:projected,snapshot:{revision:0,routes:[]},bindings:new Map(),bindingRevision:0}).ok?cloneJson(projected):null;
  } catch {return null;}
}
const keysOfBinding=["providerId","protocol","approvedModels","contextWindow","v2Capabilities","configuredRateMicroUsdPerMillion","ready","providerAccount","credentialGeneration","transportGeneration"];
const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const witnessData=new WeakMap();

/** Capture the actual private route definitions by own JSON data descriptors.
 * Undeclared fields on binding objects are neither enumerated nor cloned. */
function capture(input,principal) {
  const publication=ownData(input,"publication"),bindings=ownData(input,"bindings"),bindingRevision=ownData(input,"bindingRevision");
  let aliasesByModel=ownData(input,"aliasesByModel");
  let operatorPolicy=ownData(input,"operatorPolicy");
  if(operatorPolicy===INVALID&&!Object.hasOwn(input,"operatorPolicy"))operatorPolicy=null;
  else if(!operatorPolicy||Object.getPrototypeOf(operatorPolicy)!==Object.prototype||!jsonData(operatorPolicy)||Buffer.byteLength(JSON.stringify(operatorPolicy),"utf8")>65536)return fail("invalid_operator_policy");
  else operatorPolicy=cloneJson(operatorPolicy);
  if(aliasesByModel===INVALID && !Object.hasOwn(input,"aliasesByModel"))aliasesByModel=new Map();
  if(!jsonData(publication)||!publication||typeof publication!=="object"||Object.keys(publication).length!==3||!Object.hasOwn(publication,"routes")||!Array.isArray(publication.routes)||!integer(publication?.revision)||!integer(publication?.bindingRevision)||
    !integer(bindingRevision)||publication.bindingRevision!==bindingRevision||
    !mapData(bindings)||!mapData(aliasesByModel))return fail("stale_or_invalid_publication");
  if(bindings.size>256||aliasesByModel.size>256)return fail("invalid_published_routes");
  const selectedByBinding=new Map();
  for(const route of publication.routes){
    if(!route||typeof route.bindingId!=="string"||typeof route.routeId!=="string")return fail("invalid_published_routes");
    if(!selectedByBinding.has(route.bindingId))selectedByBinding.set(route.bindingId,new Set());
    selectedByBinding.get(route.bindingId).add(route.routeId);
  }
  const clonedBindings=new Map();
  for(const [id,b] of bindings) {
    if(typeof id!=="string")return fail("invalid_published_routes");
    const projected={};
    for(const key of keysOfBinding) {
      const value=ownData(b,key);
      if(value===INVALID)return fail(["providerAccount","credentialGeneration","transportGeneration"].includes(key)?"unbound_private_route":"invalid_published_routes");
      projected[key]=cloneJson(value);
    }
    projected.nativeRoutes=new Map();
    const selected=selectedByBinding.get(id);
    if(selected?.size){
      const nativeRoutes=ownData(b,"nativeRoutes");
      if(!mapData(nativeRoutes)||nativeRoutes.size>256)return fail("unbound_private_route");
      for(const routeId of selected){
        if(!nativeRoutes.has(routeId))return fail("unbound_private_route");
        projected.nativeRoutes.set(routeId,cloneJson(nativeRoutes.get(routeId)));
      }
    }
    clonedBindings.set(id,projected);
  }
  const clonedAliases=new Map();
  for(const [model,aliases] of aliasesByModel) {
    if(typeof model!=="string")return fail("unknown_alias_model");
    clonedAliases.set(model,cloneJson(aliases));
  }
  return {ok:true,data:{principal,publication:cloneJson(publication),bindings:clonedBindings,bindingRevision,aliasesByModel:clonedAliases,operatorPolicy}};
}

function revisionsOf(data){
  const bindingMeta=[...data.bindings].map(([id,b])=>[id,Object.fromEntries(keysOfBinding.map(key=>[key,b[key]]))]).sort(([a],[b])=>a.localeCompare(b));
  const exactRoutes=new Map();
  const operatorPolicyStable=data.operatorPolicy===null?null:stable(data.operatorPolicy);
  // Only the declared routes validated by compileCaptured become publication
  // witnesses. Retired UUIDs remain in the issuer's separate history.
  for(const route of data.publication.routes){
    const b=data.bindings.get(route.bindingId);
    const approved=b.approvedModels.find(a=>a.routeId===route.routeId&&a.modelId===route.modelId);
    const native=b.nativeRoutes.get(route.routeId);
    const nativeDefinition=Object.fromEntries(Object.entries(native).filter(([k])=>k!=="revision"));
    exactRoutes.set(approved.routeId,{routeRevision:approved.revision,providerAccount:b.providerAccount,
      credentialGeneration:b.credentialGeneration,transportGeneration:b.transportGeneration,bindingId:route.bindingId,
      // Private comparison only: raw target and credential reference never
      // enter a public digest, response, log, or persistent metadata.
      native:stable(nativeDefinition),operatorPolicyStable,
      transport:stable(Object.fromEntries(["protocol","upstreamBaseURL","upstreamModel","upstreamApiKeyEnv","upstreamPath","authStyle","anthropicVersion"].filter(k=>Object.hasOwn(native,k)).map(k=>[k,native[k]])))});
  }
  return {bindingMeta:stable(data.operatorPolicy===null?bindingMeta:[bindingMeta,data.operatorPolicy]),exactRoutes};
}

/** Process-local staged publisher witness. One authority instance per trusted
 * publication source; real authentication, durable CAS and immutable native
 * binding generation storage remain external prerequisites. */
export function createTrustedRoutePublicationAuthority({privateCommitmentKey}={}) {
  if(privateCommitmentKey!==undefined&&(!(privateCommitmentKey instanceof Uint8Array)||privateCommitmentKey.byteLength!==32))throw Error("invalid_private_commitment_key");
  const key=privateCommitmentKey===undefined?null:Buffer.from(privateCommitmentKey);
  const privateCommitment=(domain,value)=>createHmac("sha256",key).update(JSON.stringify(["entry-v2-private-route-witness",domain,value])).digest("hex");
  let current=null;
  const historicalRoutes=new Map(),transportGenerations=new Map(),credentialGenerations=new Map();
  return Object.freeze({
    publish(input) {
      const principal=authorizedPrincipal(input,true);
      if(!principal)return fail("forbidden");
      try {
        const captured=capture(input,principal);
        if(!captured.ok)return captured;
        const data=captured.data, compiled=compileCaptured(data);
        if(!compiled.ok)return compiled;
        const next=revisionsOf(data);
        const publicationRevision=data.publication.revision,bindingRevision=data.bindingRevision;
        if(current&&(publicationRevision<current.publicationRevision||bindingRevision<current.bindingRevision))
          return fail("stale_publication");
        if(current&&bindingRevision===current.bindingRevision&&next.bindingMeta!==current.bindingMeta)
          return fail("binding_revision_conflict");
        for(const [id,value] of next.exactRoutes){
          const prior=historicalRoutes.get(id);
          if(prior){
            if(value.routeRevision<prior.routeRevision)return fail("route_revision_conflict");
            const nativeChanged=value.native!==prior.native||value.operatorPolicyStable!==prior.operatorPolicyStable;
            const transportChanged=value.transport!==prior.transport;
            const scopeChanged=value.providerAccount!==prior.providerAccount||value.credentialGeneration!==prior.credentialGeneration||value.bindingId!==prior.bindingId;
            if((nativeChanged||scopeChanged||value.transportGeneration!==prior.transportGeneration)&&value.routeRevision<=prior.routeRevision)return fail("route_revision_conflict");
            if(transportChanged&&value.transportGeneration===prior.transportGeneration)return fail("transport_generation_conflict");
            if((nativeChanged||scopeChanged||value.transportGeneration!==prior.transportGeneration||value.routeRevision!==prior.routeRevision)&&current&&bindingRevision<=current.bindingRevision)
              return fail("binding_revision_conflict");
          }
          const seenGeneration=transportGenerations.get(id)?.get(value.transportGeneration);
          if(seenGeneration!==undefined&&(seenGeneration!==value.transport||prior?.transportGeneration!==value.transportGeneration))return fail("transport_generation_conflict");
          if(prior&&prior.credentialGeneration!==value.credentialGeneration&&credentialGenerations.get(id)?.has(value.credentialGeneration))return fail("credential_generation_conflict");
        }
        const signature=stable([data.publication,[...data.aliasesByModel].sort(([a],[b])=>a.localeCompare(b)),data.operatorPolicy]);
        if(current&&publicationRevision===current.publicationRevision){
          if(bindingRevision!==current.bindingRevision||signature!==current.signature||compiled.snapshotId!==current.snapshotId)
            return fail("publication_revision_conflict");
          return current.result;
        }
        const publicationWitness=Object.freeze({});
        witnessData.set(publicationWitness,data);
        // Commit the bounded private policy once; incorporating its token in
        // each route commitment avoids reserializing a shared enrollment list
        // for every route. Legacy policy-absent witnesses remain exact.
        const policyCommitment=key&&data.operatorPolicy!==null?privateCommitment("operator-policy",stable(data.operatorPolicy)):null;
        const routeWitnesses=Object.freeze([...next.exactRoutes].sort(([a],[b])=>a.localeCompare(b)).map(([routeId,v])=>Object.freeze({
          routeId,routeRevision:v.routeRevision,providerAccount:v.providerAccount,credentialGeneration:v.credentialGeneration,transportGeneration:v.transportGeneration,
          ...(key?{bindingCommitment:privateCommitment("binding",[routeId,v.bindingId,v.providerAccount,v.credentialGeneration,v.transportGeneration,v.native,...(policyCommitment===null?[]:[policyCommitment])]),transportCommitment:privateCommitment("transport",[routeId,v.transport])}:{})})));
        const result=Object.freeze({ok:true,publicationWitness,snapshotId:compiled.snapshotId,publicationRevision,bindingRevision,routeWitnesses});
        for(const [id,value] of next.exactRoutes){
          historicalRoutes.set(id,value);
          if(!transportGenerations.has(id))transportGenerations.set(id,new Map());
          transportGenerations.get(id).set(value.transportGeneration,value.transport);
          if(!credentialGenerations.has(id))credentialGenerations.set(id,new Set());
          credentialGenerations.get(id).add(value.credentialGeneration);
        }
        if(current)witnessData.delete(current.result.publicationWitness);
        current={publicationRevision,bindingRevision,signature,snapshotId:compiled.snapshotId,bindingMeta:next.bindingMeta,result};
        return result;
      } catch{return fail("invalid_private_route_table");}
    },
  });
}

// Dormant exact compiler identity, not a durable restore, current scope,
// account enrollment or permission to use a provider. A compiled table
// remains pinned even when its issuer replaces the original witness; this
// matcher, however, accepts only a still-issued exact witness.
const compiledWitnesses=new WeakMap();
export function matchesCompiledPublicationWitness(table,witness){
  return compiledWitnesses.has(table)&&compiledWitnesses.get(table)===witness&&witnessData.has(witness);
}
/** Compile only a handle issued by the staged publication authority. */
export function compileTrustedRouteTable(input={}) {
  const principal=authorizedPrincipal(input);
  if(!principal)return fail("forbidden");
  const witness=ownData(input,"publicationWitness"),data=witnessData.get(witness);
  if(!data)return fail("unissued_publication_witness");
  const table=compileCaptured(data);
  if(table.ok)compiledWitnesses.set(table,witness);
  return table;
}

function compileCaptured({principal,publication,bindings,bindingRevision,aliasesByModel}) {
  try {
    const trustedBindings=new Map([...bindings].map(([id,b])=>[id,Object.fromEntries(keysOfBinding.slice(0,7).map(k=>[k,b[k]]))]));
    const aliases=aliasesByModel;
    const snapshot={revision:publication.revision,routes:publication.routes};
    const card=readProviderRouteDraft({principal,snapshot,bindings:trustedBindings,bindingRevision});
    if(!card.ok) return fail(card.code==="forbidden"?"forbidden":"invalid_published_routes");

    const nativeModels=new Map(),privateExact=new Map();
    for(const r of card.routes) {
      const binding=trustedBindings.get(r.bindingId);
      const privateBinding=bindings.get(r.bindingId);
      const native=privateBinding?.nativeRoutes instanceof Map ? privateBinding.nativeRoutes.get(r.routeId) : undefined;
      if(!binding||!token(privateBinding?.providerAccount)||!token(privateBinding?.credentialGeneration)||!token(privateBinding?.transportGeneration)||!native||
        native.routeId!==r.routeId||native.revision!==r.routeRevision||native.provider!==r.providerId||
        native.protocol!==r.protocol||native.context_window!==binding.contextWindow||
        !native.v2Capabilities||profile(native.v2Capabilities)!==profile(binding.v2Capabilities)||
        (r.enabled&&(!r.ready||native.enabled===false))) return fail("unbound_private_route");
      // The admin draft supports a flat price profile. Do not silently drop
      // scheduled/context tiers, cache rates, or a multiplier absent from it.
      if(!matchesCosts(native,costsFrom(r.configuredRateMicroUsdPerMillion))) return fail("unbound_tariff");
      // Validate the original binding-owned route before copying or applying
      // admin restrictions. It must itself be a canonical strict route.
      parseLogicalModelCatalog({version:1,models:[{id:r.modelId,routes:[native]}]});
      if(!nativeModels.has(r.modelId)) nativeModels.set(r.modelId,{id:r.modelId,aliases:aliases.get(r.modelId)??[],routes:[]});
      nativeModels.get(r.modelId).routes.push({...native,priority:r.priority,weight:r.weight,enabled:r.enabled,v2Capabilities:r.v2Capabilities});
      privateExact.set(r.routeId,Object.freeze({providerAccount:privateBinding.providerAccount,credentialGeneration:privateBinding.credentialGeneration,transportGeneration:privateBinding.transportGeneration,bindingId:r.bindingId,routeRevision:r.routeRevision}));
    }
    if([...aliases.keys()].some(model=>!nativeModels.has(model))) return fail("unknown_alias_model");
    // Canonical parser owns validation, route identity and alias ambiguity.
    const catalog=parseLogicalModelCatalog({version:1,models:[...nativeModels.values()]});
    const selectionIdentity=digest("publication",[snapshot.revision,bindingRevision,
      card.routes.map(r=>[r.routeId,r.routeRevision,r.modelId,r.providerId,r.protocol,r.enabled,r.priority,r.weight,profile(r.v2Capabilities),r.configuredRateMicroUsdPerMillion,
        privateExact.get(r.routeId).providerAccount,privateExact.get(r.routeId).credentialGeneration,privateExact.get(r.routeId).transportGeneration]),
      [...nativeModels.values()].map(m=>[m.id,m.aliases])]);
    const handles=new WeakMap(), issuedSelections=new WeakSet();
    function select(input) {
      let selection;
      try{selection=selectCompatibleProviderRoutes({...input,registry:catalog});}catch{return fail("invalid_route_selection");}
      if(!selection.ok) return selection;
      const candidates=selection.candidates.map(candidate=>{
        const binding=privateExact.get(candidate.route.evidenceRouteId);
        const evidence=candidate.tariff.evidence;
        const route=digest("route",evidence.route_identity);
        const revision=digest("revision",[evidence.revision,bindingRevision,binding.providerAccount,binding.credentialGeneration,binding.transportGeneration,candidate.adapterId,profile(candidate.route.v2Capabilities)]);
        const tariff=digest("tariff",evidence.tariff_identity);
        const healthKey=digest("health",[route,revision,binding.providerAccount]);
        const identity=Object.freeze({snapshotId:selectionIdentity,routeId:candidate.route.evidenceRouteId,route,revision,tariff,healthKey,providerAccount:binding.providerAccount,credentialGeneration:binding.credentialGeneration,transportGeneration:binding.transportGeneration,
          routeRevision:binding.routeRevision,modelId:candidate.route.id,publicModel:candidate.publicModel,protocol:candidate.route.protocol,adapterId:candidate.adapterId,
          configuredFree:catalog.select(candidate.route.id+":free",candidate.route.protocol).includes(candidate.route)});
        // Opaque per-selection handle: JSON output never includes private
        // binding identities, route config, URL or credential reference.
        const handle=Object.freeze({});
        handles.set(handle,{candidate,identity,binding});
        return handle;
      });
      const exact=Object.freeze({ok:true,publicModel:selection.publicModel,requirements:selection.requirements,candidates:Object.freeze(candidates)});
      issuedSelections.add(exact);return exact;
    }
    // Dormant advisory ordering only. A future server-owned consumer would
    // provide an opaque seed derived from a trusted operation identity.
    // No authority follows from the seed or this ordering. Never accept
    // client-supplied weights, a forged selection, or recombined handles.
    function orderCandidates(selection,seed) {
      if(!issuedSelections.has(selection)||!token(seed)||selection.candidates.length>256)return fail("invalid_weighted_selection");
      const tiers=new Map(),seen=new Set();
      for(const handle of selection.candidates){
        const bound=handles.get(handle),route=bound?.candidate.route;
        const priority=route?.priority,weight=catalog.getMetadata(route)?.weight,id=bound?.identity.routeId;
        if(!id||seen.has(id)||!integer(priority)||priority>1000000||!integer(weight)||weight<1||weight>1000000)return fail("invalid_weighted_selection");
        seen.add(id);
        if(!tiers.has(priority))tiers.set(priority,[]);
        tiers.get(priority).push({id,weight,handle});
      }
      const ordered=[];
      for(const priority of [...tiers.keys()].sort((a,b)=>a-b)){
        const remaining=tiers.get(priority).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
        for(let draw=0;remaining.length;draw++){
          const total=remaining.reduce((sum,row)=>sum+row.weight,0);
          const range=0x100000000,limit=range-(range%total);
          let ticket;
          // Bounded rejection sampling avoids modulo bias. 256 * 1M
          // weights fit well below the 32-bit sampling range.
          for(let nonce=0;nonce<16;nonce++){
            const sampled=createHash("sha256").update(JSON.stringify(["gateway-v2-weight-order-v1",seed,priority,draw,nonce])).digest().readUInt32BE(0);
            if(sampled<limit){ticket=sampled%total;break;}
          }
          if(ticket===undefined)return fail("invalid_weighted_selection");
          let i=0;
          for(;i<remaining.length;i++){
            if(ticket<remaining[i].weight)break;
            ticket-=remaining[i].weight;
          }
          ordered.push(remaining.splice(i,1)[0].handle);
        }
      }
      return Object.freeze({ok:true,candidates:Object.freeze(ordered)});
    }
    return Object.freeze({ok:true,snapshotId:selectionIdentity,select,orderCandidates,
      // Internal consumers only. Identity is metadata, not an issued quote.
      inspect(handle){return handles.get(handle)?.identity??null;},
      // Only an exact candidate from this table and identical request body.
      // This prepares transport metadata, NEVER fetches credentials or sends.
      prepare(handle,body) {
        const bound=handles.get(handle);
        if(!bound)return fail("unbound_provider_candidate");
        let native;
        try{native=prepareCapabilityBoundRequest(bound.candidate,body);}catch{return fail("invalid_native_request");}
        if(!native.ok)return native;
        const route=bound.candidate.route;
        return Object.freeze({ok:true,native,identity:bound.identity,credentialRef:route.upstreamApiKeyEnv,
          authStyle:route.authStyle??null,anthropicVersion:route.anthropicVersion??null});
      },
    });
  } catch {
    // Deliberately no raw values, exception messages or private metadata.
    return fail("invalid_private_route_table");
  }
}
