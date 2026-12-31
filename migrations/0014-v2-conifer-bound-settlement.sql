-- Dormant positive posted named-model prepaid Conifer settlement.
-- Apply only after 0006–0013 to an isolated dedicated v2 ledger. No existing
-- binding is upgraded, no traffic enrolled, no runtime-role grants.
BEGIN;
ALTER TABLE public.gw_v2_provider_request_bindings
 ADD COLUMN settlement_contract text CHECK(settlement_contract='conifer_named_prepaid_v1'),
 ADD COLUMN expected_native_model text CHECK(
   expected_native_model ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
   AND expected_native_model !~* '^(auto|beta-auto|manual-router|custom-router-.*)$'
 ),
 ADD CONSTRAINT gw_v2_provider_settlement_contract_shape CHECK(
   (settlement_contract IS NULL) = (expected_native_model IS NULL)
 );

-- Only the separately enrolled trusted adapter may call this vocabulary.
-- A new claim marks its binding in the same transaction as the existing
-- account/scope/cap reservation. Never mark an old duplicate.
CREATE FUNCTION public.gw_v2_claim_conifer_bound(
 s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,
 m text,p bigint,c bigint,pa text,k text,native_model text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE result text;
BEGIN
 IF auth IS DISTINCT FROM 'conifer' OR m IS DISTINCT FROM 'paid'
 OR p IS NULL OR c IS NULL OR p<=0 OR p<>c
 OR native_model IS NULL OR native_model !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
 OR native_model ~* '^(auto|beta-auto|manual-router|custom-router-.*)$'
 THEN RETURN 'invalid'; END IF;
 result:=public.gw_v2_claim_provider_bound(s,o,a,q,auth,r,rv,t,req,m,p,c,pa,k);
 IF result='duplicate' THEN
   IF EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
     WHERE b.scope=s AND b.operation_hash=o AND b.quote_digest=q
       AND b.authority=auth AND b.provider_account=pa AND b.expected_key_id=k
       AND b.settlement_contract='conifer_named_prepaid_v1' AND b.expected_native_model=native_model)
   THEN RETURN 'duplicate'; END IF;
   RETURN 'conflict';
 END IF;
 IF result IS DISTINCT FROM a::text THEN RETURN result; END IF;
 UPDATE public.gw_v2_provider_request_bindings b
  SET settlement_contract='conifer_named_prepaid_v1',expected_native_model=native_model
  WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
    AND b.authority=auth AND b.provider_account=pa AND b.expected_key_id=k
    AND b.settlement_contract IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'conifer_claim_binding_unconfirmed'; END IF;
 RETURN result;
END;
$f$;

-- The existing bound gate owns account availability and account -> scope
-- locks. The new vocabulary admits only claims marked at creation.
CREATE FUNCTION public.gw_v2_grant_conifer_bound(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
   WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
   AND b.settlement_contract='conifer_named_prepaid_v1')
 THEN RETURN 'not_reserved'; END IF;
 RETURN public.gw_v2_grant_provider_bound(s,o,a,q);
END;
$f$;

CREATE FUNCTION public.gw_v2_bind_conifer_request(
 s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
   WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
   AND b.settlement_contract='conifer_named_prepaid_v1')
 THEN RETURN 'unresolved'; END IF;
 RETURN public.gw_v2_bind_provider_request(s,o,a,q,auth,pa,k,provider_id);
END;
$f$;

CREATE FUNCTION public.gw_v2_lookup_conifer_request(s text,o text,a uuid,q text)
RETURNS TABLE(provider_request_id text,authority text,provider_account text,expected_key_id text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $f$
 SELECT observed.provider_request_id,observed.authority,observed.provider_account,observed.expected_key_id
 FROM public.gw_v2_lookup_provider_request(s,o,a,q) observed
 WHERE EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings b
   WHERE b.scope=s AND b.operation_hash=o AND b.attempt=a AND b.quote_digest=q
   AND b.settlement_contract='conifer_named_prepaid_v1');
