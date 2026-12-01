import type { Db, DbStatement } from "./db.ts";
import {
  downsampleTrafficHistory,
  resolveHistoryWindow,
  type AccountMode,
  type AccountSite,
  type HistoryRange,
  type Pool,
  type StopPolicy,
  type TrafficHistoryPoint,
} from "./policy.ts";

export interface AccountRow {
  id: string;
  name: string;
  site: AccountSite;
  key_id: string;
  key_secret_enc: string;
  mode: AccountMode;
  overseas_quota_gb: number;
  overseas_warn_gb: number;
  overseas_stop_gb: number;
  mainland_quota_gb: number;
  mainland_warn_gb: number;
  mainland_stop_gb: number;
  enable_overseas: number;
  enable_mainland: number;
  enable_cloudmonitor: number;
  enable_billing: number;
  capabilities_json: string | null;
  last_balance_text: string | null;
  last_bill_text: string | null;
  enabled: number;
  source: string;
  created_at: number;
  updated_at: number;
}

export interface InstanceRow {
  id: string;
  account_id: string;
  region: string;
  instance_id: string;
  name: string;
  raw_name: string | null;
  pool: Pool;
  stop_policy: StopPolicy;
  auto_resume_monthly: number;
  spot_keepalive: number;
  schedule_stop_hour: number | null;
  schedule_start_hour: number | null;
  rate_warn_mbps: number;
  last_status: string | null;
  last_public_ip: string | null;
  last_public_ipv6: string | null;
  last_rate_mbps: number | null;
  last_checked_at: number | null;
  enabled: number;
  source: string;
}

export interface ChannelRow {
  id: string;
  name: string;
  type: ChannelType;
  config_enc: string;
  enabled: number;
  source: string;
  created_at: number;
}

export type ChannelType =
  | "telegram"
  | "dingtalk_webhook"
  | "dingtalk_app"
  | "feishu"
  | "bark"
  | "webhook";

export interface PendingDeliveryRow {
  event_id: string;
  channel_id: string;
  attempts: number;
  title: string;
  message: string;
  level: string;
  created_at: number;
  channel_name: string;
  channel_type: ChannelType;
  config_enc: string;
}

export interface RunRow {
  slot: string;
  started: number;
  finished: number | null;
  outcome: string | null;
  summary: string | null;
  duration_ms: number | null;
  mode: string | null;
}

