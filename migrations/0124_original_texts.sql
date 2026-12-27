-- Notebooks and notes whose wording must stay as it is, such as laws, contracts and official letters.
-- A marked notebook covers all notes in it and in the notebooks below it.
CREATE TABLE original_notebooks (
  notebook_id TEXT PRIMARY KEY REFERENCES notebooks(id) ON UPDATE CASCADE ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE original_memos (
  memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON UPDATE CASCADE ON DELETE CASCADE
) WITHOUT ROWID;

-- Always empty. A transaction that would change an original inserts 0 here, fails and is rolled back.
CREATE TABLE original_text_guard (kept INTEGER NOT NULL CONSTRAINT original_text_kept CHECK (kept = 1));

-- Files that no longer belong to a note but may still be in the storage. They are deleted there after the
-- transaction that took them from their note. deleted_at is that moment, and due_at the next try.
CREATE TABLE deleted_files (
  storage_config_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  PRIMARY KEY (storage_config_id, object_key)
) WITHOUT ROWID;

-- A mark is part of a backup and shows on other devices.
CREATE TRIGGER trg_original_notebooks_insert AFTER INSERT ON original_notebooks BEGIN UPDATE workspaces SET backup_revision = backup_revision + 1 WHERE id IN (SELECT workspace_id FROM notebooks WHERE id = NEW.notebook_id); INSERT INTO mobile_sync_changes (workspace_id, entity_type, entity_id, operation) SELECT workspace_id, 'notebook', id, 'upsert' FROM notebooks WHERE id = NEW.notebook_id; END;
CREATE TRIGGER trg_original_notebooks_delete AFTER DELETE ON original_notebooks BEGIN UPDATE workspaces SET backup_revision = backup_revision + 1 WHERE id IN (SELECT workspace_id FROM notebooks WHERE id = OLD.notebook_id); INSERT INTO mobile_sync_changes (workspace_id, entity_type, entity_id, operation) SELECT workspace_id, 'notebook', id, 'upsert' FROM notebooks WHERE id = OLD.notebook_id; END;
CREATE TRIGGER trg_original_memos_insert AFTER INSERT ON original_memos BEGIN UPDATE workspaces SET backup_revision = backup_revision + 1 WHERE id IN (SELECT workspace_id FROM memos WHERE id = NEW.memo_id); INSERT INTO mobile_sync_changes (workspace_id, entity_type, entity_id, operation) SELECT workspace_id, 'memo', id, 'upsert' FROM memos WHERE id = NEW.memo_id; END;
CREATE TRIGGER trg_original_memos_delete AFTER DELETE ON original_memos BEGIN UPDATE workspaces SET backup_revision = backup_revision + 1 WHERE id IN (SELECT workspace_id FROM memos WHERE id = OLD.memo_id); INSERT INTO mobile_sync_changes (workspace_id, entity_type, entity_id, operation) SELECT workspace_id, 'memo', id, 'upsert' FROM memos WHERE id = OLD.memo_id; END;
