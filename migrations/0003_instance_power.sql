CREATE TABLE IF NOT EXISTS instance_power (
  instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  stop_source TEXT,
  stop_token TEXT,
  stop_requested_at INTEGER,
  observed_at INTEGER,
  last_running_at INTEGER,
  first_stopped_at INTEGER,
  attempt_id TEXT,
  attempt_status TEXT,
  requested_at INTEGER,
  request_id TEXT,
  deadline INTEGER,
  attempt_stopped_at INTEGER,
  attempt_last_running_at INTEGER,
  confirmed_running_at INTEGER
);
