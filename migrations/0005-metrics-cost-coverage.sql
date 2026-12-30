-- Apply to the existing Gateway metrics schema. Constant defaults are
-- intentionally zero: all historical requests remain unclassified rather
-- than being mislabeled as known zero or verified provider cost.
ALTER TABLE gw_metrics_buckets
  ADD COLUMN IF NOT EXISTS cost_priced_requests BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cost_partial_requests BIGINT NOT NULL DEFAULT 0;
ALTER TABLE gw_metrics_daily
  ADD COLUMN IF NOT EXISTS cost_priced_requests BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cost_partial_requests BIGINT NOT NULL DEFAULT 0;
