// Separate, deliberately unreachable-by-default canary service entry policy.
// No route discovery, admin API, public previews, or fallback to v1.
import {createHash,timingSafeEqual} from "node:crypto";
const unavailable=()=>Response.json({error:{code:"canary_unavailable",message:"Canary unavailable."}},{status:503,headers:{"cache-control":"no-store"}});
const unauthorized=()=>Response.json({error:{code:"unauthorized",message:"Unauthorized."}},{status:401,headers:{"cache-control":"no-store","www-authenticate":"Bearer"}});
const notFound=()=>Response.json({error:{code:"not_found",message:"Not found."}},{status:404,headers:{"cache-control":"no-store"}});
const legacyRoutes=["MODEL_ROUTES_JSON","MODEL_DISCOVERY_JSON","IMAGE_MODEL_ROUTES_JSON","EXTRA_MODEL_ROUTES_JSON",...Array.from({length:21},(_,i)=>"EXTRA_MODEL_ROUTES_JSON_"+(i+2))];
const legacyAuthorities=["GATEWAY_METRICS_DATABASE_URL","METRICS_BEARER_KEY","METRICS_OIDC_ISSUER","METRICS_OIDC_AUDIENCE","METRICS_OIDC_JWKS_URL","METRICS_OIDC_SUBJECT","METRICS_OIDC_EXPECT_PROJECT"];
const emptyList=v=>v===undefined||v===""||v==="[]";
const absent=v=>v===undefined||v==="";
const validBearer=v=>typeof v==="string"&&v.length>=32&&v.length<=512&&/^[A-Za-z0-9._~-]+$/.test(v);
const digest=v=>createHash("sha256").update(v).digest();
function enabled(env){
  return env?.GATEWAY_V2_CANARY_ENABLED==="1"&&env.GATEWAY_V2_RUNTIME_ENABLED==="1"&&env.GATEWAY_V2_DATABASE_ENABLED==="1"&&env.GATEWAY_V2_DATABASE_ROLE_MODE==="isolated-conifer-runtime-v1";
}
function isolated(env){
  // Explicitly refuse legacy authority/config, not just one route. This is
  // not a secret enumerator: only known legacy configuration names are read,
  // and no value is returned/logged. Dedicated provider bindings are read
  // solely by the separately verified native authority at dispatch.
  return legacyRoutes.every(name=>emptyList(env[name]))&&legacyAuthorities.every(name=>absent(env[name]))&&
    env.GATEWAY_IMAGE_GENERATION_ENABLED==="0"&&env.GATEWAY_DECISIONS_ENABLED==="0"&&
    env.MAX_DAILY_SPEND_USD==="0"&&env.MAX_CONCURRENT_REQUESTS==="1"&&env.GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES==="1"&&env.GATEWAY_V2_DATABASE_MAX_INFLIGHT==="1"&&env.UPSTREAM_HOST_ALLOWLIST==="gateway-api.conifer.build";
}
export function createProtectedCanaryEntry(loadWorker){
  if(typeof loadWorker!=="function")throw Error("canary_entry_unavailable");
  return Object.freeze({async fetch(request,env,ctx){
    try{
      const u=new URL(request.url);
      if(request.method!=="POST"||u.pathname!=="/v1/chat/completions"||u.search!=="")return notFound();
      // No database/registry/provider secret reads or legacy worker import unless
      // the isolated service is explicitly enabled and authenticated.
      if(!enabled(env))return unavailable();
      const key=env.GATEWAY_API_KEYS,authorization=request.headers.get("authorization");
      if(!validBearer(key))return unavailable();
      const supplied=authorization?.startsWith("Bearer ")?authorization.slice(7):null;
      if(!validBearer(supplied)||!timingSafeEqual(digest(supplied),digest(key)))return unauthorized();
      if(!isolated(env))return unavailable();
      const worker=await loadWorker();
      if(!worker||typeof worker.fetch!=="function")return unavailable();
      return await worker.fetch(request,env,ctx);
    }catch{return unavailable();}
  }});
}
