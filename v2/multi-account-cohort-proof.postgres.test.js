// Local, disposable, read-only authorization relation proof. Never a
// migration, live facade, credential enrollment or cross-account dispatch.
import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile,readdir} from "node:fs/promises";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority,publicationCommitmentKeyCheck} from "./durable-route-publication.js";
import {compileTrustedRouteTable} from "./trusted-route-table.js";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
import {authority,keyId,keyHex,account,scope,expectedKeyId,operatorConfig,configBindings,body,routeId,modelId} from "./operator-authority-fixture-data.js";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT||0);
const hash=v=>createHash("sha256").update(v).digest("hex");
const h=c=>c.repeat(64),accountB=hash("fixture-second-provider-account"),scopeB=hash("fixture-different-tenant-scope");
const routeB="12345678-1234-1234-1234-123456789abd",cgB=hash("fixture-second-credential"),tgB=hash("fixture-second-transport"),keyB="key_"+"Z".repeat(26);
const roles=["gw_v2_ledger_owner","gw_v2_runtime","gw_v2_publisher","gw_v2_reconciler","fixture_multi_runtime_a","fixture_multi_runtime_b"];
const key=Buffer.from(keyHex,"hex");
const receipt=id=>createHash("sha256").update("entry-v2-receipt:").update(JSON.stringify(["conifer",id])).digest("hex");
const value=async(sql,text,args=[])=>Object.values((await sql.unsafe(text,args))[0])[0];
const quoteHash=quote=>createHash("sha256").update("entry-v2-quote:").update(JSON.stringify(quote)).digest("hex");

// Exact same-model synthetic compiler input. The existing Worker authority
// loader must still refuse this multi-account shape. Only the local proof
// owner can feed the compiler/publication ledger directly.
async function syntheticInput(){
 const c=operatorConfig({maxProviderNano:"6"});
 const source=await createWorkerV2AuthoritySource(configBindings(c,{chunked:true}))({authorityId:authority,commitmentKeyId:keyId});
 const input=await source.loadPublishedInput(),draft=structuredClone(input.publication.routes[0]),binding=structuredClone(input.bindings.get(draft.bindingId));
 const native=structuredClone(binding.nativeRoutes.get(routeId));
 Object.assign(draft,{routeId:routeB,bindingId:"fixture-second-account-binding",priority:2});
 Object.assign(binding,{providerId:"fixture-conifer-second",providerAccount:accountB,credentialGeneration:cgB,transportGeneration:tgB,approvedModels:[{modelId,routeId:routeB,revision:1}]});
 Object.assign(native,{routeId:routeB,provider:binding.providerId,upstreamModel:"fixture-second-native",upstreamApiKeyEnv:"GATEWAY_V2_PROVIDER_SECRET_"+cgB.toUpperCase()});
 binding.nativeRoutes=new Map([[routeB,native]]);
 const contract=structuredClone(input.operatorPolicy.contracts[0]);
 contract.routeId=routeB;
 Object.assign(contract.profile,{attestationId:hash("fixture-second-account-attestation"),expectedKeyId:keyB,nativeModel:native.upstreamModel,maxProviderNano:"4"});
 Object.assign(contract.profile.prepaidOnlyWitness,{providerAccount:accountB,credentialGeneration:cgB,expectedKeyId:keyB,nativeModel:native.upstreamModel});
 input.publication.routes.push(draft);input.bindings.set(draft.bindingId,binding);input.operatorPolicy.contracts.push(contract);
 // Reconstruct a raw operator config only to prove the existing loader stays
 // closed. This contains references and synthetic identities, no secrets.
 c.routes=structuredClone(input.publication.routes);c.contracts=structuredClone(input.operatorPolicy.contracts);
 c.bindings=[...input.bindings].map(([bindingId,b])=>({...b,bindingId,nativeRoutes:[...b.nativeRoutes.values()]}));
 await assert.rejects(createWorkerV2AuthoritySource(configBindings(c,{chunked:true}))({authorityId:authority,commitmentKeyId:keyId}),/invalid_operator_authority_config/);
 return input;
}

