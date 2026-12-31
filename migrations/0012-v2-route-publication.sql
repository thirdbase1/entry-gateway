-- Dormant publication authority for the staged v2 control plane. The
-- authority row is explicitly enrolled by the operator. No runtime grants.
-- Stores only opaque compiler identities, never credential values, reference
-- names, URLs, request bodies, or unkeyed hashes of private strings. Private
-- keyed commitments bind the canonical nonsecret transport metadata.
BEGIN;
CREATE TABLE public.gw_v2_publication_heads (
 authority text PRIMARY KEY CHECK(authority ~ '^[0-9a-f]{64}$'),
 commitment_key_id text NOT NULL CHECK(commitment_key_id ~ '^[0-9a-f]{64}$'),
 commitment_key_check text NOT NULL CHECK(commitment_key_check ~ '^[0-9a-f]{64}$'),
 publication_revision bigint NOT NULL DEFAULT 0 CHECK(publication_revision BETWEEN 0 AND 9007199254740991),
 binding_revision bigint NOT NULL DEFAULT 0 CHECK(binding_revision BETWEEN 0 AND 9007199254740991),
 snapshot_id text CHECK(snapshot_id ~ '^[0-9a-f]{64}$'),
 CHECK((publication_revision=0)=(snapshot_id IS NULL)),
 CHECK(publication_revision<>0 OR binding_revision=0)
);
CREATE TABLE public.gw_v2_publication_history (
 authority text NOT NULL REFERENCES public.gw_v2_publication_heads(authority),
 publication_revision bigint NOT NULL CHECK(publication_revision BETWEEN 1 AND 9007199254740991),
 binding_revision bigint NOT NULL CHECK(binding_revision BETWEEN 0 AND 9007199254740991),
 snapshot_id text NOT NULL CHECK(snapshot_id ~ '^[0-9a-f]{64}$'),
 published_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(authority,publication_revision),
 UNIQUE(authority,snapshot_id)
);
CREATE TABLE public.gw_v2_publication_route_witnesses (
 authority text NOT NULL,
 publication_revision bigint NOT NULL,
 route_id uuid NOT NULL,
 route_revision bigint NOT NULL CHECK(route_revision BETWEEN 1 AND 9007199254740991),
 provider_account text NOT NULL CHECK(provider_account ~ '^[0-9a-f]{64}$'),
 credential_generation text NOT NULL CHECK(credential_generation ~ '^[0-9a-f]{64}$'),
 transport_generation text NOT NULL CHECK(transport_generation ~ '^[0-9a-f]{64}$'),
 binding_commitment text NOT NULL CHECK(binding_commitment ~ '^[0-9a-f]{64}$'),
 transport_commitment text NOT NULL CHECK(transport_commitment ~ '^[0-9a-f]{64}$'),
 PRIMARY KEY(authority,publication_revision,route_id),
 FOREIGN KEY(authority,publication_revision) REFERENCES public.gw_v2_publication_history(authority,publication_revision)
);
CREATE INDEX gw_v2_route_witness_history ON public.gw_v2_publication_route_witnesses(authority,route_id,publication_revision DESC);

CREATE FUNCTION public.gw_v2_publish_route_table(
 a text,key_id text,key_check text,expected_pub bigint,expected_binding bigint,next_pub bigint,next_binding bigint,snapshot text,routes jsonb
) RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $f$
DECLARE h public.gw_v2_publication_heads%ROWTYPE; old public.gw_v2_publication_route_witnesses%ROWTYPE;
 item jsonb; rid uuid; rr bigint; pa text; cg text; tg text; bc text; tc text; ids uuid[]:=ARRAY[]::uuid[];
