-- Explicit, additive operator migration. Apply to the same durable database
-- selected by GATEWAY_IMAGE_DATABASE_URL (or GATEWAY_METRICS_DATABASE_URL).
-- No prompt, image or provider secrets are stored. Never TTL/delete claims
-- automatically: a failed HTTP request can still have generated a paid image.
CREATE TABLE IF NOT EXISTS gw_image_operations (
  operation_hash text PRIMARY KEY CHECK (operation_hash ~ '^[a-f0-9]{64}$'),
  request_id text NOT NULL UNIQUE,
  model_id text NOT NULL,
  tariff_microusd bigint NOT NULL CHECK (tariff_microusd >= 0 AND tariff_microusd <= 1000000000),
  state text NOT NULL DEFAULT 'dispatched' CHECK (state IN ('dispatched', 'succeeded', 'uncertain')),
  provider_request_id text CHECK (provider_request_id ~* '^req_[0-9A-HJKMNP-TV-Z]{26}$'),
  provider_cost_nanousd bigint CHECK (provider_cost_nanousd >= 0 AND provider_cost_nanousd <= 1000000000000),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK ((state = 'dispatched' AND settled_at IS NULL) OR (state <> 'dispatched' AND settled_at IS NOT NULL))
);
