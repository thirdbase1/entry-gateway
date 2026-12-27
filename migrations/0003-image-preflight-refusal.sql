-- Expand the durable state machine with affirmative provider preflight
-- refusal. No historical claim is deleted or reclassified. Older uncertain
-- operations remain uncertain; never infer non-dispatch from absent usage.
ALTER TABLE gw_image_operations
  ADD COLUMN IF NOT EXISTS provider_refusal_code text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'gw_image_operations'::regclass
        AND conname = 'gw_image_operations_state_v2_check') THEN
    ALTER TABLE gw_image_operations ADD CONSTRAINT gw_image_operations_state_v2_check
      CHECK (state IN ('dispatched','succeeded','uncertain','provider_refused_before_dispatch'));
  END IF;
  -- Original CHECK from migration 0001; replace only the restrictive state
  -- enumeration after the compatible superset constraint is installed.
  ALTER TABLE gw_image_operations DROP CONSTRAINT IF EXISTS gw_image_operations_state_check;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'gw_image_operations'::regclass
        AND conname = 'gw_image_operations_refusal_shape') THEN
    ALTER TABLE gw_image_operations ADD CONSTRAINT gw_image_operations_refusal_shape CHECK (
      (state <> 'provider_refused_before_dispatch' AND provider_refusal_code IS NULL)
      OR
      (state = 'provider_refused_before_dispatch'
        AND provider_refusal_code IS NOT NULL AND provider_refusal_code = 'no_eligible_model'
        AND provider_request_id IS NOT NULL
        AND provider_cost_nanousd IS NOT NULL AND provider_cost_nanousd = 0
        AND quote_version IS NOT NULL
        AND provider_budget_basis IS NOT NULL AND provider_budget_basis = 'cap')
    );
  END IF;
END $$;
