import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile,readdir} from "node:fs/promises";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {validateOperatorRouteProposal} from "./operator-route-proposal.js";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
import {authority,keyId,keyHex,credentialRef,operatorConfig,configBindings,routeId,modelId} from "./operator-authority-fixture-data.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const key=Buffer.from(keyHex,"hex");
const principal={authenticated:true,actorId:"fixture-operator",scopes:["provider-routes:read","provider-routes:write"]};
const request={action:"set-policy",routeId,modelId,enabled:true,priority:7,weight:9,expectedPublicationRevision:1,expectedBindingRevision:1};
test("typed proposal is read-only against exact committed HMAC head using a distinct authenticated PostgreSQL publisher",{skip:!port,timeout:90000},async()=>{
 assert(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",database:"postgres",ssl:false,max:1,connect_timeout:5};
 const root=postgres(cfg),database="gw_operator_proposal_"+randomUUID().replaceAll("-","");
 const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler"],created=[];
 let sql,publisher,createdDb=false,secretReads=0;
 async function source(config){return createWorkerV2AuthoritySource({...configBindings(config,{chunked:true}),get [credentialRef](){secretReads++;throw Error("synthetic secret must remain unread");}})({authorityId:authority,commitmentKeyId:keyId});}
 try{
  await root.unsafe("CREATE DATABASE "+database);createdDb=true;
  for(const [i,role] of roles.entries()){await root.unsafe("CREATE ROLE "+role+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(role);}
  sql=postgres({...cfg,database});publisher=postgres({...cfg,database,username:"gw_v2_publisher"});
  await sql.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  const migrations=new URL("../migrations/",import.meta.url);
  for(const f of (await readdir(migrations)).filter(f=>/^00(0[6-9]|1[0-6])-.*\.sql$/.test(f)).sort())await sql.unsafe(await readFile(new URL(f,migrations),"utf8"));
  await sql.unsafe("INSERT INTO public.gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES($1,$2,$3)",[authority,keyId,publicationCommitmentKeyCheck(authority,key)]);
  await sql.unsafe("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_publisher',NULL,NULL,$1)",[authority]);
  assert.equal((await publisher.unsafe("SELECT session_user AS role"))[0].role,"gw_v2_publisher");
  await assert.rejects(publisher.unsafe("SELECT * FROM public.gw_v2_publication_heads"),e=>e.code==="42501");
  const before=await source(operatorConfig()),afterConfig=operatorConfig({publicationRevision:2});afterConfig.routes[0].priority=7;afterConfig.routes[0].weight=9;
  const after=await source(afterConfig);
  // Fixture-only seed through the existing exact publisher facade.
  const createWriter=()=>createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:(s,p)=>publisher.unsafe(isolatedRoleStatement(s),p)});
  assert.equal((await createWriter().publish({expectedPublicationRevision:0,expectedBindingRevision:0,input:await before.loadPublishedInput()})).ok,true);
  const capture=async()=>JSON.stringify(await sql.unsafe("SELECT publication_revision::text,binding_revision::text,snapshot_id FROM public.gw_v2_publication_heads WHERE authority=$1",[authority]));
  const original=await capture(),calls=[];
  const readOnly=()=>createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:(s,p)=>{
   calls.push(s);assert.equal(s,V2_SQL.restore);return publisher.unsafe(isolatedRoleStatement(s),p);
  }});
  const proposed=await validateOperatorRouteProposal({principal,request,currentSource:before,approvedCandidateSource:after,durablePublicationAuthority:readOnly()});
  assert.equal(proposed.ok,true,JSON.stringify(proposed));assert.deepEqual(calls,[V2_SQL.restore]);assert.equal(await capture(),original);
  // Independent fixture owner moves the durable head. The stale proposal
  // must not validate against merely structurally correct local config.
  assert.equal((await createWriter().publish({expectedPublicationRevision:1,expectedBindingRevision:1,input:await after.loadPublishedInput()})).ok,true);
  const advanced=await capture();
  assert.notEqual(advanced,original);
  const refused=await validateOperatorRouteProposal({principal,request,currentSource:before,approvedCandidateSource:after,durablePublicationAuthority:readOnly()});
  assert.equal(refused.code,"current_publication_unconfirmed");assert.deepEqual(calls,[V2_SQL.restore,V2_SQL.restore]);
  assert.equal(await capture(),advanced);assert.equal(secretReads,0);
 }finally{if(publisher)await publisher.end();if(sql)await sql.end();if(createdDb)await root.unsafe("DROP DATABASE "+database);for(const role of created.reverse())await root.unsafe("DROP ROLE "+role);await root.end();}
});
