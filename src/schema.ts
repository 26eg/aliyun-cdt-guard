import type { Db } from "./db.ts";

export const SCHEMA_VERSION = "2";

const TABLE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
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
    enable_overseas INTEGER NOT NULL DEFAULT 1,
    enable_mainland INTEGER NOT NULL DEFAULT 0,
    enable_cloudmonitor INTEGER NOT NULL DEFAULT 1,
    enable_billing INTEGER NOT NULL DEFAULT 1,
    capabilities_json TEXT,
    last_balance_text TEXT,
    last_bill_text TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'ui',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS instances (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    region TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    name TEXT NOT NULL,
    raw_name TEXT,
    pool TEXT NOT NULL,
    stop_policy TEXT NOT NULL,
    auto_resume_monthly INTEGER NOT NULL DEFAULT 0,
    spot_keepalive INTEGER NOT NULL DEFAULT 0,
    schedule_stop_hour INTEGER,
    schedule_start_hour INTEGER,
    rate_warn_mbps REAL NOT NULL DEFAULT 18,
    last_status TEXT,
    last_public_ip TEXT,
    last_public_ipv6 TEXT,
    last_rate_mbps REAL,
    last_checked_at INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'ui',
    UNIQUE(account_id, region, instance_id)
  )`,
  `CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'ui',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    slot TEXT PRIMARY KEY,
    started INTEGER NOT NULL,
    finished INTEGER,
    outcome TEXT,
    summary TEXT,
    duration_ms INTEGER,
    mode TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS actions (
    key TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    updated INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    dedup_key TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    level TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS channel_deliveries (
    event_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    last_error TEXT,
    PRIMARY KEY(event_id, channel_id)
  )`,
  `CREATE TABLE IF NOT EXISTS traffic_history (
    account_id TEXT NOT NULL,
    pool TEXT NOT NULL,
    bucket_hour INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    cycle TEXT NOT NULL,
    PRIMARY KEY(account_id, pool, bucket_hour)
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_attempts (
    client_key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    locked_until INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

const UPGRADE_ALTER_STATEMENTS = [
  "ALTER TABLE accounts ADD COLUMN enable_overseas INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE accounts ADD COLUMN enable_mainland INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE accounts ADD COLUMN enable_cloudmonitor INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE accounts ADD COLUMN enable_billing INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE accounts ADD COLUMN capabilities_json TEXT",
  "ALTER TABLE accounts ADD COLUMN last_balance_text TEXT",
  "ALTER TABLE accounts ADD COLUMN last_bill_text TEXT",
  "ALTER TABLE instances ADD COLUMN last_public_ipv6 TEXT",
  "ALTER TABLE instances ADD COLUMN raw_name TEXT",
  "ALTER TABLE instances ADD COLUMN spot_keepalive INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE runs ADD COLUMN summary TEXT",
  "ALTER TABLE runs ADD COLUMN duration_ms INTEGER",
  "ALTER TABLE runs ADD COLUMN mode TEXT",
];

const INDEX_STATEMENTS = [
  "CREATE INDEX IF NOT EXISTS idx_instances_account ON instances(account_id, enabled)",
  "CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started)",
  "CREATE INDEX IF NOT EXISTS idx_runs_started_desc ON runs(started DESC)",
  "CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON channel_deliveries(delivered_at, next_attempt)",
  "CREATE INDEX IF NOT EXISTS idx_traffic_history_bucket ON traffic_history(bucket_hour)",
  "CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_audit_logs_id_desc ON audit_logs(id DESC)",
];

/**
 * Ensures the database schema and v1.1 columns/indexes exist idempotently.
 * Avoids requiring `wrangler d1 migrations apply --remote` during one-click deploys
 * when newly provisioned D1 databases may still be propagating in Cloudflare's control plane.
 */
export async function ensureSchema(db: Db): Promise<void> {
  try {
    const existing = await db.first<{ value: string }>(
      "SELECT value FROM settings WHERE key = '_schema_version'",
    );
    if (existing?.value === SCHEMA_VERSION) return;
  } catch {
    // Fresh database without settings table yet; proceed to initialize schema.
  }

  for (const sql of TABLE_STATEMENTS) {
    await db.run(sql);
  }
  for (const sql of UPGRADE_ALTER_STATEMENTS) {
    try {
      await db.run(sql);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column/i.test(msg)) throw err;
    }
  }
  for (const sql of INDEX_STATEMENTS) {
    await db.run(sql);
  }
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('_schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [SCHEMA_VERSION, Date.now()],
  );
}
