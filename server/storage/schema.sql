PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 4000;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invite_owner (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  owner_id TEXT NOT NULL REFERENCES sessions(id)
);

CREATE TABLE IF NOT EXISTS invite_sessions (
  token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK(role IN ('owner','reviewer')),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  title TEXT NOT NULL,
  head_version_id TEXT REFERENCES versions(id),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_create_requests (
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  request_id TEXT NOT NULL,
  title_digest TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  PRIMARY KEY(owner_id, request_id)
);

CREATE TABLE IF NOT EXISTS project_lifecycle_revisions (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_lifecycle_requests (
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  PRIMARY KEY(project_id, request_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  instruction TEXT NOT NULL,
  source_base_version_id TEXT REFERENCES versions(id),
  expected_head_version_id TEXT REFERENCES versions(id),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_for_user','succeeded','failed','cancelled')),
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  checkpoint_digest TEXT,
  plan_json TEXT,
  answer_text TEXT,
  question_id TEXT,
  question_text TEXT,
  used_model_calls INTEGER NOT NULL DEFAULT 0,
  used_builds INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS active_project_run ON runs(project_id)
  WHERE status IN ('queued', 'running', 'waiting_for_user');

CREATE TABLE IF NOT EXISTS run_toolchains (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  manifest_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS read_only_runs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id)
);

CREATE TABLE IF NOT EXISTS run_spec_checkpoints (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  representation_digest TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  compiler_digest TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_source_builds (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  source_digest TEXT NOT NULL,
  build_digest TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_queue_holds (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  resume_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clarification_answers (
  run_id TEXT NOT NULL REFERENCES runs(id),
  question_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  PRIMARY KEY(run_id, question_id),
  UNIQUE(run_id, request_id)
);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
  parent_version_id TEXT REFERENCES versions(id),
  source_digest TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  report_digest TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS version_build_manifests (
  version_id TEXT PRIMARY KEY REFERENCES versions(id),
  manifest_digest TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(run_id, seq)
);

CREATE TABLE IF NOT EXISTS daily_budget (
  day TEXT PRIMARY KEY,
  model_calls INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_credentials (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  label TEXT NOT NULL,
  secret BLOB NOT NULL,
  status TEXT NOT NULL DEFAULT 'unchecked' CHECK(status IN ('unchecked','ready','invalid','limited','unreachable')),
  models_json TEXT NOT NULL DEFAULT '[]',
  checked_at INTEGER,
  check_id TEXT,
  check_started_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS model_credentials_owner ON model_credentials(owner_id);

CREATE TABLE IF NOT EXISTS model_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES sessions(id),
  credential_id TEXT REFERENCES model_credentials(id) ON DELETE CASCADE,
  model TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_model_preferences (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  model TEXT NOT NULL,
  credential_id TEXT,
  managed INTEGER NOT NULL CHECK(managed IN (0,1))
);

CREATE TABLE IF NOT EXISTS tool_receipts (
  run_id TEXT NOT NULL REFERENCES runs(id),
  call_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  output_json TEXT NOT NULL,
  PRIMARY KEY (run_id, call_id)
);

CREATE TABLE IF NOT EXISTS preview_tickets (
  token_digest TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  version_id TEXT NOT NULL REFERENCES versions(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS draft_preview_tickets (
  token_digest TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES sessions(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  build_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
