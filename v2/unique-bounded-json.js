/** JSON.parse discards repeated keys. Lexically scan the bounded source first,
 * comparing decoded key strings (including escaped spelling) before parsing.
 * The caller supplies its existing byte budget; all users share the same
 * conservative depth/node bounds. The helper has no I/O or authority.
 * Depth/node bounds apply before object construction; this is not a total
 * runtime-memory guarantee. No source values are echoed in any error. */
export function parseUniqueBoundedJson(raw,maxBytes){
  const unavailable=()=>Error("invalid_unique_bounded_json");
  if(typeof raw!=="string"||!raw.length||!Number.isSafeInteger(maxBytes)||maxBytes<=0||raw.length>maxBytes||new TextEncoder().encode(raw).byteLength>maxBytes)throw unavailable();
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
