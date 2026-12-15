-- Team tasks are isolated from personal notes, Companion and native approvals.
CREATE TABLE team_hub_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sender_id TEXT NOT NULL REFERENCES users(id),
  source_message_id TEXT NOT NULL,
  confirmation_message_id TEXT NOT NULL,
  creation_sha256 TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  assignee_id TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('unassigned', 'assigned', 'claimed')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  last_write_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, sender_id, source_message_id),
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

CREATE TABLE team_hub_events (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  muse_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'assigned', 'claimed')),
  payload_sha256 TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, operation_id),
  UNIQUE (project_id, task_id, revision),
  FOREIGN KEY (project_id, task_id) REFERENCES team_hub_tasks(project_id, id)
);

-- Request proofs are separate from operation IDs: retry with a fresh proof,
-- then recover the recorded operation rather than launching work again.
CREATE TABLE team_hub_request_proofs (
  project_id TEXT NOT NULL,
  muse_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, muse_id, nonce)
);
CREATE INDEX idx_team_hub_proof_expiry ON team_hub_request_proofs(expires_at);
