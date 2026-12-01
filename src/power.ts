import { AliyunClient, ApiError, BudgetExceededError, getRequestId } from "./aliyun.ts";
import { DbBudgetExceededError } from "./db.ts";
import { billingCycle } from "./policy.ts";
import { regionNameZh } from "./regions.ts";
import { auditStatement, eventStatements, type InstanceRow, type Store } from "./store.ts";
import { formatBillingTime } from "./time.ts";

type StopSource = "manual" | "scheduled" | "circuit_breaker";
type AttemptStatus = "requesting" | "submitted" | "uncertain" | "confirmed" | "failed" | "unconfirmed";

export interface PowerState {
  instance_id: string;
  stop_source: StopSource | null;
  stop_token: string | null;
  stop_requested_at: number | null;
  observed_at: number | null;
  last_running_at: number | null;
  first_stopped_at: number | null;
  attempt_id: string | null;
  attempt_status: AttemptStatus | null;
  requested_at: number | null;
  request_id: string | null;
  deadline: number | null;
  attempt_stopped_at: number | null;
  attempt_last_running_at: number | null;
  confirmed_running_at: number | null;
}

const PENDING = "('requesting', 'submitted', 'uncertain')";
const RETRY_INTERVAL = 30 * 60_000;

export class StalePowerSampleError extends Error {
  constructor() {
    super("billing_cycle_changed");
  }
}

export async function listPowerStates(store: Store, accountId: string): Promise<Map<string, PowerState>> {
  const rows = await store.db.all<PowerState>(
    "SELECT p.* FROM instances i JOIN instance_power p ON p.instance_id = i.id WHERE i.account_id = ? AND i.enabled = 1",
    [accountId],
  );
  return new Map(rows.map((row) => [row.instance_id, row]));
}

export function powerAttemptPending(state: PowerState | null | undefined): boolean {
  return state?.attempt_status === "requesting" || state?.attempt_status === "submitted" || state?.attempt_status === "uncertain";
}

function requireDatabase(store: Store, count: number): void {
  if ((store.db.remainingQueries ?? Infinity) < count) throw new DbBudgetExceededError();
}

function errorDescription(err: unknown): string {
  if (!(err instanceof ApiError)) return "请求结果不明";
  return `${err.code}${err.requestId ? ` · RequestId ${err.requestId}` : ""}`;
}

function explicitlyRejected(err: unknown): boolean {
  return err instanceof ApiError && !err.outcomeUncertain;
}

export async function stopWithIntent(
  store: Store,
  client: AliyunClient,
  instance: InstanceRow,
  mode: "KeepCharging" | "StopCharging",
  source: StopSource,
  now: number,
  sampleIsCurrent?: () => boolean,
): Promise<Record<string, unknown>> {
  requireDatabase(store, 3);
  const previous = await store.db.first<PowerState>("SELECT * FROM instance_power WHERE instance_id = ?", [instance.id]);
  const token = crypto.randomUUID();
  await store.db.run(
    `INSERT INTO instance_power (instance_id, stop_source, stop_token, stop_requested_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(instance_id) DO UPDATE SET stop_source = excluded.stop_source,
       stop_token = excluded.stop_token, stop_requested_at = excluded.stop_requested_at`,
    [instance.id, source, token, now],
  );
  try {
    if (sampleIsCurrent && !sampleIsCurrent()) throw new StalePowerSampleError();
    return await client.stopInstance(instance.region, instance.instance_id, mode);
  } catch (err) {
    if (explicitlyRejected(err) || err instanceof BudgetExceededError || err instanceof StalePowerSampleError) {
      await store.db.run(
        "UPDATE instance_power SET stop_source = ?, stop_token = ?, stop_requested_at = ? WHERE instance_id = ? AND stop_token = ?",
        [previous?.stop_source ?? null, previous?.stop_token ?? null, previous?.stop_requested_at ?? null, instance.id, token],
      );
    }
    throw err;
  }
}

export async function startWithIntent(
  store: Store,
  client: AliyunClient,
  instance: InstanceRow,
  sampleIsCurrent?: () => boolean,
): Promise<Record<string, unknown>> {
  requireDatabase(store, 2);
  const previous = await store.db.first<{ stop_token: string | null }>("SELECT stop_token FROM instance_power WHERE instance_id = ?", [instance.id]);
  if (sampleIsCurrent && !sampleIsCurrent()) throw new StalePowerSampleError();
  const result = await client.startInstance(instance.region, instance.instance_id);
  if (previous?.stop_token) {
    await store.db.run(
      "UPDATE instance_power SET stop_source = NULL, stop_token = NULL, stop_requested_at = NULL WHERE instance_id = ? AND stop_token = ?",
      [instance.id, previous.stop_token],
    );
  }
  return result;
}