$f$;

-- The trusted verifier authenticates the exact posted completed receipt.
-- SQL checks all durable bindings and exact receipt identity independently,
-- but does not authenticate provider JSON or infer spend from token counts.
-- Explicit positive pass-through only: an unproven/zero/different outcome
-- cannot release an already granted hold through this staged lane.
CREATE FUNCTION public.gw_v2_settle_conifer_bound(
 s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text,
 native_model text,receipt text,p bigint,c bigint,outcome text,r text,rv text,t text,req text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE account_id text; acct public.gw_v2_provider_accounts%ROWTYPE;
 b public.gw_v2_budgets%ROWTYPE; op public.gw_v2_operations%ROWTYPE;
 binding public.gw_v2_provider_request_bindings%ROWTYPE;
BEGIN
 IF auth IS DISTINCT FROM 'conifer' OR pa IS NULL OR pa !~ '^[0-9a-f]{64}$'
 OR k IS NULL OR k !~ '^key_[A-Z0-9]{26}$'
 OR provider_id IS NULL OR provider_id !~ '^req_[A-Z0-9]{26}$'
 OR native_model IS NULL OR native_model !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
 OR native_model ~* '^(auto|beta-auto|manual-router|custom-router-.*)$'
 OR receipt IS NULL OR receipt !~ '^[0-9a-f]{64}$'
 OR r IS NULL OR rv IS NULL OR t IS NULL OR req IS NULL
 OR r !~ '^[0-9a-f]{64}$' OR rv !~ '^[0-9a-f]{64}$' OR t !~ '^[0-9a-f]{64}$' OR req !~ '^[0-9a-f]{64}$'
 OR p IS NULL OR c IS NULL OR p<0 OR c<0 OR p<>c
 OR outcome IS DISTINCT FROM 'succeeded'
 THEN RETURN 'invalid'; END IF;
 IF p=0 THEN RETURN 'unresolved'; END IF;
 -- The existing JavaScript receipt domain hashes the exact provider ID,
 -- not an arbitrary caller receipt. Anchored ASCII identifiers make this
 -- encoding identical to JSON.stringify(["conifer",provider_id]).
 IF receipt IS DISTINCT FROM encode(sha256(convert_to('entry-v2-receipt:["conifer","'||provider_id||'"]','UTF8')),'hex')
 THEN RETURN 'invalid'; END IF;
 SELECT provider_account INTO account_id FROM public.gw_v2_operations
   WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q;
 IF NOT FOUND OR account_id IS DISTINCT FROM pa THEN RETURN 'unresolved'; END IF;
 -- Existing account -> scope -> operation -> binding lock order. Claims
 -- also lock account, including the unresolved-operation cap (0013).
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=account_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO b FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO op FROM public.gw_v2_operations
   WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
     AND provider_account=account_id FOR UPDATE;
 IF NOT FOUND OR NOT op.dispatch_granted OR op.authority IS DISTINCT FROM auth
 OR (op.route,op.revision,op.tariff,op.request_digest) IS DISTINCT FROM (r,rv,t,req)
 OR op.mode<>'paid' OR op.provider_max<=0 OR op.provider_max<>op.charge_max
 OR p>op.provider_max OR c>op.charge_max THEN RETURN 'unresolved'; END IF;
 SELECT * INTO binding FROM public.gw_v2_provider_request_bindings
   WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
     AND provider_account=account_id AND authority=auth AND expected_key_id=k
     AND provider_request_id=provider_id AND bound_at IS NOT NULL
     AND settlement_contract='conifer_named_prepaid_v1' AND expected_native_model=native_model
   FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 IF op.state<>'held' THEN
   IF (op.receipt_hash,op.provider_actual,op.charge_actual,op.state)
     IS NOT DISTINCT FROM (receipt,p,c,outcome) THEN RETURN 'settled'; END IF;
   RETURN 'conflict';
 END IF;
 IF acct.provider_held_spent<op.provider_max OR b.provider_held_spent<op.provider_max
 OR b.charge_held_spent<op.charge_max THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_operations SET receipt_hash=receipt,provider_actual=p,
   charge_actual=c,state='succeeded',settled_at=now()
   WHERE scope=s AND operation_hash=o AND state='held';
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent-op.provider_max+p,
   charge_held_spent=charge_held_spent-op.charge_max+c WHERE scope=s;
 UPDATE public.gw_v2_provider_accounts SET provider_held_spent=provider_held_spent-op.provider_max+p
   WHERE account=account_id;
 RETURN 'settled';
 EXCEPTION WHEN unique_violation THEN RETURN 'conflict';
END;
$f$;

REVOKE ALL ON FUNCTION public.gw_v2_claim_conifer_bound(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_grant_conifer_bound(text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_bind_conifer_request(text,text,uuid,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_lookup_conifer_request(text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_settle_conifer_bound(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text,text,text,text) FROM PUBLIC;

-- Generic settlement must never acknowledge a bound post-grant receipt,
-- even a replay after the dedicated terminal lane has settled it.
CREATE OR REPLACE FUNCTION public.gw_v2_settle(s text,o text,a uuid,q text,receipt text,p bigint,c bigint,outcome text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE b public.gw_v2_budgets%ROWTYPE; old public.gw_v2_operations%ROWTYPE; acct public.gw_v2_provider_accounts%ROWTYPE; pa text;
BEGIN
 IF receipt IS NULL OR receipt !~ '^[0-9a-f]{64}$' OR p IS NULL OR c IS NULL OR p<0 OR c<0 OR outcome IS NULL OR outcome NOT IN ('succeeded','failed_known','refused_before_dispatch') OR
 (outcome='refused_before_dispatch' AND (p<>0 OR c<>0)) THEN RETURN 'invalid'; END IF;
 -- Immutable provider account is selected from the operation, never
 -- supplied to settlement by a caller. Recheck under the scope lock.
 SELECT provider_account INTO pa FROM public.gw_v2_operations WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO b FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO old FROM public.gw_v2_operations WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q AND provider_account=pa FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 -- Provider-bound settlement uses only its dedicated verifier lane. Existing local
 -- pre-dispatch refusal semantics remain available; the old grant/settle
 -- entry points cannot authorize the new provider lane.
 IF outcome<>'refused_before_dispatch' AND EXISTS (
   SELECT 1 FROM public.gw_v2_provider_request_bindings binding
   WHERE binding.scope=s AND binding.operation_hash=o
 ) THEN RETURN 'unresolved'; END IF;
 IF old.state<>'held' THEN
   IF (old.receipt_hash,old.provider_actual,old.charge_actual,old.state) IS NOT DISTINCT FROM (receipt,p,c,outcome) THEN RETURN 'settled'; END IF;
   RETURN 'conflict';
 END IF;
 -- A reservation can only be refused before the durable grant. An
 -- already granted attempt may be in flight forever; missing upstream
 -- usage/refusal is not an irrevocable provider-side attempt fence.
 IF (outcome='refused_before_dispatch' AND old.dispatch_granted) OR
    (outcome<>'refused_before_dispatch' AND NOT old.dispatch_granted) THEN RETURN 'unresolved'; END IF;
 IF p>old.provider_max OR c>old.charge_max OR acct.provider_held_spent<old.provider_max OR b.provider_held_spent<old.provider_max OR b.charge_held_spent<old.charge_max THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_operations SET receipt_hash=receipt,provider_actual=p,charge_actual=c,state=outcome,settled_at=now() WHERE scope=s AND operation_hash=o;
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent-old.provider_max+p,charge_held_spent=charge_held_spent-old.charge_max+c WHERE scope=s;
 UPDATE public.gw_v2_provider_accounts SET provider_held_spent=provider_held_spent-old.provider_max+p WHERE account=pa;
 RETURN 'settled';
 EXCEPTION WHEN unique_violation THEN RETURN 'conflict';
END;
$f$;

COMMIT;
