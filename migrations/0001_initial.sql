CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  site TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_secret_enc TEXT NOT NULL,
  mode TEXT NOT NULL,
  overseas_quota_gb REAL NOT NULL,
  overseas_warn_gb REAL NOT NULL,
  overseas_stop_gb REAL NOT NULL,
  mainland_quota_gb REAL NOT NULL,
  mainland_warn_gb REAL NOT NULL,
  mainland_stop_gb REAL NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'ui',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  region TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  name TEXT NOT NULL,
  pool TEXT NOT NULL,
  stop_policy TEXT NOT NULL,
  auto_resume_monthly INTEGER NOT NULL DEFAULT 0,
  schedule_stop_hour INTEGER,
  schedule_start_hour INTEGER,
  rate_warn_mbps REAL NOT NULL DEFAULT 18,
  last_status TEXT,
  last_public_ip TEXT,
  last_rate_mbps REAL,
  last_checked_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'ui',
  UNIQUE(account_id, region, instance_id)
);

CREATE INDEX IF NOT EXISTS idx_instances_account ON instances(account_id, enabled);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'ui',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  slot TEXT PRIMARY KEY,
  started INTEGER NOT NULL,
  finished INTEGER,
  outcome TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started);

CREATE TABLE IF NOT EXISTS actions (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  updated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  dedup_key TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  level TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);

CREATE TABLE IF NOT EXISTS channel_deliveries (
  event_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER,
  last_error TEXT,
  PRIMARY KEY(event_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON channel_deliveries(delivered_at, next_attempt);

CREATE TABLE IF NOT EXISTS traffic_history (
  account_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  bucket_hour INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  cycle TEXT NOT NULL,
  PRIMARY KEY(account_id, pool, bucket_hour)
);

CREATE INDEX IF NOT EXISTS idx_traffic_history_bucket ON traffic_history(bucket_hour);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS auth_attempts (
  client_key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
