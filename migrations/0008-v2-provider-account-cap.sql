-- Staged aggregate accounting. Never guess the provider account behind
-- existing holds. This migration requires an unused v2 ledger; an audited
-- historical account mapping/backfill would be a separate migration.
BEGIN;
LOCK TABLE public.gw_v2_operations IN ACCESS EXCLUSIVE MODE;
DO $f$
BEGIN
 IF EXISTS (SELECT 1 FROM public.gw_v2_operations) THEN
  RAISE EXCEPTION 'v2_provider_account_binding_required';
 END IF;
END;
$f$;
CREATE TABLE public.gw_v2_provider_accounts (
 account text PRIMARY KEY CHECK(account ~ '^[0-9a-f]{64}$'),
 provider_cap bigint NOT NULL CHECK(provider_cap>=0),
 provider_held_spent bigint NOT NULL DEFAULT 0 CHECK(provider_held_spent>=0 AND provider_held_spent<=provider_cap)
);
ALTER TABLE public.gw_v2_operations ADD COLUMN provider_account text NOT NULL REFERENCES public.gw_v2_provider_accounts(account);
-- Old callers cannot omit the required provider account.
DROP FUNCTION public.gw_v2_claim(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint);
CREATE FUNCTION public.gw_v2_claim(s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,m text,p bigint,c bigint,pa text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE b public.gw_v2_budgets%ROWTYPE; old public.gw_v2_operations%ROWTYPE; acct public.gw_v2_provider_accounts%ROWTYPE;
BEGIN
 IF pa IS NULL OR pa !~ '^[0-9a-f]{64}$' OR s IS NULL OR o IS NULL OR a IS NULL OR q IS NULL OR auth IS NULL OR r IS NULL OR rv IS NULL OR t IS NULL OR req IS NULL OR m IS NULL OR p IS NULL OR c IS NULL OR
    s !~ '^[0-9a-f]{64}$' OR o !~ '^[0-9a-f]{64}$' OR q !~ '^[0-9a-f]{64}$' OR auth !~ '^[A-Za-z0-9._:-]{1,128}$' OR
    r !~ '^[0-9a-f]{64}$' OR rv !~ '^[0-9a-f]{64}$' OR t !~ '^[0-9a-f]{64}$' OR req !~ '^[0-9a-f]{64}$' OR
    p<0 OR c<0 OR m NOT IN ('free','paid') OR (m='free' AND (p<>0 OR c<>0)) OR (m='paid' AND p=0 AND c=0) THEN RETURN 'invalid'; END IF;
 -- Lock order: provider-account then scope, then operation. Dispatch
 -- grant uses only the scope lock, never requests an account lock.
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
 IF p>acct.provider_cap-acct.provider_held_spent THEN RETURN 'provider_budget'; END IF;
 IF p>b.provider_cap-b.provider_held_spent OR c>b.charge_cap-b.charge_held_spent THEN RETURN 'budget'; END IF;
 INSERT INTO public.gw_v2_operations(scope,operation_hash,attempt,quote_digest,authority,route,revision,tariff,request_digest,mode,provider_max,charge_max,provider_account)
 VALUES(s,o,a,q,auth,r,rv,t,req,m,p,c,pa);
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent+p,charge_held_spent=charge_held_spent+c WHERE scope=s;
 UPDATE public.gw_v2_provider_accounts SET provider_held_spent=provider_held_spent+p WHERE account=pa;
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
REVOKE ALL ON public.gw_v2_provider_accounts FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_claim(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint,text) FROM PUBLIC;
COMMIT;
