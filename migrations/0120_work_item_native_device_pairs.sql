-- Browser-owner-managed public device keys; there are no long-lived bearer credentials.
CREATE TABLE IF NOT EXISTS work_item_native_device_pairs (
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  revision TEXT NOT NULL CHECK (length(revision) = 36),
  requester_token_id TEXT NOT NULL,
  status_token_id TEXT NOT NULL CHECK (requester_token_id <> status_token_id),
  requester_public_key TEXT NOT NULL CHECK (length(requester_public_key) = 43),
  status_public_key TEXT NOT NULL CHECK (length(status_public_key) = 43),
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (workspace_id, owner_id, lane_id)
);
CREATE TABLE IF NOT EXISTS work_item_device_write_proofs (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_work_item_device_proofs_expiry
ON work_item_device_write_proofs (expires_at);
