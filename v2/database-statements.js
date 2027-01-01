// Static internal statement vocabulary; no caller-controlled SQL fragments.
export const V2_SQL=Object.freeze({
  runtimeCohort: "SELECT * FROM gw_v2_api.runtime_cohort()",
  claim: "SELECT public.gw_v2_claim($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13) AS result",
  grant: "SELECT public.gw_v2_grant_dispatch($1,$2,$3::uuid,$4) AS result",
  lookup: "SELECT attempt::text, quote_digest AS \"quoteDigest\",state,dispatch_granted AS \"dispatchGranted\" FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2 AND quote_digest=$3",
  settle: "SELECT public.gw_v2_settle($1,$2,$3::uuid,$4,$5,$6::bigint,$7::bigint,$8) AS result",
  claimReconcilableProviderBound: "SELECT public.gw_v2_claim_conifer_reconcilable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17) AS result",
  grantReconcilableProviderBound: "SELECT public.gw_v2_grant_conifer_reconcilable($1,$2,$3::uuid,$4,$5,$6) AS result",
  bindReconcilableProviderRequest: "SELECT public.gw_v2_bind_conifer_reconcilable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10) AS result",
  lookupReconcilableProviderRequest: "SELECT provider_request_id,authority,provider_account,expected_key_id FROM public.gw_v2_lookup_conifer_reconcilable_request($1,$2,$3::uuid,$4,$5,$6)",
  settleReconcilableProviderBound: "SELECT public.gw_v2_settle_conifer_reconcilable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17,$18,$19) AS result",
  lookupConiferReconciliation: "SELECT * FROM public.gw_v2_lookup_conifer_reconciliation($1,$2,$3::uuid,$4)",
  lookupConiferObserverAttempt: `SELECT * FROM gw_v2_api.lookup_conifer_observer_attempt($1,$2,$3::uuid,$4)
          WHERE "providerAccount"=$5 AND "expectedKeyId"=$6 AND "credentialGeneration"=$7 AND "transportGeneration"=$8 AND authority=$9`,
  recordConiferNoSpendable: "SELECT gw_v2_api.record_conifer_no_spendable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,$11::bigint) AS result",
  claimProviderBound: "SELECT public.gw_v2_claim_conifer_bound($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15) AS result",
  grantProviderBound: "SELECT public.gw_v2_grant_conifer_bound($1,$2,$3::uuid,$4) AS result",
  bindProviderRequest: "SELECT public.gw_v2_bind_conifer_request($1,$2,$3::uuid,$4,$5,$6,$7,$8) AS result",
  lookupProviderRequest: "SELECT provider_request_id,authority,provider_account,expected_key_id FROM public.gw_v2_lookup_conifer_request($1,$2,$3::uuid,$4)",
  settleProviderBound: "SELECT public.gw_v2_settle_conifer_bound($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17) AS result",
  logicalClaim: "SELECT public.gw_v2_claim_logical_operation($1,$2,$3) AS result",
  publish: "SELECT public.gw_v2_publish_route_table($1,$2,$3,$4::bigint,$5::bigint,$6::bigint,$7::bigint,$8,$9::jsonb) AS result",
  restore: `SELECT h.publication_revision::text AS "publicationRevision",h.binding_revision::text AS "bindingRevision",h.snapshot_id AS "snapshotId",h.commitment_key_id AS "commitmentKeyId",h.commitment_key_check AS "commitmentKeyCheck",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('routeId',w.route_id::text,'routeRevision',w.route_revision,'providerAccount',w.provider_account,'credentialGeneration',w.credential_generation,'transportGeneration',w.transport_generation,'bindingCommitment',w.binding_commitment,'transportCommitment',w.transport_commitment) ORDER BY w.route_id)
          FROM public.gw_v2_publication_route_witnesses w WHERE w.authority=h.authority AND w.publication_revision=h.publication_revision),'[]'::jsonb) AS "routeWitnesses"
          FROM public.gw_v2_publication_heads h WHERE h.authority=$1`,
});
