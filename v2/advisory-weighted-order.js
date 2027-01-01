// Dormant private composition only. No runtime consumer or public route.
// Historical provenance is not a current DB grant, price, cap, credential
// or admission/dispatch/retry authority. The caller must independently
// establish trusted runtime objects and dedicated routing-key provisioning.
import {matchesVerifiedWorkerCohort} from "./worker-bootstrap.js";
import {matchesDurableRoutePublicationAuthority,matchesVerifiedRestoredPublication} from "./durable-route-publication.js";
import {matchesAuthenticatedAdmissionContext} from "./server-admission-authority.js";
import {matchesCompiledPublicationWitness} from "./trusted-route-table.js";
import {matchesNativeSelectionStep} from "./native-selection-step.js";
import {matchesRoutingSeedAuthority} from "./routing-seed.js";

const token=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const unavailable=Object.freeze({ok:false,code:"weighted_order_unconfirmed"});
const own=(v,k)=>Object.getOwnPropertyDescriptor(v??{},k)?.value;
function exact(value,fields){
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length!==fields.length)return null;
  const descriptors=fields.map(k=>Object.getOwnPropertyDescriptor(value,k));
  return descriptors.every(d=>d&&Object.hasOwn(d,"value"))?
    Object.fromEntries(fields.map((k,i)=>[k,descriptors[i].value])):null;
}

/** Only an internal trusted constructor receives these prebound instances.
 * Never derive authority from a per-call request or expose an internal seed. */
export function createDormantAdvisoryWeightedOrder(config){
  let fixed;
  try{fixed=exact(config,["bootstrap","admissionAuthority","durableAuthority","selectionStep","seedDeriver","scope","providerAccount","authority","commitmentKeyId"]);}catch{return null;}
  const checked=fixed&&{scope:fixed.scope,providerAccount:fixed.providerAccount,authority:fixed.authority,commitmentKeyId:fixed.commitmentKeyId};
  if(!checked||!Object.values(checked).every(token)||
    !matchesVerifiedWorkerCohort(fixed.bootstrap,checked)||
    !matchesDurableRoutePublicationAuthority(fixed.durableAuthority,fixed.authority,fixed.commitmentKeyId)||
    !matchesRoutingSeedAuthority(fixed.seedDeriver,fixed.authority))return null;
  Object.freeze(fixed);Object.freeze(checked);
  return Object.freeze({
    order(input){
      try{
        const current=exact(input,["context","restored","table","selection","selectionBounds"]);
        if(!current||!matchesVerifiedWorkerCohort(fixed.bootstrap,checked))return unavailable;
        const {context,restored,table,selection,selectionBounds}=current;
        const native=own(context,"nativeContext");
        const intent={scope:fixed.scope,operationId:own(context,"operationId"),protocol:own(context,"protocol"),
          model:own(native,"model"),action:own(native,"action"),fallbackAllowed:own(native,"fallbackAllowed")};
        if(!matchesAuthenticatedAdmissionContext(context,fixed.admissionAuthority,intent))return unavailable;
        const publication={authority:fixed.authority,publicationRevision:own(restored,"publicationRevision"),
          bindingRevision:own(restored,"bindingRevision"),snapshotId:own(restored,"snapshotId")};
        if(!matchesVerifiedRestoredPublication(restored,fixed.durableAuthority,publication)||
          !matchesCompiledPublicationWitness(table,own(restored,"publicationWitness"))||
          table.snapshotId!==publication.snapshotId||
          !matchesNativeSelectionStep(selection,fixed.selectionStep,context,table,selectionBounds))return unavailable;
        // The exact native selection-step association already records
        // compatibility and original bound values. Do not reread/prepare
        // the request body or rebuild/restore any candidate here. Body
        // equivalence at any later use still requires the runtime's
        // existing prepare/quote checks, not this historical order.
        const handles=selection.candidates;
        if(!handles.length||handles.length>256||new Set(handles).size!==handles.length)return unavailable;
        for(const handle of handles){
          const id=table.inspect(handle);
          if(!id||id.snapshotId!==publication.snapshotId||id.providerAccount!==fixed.providerAccount||
            id.publicModel!==intent.model||id.protocol!==intent.protocol)return unavailable;
        }
        const seed=fixed.seedDeriver.derive({scope:fixed.scope,operationId:intent.operationId,
          publicationRevision:publication.publicationRevision,bindingRevision:publication.bindingRevision,snapshotId:publication.snapshotId});
        if(!token(seed))return unavailable;
        const ordered=table.orderCandidates(selection,seed);
        if(!ordered.ok||ordered.candidates.length!==handles.length||new Set(ordered.candidates).size!==handles.length||
          !ordered.candidates.every(handle=>handles.includes(handle)))return unavailable;
        return ordered;
      }catch{return unavailable;}
    },
  });
}
