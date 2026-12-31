-- Dormant, generation-bound read-only reconciliation. No scheduler, runtime
-- role grants, inference replay, or retroactive enrollment of old attempts.
BEGIN;
ALTER TABLE public.gw_v2_provider_request_bindings
 ADD COLUMN reconciliation_credential_generation text CHECK(reconciliation_credential_generation ~ '^[0-9a-f]{64}$'),
 ADD COLUMN reconciliation_transport_generation text CHECK(reconciliation_transport_generation ~ '^[0-9a-f]{64}$'),
 ADD CONSTRAINT gw_v2_reconciliation_generation_pair CHECK(
   (reconciliation_credential_generation IS NULL)=(reconciliation_transport_generation IS NULL)
   AND (reconciliation_credential_generation IS NULL OR settlement_contract IS NOT DISTINCT FROM 'conifer_named_prepaid_v1')
 );

-- Once recorded, the original generation pair is immutable even across
-- later binding updates; a live granted/known request cannot be retrofitted.
CREATE FUNCTION public.gw_v2_keep_conifer_reconciliation_generation()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF (OLD.reconciliation_credential_generation,OLD.reconciliation_transport_generation)
 IS DISTINCT FROM (NEW.reconciliation_credential_generation,NEW.reconciliation_transport_generation)
 THEN
  IF OLD.reconciliation_credential_generation IS NOT NULL OR OLD.provider_request_id IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM public.gw_v2_operations op
      WHERE op.scope=OLD.scope AND op.operation_hash=OLD.operation_hash AND op.attempt=OLD.attempt
        AND op.quote_digest=OLD.quote_digest AND op.state='held' AND NOT op.dispatch_granted)
  THEN RAISE EXCEPTION 'immutable_conifer_reconciliation_generation'; END IF;
 END IF;
 RETURN NEW;
END;
$f$;
CREATE TRIGGER gw_v2_conifer_reconciliation_generation_immutable
 BEFORE UPDATE OF reconciliation_credential_generation,reconciliation_transport_generation
 ON public.gw_v2_provider_request_bindings FOR EACH ROW
 EXECUTE FUNCTION public.gw_v2_keep_conifer_reconciliation_generation();
REVOKE ALL ON FUNCTION public.gw_v2_keep_conifer_reconciliation_generation() FROM PUBLIC;

