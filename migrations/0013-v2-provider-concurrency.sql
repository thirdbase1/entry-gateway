-- Optional conservative distributed capacity for existing provider accounts.
-- NULL is the prior unlimited-count behavior (financial and availability
-- gates remain). Explicitly configure a cap before enabling runtime traffic.
-- No automatic cleanup, lease expiry, or assumption of provider completion.
BEGIN;
ALTER TABLE public.gw_v2_provider_accounts
 ADD COLUMN unresolved_operation_cap integer CHECK (
   unresolved_operation_cap BETWEEN 1 AND 10000
 );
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
 -- Unresolved accounting holds include zero-rate requests and pre-grant
 -- reservations. Count only as far as the configured cap. The account lock
 -- serializes claims AND settlement; old unresolved work cannot be aged out.
 IF acct.unresolved_operation_cap IS NOT NULL AND (
   SELECT count(*) FROM (
     SELECT 1 FROM public.gw_v2_operations
     WHERE provider_account=pa AND state='held'
     LIMIT acct.unresolved_operation_cap
   ) held
 ) >= acct.unresolved_operation_cap THEN RETURN 'provider_capacity'; END IF;
 IF p>b.provider_cap-b.provider_held_spent OR c>b.charge_cap-b.charge_held_spent THEN RETURN 'budget'; END IF;
 INSERT INTO public.gw_v2_operations(scope,operation_hash,attempt,quote_digest,authority,route,revision,tariff,request_digest,mode,provider_max,charge_max,provider_account)
 VALUES(s,o,a,q,auth,r,rv,t,req,m,p,c,pa);
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent+p,charge_held_spent=charge_held_spent+c WHERE scope=s;
 UPDATE public.gw_v2_provider_accounts SET provider_held_spent=provider_held_spent+p WHERE account=pa;
 RETURN a::text;
END;
$f$;
COMMIT;
