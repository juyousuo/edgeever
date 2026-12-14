-- Independent approval ledger. No task or Wiki table is written by this migration or ledger.
CREATE TABLE IF NOT EXISTS work_item_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  requester_token_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_revision INTEGER NOT NULL CHECK (task_revision > 0),
  instruction_sha TEXT NOT NULL CHECK (length(instruction_sha) = 64),
  display_summary TEXT NOT NULL CHECK (length(display_summary) BETWEEN 1 AND 500),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  decided_at INTEGER,
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve', 'deny')),
  consumed_at INTEGER,
  CHECK ((decision IS NULL AND decided_at IS NULL) OR (decision IS NOT NULL AND decided_at IS NOT NULL AND decided_at >= created_at AND decided_at < expires_at)),
  CHECK (consumed_at IS NULL OR (decision IS 'approve' AND decided_at IS NOT NULL AND consumed_at >= decided_at AND consumed_at < expires_at)),
  UNIQUE (workspace_id, task_id, task_revision)
);
