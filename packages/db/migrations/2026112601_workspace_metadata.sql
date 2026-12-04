CREATE TABLE IF NOT EXISTS adc_workspace_metadata (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('consent', 'session')),
  account_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  metadata jsonb NOT NULL CHECK (octet_length(metadata::text) <= 16384)
);
CREATE INDEX IF NOT EXISTS adc_workspace_metadata_expiry ON adc_workspace_metadata(expires_at);