interface AuditRow {
  id: number;
  created_at: number;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

interface EventRow {
  id: string;
  dedup_key: string;
  title: string;
  message: string;
  level: string;
  created_at: number;
}

export interface PollEvent {
  key: string;
  title: string;
  message: string;
  level?: "info" | "warn" | "critical";
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

const CHANNEL_LABEL_MAP: Record<ChannelType, string> = {
  telegram: "Telegram",
  dingtalk_webhook: "钉钉",
  dingtalk_app: "钉钉应用",
  feishu: "飞书",
  bark: "Bark",
  webhook: "Webhook",
};

export function stateStatement(key: string, value: unknown): DbStatement {
  if (value === null || value === undefined) {
    return { sql: "DELETE FROM state WHERE key = ?", params: [key] };
  }
  return {
    sql: "INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    params: [key, JSON.stringify(value)],
  };
}

export function eventStatements(event: PollEvent, now: number, afterChange = false): DbStatement[] {
  const id = crypto.randomUUID();
  return [
    {
      sql: `INSERT OR IGNORE INTO events (id, dedup_key, title, message, level, created_at)
            SELECT ?, ?, ?, ?, ?, ?${afterChange ? " WHERE changes() = 1" : ""}`,
      params: [id, event.key, event.title, event.message, event.level ?? "info", now],
    },
    {
      sql: `INSERT INTO channel_deliveries (event_id, channel_id, attempts, next_attempt)
            SELECT ?, id, 0, 0 FROM channels WHERE enabled = 1
              AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
      params: [id, id],
    },
  ];
}

export function auditStatement(actor: string, action: string, target: string, detail: string, now: number, afterChange = false): DbStatement {
  return {
    sql: `INSERT INTO audit_logs (created_at, actor, action, target, detail)
          SELECT ?, ?, ?, ?, ?${afterChange ? " WHERE changes() = 1" : ""}`,
    params: [now, actor, action, target, detail.slice(0, 500)],
  };
}

export function trafficHistoryStatement(accountId: string, pool: Pool, sample: { time: number; bytes: number; cycle: string }): DbStatement {
  return {
    sql: `INSERT INTO traffic_history (account_id, pool, bucket_hour, bytes, cycle) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(account_id, pool, bucket_hour) DO UPDATE SET bytes = excluded.bytes, cycle = excluded.cycle`,
    params: [accountId, pool, Math.floor(sample.time / 600_000) * 600_000, sample.bytes, sample.cycle],
  };
}

export class Store {
  constructor(readonly db: Db) {}

  async getSetting(key: string): Promise<string | null> {
    const row = await this.db.first<{ value: string }>("SELECT value FROM settings WHERE key = ?", [key]);
    return row ? row.value : null;
  }

  async listSettings(): Promise<Array<{ key: string; value: string; updated_at: number }>> {
    return this.db.all("SELECT key, value, updated_at FROM settings ORDER BY key ASC");
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      [key, value, Date.now()],
    );
  }

  async setSettings(values: Array<[string, string]>): Promise<void> {
    const now = Date.now();
    await this.db.batch(values.map(([key, value]) => ({
      sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      params: [key, value, now],
    })));
  }

  async getState<T>(key: string): Promise<T | null> {
    const row = await this.db.first<{ value: string }>("SELECT value FROM state WHERE key = ?", [key]);
    return row ? (JSON.parse(row.value) as T) : null;
  }

  async getStates(keys: string[]): Promise<Map<string, unknown>> {
    if (keys.length === 0) return new Map();
    const result = await this.db.all<{ key: string; value: string }>(
      "SELECT key, value FROM state WHERE key IN (SELECT value FROM json_each(?))",
      [JSON.stringify(keys)],
    );
    return new Map(result.map(({ key, value }) => [key, JSON.parse(value) as unknown]));
  }

  async putState(key: string, value: unknown): Promise<void> {
    const { sql, params } = stateStatement(key, value);
    await this.db.run(sql, params);
  }

  async nextAccountName(): Promise<string> {
    const list = await this.listAccounts();
    const used = new Set(list.map((a) => a.name));
    let n = list.length + 1;
    while (used.has(`账号${n}`)) n++;
    return `账号${n}`;
  }

  async nextInstanceName(accountId: string, accountName: string): Promise<string> {
    const list = await this.listInstances(accountId);
    const used = new Set(list.map((i) => i.name));
    let n = list.length + 1;
    while (used.has(`${accountName}丨实例${n}`)) n++;
    return `${accountName}丨实例${n}`;
  }

  async nextChannelName(type: ChannelType): Promise<string> {
    const label = CHANNEL_LABEL_MAP[type] ?? type;
    const all = await this.listChannels();
    const sameTypeCount = all.filter((c) => c.type === type).length;
    const used = new Set(all.map((c) => c.name));
    let n = sameTypeCount + 1;
    while (used.has(`${label}丨配置${n}`)) n++;
    return `${label}丨配置${n}`;
  }

  async listAccounts(onlyEnabled = false): Promise<AccountRow[]> {
    const sql = onlyEnabled
      ? "SELECT * FROM accounts WHERE enabled = 1 ORDER BY created_at ASC"
      : "SELECT * FROM accounts ORDER BY created_at ASC";
    return this.db.all<AccountRow>(sql);
  }

  async getAccount(id: string): Promise<AccountRow | null> {
    return this.db.first<AccountRow>("SELECT * FROM accounts WHERE id = ?", [id]);
  }

  async upsertAccount(row: AccountRow): Promise<void> {
    await this.db.run(
      `INSERT INTO accounts (
        id, name, site, key_id, key_secret_enc, mode,
        overseas_quota_gb, overseas_warn_gb, overseas_stop_gb,
        mainland_quota_gb, mainland_warn_gb, mainland_stop_gb,
        enable_overseas, enable_mainland, enable_cloudmonitor, enable_billing,
        capabilities_json, last_balance_text, last_bill_text,
        enabled, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        site = excluded.site,
        key_id = excluded.key_id,
        key_secret_enc = excluded.key_secret_enc,
        mode = excluded.mode,
        overseas_quota_gb = excluded.overseas_quota_gb,
        overseas_warn_gb = excluded.overseas_warn_gb,
        overseas_stop_gb = excluded.overseas_stop_gb,
        mainland_quota_gb = excluded.mainland_quota_gb,
        mainland_warn_gb = excluded.mainland_warn_gb,
        mainland_stop_gb = excluded.mainland_stop_gb,
        enable_overseas = excluded.enable_overseas,
        enable_mainland = excluded.enable_mainland,
        enable_cloudmonitor = excluded.enable_cloudmonitor,
        enable_billing = excluded.enable_billing,
        capabilities_json = COALESCE(excluded.capabilities_json, accounts.capabilities_json),
        last_balance_text = COALESCE(excluded.last_balance_text, accounts.last_balance_text),
        last_bill_text = COALESCE(excluded.last_bill_text, accounts.last_bill_text),
        enabled = excluded.enabled,
        updated_at = excluded.updated_at`,
      [
        row.id,
        row.name,
        row.site,
        row.key_id,
        row.key_secret_enc,
        row.mode,
        row.overseas_quota_gb,
        row.overseas_warn_gb,
        row.overseas_stop_gb,
        row.mainland_quota_gb,
        row.mainland_warn_gb,
        row.mainland_stop_gb,
        row.enable_overseas,
        row.enable_mainland,
        row.enable_cloudmonitor,
        row.enable_billing,
        row.capabilities_json,
        row.last_balance_text,
        row.last_bill_text,
        row.enabled,
        row.source,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  async updateAccountFinance(id: string, balanceText: string | null, billText: string | null, state: DbStatement): Promise<void> {
    await this.db.batch([
      {
        sql: `UPDATE accounts SET last_balance_text = COALESCE(?, last_balance_text),
              last_bill_text = COALESCE(?, last_bill_text), updated_at = ? WHERE id = ?`,
        params: [balanceText, billText, Date.now(), id],
      },
      state,
    ]);
  }

  async updateAccountCapabilities(
    id: string,
    capabilitiesJson: string,
    patches: {
      enable_cloudmonitor?: number;
      enable_billing?: number;
      mode?: AccountMode;
      site?: AccountSite;
    },
  ): Promise<void> {
    await this.db.run(
      `UPDATE accounts SET
        capabilities_json = ?,
        enable_cloudmonitor = COALESCE(?, enable_cloudmonitor),
        enable_billing = COALESCE(?, enable_billing),
        mode = COALESCE(?, mode),
        site = COALESCE(?, site),
        updated_at = ?
       WHERE id = ?`,
      [
        capabilitiesJson,
        patches.enable_cloudmonitor ?? null,
        patches.enable_billing ?? null,
        patches.mode ?? null,
        patches.site ?? null,
        Date.now(),
        id,
      ],
    );
  }

  async deleteAccount(id: string): Promise<void> {
    await this.db.run("DELETE FROM instances WHERE account_id = ?", [id]);
    await this.db.run("DELETE FROM accounts WHERE id = ?", [id]);
  }

  async listInstances(accountId?: string, onlyEnabled = false): Promise<InstanceRow[]> {
    if (accountId && onlyEnabled) {
      return this.db.all<InstanceRow>(
        "SELECT * FROM instances WHERE account_id = ? AND enabled = 1 ORDER BY region, instance_id",
        [accountId],
      );
    }
    if (accountId) {
      return this.db.all<InstanceRow>(
        "SELECT * FROM instances WHERE account_id = ? ORDER BY region, instance_id",
        [accountId],
      );
    }
    if (onlyEnabled) {
      return this.db.all<InstanceRow>("SELECT * FROM instances WHERE enabled = 1 ORDER BY account_id, region");
    }
    return this.db.all<InstanceRow>("SELECT * FROM instances ORDER BY account_id, region, instance_id");
  }

  async getInstance(id: string): Promise<InstanceRow | null> {
    return this.db.first<InstanceRow>("SELECT * FROM instances WHERE id = ?", [id]);
  }

  async upsertInstance(row: InstanceRow): Promise<void> {
    await this.db.run(
      `INSERT INTO instances (
        id, account_id, region, instance_id, name, raw_name, pool, stop_policy,
        auto_resume_monthly, spot_keepalive, schedule_stop_hour, schedule_start_hour,
        rate_warn_mbps, last_status, last_public_ip, last_public_ipv6, last_rate_mbps, last_checked_at,
        enabled, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, region, instance_id) DO UPDATE SET
        name = excluded.name,
        raw_name = COALESCE(excluded.raw_name, instances.raw_name),
        pool = excluded.pool,
        stop_policy = excluded.stop_policy,
        auto_resume_monthly = excluded.auto_resume_monthly,
        spot_keepalive = excluded.spot_keepalive,
        schedule_stop_hour = excluded.schedule_stop_hour,
        schedule_start_hour = excluded.schedule_start_hour,
        rate_warn_mbps = excluded.rate_warn_mbps,
        enabled = excluded.enabled`,
      [
        row.id,
        row.account_id,
        row.region,
        row.instance_id,
        row.name,
        row.raw_name,
        row.pool,
        row.stop_policy,
        row.auto_resume_monthly,
        row.spot_keepalive,
        row.schedule_stop_hour,
        row.schedule_start_hour,
        row.rate_warn_mbps,
        row.last_status,
        row.last_public_ip,
        row.last_public_ipv6,
        row.last_rate_mbps,
        row.last_checked_at,
        row.enabled,
        row.source,
      ],
    );
  }

  async insertInstanceIfMissing(row: InstanceRow): Promise<boolean> {
    const res = await this.db.run(
      `INSERT OR IGNORE INTO instances (
        id, account_id, region, instance_id, name, raw_name, pool, stop_policy,
        auto_resume_monthly, spot_keepalive, schedule_stop_hour, schedule_start_hour,
        rate_warn_mbps, last_status, last_public_ip, last_public_ipv6, last_rate_mbps, last_checked_at,
        enabled, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.account_id,
        row.region,
        row.instance_id,
        row.name,
        row.raw_name,
        row.pool,
        row.stop_policy,
        row.auto_resume_monthly,
        row.spot_keepalive,
        row.schedule_stop_hour,
        row.schedule_start_hour,
        row.rate_warn_mbps,
        row.last_status,
        row.last_public_ip,
        row.last_public_ipv6,
        row.last_rate_mbps,
        row.last_checked_at,
        row.enabled,
        row.source,
      ],
    );
    return res.changes === 1;
  }

  async updateInstanceRuntime(
    id: string,
    status: string,
    publicIp: string | null,
    publicIpv6: string | null,
    rateMbps: number | null,
    checkedAt: number,
    rawName?: string | null,
  ): Promise<void> {
    await this.db.run(
      `UPDATE instances SET
        last_status = ?,
        last_public_ip = ?,
        last_public_ipv6 = COALESCE(?, last_public_ipv6),
        last_rate_mbps = COALESCE(?, last_rate_mbps),
        last_checked_at = ?,
        raw_name = COALESCE(?, raw_name)
       WHERE id = ? AND (last_checked_at IS NULL OR last_checked_at <= ?)`,
      [status, publicIp, publicIpv6, rateMbps, checkedAt, rawName ?? null, id, checkedAt],
    );
  }

  async deleteInstance(id: string): Promise<void> {
    await this.db.run("DELETE FROM instances WHERE id = ?", [id]);
  }

  async listChannels(onlyEnabled = false): Promise<ChannelRow[]> {
    const sql = onlyEnabled
      ? "SELECT * FROM channels WHERE enabled = 1 ORDER BY created_at ASC"
      : "SELECT * FROM channels ORDER BY created_at ASC";
    return this.db.all<ChannelRow>(sql);
  }

  async getChannel(id: string): Promise<ChannelRow | null> {
    return this.db.first<ChannelRow>("SELECT * FROM channels WHERE id = ?", [id]);
  }

  async upsertChannel(row: ChannelRow): Promise<void> {
    await this.db.run(
      `INSERT INTO channels (id, name, type, config_enc, enabled, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         type = excluded.type,
         config_enc = excluded.config_enc,
         enabled = excluded.enabled`,
      [row.id, row.name, row.type, row.config_enc, row.enabled, row.source, row.created_at],
    );
  }

  async deleteChannel(id: string): Promise<void> {
    await this.db.run("DELETE FROM channel_deliveries WHERE channel_id = ?", [id]);
    await this.db.run("DELETE FROM channels WHERE id = ?", [id]);
  }

  async claimRun(slot: string, now: number, mode = "cron"): Promise<boolean> {
    const res = await this.db.run(
      `INSERT INTO runs (slot, started, mode)
       SELECT ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM runs WHERE finished IS NULL AND started > ?
       ) ON CONFLICT DO NOTHING`,
      [slot, now, mode, now - 180_000],
    );
    return res.changes === 1;
  }

  async recordRunImmediate(
    slot: string,
    started: number,
    finished: number,
    outcome: string,
    summary: string,
    mode = "manual",
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO runs (slot, started, finished, outcome, summary, duration_ms, mode)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slot) DO UPDATE SET
         finished = excluded.finished,
         outcome = excluded.outcome,
         summary = excluded.summary,
         duration_ms = excluded.duration_ms,
         mode = excluded.mode`,
      [slot, started, finished, outcome, summary.slice(0, 500), Math.max(0, finished - started), mode],
    );
  }

  async finishRun(slot: string, outcome: string, summary: string, startedAt?: number, now = Date.now()): Promise<void> {
    const duration = startedAt === undefined ? null : Math.max(0, now - startedAt);
    await this.db.run(
      "UPDATE runs SET finished = ?, outcome = ?, summary = ?, duration_ms = COALESCE(?, duration_ms) WHERE slot = ?",
      [now, outcome, summary.slice(0, 2000), duration, slot],
    );
  }

  async reserveAction(key: string): Promise<boolean> {
    const res = await this.db.run(
      "INSERT OR IGNORE INTO actions (key, status, updated) VALUES (?, 'requesting', ?)",
      [key, Date.now()],
    );
    return res.changes === 1;
  }

  async getAction(key: string): Promise<{ status: string; updated: number } | null> {
    return this.db.first<{ status: string; updated: number }>(
      "SELECT status, updated FROM actions WHERE key = ?",
      [key],
    );
  }

  async updateAction(key: string, status: string): Promise<void> {
    await this.db.run("UPDATE actions SET status = ?, updated = ? WHERE key = ?", [status, Date.now(), key]);
  }

  async enqueueEvent(dedupKey: string, title: string, message: string, level: PollEvent["level"] = "info"): Promise<void> {
    await this.db.batch(eventStatements({ key: dedupKey, title, message, level }, Date.now()));
  }

  async pendingDeliveries(now: number, limit = 10): Promise<PendingDeliveryRow[]> {
    return this.db.all<PendingDeliveryRow>(
      `SELECT d.event_id, d.channel_id, d.attempts, e.title, e.message, e.level, e.created_at,
              c.name AS channel_name, c.type AS channel_type, c.config_enc
       FROM channel_deliveries d
       JOIN events e ON e.id = d.event_id
       JOIN channels c ON c.id = d.channel_id
       WHERE d.delivered_at IS NULL AND d.attempts < 6 AND d.next_attempt <= ? AND c.enabled = 1
       ORDER BY e.created_at ASC
       LIMIT ?`,
      [now, limit],
    );
  }

  async claimDelivery(eventId: string, channelId: string, now: number): Promise<boolean> {
    const result = await this.db.run(
      "UPDATE channel_deliveries SET next_attempt = ? WHERE event_id = ? AND channel_id = ? AND delivered_at IS NULL AND attempts < 6 AND next_attempt <= ?",
      [now + 120_000, eventId, channelId, now],
    );
    return result.changes === 1;
  }
  async markDelivered(eventId: string, channelId: string): Promise<void> {
    await this.db.run(
      "UPDATE channel_deliveries SET delivered_at = ?, last_error = NULL WHERE event_id = ? AND channel_id = ?",
      [Date.now(), eventId, channelId],
    );
  }

  async markDeliveryFailed(eventId: string, channelId: string, attempts: number, err: string, now = Date.now()): Promise<void> {
    const backoff = 60_000 * 2 ** Math.min(attempts - 1, 5);
    await this.db.run(
      "UPDATE channel_deliveries SET attempts = ?, next_attempt = ?, last_error = ? WHERE event_id = ? AND channel_id = ?",
      [attempts, now + backoff, err.slice(0, 300), eventId, channelId],
    );
  }

  async recordTrafficHistory(
    accountId: string,
    pool: Pool,
    nowMs: number,
    bytes: number,
    cycle: string,
  ): Promise<void> {
    const { sql, params } = trafficHistoryStatement(accountId, pool, { time: nowMs, bytes, cycle });
    await this.db.run(sql, params);
  }

  async listTrafficHistory(sinceMs: number): Promise<TrafficHistoryPoint[]> {
    return this.db.all<TrafficHistoryPoint>(
      "SELECT account_id, pool, bucket_hour, bytes, cycle FROM traffic_history WHERE bucket_hour >= ? ORDER BY bucket_hour ASC",
      [sinceMs],
    );
  }

  async listTrafficHistoryWindow(
    range: HistoryRange,
    nowMs: number,
  ): Promise<{ points: TrafficHistoryPoint[]; range: HistoryRange; bucketMs: number }> {
    const win = resolveHistoryWindow(range, nowMs);
    if (win.sqlBucketMs > 600_000) {
      const grouped = await this.db.all<TrafficHistoryPoint>(
        `SELECT account_id, pool,
                CAST(bucket_hour / ? AS INTEGER) * ? AS bucket_hour,
                MAX(bytes) AS bytes,
                cycle
         FROM traffic_history
         WHERE bucket_hour >= ?
         GROUP BY account_id, pool, cycle, CAST(bucket_hour / ? AS INTEGER)
         ORDER BY bucket_hour ASC`,
        [win.sqlBucketMs, win.sqlBucketMs, win.sinceMs, win.sqlBucketMs],
      );
      const counts = new Map<string, number>();
      for (const row of grouped) {
        const k = `${row.account_id}:${row.pool}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const maxGrouped = counts.size > 0 ? Math.max(...counts.values()) : 0;
      if (maxGrouped >= 2) {
        return { points: grouped, range: win.range, bucketMs: win.sqlBucketMs };
      }
      // Fresh deployment with < 2 coarse buckets: fall back to raw 10-min points
      const raw = await this.listTrafficHistory(win.sinceMs);
      const down = downsampleTrafficHistory(raw, "24h");
      return { points: down.points, range: win.range, bucketMs: down.bucketMs };
    }
    const raw = await this.listTrafficHistory(win.sinceMs);
    const down = downsampleTrafficHistory(raw, win.range);
    return { points: down.points, range: win.range, bucketMs: down.bucketMs };
  }

