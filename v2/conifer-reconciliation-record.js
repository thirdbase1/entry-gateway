// Private strict reconstruction of the immutable quote and correlation
// record from the exact dormant reconciliation SQL lookup.
import {createHash} from "node:crypto";
const hex=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const matches=(x,re)=>typeof x==="string"&&re.test(x);
const nano=x=>matches(x,/^[1-9][0-9]{0,18}$/)&&BigInt(x)<=9223372036854775807n;
export const reconciliationFields=Object.freeze(["scope","operationHash","attempt","quoteDigest","state","authority","route","revision","tariff","requestDigest","mode","maxProviderNano","maxChargeNano","providerAccount","expectedKeyId","providerRequestId","nativeModel","credentialGeneration","transportGeneration"]);
const targetFields=["scope","operationHash","attempt","quoteDigest"];
const hash=(domain,value)=>createHash("sha256").update(domain).update(JSON.stringify(value)).digest("hex");
function exact(value,fields){
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length!==fields.length)return null;
 const clean={};
 for(const f of fields){const d=Object.getOwnPropertyDescriptor(value,f);if(!d||!Object.hasOwn(d,"value"))return null;clean[f]=d.value;}
 return Object.freeze(clean);
}
export function parseConiferReconciliationTarget(raw){
 const target=exact(raw,targetFields);
 return target&&hex(target.scope)&&hex(target.operationHash)&&uuid(target.attempt)&&hex(target.quoteDigest)?target:null;
}
export function parseConiferReconciliationRecord(raw,target){
 const row=exact(raw,reconciliationFields);
 if(!row||!targetFields.every(k=>row[k]===target?.[k])||
  !["held","succeeded"].includes(row.state)||row.authority!=="conifer"||row.mode!=="paid"||
  !["route","revision","tariff","requestDigest","providerAccount","credentialGeneration","transportGeneration"].every(k=>hex(row[k]))||
  !nano(row.maxProviderNano)||row.maxProviderNano!==row.maxChargeNano||
  !matches(row.expectedKeyId,/^key_[A-Z0-9]{26}$/)||!matches(row.providerRequestId,/^req_[A-Z0-9]{26}$/)||
  !matches(row.nativeModel,/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)||/^(auto|beta-auto|manual-router|custom-router-.*)$/i.test(row.nativeModel))return null;
 // Same exact field order and domain as createBoundedAccounting.issue().
 const binding={authority:row.authority,providerAccount:row.providerAccount,route:row.route,revision:row.revision,tariff:row.tariff,
  requestDigest:row.requestDigest,mode:row.mode,maxProviderNano:row.maxProviderNano,maxChargeNano:row.maxChargeNano};
 if(hash("entry-v2-quote:",binding)!==row.quoteDigest)return null;
 return row;
}
export function coniferReconciliationQuote(row){
 return Object.freeze({authority:row.authority,providerAccount:row.providerAccount,route:row.route,revision:row.revision,tariff:row.tariff,
  requestDigest:row.requestDigest,mode:row.mode,maxProviderNano:row.maxProviderNano,maxChargeNano:row.maxChargeNano,quoteDigest:row.quoteDigest});
}
export const coniferReceiptHash=id=>hash("entry-v2-receipt:",["conifer",id]);
