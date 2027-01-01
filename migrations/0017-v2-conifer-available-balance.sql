-- Dormant, explicit operator-enrolled, short-lived unavailability observation.
-- No existing account is enrolled, no provider credit or settlement inferred.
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
 IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('public.gw_v2_claim_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text)') AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner') AND NOT p.prosecdef)
 OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='gw_v2_api' AND n.nspowner=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner'))
 OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='gw_v2_api' AND c.relname='role_binding' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner'))
 THEN RAISE EXCEPTION 'untrusted existing observer ledger or facade ownership'; END IF;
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
CREATE SEQUENCE public.gw_v2_observer_lifetime AS bigint NO CYCLE;
ALTER SEQUENCE public.gw_v2_observer_lifetime OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON SEQUENCE public.gw_v2_observer_lifetime FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
CREATE TABLE public.gw_v2_conifer_observer_enrollment (
 account text PRIMARY KEY REFERENCES public.gw_v2_provider_accounts(account),
 credential_generation text NOT NULL CHECK(credential_generation ~ '^[0-9a-f]{64}$'),
 transport_generation text NOT NULL CHECK(transport_generation ~ '^[0-9a-f]{64}$'),
 expected_key_id text NOT NULL CHECK(expected_key_id ~ '^key_[A-Z0-9]{26}$'),
 lifetime bigint NOT NULL UNIQUE CHECK(lifetime>0)
);
ALTER TABLE public.gw_v2_conifer_observer_enrollment OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON public.gw_v2_conifer_observer_enrollment FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
CREATE FUNCTION public.gw_v2_observer_enroll_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
BEGIN
 IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'replace_observer_enrollment'; END IF;
 IF TG_OP='DELETE' THEN
   PERFORM 1 FROM public.gw_v2_provider_accounts WHERE account=OLD.account FOR UPDATE;
   RETURN OLD;
 END IF;
 PERFORM 1 FROM public.gw_v2_provider_accounts WHERE account=NEW.account FOR UPDATE;
 NEW.lifetime:=nextval('public.gw_v2_observer_lifetime');
 RETURN NEW;
END;
$f$;
ALTER FUNCTION public.gw_v2_observer_enroll_guard() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION public.gw_v2_observer_enroll_guard() FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
CREATE TRIGGER gw_v2_observer_enroll_guard BEFORE INSERT OR UPDATE OR DELETE ON public.gw_v2_conifer_observer_enrollment FOR EACH ROW EXECUTE FUNCTION public.gw_v2_observer_enroll_guard();

ALTER TABLE public.gw_v2_provider_request_bindings
 ADD COLUMN observer_lifetime bigint CHECK(observer_lifetime>0),
 ADD COLUMN observer_revision bigint CHECK(observer_revision>=0),
 ADD COLUMN observer_until timestamptz,
 ADD CONSTRAINT gw_v2_observer_generation_pair CHECK(
 (observer_lifetime IS NULL)=(observer_revision IS NULL) AND
 (observer_until IS NULL OR observer_lifetime IS NOT NULL)
 );
CREATE INDEX gw_v2_observed_account ON public.gw_v2_provider_request_bindings(provider_account,observer_lifetime,observer_revision,observer_until)
 WHERE observer_until IS NOT NULL;

