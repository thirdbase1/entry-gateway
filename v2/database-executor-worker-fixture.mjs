// Disposable synthetic Workerd bridge fixture only. No live binding values.
import http from "node:http";
import { httpServerHandler } from "cloudflare:node";
import { env,waitUntil } from "cloudflare:workers";
import { neonConfig } from "@neondatabase/serverless";
import "../metrics-store.js";
import { createV2DatabaseExecutorFromBindings } from "./database-executor.js";
import { V2_SQL } from "./database-statements.js";
if(typeof neonConfig.fetchFunction!=="function")throw Error("fixture requires existing metrics timeout wrapper");
neonConfig.fetchEndpoint="https://fixture.invalid/sql";
const db=createV2DatabaseExecutorFromBindings(env);
const server=http.createServer((req,res)=>{
  const work=(async()=>{
    res.setHeader("content-type","application/json");
    if(req.url!=="/claim"&&req.url!=="/stall"&&req.url!=="/redirect"&&req.url!=="/invalid"){res.statusCode=404;res.end("{}");return;}
    try {
      const result=await db.query(req.url==="/invalid"?"SELECT 1":V2_SQL.logicalClaim,["a".repeat(64),"b".repeat(64),req.url==="/stall"?"d".repeat(64):req.url==="/redirect"?"e".repeat(64):"c".repeat(64)]);
      res.end(JSON.stringify(result));
    }catch(error){res.statusCode=503;res.end(JSON.stringify({error:error.message}));}
  })();
  waitUntil(work);
});
server.listen(8787);
export default httpServerHandler({port:8787});
