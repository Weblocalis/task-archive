-- Nomadic Itinerary Module (additive migration; does not modify existing tables)

CREATE TABLE IF NOT EXISTS planned_interventions (
  id TEXT PRIMARY KEY,
  task_ref TEXT,
  title TEXT NOT NULL,
  address TEXT,
  postcode TEXT,
  city TEXT,
  latitude REAL,
  longitude REAL,
  geocode_verified INTEGER NOT NULL DEFAULT 0 CHECK (geocode_verified IN (0, 1)),
  intervention_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  duration_minutes INTEGER,
  amount_eur REAL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'acceptée' CHECK (status IN ('acceptée', 'terminée', 'annulée')),
  origin_address TEXT,
  origin_postcode TEXT,
  origin_city TEXT,
  origin_latitude REAL,
  origin_longitude REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_planned_interventions_schedule
  ON planned_interventions (intervention_date ASC, start_time ASC);

CREATE INDEX IF NOT EXISTS idx_planned_interventions_status
  ON planned_interventions (status);

CREATE TABLE IF NOT EXISTS itinerary_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  start_address TEXT,
  start_postcode TEXT,
  start_city TEXT,
  start_latitude REAL,
  start_longitude REAL,
  safety_margin_minutes INTEGER NOT NULL DEFAULT 20,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS route_cache (
  cache_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  distance_km REAL NOT NULL,
  duration_minutes REAL NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