// Test-only separate schema. No runtime mutation methods or executable
// ledger wrappers exist here. The proposed relation yields BOOLEAN only
// under actual distinct login identities and committed HMAC route rows.
const relationSQL=`
CREATE SCHEMA fixture_multi AUTHORIZATION gw_v2_ledger_owner;
REVOKE ALL ON SCHEMA fixture_multi FROM PUBLIC;
GRANT USAGE ON SCHEMA fixture_multi TO fixture_multi_runtime_a,fixture_multi_runtime_b;
CREATE TABLE fixture_multi.subjects(
 login name PRIMARY KEY, scope text NOT NULL CHECK(scope ~ '^[0-9a-f]{64}$'),
 authority text NOT NULL CHECK(authority ~ '^[0-9a-f]{64}$')
);
CREATE TABLE fixture_multi.account_enrollment(
 scope text NOT NULL CHECK(scope ~ '^[0-9a-f]{64}$'), authority text NOT NULL CHECK(authority ~ '^[0-9a-f]{64}$'),
 account text NOT NULL REFERENCES public.gw_v2_provider_accounts(account),
 epoch bigint GENERATED ALWAYS AS IDENTITY, active boolean NOT NULL DEFAULT true,
 PRIMARY KEY(scope,authority,account,epoch)
);
CREATE UNIQUE INDEX fixture_multi_active_account ON fixture_multi.account_enrollment(scope,authority,account) WHERE active;
CREATE TABLE fixture_multi.route_enrollment(
 scope text NOT NULL, authority text NOT NULL, account text NOT NULL, epoch bigint NOT NULL,
 publication_revision bigint NOT NULL, binding_revision bigint NOT NULL, snapshot_id text NOT NULL,
 route_id uuid NOT NULL, route_revision bigint NOT NULL CHECK(route_revision>0),
 credential_generation text NOT NULL, transport_generation text NOT NULL, binding_commitment text NOT NULL, transport_commitment text NOT NULL,
 quote_route text NOT NULL, quote_revision text NOT NULL, quote_tariff text NOT NULL,
 expected_key_id text NOT NULL CHECK(expected_key_id ~ '^key_[A-Z0-9]{26}$'),
 max_nano bigint NOT NULL CHECK(max_nano>0), contract_id text NOT NULL CHECK(contract_id='conifer-named-prepaid-v1'),
 PRIMARY KEY(scope,authority,account,epoch,publication_revision,route_id),
 FOREIGN KEY(scope,authority,account,epoch) REFERENCES fixture_multi.account_enrollment(scope,authority,account,epoch),
 FOREIGN KEY(authority,publication_revision,route_id) REFERENCES public.gw_v2_publication_route_witnesses(authority,publication_revision,route_id)
);
ALTER TABLE fixture_multi.subjects OWNER TO gw_v2_ledger_owner;
ALTER TABLE fixture_multi.account_enrollment OWNER TO gw_v2_ledger_owner;
ALTER TABLE fixture_multi.route_enrollment OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON ALL TABLES IN SCHEMA fixture_multi FROM PUBLIC,fixture_multi_runtime_a,fixture_multi_runtime_b;
CREATE FUNCTION fixture_multi.may_claim(
 s text,au text,pa text,ep bigint,pr bigint,br bigint,snapshot text,rid uuid,rr bigint,cg text,tg text,
 qr text,qv text,qt text,k text,m bigint,contract text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT EXISTS(
  SELECT 1 FROM fixture_multi.subjects sub
  JOIN fixture_multi.account_enrollment en ON en.scope=sub.scope AND en.authority=sub.authority
  JOIN fixture_multi.route_enrollment re ON re.scope=en.scope AND re.authority=en.authority AND re.account=en.account AND re.epoch=en.epoch
  JOIN public.gw_v2_publication_heads head ON head.authority=re.authority AND head.publication_revision=re.publication_revision
      AND head.binding_revision=re.binding_revision AND head.snapshot_id=re.snapshot_id
  JOIN public.gw_v2_publication_route_witnesses w ON w.authority=re.authority AND w.publication_revision=re.publication_revision
      AND w.route_id=re.route_id AND w.route_revision=re.route_revision AND w.provider_account=re.account
      AND w.credential_generation=re.credential_generation AND w.transport_generation=re.transport_generation
      AND w.binding_commitment=re.binding_commitment AND w.transport_commitment=re.transport_commitment
  WHERE sub.login=session_user AND sub.scope=s AND sub.authority=au AND en.active
      AND en.account=pa AND en.epoch=ep AND re.publication_revision=pr AND re.binding_revision=br AND re.snapshot_id=snapshot
      AND re.route_id=rid AND re.route_revision=rr AND re.credential_generation=cg AND re.transport_generation=tg
      AND re.quote_route=qr AND re.quote_revision=qv AND re.quote_tariff=qt AND re.expected_key_id=k
      AND re.max_nano=m AND re.contract_id=contract
 )
$f$;
ALTER FUNCTION fixture_multi.may_claim(text,text,text,bigint,bigint,bigint,text,uuid,bigint,text,text,text,text,text,text,bigint,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION fixture_multi.may_claim(text,text,text,bigint,bigint,bigint,text,uuid,bigint,text,text,text,text,text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fixture_multi.may_claim(text,text,text,bigint,bigint,bigint,text,uuid,bigint,text,text,text,text,text,text,bigint,text) TO fixture_multi_runtime_a,fixture_multi_runtime_b;
`;
const maySQL="SELECT fixture_multi.may_claim($1,$2,$3,$4::bigint,$5::bigint,$6::bigint,$7,$8::uuid,$9::bigint,$10,$11,$12,$13,$14,$15,$16::bigint,$17)";
const claimArgs=o=>[o.scope,o.operationHash,o.attempt,o.quoteDigest,"conifer",o.identity.route,o.identity.revision,o.identity.tariff,o.requestDigest,"paid",o.cap,o.cap,o.identity.providerAccount,o.key,o.nativeModel,o.identity.credentialGeneration,o.identity.transportGeneration];
const ids=o=>[o.scope,o.operationHash,o.attempt,o.quoteDigest];
const grantArgs=o=>[...ids(o),o.identity.credentialGeneration,o.identity.transportGeneration];
const bindArgs=(o,id)=>[...ids(o),"conifer",o.identity.providerAccount,o.key,id,o.identity.credentialGeneration,o.identity.transportGeneration];
const settleArgs=(o,id,nano)=>[...ids(o),"conifer",o.identity.providerAccount,o.key,id,o.nativeModel,receipt(id),nano,nano,"succeeded",o.identity.route,o.identity.revision,o.identity.tariff,o.requestDigest,o.identity.credentialGeneration,o.identity.transportGeneration];
function operation(identity,label,cap,keyId,nativeModel){
 const requestDigest=hash("fixture-request-"+label),quote={authority:"conifer",providerAccount:identity.providerAccount,route:identity.route,revision:identity.revision,tariff:identity.tariff,
 requestDigest,mode:"paid",maxProviderNano:cap,maxChargeNano:cap};
 return {scope,operationHash:hash("fixture-op-"+label),attempt:randomUUID(),quoteDigest:quoteHash(quote),identity,requestDigest,cap,key:keyId,nativeModel};
}

