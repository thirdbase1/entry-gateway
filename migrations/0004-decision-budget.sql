-- Apply explicitly on the single durable Gateway decision database before
-- enabling GATEWAY_DECISIONS_ENABLED. Never execute DDL on the request path.
BEGIN;
CREATE TABLE IF NOT EXISTS public.gw_decision_budgets (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  held_or_spent_nanousd bigint NOT NULL DEFAULT 0 CHECK (held_or_spent_nanousd >= 0)
);
CREATE TABLE IF NOT EXISTS public.gw_decision_operations (
  key_hash text NOT NULL REFERENCES public.gw_decision_budgets(key_hash),
  operation_hash text NOT NULL CHECK (operation_hash ~ '^[a-f0-9]{64}$'),
  request_id text NOT NULL UNIQUE,
  model_id text NOT NULL CHECK (model_id = 'subq-snap-1.3'),
  reserve_nanousd bigint NOT NULL CHECK (reserve_nanousd > 0),
  actual_nanousd bigint CHECK (actual_nanousd >= 0 AND actual_nanousd <= reserve_nanousd),
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','succeeded','failed_known','not_dispatched')),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY(key_hash,operation_hash),
  CHECK ((state='held' AND actual_nanousd IS NULL AND settled_at IS NULL)
    OR (state<>'held' AND actual_nanousd IS NOT NULL AND settled_at IS NOT NULL))
);
-- Lifetime per-authenticated-key cap. Row locks serialize admissions even
-- across Workers/isolate restarts. An unmatched claim remains held forever.
CREATE OR REPLACE FUNCTION public.gw_claim_decision_v1(
  p_key text, p_operation text, p_request text, p_model text,
  p_reserve bigint, p_cap bigint
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public AS $f$
DECLARE balance bigint;
BEGIN
  IF p_key IS NULL OR p_key !~ '^[a-f0-9]{64}$' OR p_operation IS NULL OR p_operation !~ '^[a-f0-9]{64}$'
    OR p_request IS NULL OR p_request !~ '^gwd_[a-f0-9-]{36}$' OR p_model IS DISTINCT FROM 'subq-snap-1.3'
    OR p_reserve IS NULL OR p_cap IS NULL OR p_reserve <= 0 OR p_cap < p_reserve THEN
    RETURN 'invalid';
  END IF;
  INSERT INTO public.gw_decision_budgets(key_hash) VALUES(p_key) ON CONFLICT DO NOTHING;
  SELECT held_or_spent_nanousd INTO STRICT balance FROM public.gw_decision_budgets WHERE key_hash=p_key FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.gw_decision_operations WHERE key_hash=p_key AND operation_hash=p_operation) THEN
    RETURN 'duplicate';
  END IF;
  -- Subtraction avoids bigint overflow from balance+reserve.
  IF balance > p_cap-p_reserve THEN RETURN 'budget'; END IF;
  INSERT INTO public.gw_decision_operations(key_hash,operation_hash,request_id,model_id,reserve_nanousd)
    VALUES(p_key,p_operation,p_request,p_model,p_reserve);
  UPDATE public.gw_decision_budgets SET held_or_spent_nanousd=balance+p_reserve WHERE key_hash=p_key;
  RETURN p_request;
END;
$f$;
CREATE OR REPLACE FUNCTION public.gw_settle_decision_v1(
  p_key text, p_operation text, p_request text, p_model text,
  p_actual bigint, p_state text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public AS $f$
DECLARE balance bigint; reservation bigint;
BEGIN
  IF p_actual IS NULL OR p_actual < 0 OR p_state IS NULL OR p_state NOT IN ('succeeded','failed_known','not_dispatched')
    OR (p_state='not_dispatched' AND p_actual<>0) THEN RETURN 'invalid'; END IF;
  SELECT held_or_spent_nanousd INTO balance FROM public.gw_decision_budgets WHERE key_hash=p_key FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unresolved'; END IF;
  SELECT reserve_nanousd INTO reservation FROM public.gw_decision_operations
    WHERE key_hash=p_key AND operation_hash=p_operation AND request_id=p_request AND model_id=p_model AND state='held'
    FOR UPDATE;
  IF NOT FOUND OR p_actual > reservation OR balance < reservation THEN RETURN 'unresolved'; END IF;
  UPDATE public.gw_decision_operations SET state=p_state,actual_nanousd=p_actual,settled_at=now()
    WHERE key_hash=p_key AND operation_hash=p_operation AND request_id=p_request AND state='held';
  UPDATE public.gw_decision_budgets SET held_or_spent_nanousd=balance-reservation+p_actual WHERE key_hash=p_key;
  RETURN p_request;
END;
$f$;
REVOKE ALL ON public.gw_decision_budgets, public.gw_decision_operations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_claim_decision_v1(text,text,text,text,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_settle_decision_v1(text,text,text,text,bigint,text) FROM PUBLIC;
-- If runtime role is not migration owner, grant that specific role the
-- table SELECT/INSERT/UPDATE and function EXECUTE rights separately.
COMMIT;
