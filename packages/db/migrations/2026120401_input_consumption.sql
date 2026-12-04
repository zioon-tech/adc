-- Only an explicit durable-consumer acknowledgement may shorten input retention.
ALTER TABLE adc_dispatches ADD COLUMN input_consumed_at TIMESTAMPTZ;
ALTER TABLE adc_dispatches ADD COLUMN input_expires_at TIMESTAMPTZ;
CREATE INDEX adc_dispatches_input_expiry ON adc_dispatches(input_expires_at)
  WHERE details_retired_at IS NULL AND input_expires_at IS NOT NULL;
