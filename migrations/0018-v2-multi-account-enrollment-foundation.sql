-- Dormant multi-account enrollment identity foundation, no new authorization,
-- application role, runtime facade, provider dispatch or settlement functions.
-- Install only on an isolated dedicated ledger after 0006–0017; empty by default.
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
 IF NOT managed AND (current_user<>session_user OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE oid=admin_oid AND rolsuper))
 THEN RAISE EXCEPTION 'unsafe strict bootstrap administrator'; END IF;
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
 OR NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='gw_v2_observer_lifetime' AND c.relkind='S' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner'))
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

CREATE SEQUENCE public.gw_v2_multi_enrollment_lifetime AS bigint NO CYCLE CACHE 1;
ALTER SEQUENCE public.gw_v2_multi_enrollment_lifetime OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON SEQUENCE public.gw_v2_multi_enrollment_lifetime FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

-- Exact future login identity is stored once, never reused after retirement.
-- A row is descriptive only: it has no existing role/facade authority.
CREATE TABLE public.gw_v2_multi_subjects (
 lifetime bigint PRIMARY KEY CHECK(lifetime>0),
 login_name text NOT NULL UNIQUE,
 login_oid oid NOT NULL UNIQUE CHECK(login_oid<>0),
 kind text NOT NULL CHECK(kind IN ('runtime','reconciler')),
 scope text NOT NULL REFERENCES public.gw_v2_budgets(scope),
 authority text NOT NULL REFERENCES public.gw_v2_publication_heads(authority),
 active boolean NOT NULL DEFAULT true,
 active_accounts integer NOT NULL DEFAULT 0 CHECK(active_accounts BETWEEN 0 AND 32),
 CHECK(login_name ~ ('^gw_v2_multi_'||kind||'_[a-z0-9_]{1,40}$')),
 UNIQUE(lifetime,scope,authority)
);
CREATE UNIQUE INDEX gw_v2_multi_active_subject ON public.gw_v2_multi_subjects(scope,authority,kind) WHERE active;
ALTER TABLE public.gw_v2_multi_subjects OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON public.gw_v2_multi_subjects FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

-- Each exact generation pair is an immutable enrollment, not a reusable
-- account alias. Route/publication/contract/claim pins remain future work.
CREATE TABLE public.gw_v2_multi_account_enrollments (
 lifetime bigint PRIMARY KEY CHECK(lifetime>0),
 subject_lifetime bigint NOT NULL,
 scope text NOT NULL,
 authority text NOT NULL,
 provider_account text NOT NULL REFERENCES public.gw_v2_provider_accounts(account),
 credential_generation text NOT NULL CHECK(credential_generation ~ '^[0-9a-f]{64}$'),
 transport_generation text NOT NULL CHECK(transport_generation ~ '^[0-9a-f]{64}$'),
 active boolean NOT NULL DEFAULT true,
 FOREIGN KEY(subject_lifetime,scope,authority) REFERENCES public.gw_v2_multi_subjects(lifetime,scope,authority),
 UNIQUE(subject_lifetime,provider_account,credential_generation,transport_generation)
);
CREATE INDEX gw_v2_multi_active_account ON public.gw_v2_multi_account_enrollments(subject_lifetime,provider_account) WHERE active;
ALTER TABLE public.gw_v2_multi_account_enrollments OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON public.gw_v2_multi_account_enrollments FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

