import { V2_SQL } from "./database-statements.js";
// Staged trusted control-plane adapter. Not imported by production, no
// secret reads, live admin endpoint, role grants or credential storage.
import { createHmac } from "node:crypto";
import { createTrustedRoutePublicationAuthority } from "./trusted-route-table.js";
const DURABLE_AUTHORITIES=new WeakMap();
// Historical readback evidence only, bound to the exact trusted executor
// instance and the restore-specific result object. No scope, grant or
// continuing access authority is established by publication restoration.
const RESTORED_PUBLICATIONS=new WeakMap();
export function matchesVerifiedRestoredPublication(value,durableAuthority,expected){
 const identity=RESTORED_PUBLICATIONS.get(value);
 if(!identity||identity.durableAuthority!==durableAuthority)return false;
 try{
  const fields=["authority","publicationRevision","bindingRevision","snapshotId"];
  if(!expected||Object.getPrototypeOf(expected)!==Object.prototype||Reflect.ownKeys(expected).length!==fields.length)return false;
  return fields.every(k=>{
   const d=Object.getOwnPropertyDescriptor(expected,k);
   return d&&Object.hasOwn(d,"value")&&d.value===identity[k];
  });
 }catch{return false;}
}
export function matchesDurableRoutePublicationAuthority(value,authority,commitmentKeyId){
 const identity=DURABLE_AUTHORITIES.get(value);
 return !!identity&&identity.authority===authority&&identity.commitmentKeyId===commitmentKeyId;
}
const token=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const fail=code=>Object.freeze({ok:false,code});
const witnessKey=routes=>JSON.stringify(routes.map(r=>[r.routeId,r.routeRevision,r.providerAccount,r.credentialGeneration,r.transportGeneration,r.bindingCommitment,r.transportCommitment]).sort((a,b)=>a[0].localeCompare(b[0])));
const exactRows=rows=>Array.isArray(rows)&&rows.length===1;
const validWitnesses=routes=>Array.isArray(routes)&&routes.length<=256&&new Set(routes.map(r=>r?.routeId)).size===routes.length&&routes.every(r=>
  r&&typeof r.routeId==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(r.routeId)&&
  integer(r.routeRevision)&&r.routeRevision>0&&[r.providerAccount,r.credentialGeneration,r.transportGeneration,r.bindingCommitment,r.transportCommitment].every(token));
const validKey=key=>key instanceof Uint8Array&&key.byteLength===32;
const mac=(key,domain,authority)=>createHmac("sha256",key).update(JSON.stringify([domain,authority])).digest();
// Internal operator enrollment check only; never a provider API credential.
export function publicationCommitmentKeyCheck(authority,key){
  if(!token(authority)||!validKey(key))throw Error("invalid_publication_commitment_key");
  return mac(key,"entry-v2-publication-key-check",authority).toString("hex");
}

/** The compiler's process-local authority validates canonical private route
 * bindings. The separately authorized query executor must commit before
 * acknowledging publication. A failed or ambiguous write poisons this local
 * issuer so no uncommitted witness can escape into a runtime table.
 * Immutable native configuration keyed by opaque generations must come from
 * the deployment's trusted binding authority, including after restart.
 */
export function createDurableRoutePublicationAuthority({authority,commitmentKeyId,privateCommitmentKey,query}) {
  if(!token(authority)||!token(commitmentKeyId)||!validKey(privateCommitmentKey)||typeof query!=="function")throw Error("invalid_publication_authority");
  const key=Buffer.from(privateCommitmentKey);
  const keyCheck=publicationCommitmentKeyCheck(authority,key);
  const issuer=createTrustedRoutePublicationAuthority({privateCommitmentKey:mac(key,"entry-v2-publication-witness-key",authority)});
  key.fill(0);
  let unusable=false,inFlight=false;
  async function guard(work) {
    if(unusable)return fail("publication_authority_unconfirmed");
    if(inFlight)return fail("publication_busy");
    inFlight=true;
    try{return await work();}catch{unusable=true;return fail("publication_unconfirmed");}
    finally{inFlight=false;}
  }
  function refuse(code){unusable=true;return fail(code);}
  const issuedAuthority=Object.freeze({
    async publish({expectedPublicationRevision,expectedBindingRevision,input}) {
      return guard(async()=>{
        if(!integer(expectedPublicationRevision)||expectedPublicationRevision>=Number.MAX_SAFE_INTEGER||!integer(expectedBindingRevision))return fail("invalid_expected_revision");
        const result=issuer.publish(input);
        if(!result.ok)return result;
        if(!validWitnesses(result.routeWitnesses))return refuse("publication_unconfirmed");
        if(result.publicationRevision!==expectedPublicationRevision+1||result.bindingRevision<expectedBindingRevision||result.bindingRevision-expectedBindingRevision>1)return refuse("invalid_next_revision");
        const rows=await query(V2_SQL.publish,[
          authority,commitmentKeyId,keyCheck,String(expectedPublicationRevision),String(expectedBindingRevision),String(result.publicationRevision),String(result.bindingRevision),result.snapshotId,result.routeWitnesses,
        ]);
        if(!exactRows(rows)||!['published','invalid','unenrolled','stale','identity_conflict'].includes(rows[0]?.result))return refuse("publication_unconfirmed");
        return rows[0].result==='published'?result:refuse(rows[0].result);
      });
    },
    // Rehydrate only a positively read current head with an exact compiler
    // witness reconstructed from the independently trusted registry. This is
    // not live dispatch permission and cannot attest a mutated native registry.
    async restore(input) {
      return guard(async()=>{
        const result=issuer.publish(input);
        if(!result.ok)return result;
        if(!validWitnesses(result.routeWitnesses))return refuse("publication_unconfirmed");
        const rows=await query(V2_SQL.restore,[authority]);
        if(!exactRows(rows))return refuse("publication_unconfirmed");
        const row=rows[0];
        if(row.commitmentKeyId!==commitmentKeyId||row.commitmentKeyCheck!==keyCheck||row.publicationRevision!==String(result.publicationRevision)||row.bindingRevision!==String(result.bindingRevision)||row.snapshotId!==result.snapshotId||!validWitnesses(row.routeWitnesses)||witnessKey(row.routeWitnesses)!==witnessKey(result.routeWitnesses))return refuse("publication_mismatch");
        // The compiler can return the same cached result for publish and
        // restore. A distinct frozen return object keeps a prior publish
        // result from acquiring this restore-only association.
        const restored=Object.freeze({...result});
        RESTORED_PUBLICATIONS.set(restored,Object.freeze({durableAuthority:issuedAuthority,authority,
          publicationRevision:result.publicationRevision,bindingRevision:result.bindingRevision,snapshotId:result.snapshotId}));
        return restored;
      });
    },
  });
  DURABLE_AUTHORITIES.set(issuedAuthority,Object.freeze({authority,commitmentKeyId}));return issuedAuthority;
}
