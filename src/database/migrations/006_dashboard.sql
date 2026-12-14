CREATE TABLE IF NOT EXISTS dashboard_sessions (
  id_hash TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  password_version TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_login_attempts (
  subject TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (subject, window_start)
);

CREATE TABLE IF NOT EXISTS managed_destinations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  provision_lease_id TEXT,
  provision_lease_until INTEGER,
  provision_started_at INTEGER,
  provision_channel_id TEXT
);

CREATE TABLE IF NOT EXISTS managed_agent_keys (
  id TEXT PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  destination_id TEXT NOT NULL REFERENCES managed_destinations(id),
  legacy_key_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  revoked_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS managed_keys_one_per_destination
  ON managed_agent_keys (destination_id) WHERE revoked_at IS NULL;
