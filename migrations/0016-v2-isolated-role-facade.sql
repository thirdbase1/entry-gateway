-- Dedicated v2 database only. Operator first provisions these four fixed roles
-- without passwords in migration source. No production role creation here.
BEGIN;
SET LOCAL search_path=pg_catalog;
DO $check$
DECLARE n name; r pg_roles%ROWTYPE;
 managed boolean:=coalesce(current_setting('gw_v2.managed_bootstrap_admin',true),'')<>'';
 admin_oid oid:=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user);
BEGIN
 -- Managed mode is explicit and restricted to the actual database-owning
 -- session principal. A caller cannot enable it solely via the custom GUC.
 IF managed AND (current_setting('server_version_num')::integer<160000 OR current_user<>session_user
   OR current_setting('gw_v2.managed_bootstrap_admin',true)<>session_user
   OR session_user IN ('gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')
   OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_database WHERE datname=current_database() AND datdba=admin_oid)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE oid=admin_oid AND rolsuper))
 THEN RAISE EXCEPTION 'unsafe managed bootstrap administrator'; END IF;
 FOREACH n IN ARRAY ARRAY['gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler']::name[] LOOP
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname=n;
  IF NOT FOUND OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
   OR r.rolcanlogin IS DISTINCT FROM (n<>'gw_v2_ledger_owner')
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
     WHERE (m.member=r.oid OR m.roleid=r.oid) AND NOT
       (managed AND m.roleid=r.oid AND m.member=admin_oid AND m.admin_option AND (pg_catalog.to_jsonb(m)->>'inherit_option')::boolean IS FALSE AND (pg_catalog.to_jsonb(m)->>'set_option')::boolean IS FALSE
        AND EXISTS(SELECT 1 FROM pg_catalog.pg_roles grantor WHERE grantor.oid=m.grantor AND grantor.rolsuper)))
   OR (managed AND (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.roleid=r.oid AND m.member=admin_oid)<>1)
   OR pg_catalog.has_schema_privilege(n,'public','CREATE')
   OR pg_catalog.has_database_privilege(n,current_database(),'CREATE')
   OR pg_catalog.has_database_privilege(n,current_database(),'TEMP')
  THEN RAISE EXCEPTION 'unsafe or absent isolated ledger role: %',n; END IF;
 END LOOP;
 -- Revoked ACLs do not prevent an object owner from granting privileges
 -- back to itself. Require explicitly trusted migration/ledger ownership.
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace ns ON ns.oid=c.relnamespace
  WHERE ns.nspname='public' AND c.relname LIKE 'gw_v2_%'
  AND c.relowner NOT IN ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user),(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner')))
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace ns ON ns.oid=p.pronamespace
  WHERE ns.nspname='public' AND p.proname LIKE 'gw_v2_%'
  AND p.proowner NOT IN ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user),(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner')))
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_namespace ns WHERE ns.nspname='public'
  AND ns.nspowner NOT IN ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user),(SELECT datdba FROM pg_catalog.pg_database WHERE datname=current_database()),(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='pg_database_owner')))
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_database db JOIN pg_catalog.pg_roles dbrole ON dbrole.oid=db.datdba
  WHERE db.datname=current_database() AND dbrole.rolname NOT IN (session_user,'gw_v2_ledger_owner'))
 THEN RAISE EXCEPTION 'untrusted ledger ownership'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace ns CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(ns.nspacl,pg_catalog.acldefault('n',ns.nspowner))) x WHERE ns.nspname='public' AND x.grantee<>ns.nspowner AND x.grantee<>(SELECT datdba FROM pg_catalog.pg_database WHERE datname=current_database()) AND x.privilege_type='CREATE')
 THEN RAISE EXCEPTION 'untrusted public schema creation must be disabled'; END IF;
END;
$check$;
 -- Only the already-authorized creator can grant this membership to itself.
 -- All privileges are transactional; no application principal gains membership.
 DO $managed_open$
 BEGIN
  IF coalesce(current_setting('gw_v2.managed_bootstrap_admin',true),'')<>'' THEN
   EXECUTE format('GRANT gw_v2_ledger_owner TO %I WITH INHERIT TRUE, SET TRUE, ADMIN FALSE GRANTED BY %I',session_user,session_user);
   GRANT CREATE ON SCHEMA public TO gw_v2_ledger_owner;
  END IF;
 END;
 $managed_open$;
