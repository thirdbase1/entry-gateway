-- Staged additive migration. Existing held rows have an unknown dispatch
-- history under the prior schema: conservatively prevent all re-grants.
BEGIN;
ALTER TABLE public.gw_v2_operations ADD COLUMN dispatch_granted boolean NOT NULL DEFAULT true;
ALTER TABLE public.gw_v2_operations ALTER COLUMN dispatch_granted SET DEFAULT false;

CREATE FUNCTION public.gw_v2_grant_dispatch(s text,o text,a uuid,q text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
BEGIN
 -- Serialize with claim and settlement in the same lock order. Exact
 -- positive acknowledgment belongs solely to the caller that transitions.
 PERFORM 1 FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 UPDATE public.gw_v2_operations SET dispatch_granted=true
 WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q
 AND state='held' AND NOT dispatch_granted;
 IF NOT FOUND THEN RETURN 'not_reserved'; END IF;
 RETURN a::text;
END;
$f$;
CREATE OR REPLACE FUNCTION public.gw_v2_settle(s text,o text,a uuid,q text,receipt text,p bigint,c bigint,outcome text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE b public.gw_v2_budgets%ROWTYPE; old public.gw_v2_operations%ROWTYPE;
BEGIN
 IF receipt IS NULL OR receipt !~ '^[0-9a-f]{64}$' OR p IS NULL OR c IS NULL OR p<0 OR c<0 OR outcome IS NULL OR outcome NOT IN ('succeeded','failed_known','refused_before_dispatch') OR
 (outcome='refused_before_dispatch' AND (p<>0 OR c<>0)) THEN RETURN 'invalid'; END IF;
 SELECT * INTO b FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unresolved'; END IF;
 SELECT * INTO old FROM public.gw_v2_operations WHERE scope=s AND operation_hash=o AND attempt=a AND quote_digest=q FOR UPDATE;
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
 IF p>old.provider_max OR c>old.charge_max OR b.provider_held_spent<old.provider_max OR b.charge_held_spent<old.charge_max THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_operations SET receipt_hash=receipt,provider_actual=p,charge_actual=c,state=outcome,settled_at=now() WHERE scope=s AND operation_hash=o;
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent-old.provider_max+p,charge_held_spent=charge_held_spent-old.charge_max+c WHERE scope=s;
 RETURN 'settled';
 EXCEPTION WHEN unique_violation THEN RETURN 'conflict';
END;
$f$;
REVOKE ALL ON FUNCTION public.gw_v2_grant_dispatch(text,text,uuid,text) FROM PUBLIC;
COMMIT;
