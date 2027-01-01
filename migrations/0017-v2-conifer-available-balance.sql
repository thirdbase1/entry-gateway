-- Dormant, explicit operator-enrolled, short-lived unavailability observation.
-- No existing account is enrolled, no provider credit or settlement inferred.
BEGIN;
SET LOCAL search_path=pg_catalog;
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
-- Reject unexpected default grants, rather than silently expanding role authority.
DO $acl$
BEGIN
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
COMMIT;
