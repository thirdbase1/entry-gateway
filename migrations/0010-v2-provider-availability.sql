-- Dormant availability guard for the dedicated v2 ledger. Apply only after
-- 0006–0009, in a controlled migration with no live traffic. Initial unknown
-- fails closed; no legacy provider balance or historical availability inferred.
BEGIN;
ALTER TABLE public.gw_v2_provider_accounts
 ADD COLUMN availability_state text NOT NULL DEFAULT 'unknown'
   CHECK (availability_state IN ('available','paused','unknown')),
 ADD COLUMN availability_revision bigint NOT NULL DEFAULT 0 CHECK (availability_revision>=0),
 ADD COLUMN availability_until timestamptz,
 ADD CONSTRAINT gw_v2_availability_window CHECK (
   (availability_state='available' AND availability_until IS NOT NULL) OR
   (availability_state<>'available' AND availability_until IS NULL)
 );

-- Trusted control-plane compare-and-swap. A stale health result or replay
-- cannot reopen a paused account. Freshness is checked using the DB clock.
-- An available observation grants eligibility only, not provider credit.
CREATE FUNCTION public.gw_v2_set_provider_availability(
 pa text, expected_revision bigint, next_state text, valid_until timestamptz
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE acct public.gw_v2_provider_accounts%ROWTYPE; observed_at timestamptz;
BEGIN
 IF pa IS NULL OR pa !~ '^[0-9a-f]{64}$' OR expected_revision IS NULL OR expected_revision<0
 OR next_state IS NULL OR next_state NOT IN ('available','paused','unknown')
 OR (next_state='available') IS DISTINCT FROM (valid_until IS NOT NULL)
 THEN RETURN 'invalid'; END IF;
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND THEN RETURN 'provider_unenrolled'; END IF;
 IF acct.availability_revision<>expected_revision OR expected_revision=9223372036854775807
 THEN RETURN 'conflict'; END IF;
 observed_at:=clock_timestamp();
 IF next_state='available' AND (valid_until<=observed_at OR valid_until>observed_at+interval '1 hour')
 THEN RETURN 'invalid'; END IF;
 UPDATE public.gw_v2_provider_accounts SET availability_state=next_state,
 availability_revision=expected_revision+1,availability_until=valid_until WHERE account=pa;
 RETURN 'updated';
END;
$f$;

-- Read-only internal reconciliation worklist. Age is reservation age; it
-- must never be interpreted as proof of refusal, cost, or provider completion.
-- No TTL releases a hold. The existing exact receipt/fence authority remains.
CREATE FUNCTION public.gw_v2_provider_held_operations(pa text, before_at timestamptz, max_rows integer)
RETURNS TABLE(scope text,operation_hash text,attempt uuid,quote_digest text,dispatch_granted boolean,created_at timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $f$
 SELECT o.scope,o.operation_hash,o.attempt,o.quote_digest,o.dispatch_granted,o.created_at
 FROM public.gw_v2_operations o
 WHERE pa ~ '^[0-9a-f]{64}$' AND o.provider_account=pa AND o.state='held'
 AND o.created_at<=before_at AND max_rows BETWEEN 1 AND 200
 ORDER BY o.created_at,o.scope,o.operation_hash LIMIT CASE WHEN max_rows BETWEEN 1 AND 200 THEN max_rows ELSE 0 END
$f$;
CREATE INDEX gw_v2_held_provider_age ON public.gw_v2_operations(provider_account,created_at,scope,operation_hash) WHERE state='held';

CREATE OR REPLACE FUNCTION public.gw_v2_claim(s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,m text,p bigint,c bigint,pa text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE b public.gw_v2_budgets%ROWTYPE; old public.gw_v2_operations%ROWTYPE; acct public.gw_v2_provider_accounts%ROWTYPE;
BEGIN
 IF pa IS NULL OR pa !~ '^[0-9a-f]{64}$' OR s IS NULL OR o IS NULL OR a IS NULL OR q IS NULL OR auth IS NULL OR r IS NULL OR rv IS NULL OR t IS NULL OR req IS NULL OR m IS NULL OR p IS NULL OR c IS NULL OR
    s !~ '^[0-9a-f]{64}$' OR o !~ '^[0-9a-f]{64}$' OR q !~ '^[0-9a-f]{64}$' OR auth !~ '^[A-Za-z0-9._:-]{1,128}$' OR
    r !~ '^[0-9a-f]{64}$' OR rv !~ '^[0-9a-f]{64}$' OR t !~ '^[0-9a-f]{64}$' OR req !~ '^[0-9a-f]{64}$' OR
    p<0 OR c<0 OR m NOT IN ('free','paid') OR (m='free' AND (p<>0 OR c<>0)) OR (m='paid' AND p=0 AND c=0) THEN RETURN 'invalid'; END IF;
 -- Lock order: provider account, then scope, then operation. Both dispatch
 -- grant paths acquire the provider account before the same scope lock.
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND THEN RETURN 'provider_unenrolled'; END IF;
 SELECT * INTO b FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unenrolled'; END IF;
 SELECT * INTO old FROM public.gw_v2_operations WHERE scope=s AND operation_hash=o;
 IF FOUND THEN
   IF (old.quote_digest,old.provider_account,old.authority,old.route,old.revision,old.tariff,old.request_digest,old.mode,old.provider_max,old.charge_max)
      IS DISTINCT FROM (q,pa,auth,r,rv,t,req,m,p,c) THEN RETURN 'conflict'; END IF;
   RETURN 'duplicate';
 END IF;
 -- Eligibility is a freshness-bound observation, not a provider credit balance.
 IF acct.availability_state <> 'available' OR acct.availability_until <= clock_timestamp() THEN
   RETURN 'provider_availability';
 END IF;
 IF p>acct.provider_cap-acct.provider_held_spent THEN RETURN 'provider_budget'; END IF;
 IF p>b.provider_cap-b.provider_held_spent OR c>b.charge_cap-b.charge_held_spent THEN RETURN 'budget'; END IF;
 INSERT INTO public.gw_v2_operations(scope,operation_hash,attempt,quote_digest,authority,route,revision,tariff,request_digest,mode,provider_max,charge_max,provider_account)
 VALUES(s,o,a,q,auth,r,rv,t,req,m,p,c,pa);
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent+p,charge_held_spent=charge_held_spent+c WHERE scope=s;
 UPDATE public.gw_v2_provider_accounts SET provider_held_spent=provider_held_spent+p WHERE account=pa;
 RETURN a::text;
END;
$f$;
CREATE OR REPLACE FUNCTION public.gw_v2_grant_provider_bound(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE pa text; acct public.gw_v2_provider_accounts%ROWTYPE;
BEGIN
 -- Resolve only the exact existing operation; immutable account then scope.
 SELECT provider_account INTO pa FROM public.gw_v2_operations
 WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND OR acct.availability_state <> 'available' OR acct.availability_until <= clock_timestamp()
 THEN RETURN 'not_reserved'; END IF;
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND OR acct.availability_until <= clock_timestamp() THEN RETURN 'not_reserved'; END IF;
 UPDATE public.gw_v2_operations operation SET dispatch_granted=true
  WHERE operation.scope=s AND operation.operation_hash=o AND operation.attempt=a
   AND operation.quote_digest=q AND operation.provider_account=pa AND operation.state='held' AND NOT operation.dispatch_granted
   AND EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings binding
    WHERE binding.scope=s AND binding.operation_hash=o AND binding.attempt=a
     AND binding.quote_digest=q AND binding.authority=operation.authority
     AND binding.provider_account=operation.provider_account);
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 RETURN a::text;
END;
$f$;

CREATE OR REPLACE FUNCTION public.gw_v2_grant_dispatch(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE pa text; acct public.gw_v2_provider_accounts%ROWTYPE;
BEGIN
 -- Resolve only the exact existing operation; immutable account then scope.
 SELECT provider_account INTO pa FROM public.gw_v2_operations
 WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 SELECT * INTO acct FROM public.gw_v2_provider_accounts WHERE account=pa FOR UPDATE;
 IF NOT FOUND OR acct.availability_state <> 'available' OR acct.availability_until <= clock_timestamp()
 THEN RETURN 'not_reserved'; END IF;
 -- Serialize with claim and settlement in the same lock order. Exact
 -- positive acknowledgment belongs solely to the caller that transitions.
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND OR acct.availability_until <= clock_timestamp() THEN RETURN 'not_reserved'; END IF;
 UPDATE public.gw_v2_operations SET dispatch_granted=true
 WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
 AND provider_account=pa AND state='held' AND NOT dispatch_granted
 AND NOT EXISTS (SELECT 1 FROM public.gw_v2_provider_request_bindings binding
   WHERE binding.scope=s AND binding.operation_hash=o);
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 RETURN a::text;
END;
$f$;

REVOKE ALL ON FUNCTION public.gw_v2_set_provider_availability(text,bigint,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_provider_held_operations(text,timestamptz,integer) FROM PUBLIC;
COMMIT;
