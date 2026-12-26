-- One prepared page per indexed table: what applies now, newest subjects first. Derived from
-- table_fact_entries and rebuilt from it, never the source of truth. Only tables whose mapping asks for it have one.
CREATE TABLE table_fact_overviews (
  table_id TEXT PRIMARY KEY REFERENCES table_fact_sources(table_id) ON UPDATE CASCADE ON DELETE CASCADE,
  -- What the page was made from. It is only given out while the index and the table still are at both.
  layout TEXT NOT NULL,
  version TEXT NOT NULL,
  -- When an entry starts or ends next. After that the page is out of date although the table has not changed.
  next_change_at TEXT,
  -- NULL when the memo turned out to be no table any more.
  body_json TEXT CHECK (body_json IS NULL OR json_valid(body_json))
) WITHOUT ROWID;
