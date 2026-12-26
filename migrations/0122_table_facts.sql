-- Derived fact index over structured tables. Rebuilt from the source table, never the source of truth.
CREATE TABLE table_fact_sources (
  table_id TEXT PRIMARY KEY REFERENCES memos(id) ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  mapping_json TEXT NOT NULL CHECK (json_valid(mapping_json)),
  -- What the entries were built from. NULL until the first build.
  built_layout TEXT,
  built_version TEXT
);

CREATE INDEX idx_table_fact_sources_workspace ON table_fact_sources(workspace_id);

-- One source record: a subject and its facts {attribute: value}, with the time it started to apply.
CREATE TABLE table_fact_entries (
  table_id TEXT NOT NULL REFERENCES table_fact_sources(table_id) ON UPDATE CASCADE ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  facts_json TEXT NOT NULL CHECK (json_valid(facts_json)),
  status TEXT NOT NULL,
  state TEXT CHECK (state IN ('current', 'replaced', 'other')),
  valid_from TEXT,
  valid_from_day INTEGER NOT NULL DEFAULT 0,
  valid_from_unreadable INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (table_id, record_id)
) WITHOUT ROWID;

CREATE INDEX idx_table_fact_entries_subject ON table_fact_entries(table_id, subject_key);
CREATE INDEX idx_table_fact_entries_entry ON table_fact_entries(table_id, entry_key);

-- record_id says that it replaces the entry named replaces_key.
CREATE TABLE table_fact_replacements (
  table_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  replaces_key TEXT NOT NULL,
  PRIMARY KEY (table_id, record_id, replaces_key),
  FOREIGN KEY (table_id, record_id) REFERENCES table_fact_entries(table_id, record_id) ON UPDATE CASCADE ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX idx_table_fact_replacements_key ON table_fact_replacements(table_id, replaces_key);