-- Mark the original exact credential and transport generation in the same
-- transaction as the existing dedicated provider-bound accounting claim.
-- Old claims without this witness remain unreconcilable, never upgraded.
CREATE FUNCTION public.gw_v2_claim_conifer_reconcilable(
 s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,
 m text,p bigint,c bigint,pa text,k text,native_model text,cg text,tg text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE result text;
BEGIN
 IF cg IS NULL OR tg IS NULL OR cg !~ '^[0-9a-f]{64}$' OR tg !~ '^[0-9a-f]{64}$'
 THEN RETURN 'invalid'; END IF;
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
 SET reconciliation_credential_generation=cg,reconciliation_transport_generation=tg
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.authority=auth AND b.provider_account=pa AND b.expected_key_id=k
 AND b.expected_native_model=native_model AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation IS NULL AND b.reconciliation_transport_generation IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'conifer_reconciliation_claim_unconfirmed'; END IF;
 RETURN result;
END;
$f$;

-- New runtime and reconciliation authority cannot grant, bind, read or
-- settle an old attempt without the exact original generation pair. All
-- effects still use the existing atomic accounting/provider-bound functions.
CREATE FUNCTION public.gw_v2_grant_conifer_reconcilable(s text,o text,a uuid,q text,cg text,tg text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg)
 THEN RETURN 'not_reserved'; END IF;
 RETURN public.gw_v2_grant_conifer_bound(s,o,a,q);
END;
$f$;

CREATE FUNCTION public.gw_v2_bind_conifer_reconcilable(s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text,cg text,tg text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg)
 THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_bind_conifer_request(s,o,a,q,auth,pa,k,provider_id);
END;
$f$;

CREATE FUNCTION public.gw_v2_lookup_conifer_reconcilable_request(s text,o text,a uuid,q text,cg text,tg text)
RETURNS TABLE(provider_request_id text,authority text,provider_account text,expected_key_id text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $f$
 SELECT observed.provider_request_id,observed.authority,observed.provider_account,observed.expected_key_id
 FROM public.gw_v2_lookup_conifer_request(s,o,a,q) observed
 WHERE EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg)
$f$;

CREATE FUNCTION public.gw_v2_settle_conifer_reconcilable(
 s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text,native_model text,
 receipt text,p bigint,c bigint,outcome text,r text,rv text,t text,req text,cg text,tg text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
 WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
 AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.reconciliation_credential_generation=cg AND b.reconciliation_transport_generation=tg)
 THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_settle_conifer_bound(s,o,a,q,auth,pa,k,provider_id,native_model,receipt,p,c,outcome,r,rv,t,req);
END;
$f$;

-- Exact one known durable attempt only. No raw request, credential value,
-- arbitrary provider ID selection, dispatch authority, or guessed price.
-- A terminal row is returned solely to recognize an already recorded debit,
-- including when the previous settlement response was lost.
CREATE FUNCTION public.gw_v2_lookup_conifer_reconciliation(s text,o text,a uuid,q text)
RETURNS TABLE(scope text,"operationHash" text,attempt text,"quoteDigest" text,state text,
 authority text,route text,revision text,tariff text,"requestDigest" text,mode text,
 "maxProviderNano" text,"maxChargeNano" text,"providerAccount" text,"expectedKeyId" text,
 "providerRequestId" text,"nativeModel" text,"credentialGeneration" text,"transportGeneration" text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $f$
 SELECT op.scope,op.operation_hash,op.attempt::text,op.quote_digest,op.state,
 op.authority,op.route,op.revision,op.tariff,op.request_digest,op.mode,
 op.provider_max::text,op.charge_max::text,op.provider_account,b.expected_key_id,
 b.provider_request_id,b.expected_native_model,b.reconciliation_credential_generation,b.reconciliation_transport_generation
 FROM public.gw_v2_operations op
 JOIN public.gw_v2_provider_request_bindings b
 ON b.scope=op.scope AND b.operation_hash=op.operation_hash AND b.attempt=op.attempt
 AND b.quote_digest=op.quote_digest AND b.authority=op.authority AND b.provider_account=op.provider_account
 WHERE s ~ '^[0-9a-f]{64}$' AND o ~ '^[0-9a-f]{64}$' AND q ~ '^[0-9a-f]{64}$'
 AND op.scope=s AND op.operation_hash=o AND op.attempt=a AND op.quote_digest=q
 AND op.authority='conifer' AND op.dispatch_granted AND op.mode='paid'
 AND op.provider_max>0 AND op.provider_max=op.charge_max
 AND b.settlement_contract='conifer_named_prepaid_v1'
 AND b.provider_request_id IS NOT NULL AND b.bound_at IS NOT NULL
 AND b.reconciliation_credential_generation IS NOT NULL AND b.reconciliation_transport_generation IS NOT NULL
 AND (op.state='held' OR (op.state='succeeded' AND op.provider_actual>0 AND op.provider_actual=op.charge_actual
   AND op.receipt_hash=encode(sha256(convert_to('entry-v2-receipt:["conifer","'||b.provider_request_id||'"]','UTF8')),'hex')))
$f$;
REVOKE ALL ON FUNCTION public.gw_v2_claim_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_grant_conifer_reconcilable(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_bind_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_lookup_conifer_reconcilable_request(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_settle_conifer_reconcilable(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_lookup_conifer_reconciliation(text,text,uuid,text) FROM PUBLIC;
COMMIT;
