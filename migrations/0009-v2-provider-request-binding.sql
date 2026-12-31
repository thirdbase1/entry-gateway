-- Staged provider-request correlation for the dedicated v2 ledger. Inactive:
-- no runtime route, verifier, provider call, or runtime database role grants.
-- Apply only to an isolated ledger after 0006, 0007, 0008.
BEGIN;
CREATE TABLE public.gw_v2_provider_request_bindings (
 scope text NOT NULL,
 operation_hash text NOT NULL,
 attempt uuid NOT NULL UNIQUE,
 quote_digest text NOT NULL CHECK (quote_digest ~ '^[0-9a-f]{64}$'),
 authority text NOT NULL CHECK (authority='conifer'),
 provider_account text NOT NULL REFERENCES public.gw_v2_provider_accounts(account),
 expected_key_id text NOT NULL CHECK (expected_key_id ~ '^key_[A-Z0-9]{26}$'),
 provider_request_id text CHECK (provider_request_id ~ '^req_[A-Z0-9]{26}$'),
 bound_at timestamptz,
 PRIMARY KEY(scope,operation_hash),
 FOREIGN KEY(scope,operation_hash) REFERENCES public.gw_v2_operations(scope,operation_hash),
 UNIQUE(authority,provider_account,provider_request_id),
 CHECK ((provider_request_id IS NULL) = (bound_at IS NULL))
);