-- Preserve existing claim results and duplicate semantics. Only a new
-- same-generation, explicitly enrolled Conifer claim sees the temporary signal.
CREATE OR REPLACE FUNCTION public.gw_v2_claim_conifer_reconcilable(
 s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,
 m text,p bigint,c bigint,pa text,k text,native_model text,cg text,tg text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE result text; acct public.gw_v2_provider_accounts%ROWTYPE; enrolled_epoch bigint;
BEGIN
 IF cg IS NULL OR tg IS NULL OR cg !~ '^[0-9a-f]{64}$' OR tg !~ '^[0-9a-f]{64}$'
 OR auth IS DISTINCT FROM 'conifer' OR m IS DISTINCT FROM 'paid' OR p IS NULL OR c IS NULL OR p<=0 OR p<>c
 OR pa IS NULL OR pa !~ '^[0-9a-f]{64}$' OR k IS NULL OR k !~ '^key_[A-Z0-9]{26}$'
 OR s IS NULL OR o IS NULL OR a IS NULL OR q IS NULL OR r IS NULL OR rv IS NULL OR t IS NULL OR req IS NULL
 OR s !~ '^[0-9a-f]{64}$' OR o !~ '^[0-9a-f]{64}$' OR q !~ '^[0-9a-f]{64}$'
 OR r !~ '^[0-9a-f]{64}$' OR rv !~ '^[0-9a-f]{64}$' OR t !~ '^[0-9a-f]{64}$' OR req !~ '^[0-9a-f]{64}$'
 OR native_model IS NULL OR native_model !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
 OR native_model ~* '^(auto|beta-auto|manual-router|custom-router-.*)$'
 THEN RETURN 'invalid'; END IF;
 -- Match the existing provider -> scope lock order before checking an
 -- operation or returning any pre-dispatch availability result. A different
 -- provider may be committing the same operation under the scope lock.
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND THEN RETURN 'provider_unenrolled'; END IF;
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unenrolled'; END IF;
 SELECT e.lifetime INTO enrolled_epoch FROM public.gw_v2_conifer_observer_enrollment e
 WHERE e.account=pa AND e.credential_generation=cg AND e.transport_generation=tg AND e.expected_key_id=k;
 IF enrolled_epoch IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.gw_v2_operations op WHERE op.scope=s AND op.operation_hash=o)
 AND EXISTS(SELECT 1 FROM public.gw_v2_provider_request_bindings b WHERE b.provider_account=pa
   AND b.observer_lifetime=enrolled_epoch AND b.observer_revision=acct.availability_revision AND b.observer_until>clock_timestamp())
 THEN RETURN 'provider_availability'; END IF;
 result:=public.gw_v2_claim_conifer_bound(s,o,a,q,auth,r,rv,t,req,m,p,c,pa,k,native_model);
 IF result='duplicate' THEN
   IF EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
     WHERE b.scope=s AND b.operation_hash=o AND b.quote_digest=q
       AND b.authority=auth AND b.provider_account=pa AND b.expected_key_id=k
       AND b.expected_native_model=native_model AND b.settlement_contract='conifer_named_prepaid_v1'
       AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg)
   THEN RETURN 'duplicate'; END IF;
   RETURN 'conflict';
 END IF;
 IF result IS DISTINCT FROM a::text THEN RETURN result; END IF;
 UPDATE public.gw_v2_provider_request_bindings b
 SET reconciliation_credential_generation=cg,reconciliation_transport_generation=tg,
 observer_lifetime=enrolled_epoch,observer_revision=CASE WHEN enrolled_epoch IS NOT NULL THEN acct.availability_revision END
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.authority=auth AND b.provider_account=pa AND b.expected_key_id=k
 AND b.expected_native_model=native_model AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation IS NULL AND b.reconciliation_transport_generation IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'conifer_reconciliation_claim_unconfirmed'; END IF;
 RETURN result;
END;
$f$;