CREATE SCHEMA gw_v2_api AUTHORIZATION gw_v2_ledger_owner;
REVOKE ALL ON SCHEMA gw_v2_api FROM PUBLIC;
GRANT USAGE ON SCHEMA gw_v2_api TO gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
-- One dedicated login per isolated canary cohort. This is not per-customer
-- isolation for an application service that deliberately shares a DB login.
CREATE TABLE gw_v2_api.role_binding (
 login name PRIMARY KEY CHECK(login IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')),
 scope text CHECK(scope ~ '^[0-9a-f]{64}$'),
 provider_account text CHECK(provider_account ~ '^[0-9a-f]{64}$'),
 authority text NOT NULL CHECK(authority ~ '^[0-9a-f]{64}$'),
 CHECK((login='gw_v2_publisher' AND scope IS NULL AND provider_account IS NULL) OR
 (login<>'gw_v2_publisher' AND scope IS NOT NULL AND provider_account IS NOT NULL))
);
ALTER TABLE gw_v2_api.role_binding OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON gw_v2_api.role_binding FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
-- Underlying original functions stay SECURITY INVOKER; their only callable
-- service principal is the non-login facade owner. No broad schema grants.
GRANT USAGE ON SCHEMA public TO gw_v2_ledger_owner;
GRANT SELECT,INSERT,UPDATE ON public.gw_v2_budgets,public.gw_v2_operations,public.gw_v2_provider_accounts,public.gw_v2_provider_request_bindings,public.gw_v2_logical_operations,public.gw_v2_publication_heads,public.gw_v2_publication_history,public.gw_v2_publication_route_witnesses TO gw_v2_ledger_owner;
-- Transfer exact ledger functions (including nested invoker dependencies), not unrelated functions.
DO $owner$
DECLARE f record;
BEGIN
 FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace ns ON ns.oid=p.pronamespace
 WHERE ns.nspname='public' AND p.proname=ANY(ARRAY[
 'gw_v2_claim','gw_v2_settle','gw_v2_grant_dispatch','gw_v2_claim_provider_bound','gw_v2_grant_provider_bound','gw_v2_bind_provider_request','gw_v2_lookup_provider_request',
 'gw_v2_set_provider_availability','gw_v2_provider_held_operations','gw_v2_claim_logical_operation','gw_v2_publish_route_table','gw_v2_claim_conifer_bound','gw_v2_grant_conifer_bound','gw_v2_bind_conifer_request','gw_v2_lookup_conifer_request','gw_v2_settle_conifer_bound','gw_v2_claim_conifer_reconcilable','gw_v2_lookup_conifer_reconciliation','gw_v2_settle_conifer_reconcilable','gw_v2_grant_conifer_reconcilable','gw_v2_bind_conifer_reconcilable','gw_v2_lookup_conifer_reconcilable_request'])
 LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO gw_v2_ledger_owner',f.sig);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler',f.sig);
 END LOOP;