CREATE FUNCTION public.gw_v2_multi_subject_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
DECLARE r pg_roles%ROWTYPE; dbowner oid:=(SELECT datdba FROM pg_database WHERE datname=current_database());
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'immutable_multi_subject'; END IF;
 IF TG_OP='UPDATE' THEN
  IF (OLD.lifetime,OLD.login_name,OLD.login_oid,OLD.kind,OLD.scope,OLD.authority)
   IS DISTINCT FROM (NEW.lifetime,NEW.login_name,NEW.login_oid,NEW.kind,NEW.scope,NEW.authority)
  THEN RAISE EXCEPTION 'immutable_multi_subject'; END IF;
  IF OLD.active AND NOT NEW.active AND NEW.active_accounts=OLD.active_accounts THEN RETURN NEW; END IF;
  -- The only other update is an exact nested account counter transition.
  -- This guards accidental ledger-owner writes, not a malicious owner who
  -- can replace triggers; eventual application roles have no table rights.
  IF OLD.active IS NOT DISTINCT FROM NEW.active AND pg_trigger_depth()=2 AND
    abs(NEW.active_accounts-OLD.active_accounts)=1 THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'immutable_multi_subject';
 END IF;
 IF NEW.active IS DISTINCT FROM true THEN RAISE EXCEPTION 'invalid_multi_subject'; END IF;
 SELECT * INTO r FROM pg_roles WHERE oid=NEW.login_oid AND rolname::text=NEW.login_name;
 IF NOT FOUND OR NOT r.rolcanlogin OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
 OR NEW.kind NOT IN ('runtime','reconciler') OR NEW.login_name !~ ('^gw_v2_multi_'||NEW.kind||'_[a-z0-9_]{1,40}$')
 OR EXISTS(SELECT 1 FROM pg_auth_members m WHERE (m.member=r.oid OR m.roleid=r.oid) AND NOT
   (current_setting('server_version_num')::integer>=160000 AND m.roleid=r.oid AND m.member=dbowner AND m.admin_option
    AND (to_jsonb(m)->>'inherit_option')::boolean IS FALSE AND (to_jsonb(m)->>'set_option')::boolean IS FALSE
    AND EXISTS(SELECT 1 FROM pg_roles g WHERE g.oid=m.grantor AND g.rolsuper)))
 OR (SELECT count(*) FROM pg_auth_members m WHERE m.roleid=r.oid AND m.member=dbowner)>1
 OR has_schema_privilege(r.rolname,'public','CREATE') OR has_schema_privilege(r.rolname,'gw_v2_api','USAGE')
 OR has_database_privilege(r.rolname,current_database(),'CREATE') OR has_database_privilege(r.rolname,current_database(),'TEMP')
 -- A future login is still only metadata here. Refuse one which already
 -- has direct ledger rights; activation must independently reattest this.
 OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE ((n.nspname='public' AND c.relname LIKE 'gw_v2_%') OR n.nspname='gw_v2_api')
  AND CASE WHEN c.relkind IN ('r','p') THEN (has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) ELSE false END)
 OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname LIKE 'gw_v2_%'
  AND CASE WHEN c.relkind='S' THEN has_sequence_privilege(r.rolname,c.oid,'SELECT,USAGE,UPDATE') ELSE false END)
 OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE ((n.nspname='public' AND p.proname LIKE 'gw_v2_%') OR n.nspname='gw_v2_api')
  AND has_function_privilege(r.rolname,p.oid,'EXECUTE'))
 THEN RAISE EXCEPTION 'invalid_multi_subject'; END IF;
 NEW.lifetime:=nextval('public.gw_v2_multi_enrollment_lifetime');NEW.active_accounts:=0;
 RETURN NEW;
END;
$f$;
ALTER FUNCTION public.gw_v2_multi_subject_guard() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION public.gw_v2_multi_subject_guard() FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

CREATE FUNCTION public.gw_v2_multi_account_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'immutable_multi_account_enrollment'; END IF;
 IF TG_OP='UPDATE' THEN
  IF (OLD.lifetime,OLD.subject_lifetime,OLD.scope,OLD.authority,OLD.provider_account,OLD.credential_generation,OLD.transport_generation)
   IS DISTINCT FROM (NEW.lifetime,NEW.subject_lifetime,NEW.scope,NEW.authority,NEW.provider_account,NEW.credential_generation,NEW.transport_generation)
  OR NOT OLD.active OR NEW.active IS DISTINCT FROM false
  THEN RAISE EXCEPTION 'immutable_multi_account_enrollment'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.active IS DISTINCT FROM true THEN RAISE EXCEPTION 'invalid_multi_account_enrollment'; END IF;
 NEW.lifetime:=nextval('public.gw_v2_multi_enrollment_lifetime');
 RETURN NEW;
