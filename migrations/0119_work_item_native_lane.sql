-- Additive for the explicitly enabled native queue. Old releases ignore the index.
CREATE INDEX IF NOT EXISTS idx_work_item_approvals_native_lane
ON work_item_approvals (workspace_id, owner_id, executor_id, requester_token_id, expires_at, created_at);

-- Only opaque credential IDs are paired. Token values remain in their existing credential store.
CREATE TABLE IF NOT EXISTS work_item_native_pairs (
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  revision TEXT NOT NULL CHECK (length(revision) = 36),
  requester_token_id TEXT NOT NULL,
  status_token_id TEXT NOT NULL CHECK (requester_token_id <> status_token_id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, lane_id)
);
