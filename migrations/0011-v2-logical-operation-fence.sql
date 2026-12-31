-- Dormant dedicated v2 ledger. Apply after 0006–0010 only; no runtime role
-- grants or production activation. This is an admission fence, not a spend
-- reservation. Never reclaim a committed fence merely because it is old.
BEGIN;
CREATE TABLE public.gw_v2_logical_operations (
 scope text NOT NULL REFERENCES public.gw_v2_budgets(scope),
 operation_hash text NOT NULL CHECK(operation_hash ~ '^[0-9a-f]{64}$'),
 plan_digest text NOT NULL CHECK(plan_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(scope,operation_hash)
);
CREATE FUNCTION public.gw_v2_claim_logical_operation(s text,o text,p text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE existing text;
BEGIN
 IF s IS NULL OR o IS NULL OR p IS NULL OR s !~ '^[0-9a-f]{64}$' OR
 o !~ '^[0-9a-f]{64}$' OR p !~ '^[0-9a-f]{64}$' THEN RETURN 'invalid'; END IF;
 -- No reservation or provider account lock here. The exact per-attempt
 -- accounting claim still establishes both scope and provider spend bounds.
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR KEY SHARE;
 IF NOT FOUND THEN RETURN 'unenrolled'; END IF;
 INSERT INTO public.gw_v2_logical_operations(scope,operation_hash,plan_digest)
 VALUES(s,o,p) ON CONFLICT(scope,operation_hash) DO NOTHING;
 IF FOUND THEN RETURN 'claimed'; END IF;
 SELECT plan_digest INTO existing FROM public.gw_v2_logical_operations
 WHERE scope=s AND operation_hash=o;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 RETURN CASE WHEN existing=p THEN 'duplicate' ELSE 'conflict' END;
END;
$f$;
REVOKE ALL ON public.gw_v2_logical_operations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_claim_logical_operation(text,text,text) FROM PUBLIC;
COMMIT;
