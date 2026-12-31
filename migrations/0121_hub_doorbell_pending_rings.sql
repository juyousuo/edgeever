-- Failed team/personal hub doorbell rings waiting for a retry (JUY-47).
-- One row per (kind, destination entry, record). Stores references only: no secrets, URLs, titles or message text.
CREATE TABLE IF NOT EXISTS ee_hub_doorbell_pending (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('ticket','message','personal_ticket')),
  entry_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  memo_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_ref TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  first_failed_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  last_status TEXT NOT NULL DEFAULT '',
  UNIQUE(kind, entry_id, memo_id, record_id)
);
CREATE INDEX IF NOT EXISTS ee_hub_doorbell_pending_due ON ee_hub_doorbell_pending(next_attempt_at);
