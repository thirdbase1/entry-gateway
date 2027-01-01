import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {createHash,randomUUID} from "node:crypto";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const h=x=>createHash("sha256").update(x).digest("hex");
const scope=h("fixture-scope"),otherScope=h("fixture-other-scope"),authority=h("fixture-publication"),otherAuthority=h("fixture-other-publication"),account=h("fixture-account"),otherAccount=h("fixture-other-account");
const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler"];
const future=["gw_v2_multi_runtime_fixture_a","gw_v2_multi_runtime_fixture_b","gw_v2_multi_reconciler_fixture_a","gw_v2_multi_runtime_fixture_bad"];
const value=async(sql,text,p=[])=>Object.values((await sql.unsafe(text,p))[0])[0];
const subjectSQL="INSERT INTO public.gw_v2_multi_subjects(lifetime,login_name,login_oid,kind,scope,authority,active,active_accounts) VALUES($1::bigint,$2,$3::oid,$4,$5,$6,$7,$8::integer) RETURNING lifetime::text";
const accountSQL="INSERT INTO public.gw_v2_multi_account_enrollments(lifetime,subject_lifetime,scope,authority,provider_account,credential_generation,transport_generation,active) VALUES($1::bigint,$2::bigint,$3,$4,$5,$6,$7,$8) RETURNING lifetime::text";
const claim=(pa,op)=>[scope,h(op),randomUUID(),h("quote-"+op),"conifer",h("route"),h("revision"),h("tariff"),h("request-"+op),"paid","5","5",pa,"key_"+"A".repeat(26),"fixture-named-model",h("credential"),h("transport")];
for(const managed of [true,false])test((managed?"managed":"strict")+" dormant multi-account foundation: exact owner/ACL, immutable enrollments and concurrent bounded counters",{skip:!port,timeout:90000},async()=>{
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",database:"postgres",ssl:false,max:1,connect_timeout:5};
 const root=postgres(cfg),suffix=randomUUID().replaceAll("-",""),database="gw_multi_foundation_"+suffix,adminName=managed?"gw_admin_"+suffix:"fixture",created=[];
 let admin,db,runtime,publisher,reconciler,futureClient,raceClient,createdDb=false,createdAdmin=false,assertions=0;
 const eq=(x,y)=>{assertions++;assert.deepEqual(x,y)};
 const ok=x=>{assertions++;assert.ok(x)};
 const denies=async(p,re)=>{assertions++;await assert.rejects(p,re)};
 try{
  if(managed){await root.unsafe("CREATE ROLE "+adminName+" LOGIN CREATEROLE CREATEDB NOSUPERUSER");createdAdmin=true;}
  await root.unsafe("CREATE DATABASE "+database+" OWNER "+adminName);createdDb=true;
  admin=postgres({...cfg,database,username:adminName});db=postgres({...cfg,database});
  for(const [i,r] of roles.entries()){await admin.unsafe("CREATE ROLE "+r+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(r);}
  for(const [i,r] of future.entries()){await admin.unsafe("CREATE ROLE "+r+" LOGIN NOSUPERUSER NOCREATEDB "+(i===3?"CREATEROLE":"NOCREATEROLE")+" NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(r);}
  await admin.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC").simple();
  if(managed)await admin.unsafe("SET gw_v2.managed_bootstrap_admin='"+adminName+"'");
  const migrations=new URL("../migrations/",import.meta.url);
  for(const f of (await readdir(migrations)).filter(f=>/^00(0[6-9]|1[0-7])-.*\.sql$/.test(f)).sort())await admin.unsafe(await readFile(new URL(f,migrations),"utf8")).simple();
  const migration=await readFile(new URL("0018-v2-multi-account-enrollment-foundation.sql",migrations),"utf8");
  await db.unsafe("INSERT INTO public.gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,20,20),($2,20,20)",[scope,otherScope]);
  await db.unsafe("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,unresolved_operation_cap,availability_state,availability_revision,availability_until) VALUES($1,20,4,'available',1,clock_timestamp()+interval '10 minutes'),($2,20,4,'available',1,clock_timestamp()+interval '10 minutes')",[account,otherAccount]);
  await db.unsafe("INSERT INTO public.gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES($1,$3,$4),($2,$3,$4)",[authority,otherAuthority,h("fixture-key"),h("fixture-check")]);
  await db.unsafe("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_runtime',$1,$2,$3),('gw_v2_reconciler',$1,$2,$3),('gw_v2_publisher',NULL,NULL,$3)",[scope,account,authority]);
  runtime=postgres({...cfg,database,username:roles[1]});publisher=postgres({...cfg,database,username:roles[2]});reconciler=postgres({...cfg,database,username:roles[3]});futureClient=postgres({...cfg,database,username:future[0]});
  const held=claim(account,"held");eq(await value(runtime,isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound),held),held[2]);
  eq(await value(runtime,isolatedRoleStatement(V2_SQL.grantReconcilableProviderBound),[...held.slice(0,4),held[15],held[16]]),held[2]);
  const state=async()=>JSON.stringify(await db.unsafe("SELECT scope AS id,provider_held_spent::text AS p,charge_held_spent::text AS c FROM public.gw_v2_budgets UNION ALL SELECT account,provider_held_spent::text,NULL FROM public.gw_v2_provider_accounts ORDER BY id"));
  const original=await state();
  const facade=async()=>JSON.stringify(await db.unsafe("SELECT p.oid::regprocedure::text AS signature,p.proowner::text,p.prosecdef,p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='gw_v2_api' ORDER BY signature"));
  const originalFacade=await facade();
  const originalRoleBinding=JSON.stringify(await db.unsafe("SELECT * FROM gw_v2_api.role_binding ORDER BY login"));
  const membership=async()=>JSON.stringify(await db.unsafe("SELECT r.rolname,m.member::text,m.grantor::text,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname LIKE 'gw_v2_%' ORDER BY 1,2,3"));
  const initialMembership=await membership();
  async function rolledBack(){
   await admin.unsafe("ROLLBACK");
   eq(await value(db,"SELECT to_regclass('public.gw_v2_multi_subjects') IS NULL"),true);
   eq(await value(db,"SELECT to_regclass('public.gw_v2_multi_enrollment_lifetime') IS NULL"),true);
   eq(await membership(),initialMembership);eq(await state(),original);
   eq(await value(db,"SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE')"),false);
  }
  if(managed){await admin.unsafe("RESET gw_v2.managed_bootstrap_admin");await denies(admin.unsafe(migration).simple(),/unsafe strict bootstrap administrator/);await rolledBack();}
  await admin.unsafe("SET gw_v2.managed_bootstrap_admin='other-admin'");await denies(admin.unsafe(migration).simple(),/unsafe managed bootstrap administrator/);await rolledBack();
  if(managed)await admin.unsafe("SET gw_v2.managed_bootstrap_admin='"+adminName+"'");else await admin.unsafe("RESET gw_v2.managed_bootstrap_admin");
  await runtime.unsafe("SET gw_v2.managed_bootstrap_admin='gw_v2_runtime'");
  await denies(runtime.unsafe(migration).simple(),/unsafe managed bootstrap administrator/);await runtime.unsafe("ROLLBACK");
  await runtime.unsafe("RESET gw_v2.managed_bootstrap_admin");
  const intruder="gw_intruder_"+suffix;await root.unsafe("CREATE ROLE "+intruder+" NOLOGIN");created.push(intruder);
  for(const [privilege,objects] of [["SELECT","TABLES"],["SELECT","SEQUENCES"],["EXECUTE","FUNCTIONS"]]){
   await admin.unsafe("ALTER DEFAULT PRIVILEGES GRANT "+privilege+" ON "+objects+" TO "+intruder);
   await denies(admin.unsafe(migration).simple(),/unexpected multi enrollment grants/);await rolledBack();
   await admin.unsafe("ALTER DEFAULT PRIVILEGES REVOKE "+privilege+" ON "+objects+" FROM "+intruder);
  }
  for(const [grant,revoke,privilege,error] of [
    ["GRANT UPDATE(provider_account) ON gw_v2_api.role_binding TO gw_v2_runtime","REVOKE UPDATE(provider_account) ON gw_v2_api.role_binding FROM gw_v2_runtime","SELECT has_column_privilege('gw_v2_runtime','gw_v2_api.role_binding','provider_account','UPDATE')",/unexpected binding column ACL/],
    ["GRANT SELECT(login) ON gw_v2_api.role_binding TO PUBLIC","REVOKE SELECT(login) ON gw_v2_api.role_binding FROM PUBLIC","SELECT has_column_privilege('gw_v2_publisher','gw_v2_api.role_binding','login','SELECT')",/unexpected binding column ACL/],
    ["GRANT USAGE ON SEQUENCE public.gw_v2_observer_lifetime TO gw_v2_reconciler","REVOKE USAGE ON SEQUENCE public.gw_v2_observer_lifetime FROM gw_v2_reconciler","SELECT has_sequence_privilege('gw_v2_reconciler','public.gw_v2_observer_lifetime','USAGE')",/unexpected observer sequence ACL/]
  ]){
   await db.unsafe(grant);
   eq(await value(db,privilege),true);
   await denies(admin.unsafe(migration).simple(),error);await rolledBack();
   eq(await value(db,privilege),true);
   await db.unsafe(revoke);
   eq(await value(db,privilege),false);
  }
  await admin.unsafe(migration).simple();
  eq(await membership(),initialMembership);eq(await state(),original);
  eq(await facade(),originalFacade);eq(JSON.stringify(await db.unsafe("SELECT * FROM gw_v2_api.role_binding ORDER BY login")),originalRoleBinding);
  eq(await value(db,"SELECT count(*)::int FROM public.gw_v2_multi_subjects"),0);eq(await value(db,"SELECT count(*)::int FROM public.gw_v2_multi_account_enrollments"),0);
  eq(await value(db,"SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE')"),false);
  if(managed){
   await denies(admin.unsafe("SET ROLE gw_v2_ledger_owner"),e=>e.code==="42501");
   await denies(admin.unsafe("SELECT * FROM public.gw_v2_multi_subjects"),e=>e.code==="42501");
   await denies(admin.unsafe("SELECT last_value FROM public.gw_v2_multi_enrollment_lifetime"),e=>e.code==="42501");
  }
  for(const client of [runtime,publisher,reconciler,futureClient]){
   for(const q of ["SELECT * FROM public.gw_v2_multi_subjects","SELECT * FROM public.gw_v2_multi_account_enrollments","UPDATE public.gw_v2_multi_subjects SET active=false","SELECT last_value FROM public.gw_v2_multi_enrollment_lifetime","SELECT public.gw_v2_multi_subject_guard()","SET ROLE gw_v2_ledger_owner"])
    await denies(client.unsafe(q),e=>e.code==="42501");
  }
  eq(await value(runtime,isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound),claim(otherAccount,"denied")),"invalid");
  eq(await state(),original);
  const oid=async name=>value(db,"SELECT oid::text FROM pg_roles WHERE rolname=$1",[name]);
  const subjectParams=async(name,kind="runtime",s=scope,a=authority)=>["99",name,await oid(name),kind,s,a,true,999];
  const aParams=await subjectParams(future[0]);
  const invalidOid=aParams.slice();invalidOid[2]=await oid(future[1]);await denies(db.unsafe(subjectSQL,invalidOid),/invalid_multi_subject/);
  await denies(db.unsafe(subjectSQL,await subjectParams("gw_v2_runtime")),/invalid_multi_subject/);
  await denies(db.unsafe(subjectSQL,await subjectParams(future[3])),/invalid_multi_subject/);
  const a=await value(db,subjectSQL,aParams);ok(a!=="99");
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),0);
  await denies(db.unsafe(subjectSQL,aParams),e=>e.code==="23505");
  await denies(db.unsafe(subjectSQL,await subjectParams(future[1])),e=>e.code==="23505");
  // A future subject with existing raw ledger privileges or an unexpected
  // membership is not a safe identity even though the relation grants none.
  await db.unsafe("GRANT SELECT ON public.gw_v2_operations TO "+future[1]);
  await denies(db.unsafe(subjectSQL,await subjectParams(future[1],"runtime",otherScope,otherAuthority)),/invalid_multi_subject/);
  await db.unsafe("REVOKE SELECT ON public.gw_v2_operations FROM "+future[1]);
  await root.unsafe("GRANT gw_v2_ledger_owner TO "+future[1]);
  await denies(db.unsafe(subjectSQL,await subjectParams(future[1],"runtime",otherScope,otherAuthority)),/invalid_multi_subject/);
  await root.unsafe("REVOKE gw_v2_ledger_owner FROM "+future[1]);
  const b=await value(db,subjectSQL,await subjectParams(future[1],"runtime",otherScope,otherAuthority));
  const rec=await value(db,subjectSQL,await subjectParams(future[2],"reconciler"));ok(BigInt(rec)>BigInt(a));
  const enroll=(subject=a,s=scope,au=authority,pa=account,g="0")=>["77",subject,s,au,pa,h("fixture-cg-"+g),h("fixture-tg-"+g),true];
  await denies(db.unsafe(accountSQL,enroll(a,otherScope,authority)),e=>e.code==="23503");
  await denies(db.unsafe(accountSQL,enroll(a,scope,otherAuthority)),e=>e.code==="23503");
  await denies(db.unsafe(accountSQL,enroll(a,scope,authority,h("missing-account"))),e=>e.code==="23503");
  const malformed=enroll();malformed[5]="bad";await denies(db.unsafe(accountSQL,malformed),e=>e.code==="23514");
  const first=await value(db,accountSQL,enroll());ok(first!=="77");
  await denies(db.unsafe(accountSQL,enroll()),e=>e.code==="23505");
  // Same physical account, another subject/scope, independently enrolled.
  const other=await value(db,accountSQL,enroll(b,otherScope,otherAuthority,account));ok(BigInt(other)>BigInt(first));
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),1);
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[b]),1);
  await denies(db.unsafe("UPDATE public.gw_v2_multi_subjects SET scope=$1 WHERE lifetime=$2::bigint",[otherScope,a]),/immutable_multi_subject/);
  await denies(db.unsafe("UPDATE public.gw_v2_multi_subjects SET active_accounts=0 WHERE lifetime=$1::bigint",[a]),/immutable_multi_subject/);
  await denies(db.unsafe("DELETE FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),/immutable_multi_subject/);
  await denies(db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET credential_generation=$1 WHERE lifetime=$2::bigint",[h("replacement"),first]),/immutable_multi_account_enrollment/);
  await denies(db.unsafe("DELETE FROM public.gw_v2_multi_account_enrollments WHERE lifetime=$1::bigint",[first]),/immutable_multi_account_enrollment/);
  await denies(db.unsafe("TRUNCATE public.gw_v2_multi_account_enrollments"),/immutable_multi_enrollment_history/);
  await db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET active=false WHERE lifetime=$1::bigint",[first]);
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),0);
  await denies(db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET active=true WHERE lifetime=$1::bigint",[first]),/immutable_multi_account_enrollment/);
  await denies(db.unsafe(accountSQL,enroll()),e=>e.code==="23505");
  // A rolled-back enrollment can never reuse that allocated lifetime.
  let rolled;
  await denies(db.begin(async tx=>{rolled=await value(tx,accountSQL,enroll(a,scope,authority,otherAccount,"rollback"));throw Error("fixture rollback");}),/fixture rollback/);
  eq(await value(db,"SELECT count(*)::int FROM public.gw_v2_multi_account_enrollments WHERE lifetime=$1::bigint",[rolled]),0);
  const next=await value(db,accountSQL,enroll(a,scope,authority,otherAccount,"rollback"));ok(BigInt(next)>BigInt(rolled));
  // Populate 31 active rows, then genuinely concurrent separate DB
  // transactions race the one remaining slot against a single row counter.
  for(let i=0;i<30;i++)await value(db,accountSQL,enroll(a,scope,authority,account,"cap-"+i));
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),31);
  raceClient=postgres({...cfg,database,max:2});
  const race=await Promise.allSettled([value(raceClient,accountSQL,enroll(a,scope,authority,account,"race1")),value(raceClient,accountSQL,enroll(a,scope,authority,account,"race2"))]);
  eq(race.filter(x=>x.status==="fulfilled").length,1);ok(race.some(x=>x.status==="rejected"&&/multi_subject_retired_or_capacity/.test(x.reason.message)));
  const winner=race.find(x=>x.status==="fulfilled").value;
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),32);
  eq(await value(db,"SELECT count(*)::int FROM public.gw_v2_multi_account_enrollments WHERE subject_lifetime=$1::bigint AND active",[a]),32);
  await db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET active=false WHERE lifetime=$1::bigint",[winner]);
  // Force both repeatable-read transactions to take their snapshot before
  // touching the shared counter. The row UPDATE must serialize or abort.
  let ready=0,release;const barrier=new Promise(r=>{release=r;});
  const repeat=i=>raceClient.begin("isolation level repeatable read",async tx=>{
   eq(await value(tx,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),31);
   if(++ready===2)release();await barrier;return value(tx,accountSQL,enroll(a,scope,authority,account,"rr-"+i));
  });
  const rr=await Promise.allSettled([repeat(1),repeat(2)]);
  eq(rr.filter(x=>x.status==="fulfilled").length,1);ok(rr.some(x=>x.status==="rejected"&&(x.reason.code==="40001"||/multi_subject_retired_or_capacity/.test(x.reason.message))));
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),32);
  eq(await value(db,"SELECT count(*)::int FROM public.gw_v2_multi_account_enrollments WHERE subject_lifetime=$1::bigint AND active",[a]),32);
  await db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET active=false WHERE lifetime=$1::bigint",[next]);
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),31);
  await db.unsafe("UPDATE public.gw_v2_multi_subjects SET active=false WHERE lifetime=$1::bigint",[a]);
  await denies(db.unsafe("UPDATE public.gw_v2_multi_subjects SET active=true WHERE lifetime=$1::bigint",[a]),/immutable_multi_subject/);
  // Capacity is available, but retired parent must still block creation.
  await denies(db.unsafe(accountSQL,enroll(a,scope,authority,otherAccount,"retired")),/multi_subject_retired_or_capacity/);
  const retained=await value(db,"SELECT lifetime::text FROM public.gw_v2_multi_account_enrollments WHERE subject_lifetime=$1::bigint AND active ORDER BY lifetime LIMIT 1",[a]);
  await db.unsafe("UPDATE public.gw_v2_multi_account_enrollments SET active=false WHERE lifetime=$1::bigint",[retained]);
  eq(await value(db,"SELECT active_accounts FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[a]),30);
  // Rows are dormant even if populated by the fixture owner. Existing
  // single-account runtime remains unable to access account B or new data.
  eq(await value(runtime,isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound),claim(otherAccount,"still-denied")),"invalid");
  await denies(futureClient.unsafe("SELECT * FROM public.gw_v2_multi_account_enrollments"),e=>e.code==="42501");
  await denies(futureClient.unsafe(isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound),claim(otherAccount,"future-not-active")),e=>e.code==="42501");
  // Dropping/recreating a login name cannot replace its original subject
  // identity. The old OID is historical; no new row may reuse that name.
  const previousOid=await oid(future[1]);
  await root.unsafe("DROP ROLE "+future[1]);
  await admin.unsafe("CREATE ROLE "+future[1]+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");
  const newOid=await oid(future[1]);ok(newOid!==previousOid);
  await denies(db.unsafe(subjectSQL,await subjectParams(future[1],"runtime",otherScope,otherAuthority)),e=>e.code==="23505");
  eq(await value(db,"SELECT login_oid::text FROM public.gw_v2_multi_subjects WHERE lifetime=$1::bigint",[b]),previousOid);
  eq(await facade(),originalFacade);eq(JSON.stringify(await db.unsafe("SELECT * FROM gw_v2_api.role_binding ORDER BY login")),originalRoleBinding);
  eq(await state(),original);
  eq(await value(db,"SELECT state FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2",held.slice(0,2)),"held");
  eq(await value(db,"SELECT dispatch_granted FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2",held.slice(0,2)),true);
  console.log(JSON.stringify({managed,assertions,activeCap:32,readCommittedRace:"one",repeatableReadRace:"one",priorHold:"unchanged",applicationDirect:"denied"}));
 }finally{
  for(const c of [raceClient,futureClient,reconciler,publisher,runtime,db,admin])if(c)await c.end();
  if(createdDb)await root.unsafe("DROP DATABASE "+database);
  for(const r of created.reverse())await root.unsafe("DROP ROLE "+r);
  if(createdAdmin)await root.unsafe("DROP ROLE "+adminName);
  await root.end();
 }
});
