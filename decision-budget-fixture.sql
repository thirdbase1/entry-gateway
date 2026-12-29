-- Run only against a fresh disposable local PostgreSQL DB after 0004 migration.
-- This block rolls back all fixtures. Real concurrent admissions need separate psql sessions.
BEGIN;
DO $fixture$
DECLARE k text := repeat('a',64); op text := repeat('b',64); op2 text := repeat('c',64);
  id text := 'gwd_aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  id2 text := 'gwd_bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  reserve bigint := 15728640;
  budget bigint := 15728640;
  ans text;
BEGIN
  SELECT public.gw_claim_decision_v1(k,op,id,'subq-snap-1.3',reserve,budget) INTO ans;
  IF ans IS DISTINCT FROM id THEN RAISE EXCEPTION 'claim failed %',ans; END IF;
  SELECT public.gw_claim_decision_v1(k,op,id,'subq-snap-1.3',reserve,budget) INTO ans;
  IF ans IS DISTINCT FROM 'duplicate' THEN RAISE EXCEPTION 'duplicate failed %',ans; END IF;
  SELECT public.gw_claim_decision_v1(k,op2,id2,'subq-snap-1.3',reserve,budget) INTO ans;
  IF ans IS DISTINCT FROM 'budget' THEN RAISE EXCEPTION 'cap failed %',ans; END IF;
  SELECT public.gw_settle_decision_v1(k,op,id,'subq-snap-1.3',reserve+1,'succeeded') INTO ans;
  IF ans IS DISTINCT FROM 'unresolved' THEN RAISE EXCEPTION 'over-settle failed %',ans; END IF;
  SELECT public.gw_settle_decision_v1(k,op,id,'subq-snap-1.3',80,'succeeded') INTO ans;
  IF ans IS DISTINCT FROM id THEN RAISE EXCEPTION 'settle failed %',ans; END IF;
  IF (SELECT held_or_spent_nanousd FROM public.gw_decision_budgets WHERE key_hash=k) <> 80
    THEN RAISE EXCEPTION 'balance incorrect'; END IF;
  SELECT public.gw_settle_decision_v1(k,op,id,'subq-snap-1.3',0,'not_dispatched') INTO ans;
  IF ans IS DISTINCT FROM 'unresolved' THEN RAISE EXCEPTION 'duplicate settle failed %',ans; END IF;
  SELECT public.gw_claim_decision_v1(k,op2,id2,'subq-snap-1.3',reserve,budget) INTO ans;
  IF ans IS DISTINCT FROM 'budget' THEN RAISE EXCEPTION 'spent persists %',ans; END IF;
  SELECT public.gw_claim_decision_v1(k,op2,id2,'subq-snap-1.3',reserve,budget+80) INTO ans;
  IF ans IS DISTINCT FROM id2 THEN RAISE EXCEPTION 'updated cap failed %',ans; END IF;
  SELECT public.gw_settle_decision_v1(k,op2,id2,'subq-snap-1.3',1,'not_dispatched') INTO ans;
  IF ans IS DISTINCT FROM 'invalid' THEN RAISE EXCEPTION 'nonzero undispatched %',ans; END IF;
  SELECT public.gw_settle_decision_v1(k,op2,id2,'subq-snap-1.3',0,'not_dispatched') INTO ans;
  IF ans IS DISTINCT FROM id2 THEN RAISE EXCEPTION 'zero undispatched %',ans; END IF;
  IF (SELECT held_or_spent_nanousd FROM public.gw_decision_budgets WHERE key_hash=k) <> 80
    THEN RAISE EXCEPTION 'balance after no dispatch incorrect'; END IF;
  RAISE NOTICE '11 deterministic reservation/settlement assertions passed';
END;
$fixture$;
ROLLBACK;
