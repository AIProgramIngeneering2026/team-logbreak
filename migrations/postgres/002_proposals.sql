CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  advice_json JSONB NOT NULL
);

CREATE TABLE proposal_decisions (
  proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
  choice TEXT NOT NULL CHECK (choice IN ('accept', 'reject')),
  comment TEXT NOT NULL CHECK (comment ~ '[^[:space:]]'),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
