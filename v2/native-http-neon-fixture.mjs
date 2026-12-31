// Test-only Neon wire adapter: exact static statements to disposable PG.
// No live service, credential, provider transport or production bootstrap.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {neonConfig} from "@neondatabase/serverless";
import {V2_SQL} from "./database-statements.js";
import {createV2DatabaseExecutorFromBindings} from "./database-executor.js";
export async function createNativeHttpNeonFixture(sql,{queryTimeoutMs=3000}={}) {
 const fakeUrl="postgresql://fixture:fixture@fixture.neon.tech/fixture";
 const priorEndpoint=neonConfig.fetchEndpoint,priorFetch=neonConfig.fetchFunction;
 const allowed=new Set(Object.values(V2_SQL));let calls=0,heldFetch=null;
 const server=createServer(async(req,res)=>{
  try{
   assert.equal(req.method,"POST");assert.equal(req.headers["neon-connection-string"],fakeUrl);
   let text="";for await(const chunk of req){text+=chunk;if(text.length>512*1024)throw Error("fixture body limit");}
   const data=JSON.parse(text);assert.ok(allowed.has(data.query));assert.ok(Array.isArray(data.params));calls++;
   const params=[...data.params];if(data.query===V2_SQL.publish)params[8]=JSON.parse(params[8]);
   const rows=await sql.unsafe(data.query,params),fields=rows.columns.map(c=>({name:c.name,dataTypeID:c.type}));
   const raw=rows.map(r=>fields.map(f=>{const v=r[f.name];return v===null?null:typeof v==="boolean"?(v?"t":"f"):typeof v==="object"?JSON.stringify(v):String(v);}));
   res.setHeader("content-type","application/json");res.end(JSON.stringify({fields,rows:raw}));
  }catch{res.statusCode=500;res.end("fixture refused");}
 });
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 const endpoint=`http://127.0.0.1:${server.address().port}/sql`;
 neonConfig.fetchEndpoint=endpoint;
 neonConfig.fetchFunction=async(url,opts)=>{
  assert.equal(url,endpoint);
  if(heldFetch){
    const held=heldFetch;heldFetch=null;held.arrive();await held.wait;
    // Simulate a transport that ignores abort until its actual completion.
    // It does not issue any late database request after cancellation.
    if(opts.signal?.aborted)throw Error("synthetic transport aborted");
  }
  return fetch(url,opts);
 };
 const db=createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_URL:fakeUrl,GATEWAY_V2_DATABASE_MAX_INFLIGHT:"4",GATEWAY_V2_DATABASE_QUERY_TIMEOUT_MS:String(queryTimeoutMs)});
 return {query:db.query,calls:()=>calls,holdNext(){
   if(heldFetch)throw Error("fixture already holds a fetch");
   let arrive,release;
   const arrived=new Promise(resolve=>{arrive=resolve;});
   const wait=new Promise(resolve=>{release=resolve;});
   heldFetch={arrive,wait};
   return {arrived,release};
 },async close(){neonConfig.fetchEndpoint=priorEndpoint;neonConfig.fetchFunction=priorFetch;await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}};
}
