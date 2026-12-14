CREATE TABLE IF NOT EXISTS approval_canaries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  request_version INTEGER NOT NULL CHECK(request_version > 0),
  subject TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  decision TEXT CHECK(decision IN ('approve','deny')),
  decided_by TEXT,
  decided_at INTEGER,
  decided_version INTEGER,
  CHECK (
    (decision IS NULL AND decided_by IS NULL AND decided_at IS NULL AND decided_version IS NULL)
    OR (
      decision IS NOT NULL AND decided_by IS NOT NULL AND decided_by = owner_id
      AND decided_at IS NOT NULL AND decided_at >= created_at AND decided_at < expires_at
      AND decided_version IS NOT NULL AND decided_version = request_version
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_approval_canaries_owner_expiry
  ON approval_canaries (workspace_id, owner_id, expires_at);
