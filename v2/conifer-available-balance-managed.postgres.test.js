import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {randomUUID} from "node:crypto";
const pgDriver=process.env.GATEWAY_V2_OBSERVER_LOCAL_PG_DRIVER;
const pgPort=Number(process.env.GATEWAY_V2_OBSERVER_LOCAL_PG_PORT||0);
for(const managed of [true,false])test((managed?"managed":"strict")+" observer migration, scoped actual logins and synthetic ABA/race proof",{skip:!(pgDriver&&pgPort),timeout:90000},async()=>{
 const postgres=(await import(pgDriver)).default;
 const cfg={host:"127.0.0.1",port:pgPort,database:"postgres",username:"fixture",ssl:false,max:1,connect_timeout:5};
 const bootstrap=postgres(cfg),suffix=randomUUID().replaceAll("-",""),database="gw_observer_"+suffix,adminName=managed?"gw_admin_"+suffix:"fixture";
 let admin,rootDb,active,createdAdmin=false,createdDb=false;
 const roleClients=new Map(),createdRoles=[];
 try{
 if(managed){await bootstrap.unsafe("CREATE ROLE "+adminName+" LOGIN CREATEROLE CREATEDB NOSUPERUSER");createdAdmin=true;}
 await bootstrap.unsafe("CREATE DATABASE "+database+" OWNER "+adminName);createdDb=true;
 admin=postgres({...cfg,database,username:adminName});
 rootDb=postgres({...cfg,database});active=rootDb;
 const query=async(sql,args=[])=>({rows:await active.unsafe(sql,args)});
 const scalar=async(sql,args=[])=>Object.values((await query(sql,args)).rows[0])[0];
 const root=new URL("../migrations/",import.meta.url);
 const d=x=>x.repeat(64),scope=d("a"),account=d("b"),authority=d("c"),cg=d("d"),tg=d("e"),key="key_"+"A".repeat(26);
 const claim="SELECT gw_v2_api.claim_conifer($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17)";
 const grant="SELECT gw_v2_api.grant_conifer($1,$2,$3::uuid,$4,$5,$6)";
 const record="SELECT gw_v2_api.record_conifer_no_spendable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,$11::bigint)";
 const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler"];
 const as=async(role,fn)=>{const previous=active;active=roleClients.get(role);assert.ok(active);try{return await fn();}finally{active=previous;}};
 const fresh=(o,q)=>[scope,d(o),randomUUID(),d(q),"conifer",d("1"),d("2"),d("3"),d("4"),"paid","5","5",account,key,"named-model",cg,tg];
 for(const [i,role] of roles.entries()){
  await admin.unsafe("CREATE ROLE "+role+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");
  createdRoles.push(role);
 }
 await admin.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC;").simple();
 if(managed)await admin.unsafe("SET gw_v2.managed_bootstrap_admin = '"+adminName+"'");
 for(const f of (await readdir(root)).filter(f=>/^00(0[6-9]|1[0-6])-.*\.sql$/.test(f)).sort())await admin.unsafe(await readFile(new URL(f,root),"utf8")).simple();
 const migration=await readFile(new URL("0017-v2-conifer-available-balance.sql",root),"utf8");
 const membership=()=>admin.unsafe("SELECT r.rolname,m.member::text,m.grantor::text,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler') ORDER BY 1,2,3");
 const originalMembership=await membership();
 assert.equal(originalMembership.length,managed?4:0);
 async function rolledBack(){
  await admin.unsafe("ROLLBACK");
  assert.equal((await admin.unsafe("SELECT to_regclass('public.gw_v2_observer_lifetime') IS NULL AS absent"))[0].absent,true);
  assert.equal((await admin.unsafe("SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE') AS allowed"))[0].allowed,false);
  assert.deepEqual(await membership(),originalMembership);
  assert.equal((await admin.unsafe("SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.gw_v2_provider_request_bindings'::regclass AND attname='observer_lifetime') AS exists"))[0].exists,false);
 }
 if(managed){await admin.unsafe("RESET gw_v2.managed_bootstrap_admin");
 await assert.rejects(admin.unsafe(migration).simple(),/unsafe or absent isolated ledger role/);await rolledBack();}
 await admin.unsafe("SET gw_v2.managed_bootstrap_admin = 'incorrect_owner'");
 await assert.rejects(admin.unsafe(migration).simple(),/unsafe managed bootstrap administrator/);await rolledBack();
 if(managed)await admin.unsafe("SET gw_v2.managed_bootstrap_admin = '"+adminName+"'");else await admin.unsafe("RESET gw_v2.managed_bootstrap_admin");
 await bootstrap.unsafe("GRANT gw_v2_ledger_owner TO gw_v2_runtime");
 await assert.rejects(admin.unsafe(migration).simple(),/unsafe or absent isolated ledger role/);
 await bootstrap.unsafe("REVOKE gw_v2_ledger_owner FROM gw_v2_runtime");
 await rolledBack();
 const existingClaim="public.gw_v2_claim_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text)";
 await rootDb.unsafe("ALTER FUNCTION "+existingClaim+" OWNER TO "+adminName);
 await assert.rejects(admin.unsafe(migration).simple(),/untrusted existing observer ledger/);await rolledBack();
 await rootDb.unsafe("ALTER FUNCTION "+existingClaim+" OWNER TO gw_v2_ledger_owner");
 await rootDb.unsafe("GRANT EXECUTE ON FUNCTION gw_v2_api.claim_conifer(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) TO gw_v2_publisher");
 await assert.rejects(admin.unsafe(migration).simple(),/unexpected facade function ACL/);await rolledBack();
 await rootDb.unsafe("REVOKE EXECUTE ON FUNCTION gw_v2_api.claim_conifer(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) FROM gw_v2_publisher");
 const intruder="gw_intruder_"+suffix;await bootstrap.unsafe("CREATE ROLE "+intruder+" NOLOGIN");createdRoles.push(intruder);
 await admin.unsafe("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO "+intruder);
 await assert.rejects(admin.unsafe(migration).simple(),/unexpected observer grants/);await rolledBack();
 await admin.unsafe("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM "+intruder);
 await admin.unsafe("ALTER DEFAULT PRIVILEGES GRANT SELECT ON SEQUENCES TO "+intruder);
 await assert.rejects(admin.unsafe(migration).simple(),/unexpected observer grants/);await rolledBack();
 await admin.unsafe("ALTER DEFAULT PRIVILEGES REVOKE SELECT ON SEQUENCES FROM "+intruder);
 await admin.unsafe(migration).simple();
 assert.deepEqual(await membership(),originalMembership);
 assert.equal((await admin.unsafe("SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE') AS allowed"))[0].allowed,false);
 if(managed)await assert.rejects(admin.unsafe("SET ROLE gw_v2_ledger_owner"),e=>e.code==="42501");
 for(const role of roles.slice(1)){
  const c=postgres({...cfg,database,username:role});roleClients.set(role,c);
  assert.equal((await c.unsafe("SELECT session_user::text AS role"))[0].role,role);
  for(const q of ["SELECT * FROM public.gw_v2_conifer_observer_enrollment","SELECT * FROM public.gw_v2_budgets","SELECT last_value FROM public.gw_v2_observer_lifetime","SELECT * FROM gw_v2_api.role_binding","SET ROLE gw_v2_ledger_owner","CREATE TEMP TABLE bad(x int)"])await assert.rejects(c.unsafe(q),e=>e.code==="42501");
 }
 assert.equal((await roleClients.get("gw_v2_runtime").unsafe("SELECT * FROM gw_v2_api.runtime_cohort()")).length,0);
 // Seed synthetic cohort only through the local fixture superuser. This is
 // not a claim that managed operator enrollment is implemented or approved.
 await query("INSERT INTO public.gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,100,100)",[scope]);
 await query("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,availability_state,availability_revision,availability_until) VALUES($1,100,'available',1,clock_timestamp()+interval '10 minutes')",[account]);
 await query("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_runtime',$1,$2,$3),('gw_v2_reconciler',$1,$2,$3),('gw_v2_publisher',NULL,NULL,$3)",[scope,account,authority]);
 const old=fresh("5","6");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,old)),old[2]);
 assert.equal(await as("gw_v2_runtime",()=>scalar(grant,[...old.slice(0,4),cg,tg])),old[2]);
 async function enroll(){return scalar("INSERT INTO public.gw_v2_conifer_observer_enrollment(account,credential_generation,transport_generation,expected_key_id,lifetime) VALUES($1,$2,$3,$4,1) RETURNING lifetime::text",[account,cg,tg,key]);}
 const first=await enroll();
 await assert.rejects(query("UPDATE public.gw_v2_conifer_observer_enrollment SET lifetime=2 WHERE account=$1",[account]),/replace_observer_enrollment/);
 const stale=fresh("2","3");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,stale)),stale[2]);
 assert.equal(await as("gw_v2_runtime",()=>scalar(grant,[...stale.slice(0,4),cg,tg])),stale[2]);
 await query("UPDATE public.gw_v2_operations SET created_at=clock_timestamp()-interval '60 seconds' WHERE scope=$1 AND operation_hash=$2",stale.slice(0,2));
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,[...stale.slice(0,4),account,key,cg,tg,first,"1","0"])),"unresolved");
 const op=fresh("7","8"),next=fresh("9","a");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,op)),op[2]);
 assert.equal(await as("gw_v2_runtime",()=>scalar(grant,[...op.slice(0,4),cg,tg])),op[2]);
 const lookup="SELECT * FROM gw_v2_api.lookup_conifer_observer_attempt($1,$2,$3::uuid,$4)";
 const witness=await as("gw_v2_reconciler",()=>query(lookup,op.slice(0,4)));
 assert.equal(witness.rows.length,1);assert.equal(witness.rows[0].enrollmentLifetime,first);
 assert.equal(witness.rows[0].credentialGeneration,cg);
 assert.equal((await as("gw_v2_reconciler",()=>query(lookup,old.slice(0,4)))).rows.length,0);
 assert.equal((await as("gw_v2_reconciler",()=>query(lookup,[d("f"),...op.slice(1,4)]))).rows.length,0);
 const evidence=[...op.slice(0,4),account,key,cg,tg,first,"1","0"];
 const oldEvidence=[...old.slice(0,4),account,key,cg,tg,first,"1","0"];
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,oldEvidence)),"unresolved");
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,[...evidence.slice(0,-1),"1"])),"unresolved");
 await assert.rejects(as("gw_v2_runtime",()=>scalar(record,evidence)),e=>e.code==="42501");
 await assert.rejects(as("gw_v2_reconciler",()=>scalar("SELECT last_value FROM public.gw_v2_observer_lifetime")),e=>e.code==="42501");
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,[...evidence.slice(0,6),d("f"),...evidence.slice(7)])),"unresolved");
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,evidence)),"observed");
 assert.equal((await as("gw_v2_reconciler",()=>query(lookup,op.slice(0,4)))).rows.length,0);
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,evidence)),"unresolved");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,next)),"provider_availability");
 // Independent regression: an enrollment with absent budget must retain the preexisting unenrolled status.
 const absentScope=d("c");
 await query("UPDATE gw_v2_api.role_binding SET scope=$1 WHERE login='gw_v2_runtime'",[absentScope]);
 const absent=fresh("f","d");absent[0]=absentScope;
 const missingBudgetResult=await as("gw_v2_runtime",()=>scalar(claim,absent));
 await query("UPDATE gw_v2_api.role_binding SET scope=$1 WHERE login='gw_v2_runtime'",[scope]);
 assert.equal(missingBudgetResult,"unenrolled");
 // Owner-only synthetic second-account fixture: the existing dedicated
 // runtime role is deliberately NOT authorized for cross-account fallback.
 const alternate=d("f");await query("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,availability_state,availability_revision,availability_until) VALUES($1,100,'available',1,clock_timestamp()+interval '10 minutes')",[alternate]);
 const other=fresh("a","b");other[12]=alternate;
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,other)),"invalid");
 assert.equal(await scalar(claim.replace("gw_v2_api.claim_conifer","public.gw_v2_claim_conifer_reconcilable"),other),other[2]);
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,op)),"duplicate");
 assert.equal(await scalar("SELECT provider_held_spent::text FROM public.gw_v2_provider_accounts WHERE account=$1",[account]),"15");
 // Independent regression: serialize the duplicate/conflict check with an in-flight other-account claim.
 if(pgDriver&&pgPort){
  const contender=postgres({...cfg,database,username:"fixture"});
  const raced=fresh("e","d"),otherAccount=[...raced];otherAccount[12]=alternate;
  let concurrent,finished=false,locked=false;
  try{
   await contender.begin(async tx=>{
    const rows=await tx.unsafe(claim.replace("gw_v2_api.claim_conifer","public.gw_v2_claim_conifer_reconcilable"),otherAccount);
    assert.equal(Object.values(rows[0])[0],otherAccount[2]);
    concurrent=as("gw_v2_runtime",()=>scalar(claim,raced));
    concurrent.then(()=>{finished=true},()=>{finished=true});
    for(let i=0;i<200&&!finished&&!locked;i++){
     locked=(await tx.unsafe("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted) AS waiting"))[0].waiting;
     if(!finished&&!locked)await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert(finished||locked,"in-flight duplicate check did not reach a result or block on scope");
   });
   assert.equal(await concurrent,"conflict");
   assert.equal(locked,true,"observed account must wait for the scope transaction before deciding");
  }finally{await contender.end();}
 }
 await query("DELETE FROM public.gw_v2_conifer_observer_enrollment WHERE account=$1",[account]);
 const second=await enroll();assert(BigInt(second)>BigInt(first));
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,[...evidence.slice(0,8),second,"1","0"])),"unresolved");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,next)),next[2]);
 assert.equal(await as("gw_v2_runtime",()=>scalar(grant,[...next.slice(0,4),cg,tg])),next[2]);
 const latest=[...next.slice(0,4),account,key,cg,tg,second,"1","-1"];
 assert.equal(await as("gw_v2_reconciler",()=>scalar(record,latest)),"observed");
 assert.equal(await scalar("SELECT public.gw_v2_set_provider_availability($1,1,'available',clock_timestamp()+interval '2 minutes')",[account]),"updated");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,fresh("b","c")))!=="provider_availability",true);
 assert.equal(await scalar("SELECT public.gw_v2_set_provider_availability($1,2,'paused',NULL)",[account]),"updated");
 assert.equal(await as("gw_v2_runtime",()=>scalar(claim,fresh("d","e"))),"provider_availability");

 }finally{
  for(const c of roleClients.values())await c.end();
  if(admin)await admin.end();
  if(rootDb)await rootDb.end();
  if(createdDb)await bootstrap.unsafe("DROP DATABASE "+database);
  for(const role of createdRoles.reverse())await bootstrap.unsafe("DROP ROLE "+role);
  if(createdAdmin)await bootstrap.unsafe("DROP ROLE "+adminName);
  await bootstrap.end();
 }
});