-- Only the reconciler can read the original claim witness for an exact
-- held/granted attempt. No request body, provider secret or arbitrary account.
CREATE FUNCTION gw_v2_api.lookup_conifer_observer_attempt(s text,o text,a uuid,q text)
RETURNS TABLE(scope text,"operationHash" text,attempt text,"quoteDigest" text,"providerAccount" text,
 "expectedKeyId" text,"credentialGeneration" text,"transportGeneration" text,
 "enrollmentLifetime" text,"availabilityRevision" text,authority text,"dispatchGranted" boolean,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
 SELECT b.scope,b.operation_hash,b.attempt::text,b.quote_digest,b.provider_account,b.expected_key_id,
 b.reconciliation_credential_generation,b.reconciliation_transport_generation,b.observer_lifetime::text,b.observer_revision::text,
 b.authority,op.dispatch_granted,op.state
 FROM public.gw_v2_provider_request_bindings b JOIN public.gw_v2_operations op
 ON op.scope=b.scope AND op.operation_hash=b.operation_hash AND op.attempt=b.attempt AND op.quote_digest=b.quote_digest
 JOIN public.gw_v2_conifer_observer_enrollment e ON e.account=b.provider_account AND e.lifetime=b.observer_lifetime
 AND e.credential_generation=b.reconciliation_credential_generation AND e.transport_generation=b.reconciliation_transport_generation AND e.expected_key_id=b.expected_key_id
 JOIN public.gw_v2_provider_accounts acct ON acct.account=b.provider_account AND acct.availability_revision=b.observer_revision
 WHERE a IS NOT NULL AND b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q AND b.authority='conifer'
 AND b.observer_until IS NULL AND op.dispatch_granted AND op.state='held' AND op.created_at>=statement_timestamp()-interval '30 seconds'
 AND acct.availability_state='available' AND acct.availability_until>statement_timestamp()
 AND gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_reconciler']::name[]);
$f$;
ALTER FUNCTION gw_v2_api.lookup_conifer_observer_attempt(text,text,uuid,text) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.lookup_conifer_observer_attempt(text,text,uuid,text) FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
GRANT EXECUTE ON FUNCTION gw_v2_api.lookup_conifer_observer_attempt(text,text,uuid,text) TO gw_v2_reconciler;

-- A trusted verifier can record at most one observation for the exact
-- originally held/granted attempt. The conservative claim-age limit cannot
-- rejuvenate an old observation. This never changes a financial counter.
CREATE FUNCTION gw_v2_api.record_conifer_no_spendable(
 s text,o text,a uuid,q text,pa text,k text,cg text,tg text,epoch bigint,rev bigint,available bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f$
DECLARE acct public.gw_v2_provider_accounts%ROWTYPE;
BEGIN
 IF NOT COALESCE(a IS NOT NULL AND available BETWEEN -9007199254740991 AND 0 AND
 gw_v2_api.authorize_operation(s,o,a,q,ARRAY['gw_v2_reconciler']::name[]) AND
 gw_v2_api.authorize(s,pa,NULL,ARRAY['gw_v2_reconciler']::name[]),false) THEN RETURN 'unresolved'; END IF;
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND OR acct.availability_state<>'available' OR acct.availability_revision IS DISTINCT FROM rev OR acct.availability_until<=clock_timestamp()
 OR NOT EXISTS(SELECT 1 FROM public.gw_v2_conifer_observer_enrollment e WHERE e.account=pa AND e.lifetime=epoch AND e.expected_key_id=k AND e.credential_generation=cg AND e.transport_generation=tg)
 THEN RETURN 'unresolved'; END IF;
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_provider_request_bindings b SET observer_until=least(acct.availability_until,clock_timestamp()+interval '30 seconds')
 FROM public.gw_v2_operations op
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q AND b.provider_account=pa AND b.authority='conifer'
 AND b.expected_key_id=k AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg
 AND b.observer_lifetime=epoch AND b.observer_revision=rev AND b.observer_until IS NULL
 AND op.scope=b.scope AND op.operation_hash=b.operation_hash AND op.attempt=b.attempt AND op.quote_digest=b.quote_digest
 AND op.provider_account=pa AND op.dispatch_granted AND op.state='held' AND op.created_at>=clock_timestamp()-interval '30 seconds';
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 RETURN 'observed';
END;
$f$;
ALTER FUNCTION gw_v2_api.record_conifer_no_spendable(text,text,uuid,text,text,text,text,text,bigint,bigint,bigint) OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION gw_v2_api.record_conifer_no_spendable(text,text,uuid,text,text,text,text,text,bigint,bigint,bigint) FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;
GRANT EXECUTE ON FUNCTION gw_v2_api.record_conifer_no_spendable(text,text,uuid,text,text,text,text,text,bigint,bigint,bigint) TO gw_v2_reconciler;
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
-- Reject unexpected default grants, rather than silently expanding role authority.
DO $acl$
DECLARE ledger_oid oid:=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner');
BEGIN
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relowner=ledger_oid AND ((c.relname='gw_v2_observer_lifetime' AND c.relkind='S') OR (c.relname='gw_v2_conifer_observer_enrollment' AND c.relkind='r')))<>2
 OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure('public.gw_v2_observer_enroll_guard()') AND p.proowner=ledger_oid AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'])
 OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure('public.gw_v2_claim_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text)') AND p.proowner=ledger_oid AND NOT p.prosecdef)
 OR (SELECT count(*) FROM pg_proc p WHERE p.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='gw_v2_api') AND ((p.proname='lookup_conifer_observer_attempt' AND oidvectortypes(p.proargtypes)='text, text, uuid, text') OR (p.proname='record_conifer_no_spendable' AND oidvectortypes(p.proargtypes)='text, text, uuid, text, text, text, text, text, bigint, bigint, bigint')) AND p.proowner=ledger_oid AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'])<>2
 OR NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('public.gw_v2_conifer_observer_enrollment') AND t.tgfoid=to_regprocedure('public.gw_v2_observer_enroll_guard()') AND t.tgname='gw_v2_observer_enroll_guard' AND t.tgtype=31 AND t.tgenabled='O' AND NOT t.tgisinternal)
 THEN RAISE EXCEPTION 'unexpected observer ownership'; END IF;
 IF EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL aclexplode(a.attacl) x WHERE ((n.nspname='public' AND c.relname='gw_v2_conifer_observer_enrollment') OR (n.nspname='gw_v2_api' AND c.relname='role_binding')) AND x.grantee<>ledger_oid)
 OR EXISTS(SELECT 1 FROM pg_roles r CROSS JOIN pg_proc p WHERE r.rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')
 AND p.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='gw_v2_api') AND ((p.proname='lookup_conifer_observer_attempt' AND oidvectortypes(p.proargtypes)='text, text, uuid, text') OR (p.proname='record_conifer_no_spendable' AND oidvectortypes(p.proargtypes)='text, text, uuid, text, text, text, text, text, bigint, bigint, bigint'))
 AND has_function_privilege(r.rolname,p.oid,'EXECUTE') IS DISTINCT FROM (r.rolname='gw_v2_reconciler'))
 OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')
 AND (has_table_privilege(r.rolname,'public.gw_v2_conifer_observer_enrollment','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
 OR has_any_column_privilege(r.rolname,'public.gw_v2_conifer_observer_enrollment','SELECT,INSERT,UPDATE,REFERENCES')
 OR has_sequence_privilege(r.rolname,'public.gw_v2_observer_lifetime','SELECT,USAGE,UPDATE')
 OR has_function_privilege(r.rolname,'public.gw_v2_observer_enroll_guard()','EXECUTE')))
 THEN RAISE EXCEPTION 'unexpected observer effective privileges'; END IF;
 IF EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner))) x
 WHERE n.nspname='public' AND c.relname IN ('gw_v2_observer_lifetime','gw_v2_conifer_observer_enrollment') AND x.grantee<>c.relowner)
 OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
 WHERE ((n.nspname='public' AND p.proname='gw_v2_observer_enroll_guard') OR (n.nspname='gw_v2_api' AND p.proname IN ('record_conifer_no_spendable','lookup_conifer_observer_attempt')))
 AND x.grantee<>p.proowner AND NOT (n.nspname='gw_v2_api' AND x.grantee=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_reconciler') AND x.privilege_type='EXECUTE' AND NOT x.is_grantable))
 THEN RAISE EXCEPTION 'unexpected observer grants'; END IF;
END;
$acl$;
DO $existing_acl$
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
 WHEN 'lookup_conifer_observer_attempt' THEN r.rolname='gw_v2_reconciler'
 WHEN 'record_conifer_no_spendable' THEN r.rolname='gw_v2_reconciler'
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
 WHEN 'lookup_conifer_observer_attempt' THEN role.rolname='gw_v2_reconciler'
 WHEN 'record_conifer_no_spendable' THEN role.rolname='gw_v2_reconciler'
 ELSE false END)
 THEN RAISE EXCEPTION 'unexpected facade effective privilege'; END IF;
END;
$existing_acl$;
COMMIT;
