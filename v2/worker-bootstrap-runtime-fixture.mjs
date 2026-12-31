// Same real Express server/Node Worker bridge/bootstrap with disposable
// synthetic trusted authority and outbound only. Never a production entry.
import { httpServerHandler } from "cloudflare:node";
import { env,waitUntil } from "cloudflare:workers";
import { neonConfig } from "@neondatabase/serverless";
import app,{installCloudflareWaitUntil,installCloudflareV2Bootstrap,installGatewayV2NativeRuntime} from "../server.js";
import { createWorkerV2Bootstrap } from "./worker-bootstrap.js";
import { createV2FixtureDatabaseExecutor } from "./database-executor.js";
import { loadFixtureAuthority,scope,account,authorityId } from "./worker-bootstrap-runtime-fixture-data.js";
neonConfig.fetchEndpoint="https://fixture-db.invalid/sql";
installCloudflareWaitUntil(waitUntil);
let loaderCalls=0,secretReads=0;
const trackedBindings=new Proxy(env,{get(target,key){if(["GATEWAY_V2_DATABASE_URL","GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX"].includes(key))secretReads++;return target[key];}});
app.listen(8787);
const loader=async input=>{
  loaderCalls++;
  if(env.FIXTURE_SLOW_BOOTSTRAP==="1")await new Promise(resolve=>setTimeout(resolve,300));
  const source=await loadFixtureAuthority(input);
  if(env.FIXTURE_WRONG_GENERATION==="1"){
    const resolve=source.resolveCredential;source.resolveCredential=async value=>({...await resolve(value),credentialGeneration:"f".repeat(64)});
  }
  if(env.FIXTURE_MISSING_RECEIPT==="1"){
    const resolve=source.resolveContract;source.resolveContract=async value=>{const contract=await resolve(value);delete contract.verifyReceipt;return contract;};
  }
  return source;
};
const bootstrap=createWorkerV2Bootstrap({bindings:trackedBindings,createDatabase:bindings=>({...createV2FixtureDatabaseExecutor({enabled:true,connectionString:bindings.GATEWAY_V2_DATABASE_URL}),cohort:async()=>({scope,providerAccount:account,authority:authorityId})}),installRuntime:installGatewayV2NativeRuntime,loadAuthority:env.FIXTURE_TRUSTED_SOURCE==="1"?loader:null});
installCloudflareV2Bootstrap(bootstrap);
const bridge=httpServerHandler({port:8787});
// Fixture-only observation, never added to the production HTTP surface.
export default {fetch(request,bindings,ctx){if(new URL(request.url).pathname==="/fixture-bootstrap-observation")return Response.json({loaderCalls,secretReads});return bridge.fetch(request,bindings,ctx);}};
