CREATE TABLE IF NOT EXISTS missions (
  task_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS missions_updated_at_idx ON missions(updated_at DESC);
CREATE TABLE IF NOT EXISTS collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  mission_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS collection_runs_created_at_idx ON collection_runs(created_at DESC);