  async addAuditLog(actor: string, action: string, target: string, detail: string): Promise<void> {
    const { sql, params } = auditStatement(actor, action, target, detail, Date.now());
    await this.db.run(sql, params);
  }

  async listAuditLogs(limit = 50): Promise<Array<{ id: number; created_at: number; actor: string; action: string; target: string; detail: string }>> {
    return this.db.all("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", [limit]);
  }

  async listRecentEvents(limit = 30): Promise<Array<{ id: string; dedup_key: string; title: string; message: string; level: string; created_at: number }>> {
    return this.db.all("SELECT id, dedup_key, title, message, level, created_at FROM events ORDER BY created_at DESC LIMIT ?", [limit]);
  }

  async listRunsPaginated(page = 1, pageSize = 10, query = ""): Promise<PaginatedResult<RunRow>> {
    return this.paginateLogs<RunRow>(
      "runs", "slot, started, finished, outcome, summary, duration_ms, mode",
      "started DESC, slot DESC",
      "slot || ' ' || COALESCE(summary, '') || ' ' || COALESCE(outcome, 'running') || ' ' || COALESCE(mode, 'cron')",
      page, pageSize, query,
    );
  }

  async listEventsPaginated(page = 1, pageSize = 10, query = ""): Promise<PaginatedResult<EventRow>> {
    return this.paginateLogs<EventRow>(
      "events", "id, dedup_key, title, message, level, created_at", "created_at DESC, id DESC",
      "title || ' ' || message || ' ' || level || ' ' || id",
      page, pageSize, query,
    );
  }