END;
$owner$;
REVOKE ALL ON public.gw_v2_budgets,public.gw_v2_operations,public.gw_v2_provider_accounts,public.gw_v2_provider_request_bindings,public.gw_v2_logical_operations,public.gw_v2_publication_heads,public.gw_v2_publication_history,public.gw_v2_publication_route_witnesses FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
CREATE FUNCTION gw_v2_api.authorize(s text,pa text,au text,allowed name[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT EXISTS(SELECT 1 FROM gw_v2_api.role_binding b WHERE b.login=session_user AND b.login=ANY(allowed)
 AND (s IS NULL OR b.scope=s) AND (pa IS NULL OR b.provider_account=pa) AND (au IS NULL OR b.authority=au))
$f$;
CREATE FUNCTION gw_v2_api.authorize_operation(s text,o text,a uuid,q text,allowed name[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT EXISTS(SELECT 1 FROM public.gw_v2_operations op JOIN gw_v2_api.role_binding b ON b.scope=op.scope AND b.provider_account=op.provider_account
 JOIN public.gw_v2_provider_request_bindings pb ON pb.scope=op.scope AND pb.operation_hash=op.operation_hash AND pb.attempt=op.attempt AND pb.quote_digest=op.quote_digest AND pb.provider_account=op.provider_account
 WHERE pb.reconciliation_credential_generation IS NOT NULL AND pb.reconciliation_transport_generation IS NOT NULL
 AND b.login=session_user AND b.login=ANY(allowed) AND op.scope=s AND op.operation_hash=o AND (a IS NULL OR op.attempt=a) AND op.quote_digest=q)
$f$;
CREATE FUNCTION gw_v2_api.logical_claim(s text,o text,p text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(s IS NOT NULL AND gw_v2_api.authorize(s,NULL,NULL,ARRAY['gw_v2_runtime']::name[]),false) THEN RETURN 'invalid'; END IF;
 RETURN public.gw_v2_claim_logical_operation(s,o,p);
END;
$f$;
ALTER FUNCTION gw_v2_api.logical_claim(text,text,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.logical_claim(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.logical_claim(text,text,text) TO gw_v2_runtime;
CREATE FUNCTION gw_v2_api.claim_conifer(s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,m text,p bigint,c bigint,pa text,k text,native_model text,cg text,tg text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(s IS NOT NULL AND pa IS NOT NULL AND gw_v2_api.authorize(s,pa,NULL,ARRAY['gw_v2_runtime']::name[]),false) THEN RETURN 'invalid'; END IF;
 RETURN public.gw_v2_claim_conifer_reconcilable(s,o,a,q,auth,r,rv,t,req,m,p,c,pa,k,native_model,cg,tg);
END;
$f$;
ALTER FUNCTION gw_v2_api.claim_conifer(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.claim_conifer(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.claim_conifer(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) TO gw_v2_runtime;
CREATE FUNCTION gw_v2_api.grant_conifer(s text,o text,a uuid,q text,cg text,tg text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_runtime']::name[]),false) THEN RETURN 'not_reserved'; END IF;
 RETURN public.gw_v2_grant_conifer_reconcilable(s,o,a,q,cg,tg);
END;
$f$;
ALTER FUNCTION gw_v2_api.grant_conifer(text,text,uuid,text,text,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.grant_conifer(text,text,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.grant_conifer(text,text,uuid,text,text,text) TO gw_v2_runtime;
CREATE FUNCTION gw_v2_api.bind_conifer(s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text,cg text,tg text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND pa IS NOT NULL AND gw_v2_api.authorize(s,pa,NULL,ARRAY['gw_v2_runtime']::name[]) AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_runtime']::name[]),false) THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_bind_conifer_reconcilable(s,o,a,q,auth,pa,k,provider_id,cg,tg);
END;
$f$;
ALTER FUNCTION gw_v2_api.bind_conifer(text,text,uuid,text,text,text,text,text,text,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.bind_conifer(text,text,uuid,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.bind_conifer(text,text,uuid,text,text,text,text,text,text,text) TO gw_v2_runtime;
CREATE FUNCTION gw_v2_api.settle_refusal(s text,o text,a uuid,q text,receipt text,p bigint,c bigint,outcome text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND outcome='refused_before_dispatch' AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_runtime']::name[]),false) THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_settle(s,o,a,q,receipt,p,c,outcome);
END;
$f$;
ALTER FUNCTION gw_v2_api.settle_refusal(text,text,uuid,text,text,bigint,bigint,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.settle_refusal(text,text,uuid,text,text,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.settle_refusal(text,text,uuid,text,text,bigint,bigint,text) TO gw_v2_runtime;
CREATE FUNCTION gw_v2_api.settle_reconcilable(s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text,native_model text,receipt text,p bigint,c bigint,outcome text,r text,rv text,t text,req text,cg text,tg text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND pa IS NOT NULL AND gw_v2_api.authorize(s,pa,NULL,ARRAY['gw_v2_runtime','gw_v2_reconciler']::name[]) AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_runtime','gw_v2_reconciler']::name[]),false) THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_settle_conifer_reconcilable(s,o,a,q,auth,pa,k,provider_id,native_model,receipt,p,c,outcome,r,rv,t,req,cg,tg);
END;
$f$;
ALTER FUNCTION gw_v2_api.settle_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text,text,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.settle_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.settle_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text,text,text) TO gw_v2_runtime,gw_v2_reconciler;
CREATE FUNCTION gw_v2_api.publish(a text,key_id text,key_check text,expected_pub bigint,expected_binding bigint,next_pub bigint,next_binding bigint,snapshot text,routes jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND gw_v2_api.authorize(NULL,NULL,a,ARRAY['gw_v2_publisher']::name[]),false) THEN RETURN 'invalid'; END IF;
 RETURN public.gw_v2_publish_route_table(a,key_id,key_check,expected_pub,expected_binding,next_pub,next_binding,snapshot,routes);
END;
$f$;
ALTER FUNCTION gw_v2_api.publish(text,text,text,bigint,bigint,bigint,bigint,text,jsonb) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.publish(text,text,text,bigint,bigint,bigint,bigint,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.publish(text,text,text,bigint,bigint,bigint,bigint,text,jsonb) TO gw_v2_publisher;
CREATE FUNCTION gw_v2_api.lookup(s text,o text,q text) RETURNS TABLE(attempt text,"quoteDigest" text,state text,"dispatchGranted" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT op.attempt::text,op.quote_digest,op.state,op.dispatch_granted FROM public.gw_v2_operations op
 WHERE op.scope=s AND op.operation_hash=o AND op.quote_digest=q
 AND gw_v2_api.authorize_operation(s,o,NULL,q,ARRAY['gw_v2_runtime']::name[])
$f$;
CREATE FUNCTION gw_v2_api.lookup_conifer(s text,o text,a uuid,q text,cg text,tg text) RETURNS TABLE(provider_request_id text,authority text,provider_account text,expected_key_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT * FROM public.gw_v2_lookup_conifer_reconcilable_request(s,o,a,q,cg,tg)
 WHERE a IS NOT NULL AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_runtime']::name[])
$f$;
CREATE FUNCTION gw_v2_api.lookup_reconciliation(s text,o text,a uuid,q text)
RETURNS TABLE(scope text,"operationHash" text,attempt text,"quoteDigest" text,state text,authority text,route text,revision text,tariff text,"requestDigest" text,mode text,"maxProviderNano" text,"maxChargeNano" text,"providerAccount" text,"expectedKeyId" text,"providerRequestId" text,"nativeModel" text,"credentialGeneration" text,"transportGeneration" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT * FROM public.gw_v2_lookup_conifer_reconciliation(s,o,a,q)
 WHERE a IS NOT NULL AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_reconciler']::name[])
$f$;
CREATE FUNCTION gw_v2_api.restore(a text) RETURNS TABLE("publicationRevision" text,"bindingRevision" text,"snapshotId" text,"commitmentKeyId" text,"commitmentKeyCheck" text,"routeWitnesses" jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT h.publication_revision::text,h.binding_revision::text,h.snapshot_id,h.commitment_key_id,h.commitment_key_check,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('routeId',w.route_id::text,'routeRevision',w.route_revision,'providerAccount',w.provider_account,'credentialGeneration',w.credential_generation,'transportGeneration',w.transport_generation,'bindingCommitment',w.binding_commitment,'transportCommitment',w.transport_commitment) ORDER BY w.route_id)
 FROM public.gw_v2_publication_route_witnesses w WHERE w.authority=h.authority AND w.publication_revision=h.publication_revision),'[]'::jsonb)
 FROM public.gw_v2_publication_heads h WHERE h.authority=a AND a IS NOT NULL AND gw_v2_api.authorize(NULL,NULL,a,ARRAY['gw_v2_runtime','gw_v2_publisher']::name[])
$f$;
ALTER FUNCTION gw_v2_api.authorize(text,text,text,name[]) OWNER TO gw_v2_ledger_owner;
ALTER FUNCTION gw_v2_api.authorize_operation(text,text,uuid,text,name[]) OWNER TO gw_v2_ledger_owner;
ALTER FUNCTION gw_v2_api.lookup(text,text,text) OWNER TO gw_v2_ledger_owner;
ALTER FUNCTION gw_v2_api.lookup_conifer(text,text,uuid,text,text,text) OWNER TO gw_v2_ledger_owner;
ALTER FUNCTION gw_v2_api.lookup_reconciliation(text,text,uuid,text) OWNER TO gw_v2_ledger_owner;
ALTER FUNCTION gw_v2_api.restore(text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.authorize(text,text,text,name[]),gw_v2_api.authorize_operation(text,text,uuid,text,name[]),gw_v2_api.lookup(text,text,text),gw_v2_api.lookup_conifer(text,text,uuid,text,text,text),gw_v2_api.lookup_reconciliation(text,text,uuid,text),gw_v2_api.restore(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.lookup(text,text,text),gw_v2_api.lookup_conifer(text,text,uuid,text,text,text) TO gw_v2_runtime;
GRANT EXECUTE ON FUNCTION gw_v2_api.lookup_reconciliation(text,text,uuid,text) TO gw_v2_reconciler;
GRANT EXECUTE ON FUNCTION gw_v2_api.restore(text) TO gw_v2_runtime,gw_v2_publisher;
CREATE FUNCTION gw_v2_api.runtime_cohort() RETURNS TABLE(scope text,"providerAccount" text,authority text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT b.scope,b.provider_account,b.authority FROM gw_v2_api.role_binding b WHERE b.login=session_user AND b.login='gw_v2_runtime'
$f$;
ALTER FUNCTION gw_v2_api.runtime_cohort() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.runtime_cohort() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gw_v2_api.runtime_cohort() TO gw_v2_runtime;
-- Close the temporary owner privilege before proving the final role and ACL
-- state. The original creator-only admin grants (by a true superuser) remain
-- non-inheriting and cannot be removed by a managed PostgreSQL administrator.
DO $managed_close$
DECLARE n name; r pg_roles%ROWTYPE;
 managed boolean:=coalesce(current_setting('gw_v2.managed_bootstrap_admin',true),'')<>'';
 admin_oid oid:=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user);
BEGIN
 IF managed THEN
  REVOKE CREATE ON SCHEMA public FROM gw_v2_ledger_owner;
  EXECUTE format('REVOKE gw_v2_ledger_owner FROM %I GRANTED BY %I',session_user,session_user);
 END IF;
 FOREACH n IN ARRAY ARRAY['gw_v2_ledger_owner','gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler']::name[] LOOP
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname=n;
  IF NOT FOUND OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
   OR r.rolcanlogin IS DISTINCT FROM (n<>'gw_v2_ledger_owner')
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
     WHERE (m.member=r.oid OR m.roleid=r.oid) AND NOT
       (managed AND m.roleid=r.oid AND m.member=admin_oid AND m.admin_option AND (pg_catalog.to_jsonb(m)->>'inherit_option')::boolean IS FALSE AND (pg_catalog.to_jsonb(m)->>'set_option')::boolean IS FALSE
        AND EXISTS(SELECT 1 FROM pg_catalog.pg_roles grantor WHERE grantor.oid=m.grantor AND grantor.rolsuper)))
   OR (managed AND (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.roleid=r.oid AND m.member=admin_oid)<>1)
   OR pg_catalog.has_schema_privilege(n,'public','CREATE')
   OR pg_catalog.has_database_privilege(n,current_database(),'CREATE')
   OR pg_catalog.has_database_privilege(n,current_database(),'TEMP')
  THEN RAISE EXCEPTION 'unsafe final isolated ledger role: %',n; END IF;
 END LOOP;
END;
$managed_close$;
-- Unexpected grants to other principals on ledger relations are not
-- silently inherited: this migration is for a dedicated, clean ledger.
DO $acl$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('r',c.relowner))) x
 WHERE n.nspname='public' AND c.relname=ANY(ARRAY['gw_v2_budgets','gw_v2_operations','gw_v2_provider_accounts','gw_v2_provider_request_bindings','gw_v2_logical_operations','gw_v2_publication_heads','gw_v2_publication_history','gw_v2_publication_route_witnesses'])
 AND x.grantee<>c.relowner AND x.grantee<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner'))
 THEN RAISE EXCEPTION 'unexpected ledger relation ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) x
 WHERE n.nspname='public' AND p.proname LIKE 'gw_v2_%' AND x.grantee<>p.proowner)
 THEN RAISE EXCEPTION 'unexpected underlying ledger function ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x WHERE n.nspname='public' AND c.relname LIKE 'gw_v2_%'
 AND x.grantee<>c.relowner AND x.grantee<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner'))
 THEN RAISE EXCEPTION 'unexpected ledger column ACL'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='gw_v2_api' AND n.nspowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner'))
 OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='gw_v2_api' AND c.relname='role_binding' AND c.relowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner'))
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='gw_v2_api' AND (p.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner') OR NOT p.prosecdef))
 THEN RAISE EXCEPTION 'unexpected facade ownership'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(n.nspacl,pg_catalog.acldefault('n',n.nspowner))) x
 WHERE n.nspname='gw_v2_api' AND (n.nspowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner')
 OR (x.grantee<>n.nspowner AND NOT (x.privilege_type='USAGE' AND NOT x.is_grantable AND x.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler'))))))
 THEN RAISE EXCEPTION 'unexpected facade schema ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('r',c.relowner))) x
 WHERE n.nspname='gw_v2_api' AND c.relname='role_binding'
 AND (c.relowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner') OR x.grantee<>c.relowner))
 THEN RAISE EXCEPTION 'unexpected binding table ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) x
 LEFT JOIN pg_catalog.pg_roles r ON r.oid=x.grantee
 WHERE n.nspname='gw_v2_api' AND (p.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='gw_v2_ledger_owner') OR NOT p.prosecdef
 OR (x.grantee<>p.proowner AND NOT COALESCE(x.privilege_type='EXECUTE' AND NOT x.is_grantable AND
 CASE p.proname
 WHEN 'logical_claim' THEN r.rolname='gw_v2_runtime'
 WHEN 'claim_conifer' THEN r.rolname='gw_v2_runtime'
 WHEN 'grant_conifer' THEN r.rolname='gw_v2_runtime'
 WHEN 'bind_conifer' THEN r.rolname='gw_v2_runtime'
 WHEN 'settle_refusal' THEN r.rolname='gw_v2_runtime'
 WHEN 'lookup' THEN r.rolname='gw_v2_runtime'
 WHEN 'lookup_conifer' THEN r.rolname='gw_v2_runtime'
 WHEN 'settle_reconcilable' THEN r.rolname IN ('gw_v2_runtime','gw_v2_reconciler')
 WHEN 'lookup_reconciliation' THEN r.rolname='gw_v2_reconciler'
 WHEN 'publish' THEN r.rolname='gw_v2_publisher'
 WHEN 'restore' THEN r.rolname IN ('gw_v2_runtime','gw_v2_publisher')
 WHEN 'runtime_cohort' THEN r.rolname='gw_v2_runtime'
 ELSE false END,false))))
 THEN RAISE EXCEPTION 'unexpected facade function ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN (SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')) role
 WHERE n.nspname='gw_v2_api' AND pg_catalog.has_function_privilege(role.rolname,p.oid,'EXECUTE') IS DISTINCT FROM
 CASE p.proname
 WHEN 'logical_claim' THEN role.rolname='gw_v2_runtime'
 WHEN 'claim_conifer' THEN role.rolname='gw_v2_runtime'
 WHEN 'grant_conifer' THEN role.rolname='gw_v2_runtime'
 WHEN 'bind_conifer' THEN role.rolname='gw_v2_runtime'
 WHEN 'settle_refusal' THEN role.rolname='gw_v2_runtime'
 WHEN 'lookup' THEN role.rolname='gw_v2_runtime'
 WHEN 'lookup_conifer' THEN role.rolname='gw_v2_runtime'
 WHEN 'settle_reconcilable' THEN role.rolname IN ('gw_v2_runtime','gw_v2_reconciler')
 WHEN 'lookup_reconciliation' THEN role.rolname='gw_v2_reconciler'
 WHEN 'publish' THEN role.rolname='gw_v2_publisher'
 WHEN 'restore' THEN role.rolname IN ('gw_v2_runtime','gw_v2_publisher')
 WHEN 'runtime_cohort' THEN role.rolname='gw_v2_runtime'
 ELSE false END)
 THEN RAISE EXCEPTION 'unexpected facade effective privilege'; END IF;
END;
$acl$;
COMMIT;