test("future multi-account relation read-only proof: actual role isolation, HMAC current route and same-scope ledger caps; no new dispatch authority",{skip:!port,timeout:90000},async()=>{
 assert(Number.isInteger(port)&&port>1024&&port<65536);
 const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
 const cfg={host:"127.0.0.1",port,username:"fixture",database:"postgres",ssl:false,max:1,connect_timeout:5};
 const admin=postgres(cfg),database="gw_multi_account_fixture_"+randomUUID().replaceAll("-",""),created=[];
 let db,legacy,roleA,roleB,contenders,createdDb=false;
 try{
  await admin.unsafe("CREATE DATABASE "+database);createdDb=true;
  for(const [i,r] of roles.entries()){await admin.unsafe("CREATE ROLE "+r+(i?" LOGIN":" NOLOGIN")+" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");created.push(r);}
  db=postgres({...cfg,database});
  await db.unsafe("REVOKE TEMPORARY,CREATE ON DATABASE "+database+" FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  const root=new URL("../migrations/",import.meta.url);
  for(const f of (await readdir(root)).filter(f=>/^00(0[6-9]|1[0-7])-.*\.sql$/.test(f)).sort())await db.unsafe(await readFile(new URL(f,root),"utf8"));
  const legacyRoles=await db.unsafe("SELECT login::text,scope,provider_account,authority FROM gw_v2_api.role_binding");assert.equal(legacyRoles.length,0);
  await db.unsafe("INSERT INTO public.gw_v2_provider_accounts(account,provider_cap,unresolved_operation_cap,availability_state,availability_revision,availability_until) VALUES($1,8,8,'available',1,clock_timestamp()+interval '10 minutes'),($2,8,8,'available',1,clock_timestamp()+interval '10 minutes')",[account,accountB]);
  await db.unsafe("INSERT INTO public.gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,10,10),($2,6,6)",[scope,scopeB]);
  await db.unsafe("INSERT INTO gw_v2_api.role_binding(login,scope,provider_account,authority) VALUES('gw_v2_runtime',$1,$2,$3),('gw_v2_reconciler',$1,$2,$3),('gw_v2_publisher',NULL,NULL,$3)",[scope,account,authority]);
  await db.unsafe("INSERT INTO public.gw_v2_publication_heads(authority,commitment_key_id,commitment_key_check) VALUES($1,$2,$3)",[authority,keyId,publicationCommitmentKeyCheck(authority,key)]);
  const input=await syntheticInput();
  const writer=createDurableRoutePublicationAuthority({authority,commitmentKeyId:keyId,privateCommitmentKey:key,query:(text,p)=>db.unsafe(text,p)});
  const publication=await writer.publish({expectedPublicationRevision:0,expectedBindingRevision:0,input});assert.equal(publication.ok,true,JSON.stringify(publication));
  const table=compileTrustedRouteTable({principal:input.principal,publicationWitness:publication.publicationWitness});assert.equal(table.ok,true);
  const selection=table.select({model:body.model,protocol:"openai-chat",body,inputTokenUpperBound:50,maxOutputTokens:10,atMs:0});
  assert.equal(selection.ok,true);assert.equal(selection.candidates.length,2);
  const identityByRoute=new Map(selection.candidates.map(c=>[table.inspect(c).routeId,table.inspect(c)]));
  const a=identityByRoute.get(routeId),b=identityByRoute.get(routeB);assert.equal(a.providerAccount,account);assert.equal(b.providerAccount,accountB);
  assert.equal(a.modelId,b.modelId);assert.notEqual(a.credentialGeneration,b.credentialGeneration);
  await db.unsafe(relationSQL);
  await db.unsafe("INSERT INTO fixture_multi.subjects(login,scope,authority) VALUES('fixture_multi_runtime_a',$1,$2),('fixture_multi_runtime_b',$3,$2)",[scope,authority,scopeB]);
  async function enroll(pa,tenantScope=scope){return value(db,"INSERT INTO fixture_multi.account_enrollment(scope,authority,account) VALUES($1,$2,$3) RETURNING epoch::text",[tenantScope,authority,pa]);}
  async function routeGrant(identity,epoch,keyId,cap,tenantScope=scope){
   const w=publication.routeWitnesses.find(x=>x.routeId===identity.routeId);
   await db.unsafe(`INSERT INTO fixture_multi.route_enrollment(scope,authority,account,epoch,publication_revision,binding_revision,snapshot_id,route_id,route_revision,credential_generation,transport_generation,binding_commitment,transport_commitment,quote_route,quote_revision,quote_tariff,expected_key_id,max_nano,contract_id)
   VALUES($1,$2,$3,$4::bigint,$5::bigint,$6::bigint,$7,$8::uuid,$9::bigint,$10,$11,$12,$13,$14,$15,$16,$17,$18::bigint,'conifer-named-prepaid-v1')`,
   [tenantScope,authority,identity.providerAccount,epoch,"1","1",publication.snapshotId,w.routeId,String(w.routeRevision),w.credentialGeneration,w.transportGeneration,w.bindingCommitment,w.transportCommitment,identity.route,identity.revision,identity.tariff,keyId,cap]);
   return [tenantScope,authority,identity.providerAccount,epoch,"1","1",publication.snapshotId,w.routeId,String(w.routeRevision),w.credentialGeneration,w.transportGeneration,identity.route,identity.revision,identity.tariff,keyId,cap,"conifer-named-prepaid-v1"];
  }
  const epochA=await enroll(account),epochB=await enroll(accountB),allowA=await routeGrant(a,epochA,expectedKeyId,"6"),allowB=await routeGrant(b,epochB,keyB,"4");
  legacy=postgres({...cfg,database,username:"gw_v2_runtime"});roleA=postgres({...cfg,database,username:"fixture_multi_runtime_a"});roleB=postgres({...cfg,database,username:"fixture_multi_runtime_b"});
  assert.equal(await value(roleA,"SELECT session_user::text"),"fixture_multi_runtime_a");assert.equal(await value(roleB,"SELECT session_user::text"),"fixture_multi_runtime_b");
  assert.equal(await value(roleA,maySQL,allowA),true);assert.equal(await value(roleA,maySQL,allowB),true);
  assert.equal(await value(roleB,maySQL,allowA),false);assert.equal(await value(roleB,maySQL,allowB),false);
  // Even an independently enrolled same physical account/authority under a
  // second scope cannot broaden either actual login's exact tenant binding.
  const tenantEpoch=await enroll(accountB,scopeB),tenantGrant=await routeGrant(b,tenantEpoch,keyB,"4",scopeB);
  assert.equal(await value(roleB,maySQL,tenantGrant),true);assert.equal(await value(roleA,maySQL,tenantGrant),false);
  assert.equal(await value(roleB,maySQL,allowB),false);
  await assert.rejects(enroll(accountB),e=>e.code==="23505");
  await assert.rejects(routeGrant(b,epochB,keyB,"4"),e=>e.code==="23505");
  await assert.rejects(legacy.unsafe(maySQL,allowA),e=>e.code==="42501");
  const originalWitness=publication.routeWitnesses.find(w=>w.routeId===routeB);
  await db.unsafe("UPDATE fixture_multi.route_enrollment SET binding_commitment=$1 WHERE scope=$2 AND route_id=$3::uuid",[h("0"),scope,routeB]);
  assert.equal(await value(roleA,maySQL,allowB),false);
  await db.unsafe("UPDATE fixture_multi.route_enrollment SET binding_commitment=$1 WHERE scope=$2 AND route_id=$3::uuid",[originalWitness.bindingCommitment,scope,routeB]);
  assert.equal(await value(roleA,maySQL,allowB),true);
  for(const [index,wrong] of [[0,null],[0,"malformed-scope"],[0,scopeB],[1,h("0")],[2,h("0")],[3,"999"],[4,"2"],[5,"2"],[6,h("0")],[7,routeId],[8,"2"],[9,h("a")],[10,h("a")],[11,h("a")],[12,h("a")],[13,h("a")],[14,expectedKeyId],[15,"5"],[16,"unreviewed-contract"]]){
   const args=allowB.slice();args[index]=wrong;assert.equal(await value(roleA,maySQL,args),false,index);
  }
  for(const role of [roleA,roleB]){
   await assert.rejects(role.unsafe("SELECT * FROM fixture_multi.route_enrollment"),e=>e.code==="42501");
   await assert.rejects(role.unsafe("UPDATE fixture_multi.account_enrollment SET active=false"),e=>e.code==="42501");
   await assert.rejects(role.unsafe("SELECT * FROM public.gw_v2_operations"),e=>e.code==="42501");
   await assert.rejects(role.unsafe("SET ROLE gw_v2_ledger_owner"),e=>e.code==="42501");
   await assert.rejects(role.unsafe("CREATE TEMP TABLE fixture_bad(x int)"),e=>e.code==="42501");
   await assert.rejects(role.unsafe("CREATE TABLE public.fixture_bad(x int)"),e=>e.code==="42501");
   await assert.rejects(role.unsafe(V2_SQL.claimReconcilableProviderBound,claimArgs(operation(b,"denied","4",keyB,"fixture-second-native"))),e=>e.code==="42501");
  }
  // A prototype eligibility result is never dispatch authority. The actual
  // existing application role remains bound to only account A.
  // Real account A and B transactions sharing scope B serialize at the
  // one scope budget; neither can independently reserve that scope twice.
  contenders=postgres({...cfg,database,max:2});
  const raceA={...operation(a,"race-a","6",expectedKeyId,"fixture-named-model"),scope:scopeB};
  const raceB={...operation(b,"race-b","4",keyB,"fixture-second-native"),scope:scopeB};
  const race=await Promise.all([value(contenders,V2_SQL.claimReconcilableProviderBound,claimArgs(raceA)),value(contenders,V2_SQL.claimReconcilableProviderBound,claimArgs(raceB))]);
  assert.equal(race.filter(v=>v==="budget").length,1);
  const winner=race[0]===raceA.attempt?raceA:raceB;assert.equal(race.filter(v=>v===winner.attempt).length,1);
  assert.equal(await value(db,V2_SQL.settle,[...ids(winner),h("d"),"0","0","refused_before_dispatch"]),"settled");
  const opA=operation(a,"a","6",expectedKeyId,"fixture-named-model"),opB=operation(b,"b","4",keyB,"fixture-second-native");
  const existingClaim=isolatedRoleStatement(V2_SQL.claimReconcilableProviderBound);
  assert.equal(await value(legacy,existingClaim,claimArgs(opB)),"invalid");
  assert.equal(await value(legacy,existingClaim,claimArgs(opA)),opA.attempt);
  // Owner-only direct ledger exercises same-scope accounting without
  // granting a multi-account runtime path.
  assert.equal(await value(db,V2_SQL.claimReconcilableProviderBound,claimArgs(opB)),opB.attempt);
  const counters=async()=>Object.fromEntries((await db.unsafe("SELECT scope AS id,provider_held_spent::text AS spent FROM public.gw_v2_budgets UNION ALL SELECT account,provider_held_spent::text FROM public.gw_v2_provider_accounts")).map(r=>[r.id,r.spent]));
  assert.deepEqual(await counters(),{[scope]:"10",[scopeB]:"0",[account]:"6",[accountB]:"4"});
  const third=operation(b,"third","4",keyB,"fixture-second-native");assert.equal(await value(db,V2_SQL.claimReconcilableProviderBound,claimArgs(third)),"budget");
  const duplicate={...opB,operationHash:opA.operationHash};assert.equal(await value(db,V2_SQL.claimReconcilableProviderBound,claimArgs(duplicate)),"conflict");
  assert.equal(await value(db,V2_SQL.claimReconcilableProviderBound,claimArgs(opA)),"duplicate");
  assert.equal(await value(legacy,isolatedRoleStatement(V2_SQL.grantReconcilableProviderBound),grantArgs(opB)),"not_reserved");
  assert.equal((await legacy.unsafe(isolatedRoleStatement(V2_SQL.lookup),[scope,opB.operationHash,opB.quoteDigest])).length,0);
  assert.equal(await value(db,V2_SQL.grantReconcilableProviderBound,grantArgs(opA)),opA.attempt);
  assert.equal(await value(db,V2_SQL.grantReconcilableProviderBound,grantArgs(opB)),opB.attempt);
  assert.equal(await value(db,V2_SQL.grantReconcilableProviderBound,grantArgs(opB)),"not_reserved");
  const providerId="req_"+"B".repeat(26);
  assert.equal(await value(db,V2_SQL.bindReconcilableProviderRequest,bindArgs(opA,providerId)),"bound");
  assert.equal(await value(db,V2_SQL.bindReconcilableProviderRequest,bindArgs(opB,providerId)),"bound");
  assert.equal(await value(legacy,isolatedRoleStatement(V2_SQL.settleReconcilableProviderBound),settleArgs(opB,providerId,"2")),"unresolved");
  const wrong=settleArgs(opA,providerId,"2");wrong[17]=h("a");
  assert.equal(await value(db,V2_SQL.settleReconcilableProviderBound,wrong),"unresolved");
  assert.equal(await value(db,V2_SQL.settle,[...ids(opB),h("e"),"0","0","refused_before_dispatch"]),"unresolved");
  assert.equal(await value(db,V2_SQL.settleReconcilableProviderBound,settleArgs(opA,providerId,"2")),"settled");
  assert.equal(await value(db,V2_SQL.settleReconcilableProviderBound,settleArgs(opA,providerId,"2")),"settled");
  assert.equal(await value(db,V2_SQL.settleReconcilableProviderBound,settleArgs(opB,providerId,"2")),"conflict");
  assert.deepEqual(await counters(),{[scope]:"6",[scopeB]:"0",[account]:"2",[accountB]:"4"});
  assert.equal(await value(db,"SELECT state FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2",[scope,opB.operationHash]),"held");
  // Explicit retirement/re-enrollment requires a new lifetime and grant.
  await db.unsafe("UPDATE fixture_multi.account_enrollment SET active=false WHERE scope=$1 AND authority=$2 AND account=$3 AND epoch=$4::bigint",[scope,authority,accountB,epochB]);
  const replacement=await enroll(accountB);assert(BigInt(replacement)>BigInt(epochB));
  assert.equal(await value(roleA,maySQL,allowB),false);
  const notEnrolled=allowB.slice();notEnrolled[3]=replacement;assert.equal(await value(roleA,maySQL,notEnrolled),false);
  const newGrant=await routeGrant(b,replacement,keyB,"4");assert.equal(await value(roleA,maySQL,newGrant),true);assert.equal(await value(roleA,maySQL,allowB),false);
  // Advancing existing durable publication makes the prior route grant stale
  // even though the immutable witness remains in history.
  const next=structuredClone(input);next.publication.revision=2;next.publication.routes[0].priority=3;
  const advanced=await writer.publish({expectedPublicationRevision:1,expectedBindingRevision:1,input:next});assert.equal(advanced.ok,true);
  assert.equal(await value(roleA,maySQL,allowA),false);assert.equal(await value(roleA,maySQL,newGrant),false);
  assert.equal(await value(db,"SELECT count(*)::int FROM public.gw_v2_publication_route_witnesses WHERE authority=$1",[authority]),4);
  assert.deepEqual(await counters(),{[scope]:"6",[scopeB]:"0",[account]:"2",[accountB]:"4"});
 }finally{
  for(const c of [contenders,roleA,roleB,legacy,db])if(c)await c.end();
  if(createdDb)await admin.unsafe("DROP DATABASE "+database);
  for(const r of created.reverse())await admin.unsafe("DROP ROLE "+r);
  await admin.end();
 }
});