END;
$f$;
ALTER FUNCTION public.gw_v2_multi_account_guard() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION public.gw_v2_multi_account_guard() FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

-- Atomic row UPDATE rather than COUNT under a lock: REPEATABLE READ or
-- SERIALIZABLE writers cannot pass a stale count snapshot. AFTER row
-- constraints avoid a parent→child unique-index wait with retirement.
CREATE FUNCTION public.gw_v2_multi_account_counter() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
BEGIN
 IF TG_OP='INSERT' THEN
  UPDATE public.gw_v2_multi_subjects SET active_accounts=active_accounts+1
   WHERE lifetime=NEW.subject_lifetime AND scope=NEW.scope AND authority=NEW.authority AND active AND active_accounts<32;
  IF NOT FOUND THEN RAISE EXCEPTION 'multi_subject_retired_or_capacity'; END IF;
 ELSE
  UPDATE public.gw_v2_multi_subjects SET active_accounts=active_accounts-1
   WHERE lifetime=NEW.subject_lifetime AND scope=NEW.scope AND authority=NEW.authority AND active_accounts>0;
  IF NOT FOUND THEN RAISE EXCEPTION 'multi_enrollment_counter_unconfirmed'; END IF;
 END IF;
 RETURN NULL;
END;
$f$;
ALTER FUNCTION public.gw_v2_multi_account_counter() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION public.gw_v2_multi_account_counter() FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

CREATE FUNCTION public.gw_v2_multi_no_truncate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
BEGIN
 RAISE EXCEPTION 'immutable_multi_enrollment_history';
END;
$f$;
ALTER FUNCTION public.gw_v2_multi_no_truncate() OWNER TO gw_v2_ledger_owner;
REVOKE ALL ON FUNCTION public.gw_v2_multi_no_truncate() FROM PUBLIC,gw_v2_runtime,gw_v2_publisher,gw_v2_reconciler;

CREATE TRIGGER gw_v2_multi_subject_guard BEFORE INSERT OR UPDATE OR DELETE ON public.gw_v2_multi_subjects
 FOR EACH ROW EXECUTE FUNCTION public.gw_v2_multi_subject_guard();
CREATE TRIGGER gw_v2_multi_account_guard BEFORE INSERT OR UPDATE OR DELETE ON public.gw_v2_multi_account_enrollments
 FOR EACH ROW EXECUTE FUNCTION public.gw_v2_multi_account_guard();
CREATE TRIGGER gw_v2_multi_account_counter AFTER INSERT OR UPDATE ON public.gw_v2_multi_account_enrollments
 FOR EACH ROW EXECUTE FUNCTION public.gw_v2_multi_account_counter();
CREATE TRIGGER gw_v2_multi_subject_no_truncate BEFORE TRUNCATE ON public.gw_v2_multi_subjects
 FOR EACH STATEMENT EXECUTE FUNCTION public.gw_v2_multi_no_truncate();
CREATE TRIGGER gw_v2_multi_account_no_truncate BEFORE TRUNCATE ON public.gw_v2_multi_account_enrollments
 FOR EACH STATEMENT EXECUTE FUNCTION public.gw_v2_multi_no_truncate();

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

