import { V2_SQL } from "./database-statements.js";
// Dormant server-only adapter. No environment access, live HTTP middleware,
// provider call, or customer credential enrollment is installed here.
import { createHash, timingSafeEqual } from "node:crypto";
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const operation = value => typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
const protocols = new Set(["openai-chat","openai-responses","anthropic-messages","gemini-generate"]);
const ownData = (value,key) => Object.hasOwn(value,key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),"value");
const digest = value => createHash("sha256").update(value).digest("hex");
const authFailed = Object.freeze({status:"unauthorized"});
const invalid = Object.freeze({status:"invalid_request"});
const unavailable = Object.freeze({status:"authority_unavailable"});
// Dormant provenance of the existing authenticated callback handoff, not a
// committed logical operation, route validation, or permission to dispatch.
// A caller-supplied idempotency key is bounded intent, not trusted randomness.
const ACTIVE_CONTEXTS=new WeakMap();
const boundedModel=value=>typeof value==="string"&&/^[A-Za-z0-9._:/-]{1,261}$/.test(value);
const readOwn=(value,key)=>Object.getOwnPropertyDescriptor(value,key)?.value;
export function matchesAuthenticatedAdmissionContext(context,admissionAuthority,expected){
  const data=ACTIVE_CONTEXTS.get(context);
  if(!data||data.authority!==admissionAuthority)return false;
  try{
    const fields=["scope","operationId","protocol","model","action","fallbackAllowed"];
    if(!expected||Object.getPrototypeOf(expected)!==Object.prototype||Reflect.ownKeys(expected).length!==fields.length)return false;
    if(!fields.every(k=>ownData(expected,k)&&readOwn(expected,k)===data[k]))return false;
    // The existing callback object is mutable; do not recognize a modified
    // scope, operation, protocol, or substituted native intent.
    return ["scope","operationId","protocol"].every(k=>ownData(context,k)&&readOwn(context,k)===data[k])&&
      ownData(context,"nativeContext")&&readOwn(context,"nativeContext")===data.nativeContext;
  }catch{return false;}
}

/** Enrollment is a private server-owned snapshot, independent of provider
 * credentials, admin identity and legacy inference authorization. Multiple
 * rotated keys may represent the same canonical customer budget scope.
 * verifyInferenceBearer is the existing workload's exact server-side
 * inference verifier, never a boolean accepted from request headers/body.
 * The compiler callback receives only the enrolled scope, not the raw key
 * or enrollment digest. No unverified caller-supplied scope is accepted.
 */
export function createServerAdmissionAuthority({enrollments,verifyInferenceBearer,runAuthorized}) {
  if (!Array.isArray(enrollments) || enrollments.length>1024 ||
      typeof verifyInferenceBearer!=="function" || typeof runAuthorized!=="function") throw Error("invalid_admission_authority");
  const privateKeys=[];
  const seen=new Set();
  for(const entry of enrollments) {
    if(!entry || Object.getPrototypeOf(entry)!==Object.prototype || Reflect.ownKeys(entry).length!==2 ||
       !ownData(entry,"credentialHash") || !ownData(entry,"scope") || !hex(entry.credentialHash) || !hex(entry.scope) || seen.has(entry.credentialHash)) throw Error("invalid_admission_enrollment");
    seen.add(entry.credentialHash);
    privateKeys.push({hash:Buffer.from(entry.credentialHash,"hex"),scope:entry.scope});
  }
  const issuedAuthority=Object.freeze({
    async run({authorization,operationId,protocol,request,deadline,signal,sink,nativeContext,cleanup}) {
      // Only concrete server context fields are read. Never spread HTTP body,
      // request headers or actor assertions into the trusted callback.
      if(typeof authorization!=="string"||!/^Bearer [\x21-\x7e]{16,512}$/.test(authorization))return authFailed;
      const token=authorization.slice(7);
      const hashed=Buffer.from(digest(token),"hex");
      let scope;
      for(const entry of privateKeys)if(timingSafeEqual(hashed,entry.hash))scope=entry.scope;
      // Existing verifier remains independently mandatory. Binding a key to
      // a budget never elevates a metrics or administrator credential.
      if(scope===undefined)return authFailed;
      let verified;
      try {verified=await verifyInferenceBearer(token,cleanup);}catch{return unavailable;}
      if(verified!==true)return authFailed;
      if(!operation(operationId)||!protocols.has(protocol)||!Number.isSafeInteger(deadline)||deadline<=0||
          !request||Object.getPrototypeOf(request)!==Object.prototype||typeof sink?.commit!=="function")return invalid;
      if(nativeContext!==undefined&&(!nativeContext||typeof nativeContext.model!=="string"||typeof nativeContext.fallbackAllowed!=="boolean"||
        (protocol==="gemini-generate"?!["generateContent","streamGenerateContent"].includes(nativeContext.action):nativeContext.action!==null)))return invalid;
      // The trusted compiler validates the native payload, exact route
      // snapshot, capability declaration, quote and fallback policy. Scope
      // comes from the server, not model JSON.
      let context;
      try {
        context={scope,operationId,protocol,request,deadline,signal,sink,...(cleanup===undefined?{}:{cleanup}),...(nativeContext===undefined?{}:{nativeContext:Object.freeze({model:nativeContext.model,action:nativeContext.action,fallbackAllowed:nativeContext.fallbackAllowed})})};
        const intent=context.nativeContext;
        // Only a bounded native intent captured by the existing validated
        // path can have provenance. Recheck the copied values, not mutable
        // original nativeContext properties. Existing callback behavior
        // remains unchanged for non-native or unrecognized intent.
        if(intent&&boundedModel(intent.model)&&typeof intent.fallbackAllowed==="boolean"&&
          (protocol==="gemini-generate"?["generateContent","streamGenerateContent"].includes(intent.action):intent.action===null)){
          ACTIVE_CONTEXTS.set(context,Object.freeze({authority:issuedAuthority,scope,operationId,protocol,nativeContext:intent,
            model:intent.model,action:intent.action,fallbackAllowed:intent.fallbackAllowed}));
        }
        return await runAuthorized(context);
      }catch{return unavailable;}
      finally{if(context)ACTIVE_CONTEXTS.delete(context);}
    },
  });
  return issuedAuthority;
}

/** A committed logical fence's exact positive acknowledgment is permission
 * to run the accounting orchestration only; not permission to dispatch or
 * settle a provider attempt. Timeout/error never implies a missed commit.
 */
export function createDurableLogicalOperationFence(query) {
  if(typeof query!=="function")throw Error("invalid_fence_executor");
  return Object.freeze({async claim(scope,operationId,planDigest) {
    if(!hex(scope)||!operation(operationId)||!hex(planDigest))return "invalid";
    const operationHash=digest(JSON.stringify(["entry-v2-logical-operation",scope,operationId]));
    const rows=await query(V2_SQL.logicalClaim,[scope,operationHash,planDigest]);
    if(!Array.isArray(rows)||rows.length!==1||!["claimed","duplicate","conflict","unenrolled","unresolved","invalid"].includes(rows[0]?.result))throw Error("logical_fence_unconfirmed");
    return rows[0].result;
  }});
}
