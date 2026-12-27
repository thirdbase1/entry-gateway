-- Additive upgrade; old fixed-format claims remain valid with NULL quote fields.
-- Matrix claims record exact chosen tuple and private provider budget snapshot
-- before dispatch. Never reconcile a prior claim against today's prices.
ALTER TABLE gw_image_operations
  ADD COLUMN IF NOT EXISTS image_size text,
  ADD COLUMN IF NOT EXISTS image_quality text,
  ADD COLUMN IF NOT EXISTS quote_version text,
  ADD COLUMN IF NOT EXISTS provider_budget_microusd bigint,
  ADD COLUMN IF NOT EXISTS provider_budget_basis text;

-- Idempotent installation of a named all-or-none snapshot constraint.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'gw_image_operations'::regclass
      AND conname = 'gw_image_operation_quote_shape') THEN
    ALTER TABLE gw_image_operations
      ADD CONSTRAINT gw_image_operation_quote_shape CHECK (
        (image_size IS NULL AND image_quality IS NULL AND quote_version IS NULL
          AND provider_budget_microusd IS NULL AND provider_budget_basis IS NULL)
        OR
        (image_size IS NOT NULL AND image_size ~ '^[1-9][0-9]{0,3}x[1-9][0-9]{0,3}$'
          AND image_quality IS NOT NULL AND image_quality IN ('low','medium','high','standard','hd','xhigh','max')
          AND quote_version IS NOT NULL AND quote_version ~ '^[a-f0-9]{64}$'
          AND provider_budget_microusd IS NOT NULL AND provider_budget_microusd > 0 AND provider_budget_microusd <= 1000000000
          AND provider_budget_basis IS NOT NULL AND provider_budget_basis IN ('cap','estimate'))
      );
  END IF;
END $$;