BEGIN
 IF a IS NULL OR a !~ '^[0-9a-f]{64}$' OR key_id IS NULL OR key_id !~ '^[0-9a-f]{64}$' OR key_check IS NULL OR key_check !~ '^[0-9a-f]{64}$' OR snapshot IS NULL OR snapshot !~ '^[0-9a-f]{64}$'
 OR expected_pub IS NULL OR expected_binding IS NULL OR next_pub IS NULL OR next_binding IS NULL
 OR expected_pub NOT BETWEEN 0 AND 9007199254740990 OR expected_binding NOT BETWEEN 0 AND 9007199254740991
 OR next_pub<>expected_pub+1 OR next_binding NOT BETWEEN expected_binding AND 9007199254740991
 OR next_binding-expected_binding>1 OR jsonb_typeof(routes) IS DISTINCT FROM 'array'
 THEN RETURN 'invalid'; END IF;
 IF jsonb_array_length(routes)>256 THEN RETURN 'invalid'; END IF;
 SELECT * INTO h FROM public.gw_v2_publication_heads WHERE authority=a FOR UPDATE;
 IF NOT FOUND THEN RETURN 'unenrolled'; END IF;
 IF (h.commitment_key_id,h.commitment_key_check) IS DISTINCT FROM (key_id,key_check) THEN RETURN 'identity_conflict'; END IF;
 IF (h.publication_revision,h.binding_revision) IS DISTINCT FROM (expected_pub,expected_binding) THEN RETURN 'stale'; END IF;
 -- Validate every compiler-issued witness before any write. The old witness
 -- remains authoritative even when a route disappears from later snapshots.
 FOR item IN SELECT value FROM jsonb_array_elements(routes) LOOP
  IF jsonb_typeof(item) IS DISTINCT FROM 'object' THEN RETURN 'invalid'; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(item))<>7
     OR NOT item ?& ARRAY['routeId','routeRevision','providerAccount','credentialGeneration','transportGeneration','bindingCommitment','transportCommitment']
     OR jsonb_typeof(item->'routeId') IS DISTINCT FROM 'string'
     OR item->>'routeId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR jsonb_typeof(item->'routeRevision') IS DISTINCT FROM 'number'
     OR item->>'routeRevision' !~ '^[1-9][0-9]{0,15}$'
     OR jsonb_typeof(item->'providerAccount') IS DISTINCT FROM 'string' OR item->>'providerAccount' !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(item->'credentialGeneration') IS DISTINCT FROM 'string' OR item->>'credentialGeneration' !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(item->'transportGeneration') IS DISTINCT FROM 'string' OR item->>'transportGeneration' !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(item->'bindingCommitment') IS DISTINCT FROM 'string' OR item->>'bindingCommitment' !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(item->'transportCommitment') IS DISTINCT FROM 'string' OR item->>'transportCommitment' !~ '^[0-9a-f]{64}$'
  THEN RETURN 'invalid'; END IF;
  rid:=(item->>'routeId')::uuid; rr:=(item->>'routeRevision')::bigint;
  IF rr>9007199254740991 OR rid=ANY(ids) THEN RETURN 'invalid'; END IF;
  ids:=array_append(ids,rid);
  pa:=item->>'providerAccount'; cg:=item->>'credentialGeneration'; tg:=item->>'transportGeneration'; bc:=item->>'bindingCommitment'; tc:=item->>'transportCommitment';
  SELECT * INTO old FROM public.gw_v2_publication_route_witnesses WHERE authority=a AND route_id=rid ORDER BY publication_revision DESC LIMIT 1;
  IF FOUND THEN
   IF rr<old.route_revision THEN RETURN 'identity_conflict'; END IF;
   IF (rr,pa,cg,tg,bc,tc) IS DISTINCT FROM (old.route_revision,old.provider_account,old.credential_generation,old.transport_generation,old.binding_commitment,old.transport_commitment)
      AND (rr<=old.route_revision OR next_binding<=expected_binding) THEN RETURN 'identity_conflict'; END IF;
   IF pa<>old.provider_account AND cg=old.credential_generation THEN RETURN 'identity_conflict'; END IF;
   IF tg=old.transport_generation AND tc<>old.transport_commitment THEN RETURN 'identity_conflict'; END IF;
   -- A rotated opaque generation is irrevocably retired for this route.
   IF cg<>old.credential_generation AND EXISTS(SELECT 1 FROM public.gw_v2_publication_route_witnesses WHERE authority=a AND route_id=rid AND credential_generation=cg)
      THEN RETURN 'identity_conflict'; END IF;
   IF tg<>old.transport_generation AND EXISTS(SELECT 1 FROM public.gw_v2_publication_route_witnesses WHERE authority=a AND route_id=rid AND transport_generation=tg)
      THEN RETURN 'identity_conflict'; END IF;
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.gw_v2_publication_history WHERE authority=a AND snapshot_id=snapshot) THEN RETURN 'identity_conflict'; END IF;
 INSERT INTO public.gw_v2_publication_history(authority,publication_revision,binding_revision,snapshot_id) VALUES(a,next_pub,next_binding,snapshot);
 INSERT INTO public.gw_v2_publication_route_witnesses(authority,publication_revision,route_id,route_revision,provider_account,credential_generation,transport_generation,binding_commitment,transport_commitment)
 SELECT a,next_pub,(value->>'routeId')::uuid,(value->>'routeRevision')::bigint,value->>'providerAccount',value->>'credentialGeneration',value->>'transportGeneration',value->>'bindingCommitment',value->>'transportCommitment'
 FROM jsonb_array_elements(routes);
 UPDATE public.gw_v2_publication_heads SET publication_revision=next_pub,binding_revision=next_binding,snapshot_id=snapshot WHERE authority=a;
 RETURN 'published';
END;
$f$;
REVOKE ALL ON public.gw_v2_publication_heads, public.gw_v2_publication_history, public.gw_v2_publication_route_witnesses FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gw_v2_publish_route_table(text,text,text,bigint,bigint,bigint,bigint,text,jsonb) FROM PUBLIC;
COMMIT;