export async function observePower(
  store: Store,
  inst: InstanceRow,
  status: string,
  now: number,
): Promise<PowerState | null> {
  const cachedRunning = inst.last_status === "Running" ? inst.last_checked_at : null;
  const runningAt = status === "Running" ? now : cachedRunning;
  const stoppedAt = status === "Stopped" ? now : null;
  // A running sample only clears a deliberate stop after a stopped sample, or an explicit start.
  const clearHold = "excluded.last_running_at = excluded.observed_at AND instance_power.first_stopped_at >= instance_power.stop_requested_at";
  return store.db.first<PowerState>(
    `INSERT INTO instance_power (instance_id, observed_at, last_running_at, first_stopped_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(instance_id) DO UPDATE SET
       observed_at = excluded.observed_at,
       last_running_at = COALESCE(excluded.last_running_at, instance_power.last_running_at),
       first_stopped_at = CASE WHEN ? IN ('Running', 'Missing') THEN NULL
         ELSE COALESCE(instance_power.first_stopped_at, excluded.first_stopped_at) END,
       stop_source = CASE WHEN ${clearHold} THEN NULL ELSE instance_power.stop_source END,
       stop_token = CASE WHEN ${clearHold} THEN NULL ELSE instance_power.stop_token END,
       stop_requested_at = CASE WHEN ${clearHold} THEN NULL ELSE instance_power.stop_requested_at END
     WHERE instance_power.observed_at IS NULL OR instance_power.observed_at < excluded.observed_at
     RETURNING *`,
    [inst.id, now, runningAt, stoppedAt, status],
  );
}

function attemptDescription(inst: InstanceRow, state: PowerState): string[] {
  return [
    `${inst.name}（${regionNameZh(inst.region)} · ${inst.instance_id}）`,
    ...(state.attempt_stopped_at === null ? [] : [`首次观测 Stopped ${formatBillingTime(state.attempt_stopped_at)}`]),
    ...(state.attempt_last_running_at === null ? [] : [`上次观测 Running ${formatBillingTime(state.attempt_last_running_at)}`]),
    ...(state.requested_at === null ? [] : [`发起 StartInstance ${formatBillingTime(state.requested_at)}`]),
    ...(state.request_id ? [`RequestId ${state.request_id}`] : []),
  ];
}

async function finishAttempt(
  store: Store,
  inst: InstanceRow,
  state: PowerState,
  status: "confirmed" | "failed" | "unconfirmed",
  now: number,
  extra: string[],
): Promise<void> {
  const title = { confirmed: "抢占保活拉起成功", failed: "抢占保活拉起失败", unconfirmed: "抢占保活结果未确认" }[status];
  const lines = [...attemptDescription(inst, state), ...extra];
  await store.db.batch([
    {
      sql: `UPDATE instance_power SET attempt_status = ?, request_id = COALESCE(?, request_id), confirmed_running_at = ?
            WHERE instance_id = ? AND attempt_id = ? AND attempt_status IN ${PENDING}`,
      params: [status, state.request_id, status === "confirmed" ? now : null, inst.id, state.attempt_id],
    },
    auditStatement("cron", `spot_keepalive_${status}`, inst.instance_id, lines.join(" · "), now, true),
    ...eventStatements({
      key: `keepalive-result:${state.attempt_id}`,
      title: `【阿里云 CDT】${title}`,
      message: lines.join("\n"),
      level: status === "confirmed" ? "info" : "warn",
    }, now, true),
  ]);
}

