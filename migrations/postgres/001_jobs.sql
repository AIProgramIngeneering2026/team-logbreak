CREATE TABLE jobs (
  sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT PRIMARY KEY,
  editor_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('created', 'queued', 'collecting', 'processing', 'completed', 'partial', 'failed', 'cancelled')),
  request_json JSONB NOT NULL,
  result_json JSONB,
  creation_correlation_id TEXT
);
CREATE INDEX jobs_queue ON jobs(sequence) WHERE status = 'queued';
CREATE TABLE job_idempotency_keys (
  editor_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (editor_id, key)
);
CREATE INDEX job_idempotency_expiry ON job_idempotency_keys(expires_at);
