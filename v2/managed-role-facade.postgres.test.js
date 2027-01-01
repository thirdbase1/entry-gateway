import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
 test('managed PostgreSQL owner bootstraps narrow facade with exact final creator-only admin grants',{skip:!port,timeout:90000},async()=>{
const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||'postgres')).default;
const root=postgres({host:'127.0.0.1',port,username:'fixture',database:'postgres',ssl:false,max:1,connect_timeout:5});
const suffix=randomUUID().replaceAll('-','');const adminName='gw_bootstrap_'+suffix;const dbName='gw_managed_'+suffix;
const roles=['gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler'];
const migrationPath=new URL('../migrations/',import.meta.url);
const migration=await readFile(new URL('0016-v2-isolated-role-facade.sql',migrationPath),'utf8');
let admin,rootDb;const clients=[];const createdRoles=[];let createdDb=false,createdAdmin=false;
let count=0;
const eq=(a,b)=>{count++;assert.equal(a,b)};
const equal=(a,b)=>{count++;assert.deepEqual(a,b)};
const rejects=async(p,re)=>{count++;await assert.rejects(p,re)};
try {
 await root.unsafe('CREATE ROLE '+adminName+' LOGIN CREATEROLE CREATEDB NOSUPERUSER');createdAdmin=true;
 await root.unsafe('CREATE DATABASE '+dbName+' OWNER '+adminName);createdDb=true;
 admin=postgres({host:'127.0.0.1',port,username:adminName,database:dbName,ssl:false,max:1,connect_timeout:3});
 rootDb=postgres({host:'127.0.0.1',port,username:'fixture',database:dbName,ssl:false,max:1,connect_timeout:3});
 clients.push(admin,rootDb);
 await admin.unsafe('REVOKE TEMPORARY,CREATE ON DATABASE '+dbName+' FROM PUBLIC');
 await admin.unsafe('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
 for(const path of (await readdir(migrationPath)).filter(f=>/^00(0[6-9]|1[0-5])-.*\.sql$/.test(f)).sort())await admin.unsafe(await readFile(new URL(path,migrationPath),'utf8'));
 for(const [i,role] of roles.entries()){await admin.unsafe('CREATE ROLE '+role+(i?' LOGIN':' NOLOGIN')+' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT');createdRoles.push(role);}
 const getMemberships=()=>admin.unsafe("SELECT r.rolname AS role,m.rolname AS member,g.rolname AS grantor,a.admin_option,a.inherit_option,a.set_option FROM pg_catalog.pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member JOIN pg_roles g ON g.oid=a.grantor WHERE r.rolname IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler') OR m.rolname IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler') ORDER BY r.rolname,m.rolname,g.rolname");
 const baseline=await getMemberships();
 eq(baseline.length,4);eq(baseline.every(m=>m.member===adminName&&m.grantor==='fixture'&&m.admin_option&&!m.inherit_option&&!m.set_option),true);
 const rolledBack=async()=>{await admin.unsafe("ROLLBACK");eq((await admin`SELECT to_regnamespace('gw_v2_api') IS NULL AS rolledback`)[0].rolledback,true)};
 await rejects(admin.unsafe(migration),/unsafe or absent isolated ledger role/);await rolledBack();
 await admin.unsafe('REVOKE gw_v2_ledger_owner FROM '+adminName);
 equal(await getMemberships(),baseline);
 await admin.unsafe("SET gw_v2.managed_bootstrap_admin = 'different_admin'");
 await rejects(admin.unsafe(migration),/unsafe managed bootstrap administrator/);await rolledBack();
 await admin.unsafe("SET gw_v2.managed_bootstrap_admin = '"+adminName+"'");
 // Existing unauthorized grants, from any direction, must fail before ownership transfer.
 await root.unsafe("GRANT gw_v2_ledger_owner TO gw_v2_runtime");
 await rejects(admin.unsafe(migration),/unsafe or absent isolated ledger role/);await rolledBack();
 await root.unsafe("REVOKE gw_v2_ledger_owner FROM gw_v2_runtime");
 await root.unsafe("GRANT gw_v2_runtime TO gw_v2_reconciler");
 await rejects(admin.unsafe(migration),/unsafe or absent isolated ledger role/);await rolledBack();
 await root.unsafe("REVOKE gw_v2_runtime FROM gw_v2_reconciler");
 await root.unsafe("GRANT gw_v2_runtime TO "+adminName+" WITH SET TRUE");
 await rejects(admin.unsafe(migration),/unsafe or absent isolated ledger role/);await rolledBack();
 await root.unsafe("GRANT gw_v2_runtime TO "+adminName+" WITH SET FALSE");
 equal(await getMemberships(),baseline);
 await rootDb.unsafe("ALTER TABLE public.gw_v2_operations OWNER TO gw_v2_runtime");
 await rejects(admin.unsafe(migration),/untrusted ledger ownership/);await rolledBack();
 await rootDb.unsafe("ALTER TABLE public.gw_v2_operations OWNER TO "+adminName);
 await admin.unsafe("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO gw_v2_publisher");
 await rejects(admin.unsafe(migration),/unexpected facade function ACL/);await rolledBack();
 // Late rollback must restore both role membership and original ownership.
 equal(await getMemberships(),baseline);
 eq((await admin`SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE') AS allowed`)[0].allowed,false);
 eq((await admin.unsafe("SELECT pg_get_userbyid(proowner) AS role FROM pg_proc WHERE proname='gw_v2_claim'"))[0].role,adminName);
 await admin.unsafe("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM gw_v2_publisher");
 await admin.unsafe(migration);
 equal(await getMemberships(),baseline);
 eq((await admin`SELECT has_schema_privilege('gw_v2_ledger_owner','public','CREATE') AS allowed`)[0].allowed,false);
 eq((await admin.unsafe("SELECT count(*)::int AS count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname='gw_v2_api' AND NOT (r.rolname='gw_v2_ledger_owner' AND p.prosecdef)"))[0].count,0);
 await rejects(admin.unsafe("SET ROLE gw_v2_ledger_owner"),e=>e.code==='42501');
 for(const role of roles.slice(1)) {
  const client=postgres({host:'127.0.0.1',port,username:role,database:dbName,ssl:false,max:1,connect_timeout:3});clients.push(client);
  eq((await client`SELECT session_user::text AS role`)[0].role,role);
  for(const q of ["SELECT * FROM public.gw_v2_budgets","SELECT * FROM gw_v2_api.role_binding","SET ROLE gw_v2_ledger_owner","CREATE TEMP TABLE bad(x int)","CREATE TABLE public.bad(x int)"])await rejects(client.unsafe(q),e=>e.code==='42501');
  if(role==='gw_v2_runtime'){
   eq((await client.unsafe("SELECT * FROM gw_v2_api.runtime_cohort()")).length,0);
   await rejects(client.unsafe("SELECT gw_v2_api.publish(NULL,NULL,NULL,0,0,0,0,NULL,'[]'::jsonb)"),e=>e.code==='42501');
  }else{
   await rejects(client.unsafe("SELECT * FROM gw_v2_api.runtime_cohort()"),e=>e.code==='42501');
  }
 }
 console.log('managed role proof passed: '+count+' assertions; no activation or enrolled rows');
} finally {for(const c of clients)await c.end();if(createdDb)await root.unsafe('DROP DATABASE '+dbName);for(const role of createdRoles.reverse())await root.unsafe('DROP ROLE '+role);if(createdAdmin)await root.unsafe('DROP ROLE '+adminName);await root.end()}
});

