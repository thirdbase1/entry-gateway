import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile,readdir} from "node:fs/promises";
import {V2_SQL} from "./database-statements.js";
import {createServer} from "node:http";
import {neonConfig} from "@neondatabase/serverless";
import {createV2DatabaseExecutor,createV2DatabaseExecutorFromBindings} from "./database-executor.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const d=c=>c.repeat(64),scope=d("a"),other=d("b"),account=d("c"),otherAccount=d("d"),authority=d("e"),otherAuthority=d("f");
const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler"];
test("isolated single-cohort runtime/publisher/reconciler use actual non-owner logins and bounded facades",{skip:!port,timeout:90000},async()=>{
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,max:1,connect_timeout:5};
 const admin=postgres({...cfg,database:"postgres"}),database="gw_role_fixture_"+randomUUID().replaceAll("-","");
 let sql,rt,pub,rec,server;const created=[];
 const oldEndpoint=neonConfig.fetchEndpoint,oldFetch=neonConfig.fetchFunction;
 const query=async(s,statement,args=[])=>s.unsafe(statement,args);
 const value=async(s,statement,args=[]) => (await query(s,statement,args))[0]?.result;
 const denied=async(s,statement,args=[])=>assert.rejects(query(s,statement,args),e=>e.code==="42501");
 try{
  await admin`CREATE DATABASE ${admin(database)}`;
  for(const [i,role] of roles.entries()){
   await admin.unsafe("CREATE ROLE "+role+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(role);
  }
  sql=postgres({...cfg,database});
  const root=new URL("../migrations/",import.meta.url);
  for(const f of (await readdir(root)).filter(f=>/^00(0[6-9]|1[0-5])-.*\.sql$/.test(f)).sort())await sql.unsafe(await readFile(new URL(f,root),"utf8"));
  const migration=await readFile(new URL("0016-v2-isolated-role-facade.sql",root),"utf8");
  // Default PUBLIC temporary privileges are unsafe for this dedicated boundary.
  await assert.rejects(sql.unsafe(migration),/unsafe or absent isolated ledger role/);await sql.unsafe("ROLLBACK");
  await sql.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC");
  await sql.unsafe("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  await sql.unsafe("GRANT gw_v2_ledger_owner TO gw_v2_runtime");
  await assert.rejects(sql.unsafe(migration),/unsafe or absent isolated ledger role/);await sql.unsafe("ROLLBACK");
  await sql.unsafe("REVOKE gw_v2_ledger_owner FROM gw_v2_runtime");
  assert.equal((await sql`SELECT to_regnamespace('gw_v2_api') IS NULL AS rolledback`)[0].rolledback,true);
  await sql.unsafe("ALTER TABLE public.gw_v2_operations OWNER TO gw_v2_runtime");
  await assert.rejects(sql.unsafe(migration),/untrusted ledger ownership/);await sql.unsafe("ROLLBACK");
  assert.equal((await sql`SELECT to_regnamespace('gw_v2_api') IS NULL AS rolledback`)[0].rolledback,true);
  await sql.unsafe("ALTER TABLE public.gw_v2_operations OWNER TO fixture");
  await sql.unsafe("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO gw_v2_publisher");
  await assert.rejects(sql.unsafe(migration),/unexpected facade function ACL/);await sql.unsafe("ROLLBACK");
  assert.equal((await sql`SELECT to_regnamespace('gw_v2_api') IS NULL AS rolledback`)[0].rolledback,true);
  await sql.unsafe("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM gw_v2_publisher");
  await sql.unsafe(migration);
  for(const s of [scope,other])await sql.unsafe("INSERT INTO public.gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,100,100)",[s]);
  for(const a of [account,otherAccount]){
   await sql.unsafe("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,unresolved_operation_cap,availability_state,availability_revision,availability_until) VALUES($1,100,2,'available',1,clock_timestamp()+interval '10 minutes')",[a]);
  }
  for(const a of [authority,otherAuthority])await sql.unsafe("INSERT INTO public.gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES($1,$2,$3)",[a,d("1"),d("2")]);
  await sql.unsafe("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_runtime',$1,$2,$3),('gw_v2_reconciler',$1,$2,$3),('gw_v2_publisher',NULL,NULL,$3)",[scope,account,authority]);
  rt=postgres({...cfg,database,username:roles[1]});pub=postgres({...cfg,database,username:roles[2]});rec=postgres({...cfg,database,username:roles[3]});
  for(const [client,role] of [[rt,roles[1]],[pub,roles[2]],[rec,roles[3]]])assert.equal((await client`SELECT session_user::text AS role`)[0].role,role);
  for(const client of [rt,pub,rec]){
   await denied(client,"SELECT * FROM public.gw_v2_operations");
   await denied(client,"UPDATE public.gw_v2_budgets SET provider_cap=999");
   await denied(client,"INSERT INTO gw_v2_api.role_binding VALUES('gw_v2_runtime',$1,$2,$3)",[other,otherAccount,authority]);
   await denied(client,"CREATE TABLE public.bad(x int)");
   await denied(client,"CREATE TEMP TABLE bad(x int)");
   await denied(client,"SET ROLE gw_v2_ledger_owner");
  }
  await denied(rt,"SELECT public.gw_v2_grant_dispatch($1,$2,$3::uuid,$4)",[scope,d("1"),randomUUID(),d("2")]);
  await denied(rt,"SELECT gw_v2_api.publish($1,$2,$3,0,0,1,1,$4,'[]'::jsonb)",[authority,d("1"),d("2"),d("3")]);
  assert.equal(await value(pub,"SELECT gw_v2_api.publish($1,$2,$3,0,0,1,1,$4,'[]'::jsonb) AS result",[otherAuthority,d("1"),d("2"),d("3")]),"invalid");
  assert.equal(await value(pub,"SELECT gw_v2_api.publish($1,$2,$3,0,0,1,1,$4,'[]'::jsonb) AS result",[authority,d("1"),d("2"),d("3")]),"published");
  assert.equal((await query(rt,"SELECT * FROM gw_v2_api.restore($1)",[authority]))[0].publicationRevision,"1");
  assert.equal((await query(rt,"SELECT * FROM gw_v2_api.restore($1)",[otherAuthority])).length,0);
  const quoteDigest=createHash("sha256").update("entry-v2-quote:").update(JSON.stringify({authority:"conifer",providerAccount:account,route:d("6"),revision:d("7"),tariff:d("8"),requestDigest:d("9"),mode:"paid",maxProviderNano:"80",maxChargeNano:"80"})).digest("hex");
  const op=[scope,d("4"),randomUUID(),quoteDigest],key="key_"+"A".repeat(26),providerId="req_"+"B".repeat(26);
  assert.equal(await value(rt,"SELECT gw_v2_api.logical_claim($1,$2,$3) AS result",[scope,op[1],d("6")]),"claimed");
  assert.equal(await value(rt,"SELECT gw_v2_api.logical_claim($1,$2,$3) AS result",[other,op[1],d("6")]),"invalid");
  const claim=isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound);
  const args=[...op,"conifer",d("6"),d("7"),d("8"),d("9"),"paid","80","80",account,key,"named-model",d("1"),d("2")];
  const wrongScope=args.slice();wrongScope[0]=other;const wrongAccount=args.slice();wrongAccount[12]=otherAccount;
  assert.equal(await value(rt,claim,wrongScope),"invalid");assert.equal(await value(rt,claim,wrongAccount),"invalid");
  const external=args.slice();external[0]=other;external[1]=d("b");external[2]=randomUUID();external[12]=otherAccount;
  assert.equal(await value(sql,V2_SQL.claimReconcilableProviderBound,external),external[2]);
  assert.equal((await query(rt,isolatedRoleStatement(V2_SQL.lookup),[external[0],external[1],external[3]])).length,0);
  assert.equal(await value(rt,isolatedRoleStatement(V2_SQL.grantReconcilableProviderBound),[...external.slice(0,4),d("1"),d("2")]),"not_reserved");
  await denied(pub,claim,args);await denied(rec,claim,args);
  assert.equal(await value(rt,claim,args),op[2]);
  const next=args.slice();next[1]=d("a");next[2]=randomUUID();assert.equal(await value(rt,claim,next),"provider_budget");
  const grant=isolatedRoleStatement(V2_SQL.grantReconcilableProviderBound);
  assert.equal(await value(rt,grant,[...op,d("3"),d("2")]),"not_reserved");
  assert.equal(await value(rt,grant,[...op,d("1"),d("2")]),op[2]);
  assert.equal(await value(rt,"SELECT gw_v2_api.bind_conifer($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10) AS result",[...op,"conifer",account,key,providerId,d("1"),d("2")]),"bound");
  const lookup=await query(rec,"SELECT * FROM gw_v2_api.lookup_reconciliation($1,$2,$3::uuid,$4)",op);assert.equal(lookup[0].providerRequestId,providerId);
  assert.equal((await query(rec,"SELECT * FROM gw_v2_api.lookup_reconciliation($1,$2,$3::uuid,$4)",[other,...op.slice(1)])).length,0);
  const receipt=createHash("sha256").update("entry-v2-receipt:").update(JSON.stringify(["conifer",providerId])).digest("hex");
  const settle=[...op,"conifer",account,key,providerId,"named-model",receipt,"30","30","succeeded",...args.slice(5,9),d("1"),d("2")];
  const settleSql=isolatedRoleStatement(V2_SQL.settleReconcilableProviderBound);
  const wrongGeneration=settle.slice();wrongGeneration[17]=d("3");assert.equal(await value(rec,settleSql,wrongGeneration),"unresolved");
  await denied(pub,settleSql,settle);
  assert.equal(await value(rec,settleSql,settle),"settled");
  assert.equal(await value(rec,settleSql,settle),"settled");
  const counters=await query(sql,"SELECT scope,provider_held_spent::text AS spend FROM public.gw_v2_budgets ORDER BY scope");assert.deepEqual(counters.map(x=>x.spend),["30","80"]);
  // Actual Neon HTTP driver -> loopback mock -> real non-owner PG logins.
  const urls=Object.fromEntries(roles.slice(1).map(role=>[role,"postgresql://"+role+":fixture@fixture.neon.tech/fixture"]));
  const clients=new Map([[urls.gw_v2_runtime,rt],[urls.gw_v2_publisher,pub],[urls.gw_v2_reconciler,rec]]);
  const permitted=new Set(["runtimeCohort","logicalClaim","claimReconcilableProviderBound","grantReconcilableProviderBound","bindReconcilableProviderRequest","lookup","lookupReconcilableProviderRequest","settle","settleReconcilableProviderBound","lookupConiferReconciliation","publish","restore"].map(k=>isolatedRoleStatement(V2_SQL[k])));
  let calls=0;
  server=createServer(async(req,res)=>{
    try{
      assert.equal(req.method,"POST");const client=clients.get(req.headers["neon-connection-string"]);assert.ok(client);
      let raw="";for await(const chunk of req)raw+=chunk;
      const q=JSON.parse(raw);assert.ok(permitted.has(q.query));calls++;
      const params=[...q.params];if(q.query===isolatedRoleStatement(V2_SQL.publish))params[8]=JSON.parse(params[8]);
      const rows=await client.unsafe(q.query,params);const fields=rows.columns.map(c=>({name:c.name,dataTypeID:c.type}));
      const wire=rows.map(row=>fields.map(f=>{const v=row[f.name];return v===null?null:typeof v==="boolean"?(v?"t":"f"):typeof v==="object"?JSON.stringify(v):String(v);}));
      res.setHeader("content-type","application/json");res.end(JSON.stringify({fields,rows:wire}));
    }catch{res.statusCode=500;res.end("fixture refused");}
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const endpoint="http://127.0.0.1:"+server.address().port+"/sql";
  neonConfig.fetchEndpoint=endpoint;neonConfig.fetchFunction=(url,opts)=>{assert.equal(url,endpoint);return fetch(url,opts);};
  const runtime=createV2DatabaseExecutorFromBindings({GATEWAY_V2_DATABASE_ENABLED:"1",GATEWAY_V2_DATABASE_ROLE_MODE:"isolated-conifer-runtime-v1",GATEWAY_V2_DATABASE_URL:urls.gw_v2_runtime});
  const publisher=createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-publisher-v1",connectionString:urls.gw_v2_publisher});
  const reconciler=createV2DatabaseExecutor({enabled:true,mode:"isolated-conifer-reconciler-v1",connectionString:urls.gw_v2_reconciler});
  assert.deepEqual(await runtime.cohort(),{scope,providerAccount:account,authority});
  assert.equal((await runtime.query(V2_SQL.restore,[authority]))[0].publicationRevision,"1");
  assert.deepEqual(await runtime.query(V2_SQL.restore,[otherAuthority]),[]);
  assert.deepEqual(await runtime.query(V2_SQL.lookup,[external[0],external[1],external[3]]),[]);
  assert.equal((await runtime.query(V2_SQL.lookup,[scope,op[1],op[3]]))[0].state,"succeeded");
  assert.deepEqual(await runtime.query(V2_SQL.logicalClaim,[other,d("1"),d("3")]),[{result:"invalid"}]);
  assert.deepEqual(await runtime.query(V2_SQL.claimReconcilableProviderBound,wrongAccount),[{result:"invalid"}]);
  assert.deepEqual(await reconciler.query(V2_SQL.lookupConiferReconciliation,[other,...op.slice(1)]),[]);
  assert.equal((await reconciler.query(V2_SQL.lookupConiferReconciliation,op))[0].providerRequestId,providerId);
  assert.deepEqual(await reconciler.query(V2_SQL.settleReconcilableProviderBound,wrongGeneration),[{result:"unresolved"}]);
  assert.deepEqual(await reconciler.query(V2_SQL.settleReconcilableProviderBound,settle),[{result:"settled"}]);
  assert.deepEqual(await publisher.query(V2_SQL.restore,[authority]),await runtime.query(V2_SQL.restore,[authority]));
  assert.deepEqual(await publisher.query(V2_SQL.publish,[otherAuthority,d("1"),d("2"),"0","0","1","1",d("3"),[]]),[{result:"invalid"}]);
  const beforeDenied=calls;
  for(const [client,statement,params] of [[publisher,V2_SQL.runtimeCohort,[]],[runtime,V2_SQL.publish,[authority,d("1"),d("2"),"1","1","2","2",d("4"),[]]],[runtime,V2_SQL.grant,op],[runtime,"SELECT * FROM public.gw_v2_operations",[]],[publisher,V2_SQL.logicalClaim,[scope,d("1"),d("2")]],[reconciler,V2_SQL.grantReconcilableProviderBound,[...op,d("1"),d("2")]]])await assert.rejects(client.query(statement,params),/v2_database_invalid_query/);
  assert.equal(calls,beforeDenied);

 }finally{
  neonConfig.fetchEndpoint=oldEndpoint;neonConfig.fetchFunction=oldFetch;if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  for(const c of [rt,pub,rec,sql])if(c)await c.end();
  await admin.unsafe("DROP DATABASE IF EXISTS "+database);
  for(const r of created.reverse())await admin.unsafe("DROP ROLE "+r);
  await admin.end();
 }
});
