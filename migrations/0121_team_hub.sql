-- Team tasks are isolated from personal notes, Companion and native approvals.
-- A Muse can only add drafts. A draft is never edited after it is stored, so
-- the manager confirms exactly the text that becomes the task.
CREATE TABLE team_hub_drafts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES users(id),
  muse_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  assignee_id TEXT,
  collaborator_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'declined')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE (project_id, author_id, source_message_id, content_sha256),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX idx_team_hub_draft_queue ON team_hub_drafts(project_id, author_id, status);

CREATE TABLE team_hub_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sender_id TEXT NOT NULL REFERENCES users(id),
  source_message_id TEXT NOT NULL,
  draft_id TEXT NOT NULL UNIQUE REFERENCES team_hub_drafts(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  assignee_id TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('unassigned', 'assigned', 'claimed')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  last_write_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, source_message_id),
  UNIQUE (project_id, id),
  CHECK ((status = 'unassigned' AND assignee_id IS NULL)
    OR (status IN ('assigned', 'claimed') AND assignee_id IS NOT NULL))
);
CREATE INDEX idx_team_hub_project_page ON team_hub_tasks(project_id, id);

CREATE TABLE team_hub_task_members (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES users(id),
  relationship TEXT NOT NULL CHECK (relationship IN ('sender', 'assignee', 'collaborator')),
  PRIMARY KEY (project_id, task_id, member_id, relationship),
  FOREIGN KEY (project_id, task_id) REFERENCES team_hub_tasks(project_id, id)
);
CREATE INDEX idx_team_hub_member_page ON team_hub_task_members(project_id, member_id, task_id);

-- Every event is a decision the named member made in their own signed-in browser.
CREATE TABLE team_hub_events (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('created', 'assigned', 'claimed')),
  payload_sha256 TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, operation_id),
  UNIQUE (project_id, task_id, revision),
  FOREIGN KEY (project_id, task_id) REFERENCES team_hub_tasks(project_id, id)
);