DO $multi_acl$
DECLARE ledger_oid oid:=(SELECT oid FROM pg_roles WHERE rolname='gw_v2_ledger_owner');
BEGIN
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relowner=ledger_oid AND ((c.relname='gw_v2_multi_enrollment_lifetime' AND c.relkind='S') OR
    (c.relname IN ('gw_v2_multi_subjects','gw_v2_multi_account_enrollments') AND c.relkind='r')))<>3
 OR (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
   AND p.proname IN ('gw_v2_multi_subject_guard','gw_v2_multi_account_guard','gw_v2_multi_account_counter','gw_v2_multi_no_truncate')
   AND p.pronargs=0 AND p.prorettype='trigger'::regtype AND p.proowner=ledger_oid AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'])<>4
 OR (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled='O' AND
    ((t.tgrelid=to_regclass('public.gw_v2_multi_subjects') AND t.tgfoid=to_regprocedure('public.gw_v2_multi_subject_guard()') AND t.tgname='gw_v2_multi_subject_guard' AND t.tgtype=31) OR
     (t.tgrelid=to_regclass('public.gw_v2_multi_account_enrollments') AND t.tgfoid=to_regprocedure('public.gw_v2_multi_account_guard()') AND t.tgname='gw_v2_multi_account_guard' AND t.tgtype=31) OR
     (t.tgrelid=to_regclass('public.gw_v2_multi_account_enrollments') AND t.tgfoid=to_regprocedure('public.gw_v2_multi_account_counter()') AND t.tgname='gw_v2_multi_account_counter' AND t.tgtype=21) OR
     (t.tgrelid=to_regclass('public.gw_v2_multi_subjects') AND t.tgfoid=to_regprocedure('public.gw_v2_multi_no_truncate()') AND t.tgname='gw_v2_multi_subject_no_truncate' AND t.tgtype=34) OR
     (t.tgrelid=to_regclass('public.gw_v2_multi_account_enrollments') AND t.tgfoid=to_regprocedure('public.gw_v2_multi_no_truncate()') AND t.tgname='gw_v2_multi_account_no_truncate' AND t.tgtype=34)))<>5
 THEN RAISE EXCEPTION 'unexpected multi enrollment ownership'; END IF;
 IF EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner))) x
  WHERE n.nspname='public' AND c.relname IN ('gw_v2_multi_enrollment_lifetime','gw_v2_multi_subjects','gw_v2_multi_account_enrollments') AND x.grantee<>ledger_oid)
 OR EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  CROSS JOIN LATERAL aclexplode(a.attacl) x WHERE n.nspname='public' AND c.relname IN ('gw_v2_multi_subjects','gw_v2_multi_account_enrollments') AND x.grantee<>ledger_oid)
 OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
  WHERE n.nspname='public' AND p.proname IN ('gw_v2_multi_subject_guard','gw_v2_multi_account_guard','gw_v2_multi_account_counter','gw_v2_multi_no_truncate') AND x.grantee<>ledger_oid)
 OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler') AND
   (has_table_privilege(r.rolname,'public.gw_v2_multi_subjects','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(r.rolname,'public.gw_v2_multi_subjects','SELECT,INSERT,UPDATE,REFERENCES')
   OR has_table_privilege(r.rolname,'public.gw_v2_multi_account_enrollments','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   OR has_any_column_privilege(r.rolname,'public.gw_v2_multi_account_enrollments','SELECT,INSERT,UPDATE,REFERENCES')
   OR has_sequence_privilege(r.rolname,'public.gw_v2_multi_enrollment_lifetime','SELECT,USAGE,UPDATE')
   OR has_function_privilege(r.rolname,'public.gw_v2_multi_subject_guard()','EXECUTE')
   OR has_function_privilege(r.rolname,'public.gw_v2_multi_account_guard()','EXECUTE')
   OR has_function_privilege(r.rolname,'public.gw_v2_multi_account_counter()','EXECUTE')
   OR has_function_privilege(r.rolname,'public.gw_v2_multi_no_truncate()','EXECUTE')))
 THEN RAISE EXCEPTION 'unexpected multi enrollment grants'; END IF;
END;
$multi_acl$;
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
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
 WHERE n.nspname='gw_v2_api' AND c.relname='role_binding' AND x.grantee<>c.relowner)
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='gw_v2_api' AND c.relname='role_binding' AND r.rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')
 AND (pg_catalog.has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
 OR pg_catalog.has_any_column_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
 THEN RAISE EXCEPTION 'unexpected binding column ACL'; END IF;
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('s',c.relowner))) x
 WHERE n.nspname='public' AND c.relname='gw_v2_observer_lifetime' AND c.relkind='S' AND x.grantee<>c.relowner)
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname IN ('gw_v2_runtime','gw_v2_publisher','gw_v2_reconciler')
 AND pg_catalog.has_sequence_privilege(r.rolname,'public.gw_v2_observer_lifetime','SELECT,USAGE,UPDATE'))
 THEN RAISE EXCEPTION 'unexpected observer sequence ACL'; END IF;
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
