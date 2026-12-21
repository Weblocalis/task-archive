-- Mobile Alerts Audit & Deduplication Log (additive migration)

CREATE TABLE IF NOT EXISTS mission_alerts (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  postcode TEXT,
  verdict TEXT NOT NULL,
  marginal_hourly_eur REAL,
  net_eur REAL,
  delta_distance_km REAL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mission_alerts_created
  ON mission_alerts (created_at DESC);