-- This is a trusted server-only contract. The key ID is selected by a future
-- enrolled adapter; it is an identifier, not a secret. Never expose this
-- function to a caller-supplied routing or key selection API.
CREATE FUNCTION public.gw_v2_claim_provider_bound(
 s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,
 m text,p bigint,c bigint,pa text,k text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE result text; old public.gw_v2_provider_request_bindings%ROWTYPE;
BEGIN
 IF auth IS DISTINCT FROM 'conifer' OR k IS NULL OR k !~ '^key_[A-Z0-9]{26}$'
 THEN RETURN 'invalid'; END IF;
 -- Existing claim locks account then scope, and the lock is retained until
 -- the binding intent is inserted by this same transaction.
 result:=public.gw_v2_claim(s,o,a,q,auth,r,rv,t,req,m,p,c,pa);
 IF result='duplicate' THEN
   SELECT * INTO old FROM public.gw_v2_provider_request_bindings
    WHERE scope=s AND operation_hash=o;
   -- Never attach an intent retroactively to an existing ordinary hold.
   IF NOT FOUND OR (old.quote_digest,old.authority,old.provider_account,old.expected_key_id)
      IS DISTINCT FROM (q,auth,pa,k) THEN RETURN 'conflict'; END IF;
   RETURN 'duplicate';
 END IF;
 IF result IS DISTINCT FROM a::text THEN RETURN result; END IF;
 INSERT INTO public.gw_v2_provider_request_bindings
  (scope,operation_hash,attempt,quote_digest,authority,provider_account,expected_key_id)
 VALUES(s,o,a,q,auth,pa,k);
 RETURN result;
END;
$f$;

-- Only this committed claim path can acquire the provider-lane dispatch grant.
-- It uses the same scope lock and exact operation predicate as the old grant.
CREATE FUNCTION public.gw_v2_grant_provider_bound(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 UPDATE public.gw_v2_operations operation SET dispatch_granted=true
  WHERE operation.scope=s AND operation.operation_hash=o AND operation.attempt=a
   AND operation.quote_digest=q AND operation.state='held' AND NOT operation.dispatch_granted
   AND EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings binding
    WHERE binding.scope=s AND binding.operation_hash=o AND binding.attempt=a
     AND binding.quote_digest=q AND binding.authority=operation.authority
     AND binding.provider_account=operation.provider_account);
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 RETURN a::text;
END;
$f$;

-- No caller authentication or header authentication is provided by SQL.
-- Only a future trusted adapter can supply an independently authenticated
-- observation from its exact provider response. This function preserves its
-- identity; it does NOT establish a terminal receipt or release money.
CREATE FUNCTION public.gw_v2_bind_provider_request(
 s text,o text,a uuid,q text,auth text,pa text,k text,provider_id text
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE account_id text; op public.gw_v2_operations%ROWTYPE;
 binding public.gw_v2_provider_request_bindings%ROWTYPE;
BEGIN
 IF provider_id IS NULL OR provider_id !~ '^req_[A-Z0-9]{26}$'
 THEN RETURN 'unresolved'; END IF;
 SELECT provider_account INTO account_id FROM public.gw_v2_operations
  WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q;
 IF NOT FOUND OR account_id IS DISTINCT FROM pa THEN RETURN 'unresolved'; END IF;
 -- Same account -> scope -> operation lock order as claim and settlement.
 PERFORM 1 FROM public.gw_v2_provider_accounts WHERE account=account_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO op FROM public.gw_v2_operations
  WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
   AND provider_account=account_id FOR UPDATE;
 IF NOT FOUND OR NOT op.dispatch_granted OR op.authority IS DISTINCT FROM auth
 THEN RETURN 'unresolved'; END IF;
 SELECT * INTO binding FROM public.gw_v2_provider_request_bindings
  WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
   AND authority=auth AND provider_account=account_id AND expected_key_id=k FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 IF binding.provider_request_id IS NOT NULL THEN
  RETURN CASE WHEN binding.provider_request_id=provider_id THEN 'bound' ELSE 'conflict' END;
 END IF;
 IF op.state<>'held' THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_provider_request_bindings
  SET provider_request_id=provider_id,bound_at=now()
  WHERE scope=s AND operation_hash=o;
 RETURN 'bound';
 EXCEPTION WHEN unique_violation THEN RETURN 'conflict';
END;
$f$;

-- Known-ID lookup is read-only, never a dispatch grant or a receipt.
-- Absent/wrong identity returns no row; do not infer zero-cost or refusal.
CREATE FUNCTION public.gw_v2_lookup_provider_request(s text,o text,a uuid,q text)
RETURNS TABLE(provider_request_id text,authority text,provider_account text,expected_key_id text)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $f$
 SELECT binding.provider_request_id,binding.authority,binding.provider_account,binding.expected_key_id
 FROM public.gw_v2_provider_request_bindings binding
 JOIN public.gw_v2_operations operation ON operation.scope=binding.scope
  AND operation.operation_hash=binding.operation_hash AND operation.attempt=binding.attempt
  AND operation.quote_digest=binding.quote_digest AND operation.authority=binding.authority
  AND operation.provider_account=binding.provider_account
 WHERE binding.scope=s AND binding.operation_hash=o AND binding.attempt=a
  AND binding.quote_digest=q AND binding.provider_request_id IS NOT NULL AND operation.dispatch_granted;
$f$;

-- Preserve legacy unbound operations, but prevent old v2 callers from using
-- the raw grant and post-grant settlement authorities for the new lane.
CREATE OR REPLACE FUNCTION public.gw_v2_grant_dispatch(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 -- Serialize with claim and settlement in the same lock order. Exact
 -- positive acknowledgment belongs solely to the caller that transitions.
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 UPDATE public.gw_v2_operations SET dispatch_granted=true
 WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
 AND state='held' AND NOT dispatch_granted
 AND NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings binding
   WHERE binding.scope=s AND binding.operation_hash=o);
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 RETURN a::text;
END;
$f$;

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
 IF old.state<>'held' THEN
   IF (old.receipt_hash,old.provider_actual,old.charge_actual,old.state) IS NOT DISTINCT FROM (receipt,p,c,outcome) THEN RETURN 'settled'; END IF;
   RETURN 'conflict';
 END IF;
 -- Provider-bound paid settlement is not enrolled. Only existing local
 -- pre-dispatch refusal semantics remain available; the old grant/settle
 -- entry points cannot authorize the new provider lane.
 IF outcome<>'refused_before_dispatch' AND EXISTS (
   SELECT 1 FROM public.gw_v2_provider_request_bindings binding
   WHERE binding.scope=s AND binding.operation_hash=o
 ) THEN RETURN 'unresolved'; END IF;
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

REVOKE ALL ON public.gw_v2_provider_request_bindings FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_claim_provider_bound(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_grant_provider_bound(text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_bind_provider_request(text,text,uuid,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_lookup_provider_request(text,text,uuid,text) FROM PUBLIC;
COMMIT;
