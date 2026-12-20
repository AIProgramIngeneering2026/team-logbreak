CREATE TABLE proposals (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  advice_json TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_decisions (
  proposal_id TEXT PRIMARY KEY NOT NULL REFERENCES proposals(id),
  choice TEXT NOT NULL CHECK (choice IN ('accept', 'reject')),
  comment TEXT NOT NULL CHECK (length(trim(comment)) > 0),
  decided_at TEXT NOT NULL
) STRICT;
