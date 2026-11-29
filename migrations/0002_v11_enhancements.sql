ALTER TABLE accounts ADD COLUMN enable_overseas INTEGER NOT NULL DEFAULT 1;
ALTER TABLE accounts ADD COLUMN enable_mainland INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN enable_cloudmonitor INTEGER NOT NULL DEFAULT 1;
ALTER TABLE accounts ADD COLUMN enable_billing INTEGER NOT NULL DEFAULT 1;
ALTER TABLE accounts ADD COLUMN capabilities_json TEXT;
ALTER TABLE accounts ADD COLUMN last_balance_text TEXT;
ALTER TABLE accounts ADD COLUMN last_bill_text TEXT;

ALTER TABLE instances ADD COLUMN last_public_ipv6 TEXT;
ALTER TABLE instances ADD COLUMN raw_name TEXT;
ALTER TABLE instances ADD COLUMN spot_keepalive INTEGER NOT NULL DEFAULT 0;

ALTER TABLE runs ADD COLUMN summary TEXT;
ALTER TABLE runs ADD COLUMN duration_ms INTEGER;
ALTER TABLE runs ADD COLUMN mode TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_started_desc ON runs(started DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_id_desc ON audit_logs(id DESC);