// Keep the original strict role-free provisioning path available to actual
// superusers. The managed-mode capability is never enabled implicitly.
test('strict superuser path requires and retains zero dedicated role memberships',{skip:!port,timeout:90000},async()=>{
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||'postgres')).default;
 const cfg={host:'127.0.0.1',port,username:'fixture',database:'postgres',ssl:false,max:1,connect_timeout:5};
 const admin=postgres(cfg),dbName='gw_strict_'+randomUUID().replaceAll('-','');
 const created=[];let sql,createdDb=false;
 try{
  await admin.unsafe('CREATE DATABASE '+dbName);createdDb=true;
  for(const [i,role] of ['gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler'].entries()){
   await admin.unsafe('CREATE ROLE '+role+(i?' LOGIN':' NOLOGIN')+' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT');created.push(role);
  }
  sql=postgres({...cfg,database:dbName});
  await sql.unsafe('REVOKE TEMPORARY,CREATE ON DATABASE '+dbName+' FROM PUBLIC');
  await sql.unsafe('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  const source=new URL('../migrations/',import.meta.url);
  for(const file of (await readdir(source)).filter(f=>/^00(0[6-9]|1[0-5])-.*\.sql$/.test(f)).sort())await sql.unsafe(await readFile(new URL(file,source),'utf8'));
  await sql.unsafe("SET gw_v2.managed_bootstrap_admin='fixture'");
  const migration=await readFile(new URL('0016-v2-isolated-role-facade.sql',source),'utf8');
  await assert.rejects(sql.unsafe(migration),/unsafe managed bootstrap administrator/);await sql.unsafe('ROLLBACK');
  await sql.unsafe("RESET gw_v2.managed_bootstrap_admin");
  await sql.unsafe(migration);
  assert.equal((await sql.unsafe("SELECT count(*)::integer AS count FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member WHERE r.rolname IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler') OR m.rolname IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')"))[0].count,0);
  assert.equal((await sql.unsafe("SELECT count(*)::integer AS count FROM pg_namespace n JOIN pg_roles r ON n.nspowner=r.oid WHERE n.nspname='gw_v2_api' AND r.rolname='gw_v2_ledger_owner'"))[0].count,1);
 } finally {
  if(sql)await sql.end();
  if(createdDb)await admin.unsafe('DROP DATABASE '+dbName);
  for(const role of created.reverse())await admin.unsafe('DROP ROLE '+role);
  await admin.end();
 }
});
