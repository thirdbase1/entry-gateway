-- Staged, dedicated v2 ledger. Do not auto-apply or activate on production.
BEGIN;
CREATE TABLE public.gw_v2_budgets (
 scope text PRIMARY KEY CHECK (scope ~ '^[0-9a-f]{64}$'),
 provider_cap bigint NOT NULL CHECK(provider_cap>=0),
 charge_cap bigint NOT NULL CHECK(charge_cap>=0),
 provider_held_spent bigint NOT NULL DEFAULT 0 CHECK(provider_held_spent>=0 AND provider_held_spent<=provider_cap),
 charge_held_spent bigint NOT NULL DEFAULT 0 CHECK(charge_held_spent>=0 AND charge_held_spent<=charge_cap)
);
CREATE TABLE public.gw_v2_operations (
 scope text NOT NULL REFERENCES public.gw_v2_budgets(scope),
 operation_hash text NOT NULL CHECK(operation_hash ~ '^[0-9a-f]{64}$'),
 attempt uuid NOT NULL UNIQUE,
 quote_digest text NOT NULL CHECK(quote_digest ~ '^[0-9a-f]{64}$'),
 authority text NOT NULL CHECK(authority ~ '^[A-Za-z0-9._:-]{1,128}$'),
 route text NOT NULL CHECK(route ~ '^[0-9a-f]{64}$'),
 revision text NOT NULL CHECK(revision ~ '^[0-9a-f]{64}$'),
 tariff text NOT NULL CHECK(tariff ~ '^[0-9a-f]{64}$'),
 request_digest text NOT NULL CHECK(request_digest ~ '^[0-9a-f]{64}$'),
 mode text NOT NULL CHECK(mode IN ('free','paid')),
 provider_max bigint NOT NULL CHECK(provider_max>=0),
 charge_max bigint NOT NULL CHECK(charge_max>=0),
 state text NOT NULL DEFAULT 'held' CHECK(state IN ('held','succeeded','failed_known','refused_before_dispatch')),
 receipt_hash text UNIQUE CHECK(receipt_hash ~ '^[0-9a-f]{64}$'),
 provider_actual bigint CHECK(provider_actual>=0 AND provider_actual<=provider_max),
 charge_actual bigint CHECK(charge_actual>=0 AND charge_actual<=charge_max),
 created_at timestamptz NOT NULL DEFAULT now(),
 settled_at timestamptz,
 PRIMARY KEY(scope,operation_hash),
 CHECK((mode='free' AND provider_max=0 AND charge_max=0) OR (mode='paid' AND (provider_max>0 OR charge_max>0))),
 CHECK((state='held' AND receipt_hash IS NULL AND provider_actual IS NULL AND charge_actual IS NULL AND settled_at IS NULL)
 OR (state<>'held' AND receipt_hash IS NOT NULL AND provider_actual IS NOT NULL AND charge_actual IS NOT NULL AND settled_at IS NOT NULL)),
 CHECK(state<>'refused_before_dispatch' OR (provider_actual=0 AND charge_actual=0))
);
CREATE FUNCTION public.gw_v2_claim(s text,o text,a uuid,q text,auth text,r text,rv text,t text,req text,m text,p bigint,c bigint)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE b public.gw_v2_budgets%ROWTYPE; old public.gw_v2_operations%ROWTYPE;
BEGIN
 IF s IS NULL OR o IS NULL OR a IS NULL OR q IS NULL OR auth IS NULL OR r IS NULL OR rv IS NULL OR t IS NULL OR req IS NULL OR m IS NULL OR p IS NULL OR c IS NULL OR
    s !~ '^[0-9a-f]{64}$' OR o !~ '^[0-9a-f]{64}$' OR q !~ '^[0-9a-f]{64}$' OR auth !~ '^[A-Za-z0-9._:-]{1,128}$' OR
    r !~ '^[0-9a-f]{64}$' OR rv !~ '^[0-9a-f]{64}$' OR t !~ '^[0-9a-f]{64}$' OR req !~ '^[0-9a-f]{64}$' OR
    p<0 OR c<0 OR m NOT IN ('free','paid') OR (m='free' AND (p<>0 OR c<>0)) OR (m='paid' AND p=0 AND c=0) THEN RETURN 'invalid'; END IF;
 SELECT * INTO b FROM public.gw_v2_budgets WHERE scope=s FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unenrolled'; END IF;
 SELECT * INTO old FROM public.gw_v2_operations WHERE scope=s AND operation_hash=o;
 IF FOUND THEN
   IF (old.quote_digest,old.authority,old.route,old.revision,old.tariff,old.request_digest,old.mode,old.provider_max,old.charge_max)
      IS DISTINCT FROM (q,auth,r,rv,t,req,m,p,c) THEN RETURN 'conflict'; END IF;
   RETURN 'duplicate';
 END IF;
 IF p>b.provider_cap-b.provider_held_spent OR c>b.charge_cap-b.charge_held_spent THEN RETURN 'budget'; END IF;
 INSERT INTO public.gw_v2_operations(scope,operation_hash,attempt,quote_digest,authority,route,revision,tariff,request_digest,mode,provider_max,charge_max)
 VALUES(s,o,a,q,auth,r,rv,t,req,m,p,c);
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent+p,charge_held_spent=charge_held_spent+c WHERE scope=s;
 RETURN a::text;
END;
$f$;
CREATE FUNCTION public.gw_v2_settle(s text,o text,a uuid,q text,receipt text,p bigint,c bigint,outcome text)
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
 IF p>old.provider_max OR c>old.charge_max OR b.provider_held_spent<old.provider_max OR b.charge_held_spent<old.charge_max THEN RETURN 'unresolved'; END IF;
 UPDATE public.gw_v2_operations SET receipt_hash=receipt,provider_actual=p,charge_actual=c,state=outcome,settled_at=now() WHERE scope=s AND operation_hash=o;
 UPDATE public.gw_v2_budgets SET provider_held_spent=provider_held_spent-old.provider_max+p,charge_held_spent=charge_held_spent-old.charge_max+c WHERE scope=s;
 RETURN 'settled';
 EXCEPTION WHEN unique_violation THEN RETURN 'conflict';
END;
$f$;
REVOKE ALL ON public.gw_v2_budgets, public.gw_v2_operations FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_claim(text,text,uuid,text,text,text,text,text,text,text,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_settle(text,text,uuid,text,text,bigint,bigint,text) FROM PUBLIC;
COMMIT;
