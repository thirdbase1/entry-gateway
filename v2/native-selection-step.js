// Internal selection-step extraction. The existing runtime still decides
// admission, budgets, transport, truncation and fallback. No provider
// operations or ordering policy are introduced here.
import {matchesAuthenticatedAdmissionContext} from "./server-admission-authority.js";
import {matchesCompiledPublicationWitness} from "./trusted-route-table.js";

const issued = new WeakMap();
const safePositive = value => Number.isSafeInteger(value) && value > 0;
const safeTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const intentOf=captured=>({scope:captured.scope,operationId:captured.operationId,protocol:captured.protocol,
  model:captured.nativeContext.model,action:captured.nativeContext.action,fallbackAllowed:captured.nativeContext.fallbackAllowed});
const sameCaptured=(context,captured)=>{
  const keys=["scope","operationId","protocol","request","nativeContext","signal","cleanup"];
  return Object.getPrototypeOf(captured)===Object.prototype&&Object.isFrozen(captured)&&Reflect.ownKeys(captured).length===keys.length&&keys.every(key=>{
    const c=Object.getOwnPropertyDescriptor(captured,key),d=Object.getOwnPropertyDescriptor(context,key);
    return c&&Object.hasOwn(c,"value")&&(d?Object.hasOwn(d,"value")&&d.value===c.value:c.value===undefined);
  });
};

// This is an exact same-process association, not an authorization or
// statement that the bound estimator's policy is correct. Active admission
// identity is still required; no prior selection can be relabeled.
export function matchesNativeSelectionStep(selection,step,context,table,expected){
  const data=issued.get(selection);
  if(!data||data.step!==step||data.context!==context||data.table!==table)return false;
  try{
    const fields=["inputTokenUpperBound","maxOutputTokens","atMs"];
    if(!expected||Object.getPrototypeOf(expected)!==Object.prototype||Reflect.ownKeys(expected).length!==3)return false;
    return fields.every(k=>{
      const d=Object.getOwnPropertyDescriptor(expected,k);
      return d&&Object.hasOwn(d,"value")&&d.value===data[k];
    })&&sameCaptured(context,data.captured)&&matchesAuthenticatedAdmissionContext(context,data.authority,data.intent)&&
      matchesCompiledPublicationWitness(table,data.witness);
  }catch{return false;}
}

/** Only the trusted runtime wires the existing bounded estimator and clock.
 * The helper returns the same original promise and selection result; it
 * never accepts an already-issued selection to mark retroactively. */
export function createNativeSelectionStep({admissionAuthority,requestBounds,bounded,now}){
  const pending=new WeakMap();
  const step=Object.freeze({
    requestBounds(context,captured){
      const {request,protocol,nativeContext,signal,cleanup}=captured;
      const promise=bounded(()=>requestBounds({request,protocol,model:nativeContext.model}),{signal,tracker:cleanup});
      const observed={context,captured,fulfilled:false,exactCapture:false};
      try{
        // Actual runtime passes this exact frozen record of its initial
        // destructuring. Other shapes may still use the selection logic,
        // but cannot receive an association.
        observed.exactCapture=Object.isFrozen(captured)&&sameCaptured(context,captured)&&
          matchesAuthenticatedAdmissionContext(context,admissionAuthority,intentOf(captured));
      }catch{}
      pending.set(promise,observed);
      // Observe only the fulfilled value identity. Do not inspect the
      // estimator result here: even a descriptor lookup can execute a
      // Proxy trap and change the values that the original runtime reads.
      // The exact scalar values used for selection are captured once at
      // the existing select call, not attested immutable at fulfillment.
      promise.then(value=>{observed.value=value;observed.fulfilled=true;},()=>{pending.delete(promise);});
      return promise;
    },
    select(context,captured,table,witness,promise,bound){
      const {request,protocol,nativeContext}=captured;
      // Copy the exact scalar values at the existing call site, each once.
      // The table itself owns the existing body inspection/serialization.
      const args={model:nativeContext.model,protocol,action:nativeContext.action??undefined,body:request,
        inputTokenUpperBound:bound?.inputTokenUpperBound,maxOutputTokens:bound?.maxOutputTokens,atMs:now()};
      const selection=table.select(args);
      const observation=pending.get(promise);pending.delete(promise);
      if(selection.ok&&observation?.fulfilled&&observation.exactCapture&&observation.context===context&&observation.captured===captured&&Object.is(observation.value,bound)){
        // Provenance alone never changes selection result or error behavior.
        try{
          const intent=intentOf(captured);
          if(safePositive(args.inputTokenUpperBound)&&safePositive(args.maxOutputTokens)&&safeTime(args.atMs)&&
            sameCaptured(context,captured)&&matchesAuthenticatedAdmissionContext(context,admissionAuthority,intent)&&matchesCompiledPublicationWitness(table,witness)){
            issued.set(selection,Object.freeze({step,context,table,witness,authority:admissionAuthority,captured,intent,
              inputTokenUpperBound:args.inputTokenUpperBound,maxOutputTokens:args.maxOutputTokens,atMs:args.atMs}));
          }
        }catch{/* Unrecognized metadata does not alter the existing selection. */}
      }
      return selection;
    },
  });
  return step;
}
