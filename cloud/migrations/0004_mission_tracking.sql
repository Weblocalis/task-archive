-- Quick field tracking status and notes for collected missions (additive migration)

CREATE TABLE IF NOT EXISTS mission_tracking (
  task_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'nouvelle',
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mission_tracking_status
  ON mission_tracking (status);