  async listAuditLogsPaginated(page = 1, pageSize = 10, query = ""): Promise<PaginatedResult<AuditRow>> {
    return this.paginateLogs<AuditRow>(
      "audit_logs", "id, created_at, actor, action, target, detail", "created_at DESC, id DESC",
      "actor || ' ' || action || ' ' || target || ' ' || detail",
      page, pageSize, query,
    );
  }

  private async paginateLogs<T>(
    table: "runs" | "events" | "audit_logs",
    columns: string,
    order: string,
    searchable: string,
    page: number,
    pageSize: number,
    query: string,
  ): Promise<PaginatedResult<T>> {
    const safeSize = Math.max(1, Math.min(50, Math.floor(pageSize)));
    const where = query ? ` WHERE instr(lower(${searchable}), lower(?)) > 0` : "";
    const params = query ? [query] : [];
    const countRow = await this.db.first<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}${where}`, params);
    const total = Number(countRow?.cnt ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safeSize));
    const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
    const offset = (safePage - 1) * safeSize;
    const items = total === 0 ? [] : await this.db.all<T>(
      `SELECT ${columns} FROM ${table}${where} ORDER BY ${order} LIMIT ? OFFSET ?`, [...params, safeSize, offset],
    );
    return { items, total, page: safePage, pageSize: safeSize, totalPages };
  }

  async pruneOldData(nowMs: number, retentionDays = 30): Promise<void> {
    const days = Math.max(1, Math.min(365, Math.floor(retentionDays)));
    const cutoff = nowMs - days * 86400_000;
    await this.db.batch([
      { sql: "DELETE FROM runs WHERE started < ?", params: [cutoff] },
      { sql: "DELETE FROM traffic_history WHERE bucket_hour < ?", params: [cutoff] },
      { sql: "DELETE FROM channel_deliveries WHERE event_id IN (SELECT id FROM events WHERE created_at < ?)", params: [cutoff] },
      { sql: "DELETE FROM events WHERE created_at < ?", params: [cutoff] },
      { sql: "DELETE FROM audit_logs WHERE created_at < ?", params: [cutoff] },
      { sql: "DELETE FROM auth_attempts WHERE updated_at < ?", params: [nowMs - 86400_000] },
    ]);
  }

  async isAuthLocked(clientKey: string, nowMs: number): Promise<boolean> {
    const row = await this.db.first<{ locked_until: number }>(
      "SELECT locked_until FROM auth_attempts WHERE client_key = ?",
      [clientKey],
    );
    return Boolean(row && row.locked_until > nowMs);
  }

  async recordAuthFailure(clientKey: string, nowMs: number): Promise<{ locked: boolean; failures: number }> {
    const existing = await this.db.first<{ failures: number; updated_at: number }>(
      "SELECT failures, updated_at FROM auth_attempts WHERE client_key = ?",
      [clientKey],
    );
    const windowExpired = !existing || nowMs - existing.updated_at > 15 * 60_000;
    const failures = windowExpired ? 1 : existing.failures + 1;
    const lockedUntil = failures >= 5 ? nowMs + 15 * 60_000 : 0;
    await this.db.run(
      `INSERT INTO auth_attempts (client_key, failures, locked_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
      [clientKey, failures, lockedUntil, nowMs],
    );
    return { locked: lockedUntil > nowMs, failures };
  }

  async clearAuthFailures(clientKey: string): Promise<void> {
    await this.db.run("DELETE FROM auth_attempts WHERE client_key = ?", [clientKey]);
  }
}
