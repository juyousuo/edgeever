-- Derived near-duplicate index. Rebuilt from memo_contents, never the source of truth.
CREATE TABLE memo_fingerprints (
  memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  simhash_high INTEGER NOT NULL,
  simhash_low INTEGER NOT NULL,
  pair_count INTEGER NOT NULL,
  -- 1 when only the first part of the note was read. The other columns then describe that part.
  is_cut INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX idx_memo_fingerprints_length
  ON memo_fingerprints(workspace_id, pair_count, simhash_high, simhash_low, is_cut);
CREATE INDEX idx_memo_fingerprints_cut
  ON memo_fingerprints(workspace_id, pair_count, simhash_high, simhash_low) WHERE is_cut = 1;

-- One row. change_cursor follows mobile_sync_changes; backfill_after walks the
-- memos that existed before the index and becomes NULL when it reaches the end.
CREATE TABLE memo_fingerprint_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  change_cursor INTEGER NOT NULL,
  backfill_after TEXT
);