export async function requestKeepalive(
  store: Store,
  client: AliyunClient,
  inst: InstanceRow,
  observedAt: number,
  clock: () => number,
  intervalMinutes: number,
  cycle: string,
): Promise<void> {
  requireDatabase(store, 2);
  const now = clock();
  if (billingCycle(now) !== cycle) return;
  const attemptId = crypto.randomUUID();
  const state = await store.db.first<PowerState>(
    `UPDATE instance_power SET attempt_id = ?, attempt_status = 'requesting', requested_at = ?,
       request_id = NULL, deadline = ?, attempt_stopped_at = first_stopped_at,
       attempt_last_running_at = last_running_at, confirmed_running_at = NULL
     WHERE instance_id = ? AND observed_at = ? AND first_stopped_at IS NOT NULL AND stop_source IS NULL
       AND (attempt_status IS NULL OR attempt_status NOT IN ${PENDING})
       AND (requested_at IS NULL OR requested_at <= ?)
     RETURNING *`,
    [attemptId, now, now + Math.max(10, 2 * intervalMinutes) * 60_000, inst.id, observedAt, now - RETRY_INTERVAL],
  );
  if (!state) return;

  let status: "submitted" | "uncertain" = "submitted";
  let error: string | null = null;
  try {
    if (billingCycle(clock()) !== cycle) throw new StalePowerSampleError();
    state.request_id = getRequestId(await client.startInstance(inst.region, inst.instance_id));
  } catch (err) {
    if (err instanceof ApiError) state.request_id = err.requestId;
    if (explicitlyRejected(err)) {
      await finishAttempt(store, inst, state, "failed", clock(), [`阿里云拒绝开机请求（${errorDescription(err)}）`]);
      return;
    }
    if (err instanceof BudgetExceededError || err instanceof StalePowerSampleError) {
      await store.db.run(
        "UPDATE instance_power SET attempt_id = NULL, attempt_status = NULL, requested_at = NULL, deadline = NULL WHERE instance_id = ? AND attempt_id = ?",
        [inst.id, attemptId],
      );
      if (err instanceof BudgetExceededError) throw err;
      return;
    }
    status = "uncertain";
    error = errorDescription(err);
  }
  await store.db.batch([
    {
      sql: "UPDATE instance_power SET attempt_status = ?, request_id = ? WHERE instance_id = ? AND attempt_id = ? AND attempt_status = 'requesting'",
      params: [status, state.request_id, inst.id, attemptId],
    },
    auditStatement("cron", `spot_keepalive_${status}`, inst.instance_id, [...attemptDescription(inst, state), ...(error ? [error] : [])].join(" · "), clock(), true),
  ]);
}

export async function reconcileKeepalive(
  store: Store,
  client: AliyunClient,
  inst: InstanceRow,
  state: PowerState,
  status: string | null,
  now: number,
  readCloudEvents: boolean,
): Promise<boolean> {
  if (!powerAttemptPending(state) || state.requested_at === null || state.deadline === null || now < state.requested_at) return false;
  if (status === "Running") {
    const lines = [`确认观测到 Running ${formatBillingTime(now)}`, `开机请求到确认约 ${Math.floor((now - state.requested_at) / 1000)} 秒`];
    if (state.attempt_status !== "submitted") lines.push("开机 API 受理结果未知，已核实实例当前为 Running。");
    const firstStopped = state.attempt_stopped_at;
    if (firstStopped !== null) {
      const from = Math.max(now - 6 * 3600_000, state.attempt_last_running_at ?? firstStopped - 15 * 60_000);
      if (readCloudEvents && from < now) {
        try {
          const events = (await client.instanceStateEvents(inst.region, inst.instance_id, from, now))
            .filter((event) => event.time >= from && event.time <= now)
            .sort((a, b) => a.time - b.time);
          const stopped = events.filter((event) => event.status === "Stopped" && event.time <= firstStopped).at(-1);
          const running = stopped ? events.find((event) => event.status === "Running" && event.time > stopped.time) : undefined;
          if (stopped && running && running.time >= state.requested_at &&
              !events.some((event) => event.status === "Stopped" && event.time > stopped.time)) {
            lines.push(`云端 Stopped ${formatBillingTime(stopped.time)}`, `云端 Running ${formatBillingTime(running.time)}`);
            lines.push(`云事件记录停机 ${Math.floor((running.time - stopped.time) / 1000)} 秒`);
          }
        } catch (err) {
          console.warn("spot_state_events_unavailable", err instanceof ApiError ? err.code : "read_failed");
        }
      }
      if (!lines.some((line) => line.startsWith("云事件记录停机"))) {
        lines.push(`两次巡检观测相隔 ${Math.floor((now - firstStopped) / 1000)} 秒`);
      }
    }
    await finishAttempt(store, inst, state, "confirmed", now, lines);
    return true;
  }
  if (status === "Missing") {
    await finishAttempt(store, inst, state, "failed", now, ["ECS 返回 Missing，请核对实例是否已被释放。"]);
    return true;
  }
  if (now >= state.deadline) {
    await finishAttempt(store, inst, state, "unconfirmed", now, [`等待期内未观察到 Running，最后一次状态 ${status ?? "未采集到"}。`]);
    return true;
  }
  return false;
}
