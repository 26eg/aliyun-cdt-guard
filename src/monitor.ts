import { AliyunClient, BudgetExceededError, FetchBudget, getRequestId, type DiscoveredInstance, type EcsSystemEvent } from "./aliyun.ts";
import { billingSnapshotKey, cdtStateKeys, collectAccountCdt, readAccountCdtState, type BillingSnapshot } from "./cdt.ts";
import {
  bootstrapFromEnv,
  getDailyReportHourUtc8,
  getLogRetentionDays,
  getMasterSecret,
  getPollIntervalMinutes,
  resolveAdminPath,
  type RuntimeEnv,
} from "./config.ts";
import { decryptSecret } from "./crypto.ts";
import { DbBudgetExceededError, type Db, type DbStatement } from "./db.ts";
import { sendNotification } from "./notify.ts";
import {
  billingCycle,
  GB,
  isPollDue,
  numeric,
  poolOfRegion,
  record,
  rows,
  shouldAutoResumeMonthly,
  shouldScheduledPowerAction,
  shouldSpotKeepAlive,
  shouldStop,
  utc8Calendar,
  type Pool,
  type TrafficPoolResult,
  type TrafficSample,
} from "./policy.ts";
import { listPowerStates, observePower, powerAttemptPending, reconcileKeepalive, requestKeepalive, StalePowerSampleError, startWithIntent, stopWithIntent, type PowerState } from "./power.ts";
import { getFallbackRegions, normalizeRegionCatalog, regionNameZh, type RegionInfo } from "./regions.ts";
import { buildDailyReport } from "./report.ts";
import { Store, auditStatement, eventStatements, stateStatement, type AccountRow, type InstanceRow, type PollEvent } from "./store.ts";
import { formatBillingTime } from "./time.ts";

const gb = (bytes: number) => (bytes / GB).toFixed(2) + " GB";

function isBudgetError(err: unknown): boolean {
  return err instanceof BudgetExceededError || err instanceof DbBudgetExceededError;
}

function hasBudget(store: Store, budget: FetchBudget, queries: number, requests: number): boolean {
  return (store.db.remainingQueries ?? Infinity) >= queries && (budget.remaining ?? Infinity) >= requests;
}

async function safeCollect<T>(
  store: Store,
  scope: string,
  label: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  const key = `failure:${scope}:${label}`;
  let val: T;
  try {
    val = await fn();
  } catch (err) {
    if (isBudgetError(err)) throw err;
    const prev = await store.getState<{ count: number; started: number }>(key);
    const episode = { count: (prev?.count ?? 0) + 1, started: prev?.started ?? Date.now() };
    const reason = err instanceof Error ? err.message : "unknown";
    console.warn("collection_failed", scope, label, reason);
    const statements = [stateStatement(key, episode)];
    if (episode.count === 3) statements.push(...eventStatements({
      key: `failure:${scope}:${label}:${episode.started}`,
      title: "【阿里云 CDT】连续采集失败",
      message: `${scope} · ${label} 已连续 ${episode.count} 次采集失败（${reason}）。`,
      level: "warn",
    }, Date.now()));
    await store.db.batch(statements);
    return null;
  }
  const prev = await store.getState<{ count: number; started: number }>(key);
  if (prev) {
    const statements = [stateStatement(key, null)];
    if (prev.count >= 3) statements.push(...eventStatements({
      key: `recovered:${scope}:${label}:${prev.started}`,
      title: "【阿里云 CDT】采集已恢复",
      message: `${scope} · ${label} 采集已恢复正常。`,
    }, Date.now()));
    await store.db.batch(statements);
  }
  return val;
}

async function reconcileStopAction(store: Store, inst: InstanceRow, cycle: string, status: string | null, now: number) {
  const actionKey = `stop:${inst.id}:${cycle}`;
  const action = await store.getAction(actionKey);
  if (!action || !["requesting", "submitted", "uncertain"].includes(action.status)) return;
  if (status === "Stopped") {
    await recordAction(store, actionKey, "confirmed", now, [
      auditStatement("cron", "stop_confirmed", inst.instance_id, `cycle=${cycle}`, now),
      ...eventStatements({
        key: `stop-confirmed:${inst.id}:${cycle}`,
        title: "【阿里云 CDT】实例已确认停机",
        message: `${inst.name}（${regionNameZh(inst.region)}）止损请求后已确认进入 Stopped 状态。`,
        level: "critical",
      }, now),
    ]);
  } else if (now - action.updated >= 300_000) {
    await recordAction(store, actionKey, "unconfirmed", now, eventStatements({
      key: `stop-timeout:${inst.id}:${cycle}`,
      title: "【阿里云 CDT】停机状态未确认",
      message: `${inst.name}（${regionNameZh(inst.region)}）停机请求超过 5 分钟未观测到 Stopped，请登录控制台核对。`,
      level: "critical",
    }, now));
  }
}

async function refreshAccountBillingSnapshot(
  account: AccountRow,
  client: AliyunClient,
  store: Store,
  now: number,
  lastSync: BillingSnapshot | null,
): Promise<void> {
  if (account.enable_billing !== 1) return;
  const cycle = billingCycle(now);
  if (lastSync?.cycle === cycle && now - lastSync.checkedAt < 3600_000) return;
  let balanceText: string | null = null;
  let billText: string | null = null;
  try {
    const balRes = await client.billing("QueryAccountBalance", {});
    const data = record(balRes.Data);
    if (typeof data.Currency === "string") {
      balanceText = `${data.Currency} ${numeric(data.AvailableAmount).toFixed(2)}`;
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
  }
  try {
    const ovRes = await client.billing("QueryBillOverview", { BillingCycle: cycle });
    const items = rows(record(record(ovRes.Data).Items).Item);
    if (items.length > 0) {
      const byCur = new Map<string, number>();
      for (const item of items) {
        if (typeof item.Currency === "string") {
          byCur.set(item.Currency, (byCur.get(item.Currency) ?? 0) + numeric(item.PretaxAmount));
        }
      }
      if (byCur.size > 0) billText = [...byCur].map(([c, v]) => `${c} ${v.toFixed(2)}`).join(" / ");
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
  }

  const snapshot: BillingSnapshot = { cycle, checkedAt: now, billCycle: billText !== null ? cycle : lastSync?.billCycle ?? null };
  await store.updateAccountFinance(account.id, balanceText, billText, stateStatement(billingSnapshotKey(account.id), snapshot));
}

export async function getRegionCatalogForAccount(
  account: AccountRow,
  client: AliyunClient,
  store: Store,
): Promise<RegionInfo[]> {
  const cacheKey = `regions-cache:${account.site}`;
  const cached = await store.getState<{ time: number; regions: RegionInfo[] }>(cacheKey);
  if (cached && Date.now() - cached.time < 86400_000 && cached.regions.length > 0) {
    return cached.regions;
  }
  try {
    const apiRegions = await client.describeRegions();
    const normalized = normalizeRegionCatalog(apiRegions);
    await store.putState(cacheKey, { time: Date.now(), regions: normalized });
    return normalized;
  } catch (err) {
    if (isBudgetError(err)) throw err;
    return getFallbackRegions();
  }
}

type Samples = Record<Pool, TrafficSample | null>;

interface InstanceCheck {
  instance: InstanceRow;
  details: DiscoveredInstance | null;
  observedAt: number;
  checkedInterruption: boolean;
}

interface InspectionContext {
  store: Store;
  budget: FetchBudget;
  clock: () => number;
  intervalMinutes: number;
}

function requestIdText(response: Record<string, unknown>): string {
  const id = getRequestId(response);
  return id ? ` · RequestId ${id}` : "";
}

async function recordAction(
  store: Store,
  key: string,
  status: string,
  now: number,
  statements: DbStatement[],
): Promise<void> {
  await store.db.batch([
    { sql: "UPDATE actions SET status = ?, updated = ? WHERE key = ?", params: [status, now, key] },
    ...statements,
  ]);
}

async function checkInterruption(
  store: Store,
  client: AliyunClient,
  inst: InstanceRow,
  now: number,
): Promise<EcsSystemEvent[]> {
  const events = await safeCollect(store, inst.instance_id, "抢占回收事件", () =>
    client.interruptions(inst.region, inst.instance_id, now),
  ) ?? [];
  if (events.length > 0) {
    await store.db.batch(events.flatMap((event) => eventStatements({
      key: `spot:${inst.id}:${event.id}`,
      title: "【阿里云 CDT】抢占式实例回收预警",
      message: `${inst.name}（${regionNameZh(inst.region)}）收到阿里云抢占回收通知，Event ${event.id}` +
        (event.time === null ? "。" : `，事件时间 ${formatBillingTime(event.time)}。`),
      level: "critical",
    }, now)));
  }
  return events;
}

function requirePowerBudget(context: InspectionContext): void {
  if (!hasBudget(context.store, context.budget, 5, 1)) {
    if (context.budget.remaining === 0) throw new BudgetExceededError();
    throw new DbBudgetExceededError();
  }
}

async function runStopPolicy(
  context: InspectionContext,
  account: AccountRow,
  inst: InstanceRow,
  client: AliyunClient,
  sample: TrafficSample,
  now: number,
  stopGb: number,
): Promise<boolean> {
  const { store } = context;
  const cycle = sample.cycle;
  if (inst.stop_policy === "alert_only") {
    await store.enqueueEvent(
      `alert-only:${inst.id}:${cycle}`,
      "【阿里云 CDT】流量超阈值告警 (仅提醒不关机)",
      `${account.name} · ${inst.name} 用量达到 ${gb(sample.bytes)}（阈值 ${stopGb} GB），策略为仅提醒。`,
      "critical",
    );
    return false;
  }
  if (account.mode === "simulate") {
    await store.enqueueEvent(
      `simulate:${inst.id}:${cycle}`,
      "【阿里云 CDT】模拟止损触发",
      `${account.name} · ${inst.name} 已满足停机条件（${gb(sample.bytes)} ≥ ${stopGb} GB），巡检处于模拟模式。`,
      "warn",
    );
    return false;
  }

  const key = `stop:${inst.id}:${cycle}`;
  requirePowerBudget(context);
  if (!(await store.reserveAction(key))) return true;
  const mode = inst.stop_policy === "stop_charging" ? "StopCharging" : "KeepCharging";
  let idText: string;
  try {
    idText = requestIdText(await stopWithIntent(store, client, inst, mode, "circuit_breaker", now, () => billingCycle(context.clock()) === cycle));
  } catch (err) {
    if (isBudgetError(err)) throw err;
    if (err instanceof StalePowerSampleError) {
      await store.updateAction(key, "cycle_changed");
      return true;
    }
    const reason = err instanceof Error ? err.message : "unknown";
    await recordAction(store, key, "uncertain", context.clock(), [
      auditStatement("cron", "auto_stop_uncertain", inst.instance_id, reason, now),
      ...eventStatements({
        key: `stop-uncertain:${inst.id}:${cycle}`,
        title: "【阿里云 CDT】自动停机请求结果不确定",
        message: `${inst.name} 停机请求返回 ${reason}，等待后续状态核对。`,
        level: "critical",
      }, now),
    ]);
    return true;
  }
  await recordAction(store, key, "submitted", context.clock(), [
    stateStatement(`last-cb-cycle:${inst.id}`, cycle),
    auditStatement("cron", "auto_stop", inst.instance_id, `mode=${mode} bytes=${sample.bytes}${idText}`, now),
    ...eventStatements({
      key: `stop-submitted:${inst.id}:${cycle}`,
      title: "【阿里云 CDT】已触发自动止损停机",
      message: `${account.name} · ${inst.name}（${regionNameZh(inst.region)}）流量达到 ${gb(sample.bytes)}（≥ ${stopGb} GB），已提交 ${mode} 停机请求${idText}。`,
      level: "critical",
    }, now),
  ]);
  return true;
}

async function runConfiguredPower(
  context: InspectionContext,
  account: AccountRow,
  inst: InstanceRow,
  client: AliyunClient,
  status: string,
  sample: TrafficSample | null,
  lastCbCycle: string | null,
  power: PowerState | null,
  now: number,
): Promise<boolean> {
  const { store } = context;
  const resume = sample && (!power?.stop_source || power.stop_source === "circuit_breaker") && shouldAutoResumeMonthly({
    now, status, mode: account.mode, autoResumeMonthly: inst.auto_resume_monthly === 1,
    currentPoolBytes: sample.bytes, lastCircuitBreakerCycle: lastCbCycle,
  });
  const scheduled = shouldScheduledPowerAction({
    now, status, mode: account.mode, scheduleStopHour: inst.schedule_stop_hour, scheduleStartHour: inst.schedule_start_hour,
  });
  if (!resume && !scheduled) return false;
  if ((resume || scheduled === "start") && powerAttemptPending(power)) return true;

  const cal = utc8Calendar(now);
  const cycle = billingCycle(now);
  const key = resume ? `resume:${inst.id}:${cycle}` : `sched:${scheduled}:${inst.id}:${cal.dateKey}:${cal.hour}`;
  const action = resume ? "auto_resume_monthly" : `scheduled_${scheduled}`;
  requirePowerBudget(context);
  if (!(await store.reserveAction(key))) return true;

  let idText: string;
  try {
    const result = !resume && scheduled === "stop"
      ? await stopWithIntent(store, client, inst, inst.stop_policy === "stop_charging" ? "StopCharging" : "KeepCharging", "scheduled", now)
      : await startWithIntent(store, client, inst, resume ? () => billingCycle(context.clock()) === cycle : undefined);
    idText = requestIdText(result);
  } catch (err) {
    if (isBudgetError(err)) throw err;
    if (err instanceof StalePowerSampleError) {
      await store.updateAction(key, "cycle_changed");
      return true;
    }
    const reason = err instanceof Error ? err.message : "unknown";
    const statements = [auditStatement("cron", `${action}_failed`, inst.instance_id, reason, now)];
    if (resume) statements.push(...eventStatements({
      key: `${key}:failed`,
      title: "【阿里云 CDT】跨月自动开机请求失败",
      message: `${inst.name}（${regionNameZh(inst.region)}）跨月开机请求返回 ${reason}。`,
      level: "warn",
    }, now));
    await recordAction(store, key, "failed", context.clock(), statements);
    return true;
  }
  const operation = scheduled === "stop" ? "关机" : "开机";
  await recordAction(store, key, "submitted", context.clock(), [
    auditStatement("cron", action, inst.instance_id, `cycle=${cycle} hour_utc8=${cal.hour}${idText}`, now),
    ...eventStatements({
      key,
      title: resume ? "【阿里云 CDT】跨月自动恢复开机" : `【阿里云 CDT】已提交定时${operation}请求`,
      message: resume && sample
        ? `${inst.name}（${regionNameZh(inst.region)}）新账期 ${cycle} 用量 ${gb(sample.bytes)}，已提交开机请求${idText}。`
        : `${inst.name}（${regionNameZh(inst.region)}）已按 UTC+8 ${cal.hour}:00 的计划提交${operation}请求${idText}。`,
    }, now),
  ]);
  return true;
}

async function checkInstance(
  context: InspectionContext,
  account: AccountRow,
  inst: InstanceRow,
  client: AliyunClient,
  current: Samples,
  prior: Samples,
  powerBefore: PowerState | undefined,
  lastCbCycle: string | null,
): Promise<InstanceCheck> {
  const { store, budget, clock, intervalMinutes } = context;
  const details = await safeCollect(store, inst.instance_id, "ECS 状态", async () => {
    const list = await client.describeInstances(inst.region, [inst.instance_id]);
    return list.find((item) => item.instanceId === inst.instance_id) ?? {
      region: inst.region,
      instanceId: inst.instance_id,
      status: "Missing",
      publicIp: null,
      publicIpv6: null,
      eipAllocationId: null,
      name: inst.raw_name ?? inst.name,
      spotStrategy: null,
      chargeType: null,
    };
  });
  const observedAt = clock();
  const result: InstanceCheck = { instance: inst, details, observedAt, checkedInterruption: false };
  const status = details?.status ?? null;
  const cycle = billingCycle(observedAt);
  const isSpot = details?.spotStrategy === "SpotAsPriceGo" || details?.spotStrategy === "SpotWithPriceLimit";
  const watchPower = Boolean(powerBefore) || (inst.spot_keepalive === 1 && isSpot);
  let power = powerBefore ?? null;
  if (details) {
    if (watchPower) power = await observePower(store, inst, details.status, observedAt) ?? power;
    await store.updateInstanceRuntime(inst.id, details.status, details.publicIp, details.publicIpv6, null, observedAt, details.name);
  }

  const resolvedAttempt = power && await reconcileKeepalive(
    store, client, inst, power, status, observedAt,
    account.enable_cloudmonitor === 1 && hasBudget(store, budget, 3, 3),
  );
  if (status === "Missing" && !resolvedAttempt) {
    await store.enqueueEvent(
      `missing:${inst.id}:${cycle}`,
      "【阿里云 CDT】实例未找到",
      `账号 ${account.name} 下实例 ${inst.name}（${inst.instance_id} · ${regionNameZh(inst.region)}）返回 Missing，请核对是否已被抢占释放。`,
      "warn",
    );
  }

  await reconcileStopAction(store, inst, cycle, status, observedAt);
  const oldCycle = lastCbCycle ?? billingCycle(observedAt - 2 * 3600_000);
  if (oldCycle !== cycle) await reconcileStopAction(store, inst, oldCycle, status, observedAt);
  if (!status) return result;

  const now = clock();
  const candidate = current[inst.pool];
  const fresh = candidate?.cycle === billingCycle(now) && now - candidate.time <= Math.max(2, intervalMinutes) * 120_000
    ? candidate : null;
  const stopGb = inst.pool === "overseas" ? account.overseas_stop_gb : account.mainland_stop_gb;
  if (fresh && shouldStop({
    current: fresh, previous: prior[inst.pool], now, intervalMinutes, thresholdBytes: stopGb * GB, status, mode: account.mode,
  }) && await runStopPolicy(context, account, inst, client, fresh, now, stopGb)) return result;

  if (await runConfiguredPower(context, account, inst, client, status, fresh, lastCbCycle, power, now)) return result;
  if (isSpot && power?.first_stopped_at === observedAt && power.last_running_at === null && !power.stop_source) {
    await store.addAuditLog("cron", "spot_keepalive_unknown_stop", inst.instance_id, `首次观测 Stopped ${formatBillingTime(observedAt)}，停机来源待核对。`);
  }
  if (!isSpot || !power || power.stop_source || resolvedAttempt || powerAttemptPending(power) || !fresh || !shouldSpotKeepAlive({
    now, status, mode: account.mode, spotKeepAlive: inst.spot_keepalive === 1,
    currentPoolBytes: fresh.bytes, stopThresholdBytes: stopGb * GB, lastCircuitBreakerCycle: lastCbCycle, scheduleStopHour: inst.schedule_stop_hour,
  })) return result;

  const firstStopped = power.first_stopped_at;
  const observedTransition = firstStopped !== null && power.last_running_at !== null && power.last_running_at < firstStopped;
  let recentlyInterrupted = false;
  if (!observedTransition && account.enable_cloudmonitor === 1 && hasBudget(store, budget, 6, 4)) {
    const events = await checkInterruption(store, client, inst, now);
    result.checkedInterruption = true;
    recentlyInterrupted = firstStopped !== null && events.some((event) =>
      event.time !== null && event.time >= firstStopped - 15 * 60_000 && event.time <= observedAt,
    );
  }
  if (observedTransition || recentlyInterrupted) {
    await requestKeepalive(store, client, inst, observedAt, clock, intervalMinutes, fresh.cycle);
  }
  return result;
}

async function refreshInstanceMetrics(
  context: InspectionContext,
  client: AliyunClient,
  check: InstanceCheck,
): Promise<void> {
  const { store, clock } = context;
  const { instance: inst, details, observedAt, checkedInterruption } = check;
  const now = clock();
  if (!checkedInterruption) await checkInterruption(store, client, inst, now);
  if (details?.status !== "Running") return;
  const point = await safeCollect(store, inst.instance_id, "公网出向速率", () =>
    client.outboundRate(inst.region, inst.instance_id, details.publicIp, now, details.eipAllocationId),
  );
  if (!point) return;
  const rate = point.rateBps / 1_000_000;
  const statements: DbStatement[] = [{
    sql: "UPDATE instances SET last_rate_mbps = ? WHERE id = ? AND last_checked_at = ?",
    params: [rate, inst.id, observedAt],
  }];
  if (rate >= inst.rate_warn_mbps) statements.push(...eventStatements({
    key: `rate:${inst.id}:${Math.floor(point.time / 1800_000)}`,
    title: "【阿里云 CDT】公网出向速率突增告警",
    message: `${inst.name}（${regionNameZh(inst.region)}）当前出向速率 ${rate.toFixed(2)} Mbps，超过阈值 ${inst.rate_warn_mbps} Mbps。`,
    level: "warn",
  }, now));
  await store.db.batch(statements);
}

export async function deliverPendingNotifications(
  store: Store,
  masterSecret: string,
  now: number,
  budget?: FetchBudget,
): Promise<{ sent: number; deferred: boolean }> {
  if ((store.db.remainingQueries ?? Infinity) < 1) return { sent: 0, deferred: true };
  const pending = await store.pendingDeliveries(now, 8);
  let sentCount = 0;
  for (const item of pending) {
    if ((store.db.remainingQueries ?? Infinity) < 2 || (budget?.remaining ?? Infinity) <= 1) {
      return { sent: sentCount, deferred: true };
    }
    if (!(await store.claimDelivery(item.event_id, item.channel_id, now))) continue;
    try {
      const configJson = await decryptSecret(item.config_enc, masterSecret);
      const config = JSON.parse(configJson) as Record<string, unknown>;
      await sendNotification(
        item.channel_type,
        config,
        {
          title: item.title,
          message: item.message,
          level: (["info", "warn", "critical"].includes(item.level) ? item.level : "info") as "info" | "warn" | "critical",
          timestamp: item.created_at,
        },
        budget,
      );
      await store.markDelivered(item.event_id, item.channel_id);
      sentCount++;
    } catch (err) {
      if (isBudgetError(err)) return { sent: sentCount, deferred: true };
      await store.markDeliveryFailed(
        item.event_id,
        item.channel_id,
        item.attempts + 1,
        err instanceof Error ? err.message : "delivery_failed",
        now,
      );
    }
  }
  return { sent: sentCount, deferred: false };
}

export interface CronRunResult {
  skipped: boolean;
  reason?: string;
  accountsChecked: number;
  instancesChecked: number;
  notificationsSent: number;
  budgetExhausted: boolean;
}

interface CheckedAccount {
  account: AccountRow;
  client: AliyunClient;
  instances: InstanceRow[];
  observations: InstanceCheck[];
  regions: TrafficPoolResult["regions"];
  bills: BillingSnapshot | null;
}

async function discoverInstances(context: InspectionContext, item: CheckedAccount): Promise<boolean> {
  const { store, budget, clock } = context;
  const { account, client, instances } = item;
  if (!hasBudget(store, budget, 4, 3)) return false;
  const catalog = await getRegionCatalogForAccount(account, client, store);
  const priority = new Set([...item.regions.map((region) => region.region), ...instances.map((inst) => inst.region)]);
  const other = catalog.map((region) => region.id).filter((id) => !priority.has(id));
  const cursorKey = `region-cursor:${account.id}`;
  const cursor = (await store.getState<number>(cursorKey)) ?? 0;
  const rolling = other.slice(0, 4).map((_, offset) => other[(cursor + offset) % other.length]);
  const known = new Set(instances.map((inst) => `${inst.region}:${inst.instance_id}`));
  let scanned = 0;
  let complete = true;
  for (const region of [...priority, ...rolling]) {
    if (!hasBudget(store, budget, 4, 3)) {
      complete = false;
      break;
    }
    try {
      const found = await client.describeInstances(region);
      for (const inst of found) {
        const key = `${inst.region}:${inst.instanceId}`;
        if (known.has(key)) continue;
        if (!hasBudget(store, budget, 4, 0)) {
          complete = false;
          break;
        }
        known.add(key);
        const name = await store.nextInstanceName(account.id, account.name);
        if (await store.insertInstanceIfMissing({
          id: `${account.id}:${key}`,
          account_id: account.id,
          region: inst.region,
          instance_id: inst.instanceId,
          name,
          raw_name: inst.name,
          pool: poolOfRegion(inst.region),
          stop_policy: "stop_keep_charging",
          auto_resume_monthly: 0,
          spot_keepalive: 0,
          schedule_stop_hour: null,
          schedule_start_hour: null,
          rate_warn_mbps: 18,
          last_status: inst.status,
          last_public_ip: inst.publicIp,
          last_public_ipv6: inst.publicIpv6,
          last_rate_mbps: null,
          last_checked_at: clock(),
          enabled: 1,
          source: "auto-discover",
        })) {
          const now = clock();
          await store.db.batch([
            auditStatement("cron", "auto_discover_instance", inst.instanceId, `${inst.region} (${name})`, now),
            ...eventStatements({
              key: `auto-discover:${account.id}:${key}`,
              title: "【阿里云 CDT】自动发现并纳管新实例",
              message: `账号 ${account.name} 在 ${regionNameZh(inst.region)} 发现 ${name}（${inst.instanceId}），已纳入监控。`,
            }, now),
          ]);
        }
      }
      if (!complete) break;
    } catch (err) {
      if (isBudgetError(err)) throw err;
      console.warn("auto_discover_region_failed", account.id, region, err instanceof Error ? err.message : "unknown");
    }
    if (!priority.has(region)) scanned++;
  }
  if (scanned > 0) await store.putState(cursorKey, (cursor + scanned) % other.length);
  return complete;
}

export async function runCronTick(
  env: RuntimeEnv,
  db: Db,
  now: number,
  scheduledTime: number,
  options: { force?: boolean; subrequestLimit?: number | null; clock?: () => number } = {},
): Promise<CronRunResult> {
  const store = new Store(db);
  const master = getMasterSecret(env);
  const budget = new FetchBudget(options.subrequestLimit === undefined ? 40 : options.subrequestLimit);
  const clock = options.clock ?? Date.now;
  const noChecks = { skipped: true, accountsChecked: 0, instancesChecked: 0, notificationsSent: 0, budgetExhausted: false };

  await bootstrapFromEnv(env, store);
  if (env.ADMIN_PASSWORD?.trim()) {
    const adminPath = await resolveAdminPath(env, store);
    if (adminPath.newlyGenerated) {
      console.log("[aliyun-cdt-guard] Generated secret Web admin path:", adminPath.path);
      await store.enqueueEvent(
        `admin-path-generated:${adminPath.path}`,
        "【阿里云 CDT】已自动生成 Web 控制台安全入口",
        `已自动生成随机安全入口路径：${adminPath.path}\n请使用部署域名拼接该路径访问控制台，切勿泄露给他人。`,
      );
    }
  }

  const intervalMinutes = await getPollIntervalMinutes(env, store);
  const lastPollMs = await store.getState<number>("last_poll_ms");
  if (!options.force && !isPollDue(scheduledTime, intervalMinutes, lastPollMs)) {
    const delivery = await deliverPendingNotifications(store, master, clock(), budget);
    return { ...noChecks, reason: "interval_not_due", notificationsSent: delivery.sent, budgetExhausted: delivery.deferred };
  }

  const context: InspectionContext = { store, budget, clock, intervalMinutes };
  const slot = options.force ? `manual:${now}:${crypto.randomUUID()}` : `cron:${Math.floor(scheduledTime / 60_000)}`;
  const startedAt = clock();
  // Keep room for the log row and, for a manual run, its caller's audit row.
  const release = db.reserveQueries?.(options.force ? 2 : 1);
  let claimed = false;
  let outcome = "failed";
  const summary: string[] = [];
  const checked: CheckedAccount[] = [];
  let instancesChecked = 0;
  let notificationsSent = 0;
  let budgetExhausted = false;
  let accountFailed = false;

  try {
    if (!(await store.claimRun(slot, startedAt, options.force ? "manual" : "cron"))) {
      return { ...noChecks, reason: "lock_busy" };
    }
    claimed = true;

    let accounts: AccountRow[] = [];
    try {
      await store.putState("last_poll_ms", scheduledTime);
      accounts = await store.listAccounts(true);
      const eligible = accounts.filter((account) => account.mode !== "paused" && (account.enable_overseas || account.enable_mainland));
      const cursor = ((await store.getState<number>("account_cursor")) ?? 0) % Math.max(1, eligible.length);
      const ordered = [...eligible.slice(cursor), ...eligible.slice(0, cursor)];
      let nextCursor = cursor;

      for (const account of ordered) {
        if (!hasBudget(store, budget, 8, 2)) {
          budgetExhausted = true;
          break;
        }
        try {
          const instances = await store.listInstances(account.id);
          const managed = instances.filter((inst) => inst.enabled === 1);
          const states = await store.getStates([
            ...cdtStateKeys(account.id),
            ...managed.map((inst) => `last-cb-cycle:${inst.id}`),
          ]);
          const previous = readAccountCdtState(states, account.id);
          const secret = await decryptSecret(account.key_secret_enc, master);
          const client = new AliyunClient(account.key_id, secret, account.site, budget);
          const cdt = await collectAccountCdt(
            store, client, account, previous, budget, clock, scheduledTime, lastPollMs, managed.length + 1,
          );
          const item: CheckedAccount = { account, client, instances, observations: [], regions: cdt.regions, bills: previous.bills };
          checked.push(item);
          summary.push(`${account.name}(${cdt.summary}, ${managed.length} 台)`);
          const power = managed.length > 0 ? await listPowerStates(store, account.id) : new Map<string, PowerState>();
          for (const inst of managed) {
            if (!hasBudget(store, budget, 4, 1)) {
              if (budget.remaining === 0) throw new BudgetExceededError();
              throw new DbBudgetExceededError();
            }
            item.observations.push(await checkInstance(
              context, account, inst, client, cdt.current, cdt.prior, power.get(inst.id),
              (states.get(`last-cb-cycle:${inst.id}`) as string | undefined) ?? null,
            ));
            instancesChecked++;
          }
          nextCursor = (nextCursor + 1) % ordered.length;
        } catch (err) {
          if (isBudgetError(err)) {
            budgetExhausted = true;
            nextCursor = (nextCursor + 1) % ordered.length;
            break;
          }
          accountFailed = true;
          const reason = err instanceof Error ? err.message : "unknown";
          summary.push(`${account.name}(巡检异常 ${reason})`);
          console.error("account_poll_error", account.id, reason);
          nextCursor = (nextCursor + 1) % ordered.length;
        }
      }
      if (ordered.length > 1 && (db.remainingQueries ?? Infinity) > 1) {
        if (nextCursor === cursor) nextCursor = (cursor + 1) % ordered.length;
        await store.putState("account_cursor", nextCursor);
      }

      // ECS status and traffic take precedence over optional metrics and housekeeping.
      if (!budgetExhausted) {
        for (const item of checked) {
          if (item.account.enable_cloudmonitor !== 1) continue;
          for (const check of item.observations) {
            if (!hasBudget(store, budget, 9, 5)) {
              budgetExhausted = true;
              break;
            }
            await refreshInstanceMetrics(context, item.client, check);
          }
          if (budgetExhausted) break;
        }
      }

      const reportNow = clock();
      const cal = utc8Calendar(reportNow);
      if (!budgetExhausted && accounts.length > 0 && hasBudget(store, budget, 6, 2) &&
          cal.hour === await getDailyReportHourUtc8(env, store) &&
          (await store.getState<string>("last_daily_report_date")) !== cal.dateKey) {
        try {
          const report = await buildDailyReport(accounts, store, master, reportNow, budget);
          const retentionDays = await getLogRetentionDays(store);
          await store.db.batch([
            ...eventStatements({ key: `daily-report:${cal.dateKey}`, title: report.title, message: report.body }, reportNow),
            stateStatement("last_daily_report_date", cal.dateKey),
          ]);
          await store.pruneOldData(reportNow, retentionDays);
        } catch (err) {
          if (isBudgetError(err)) budgetExhausted = true;
          else console.error("daily_report_failed", err instanceof Error ? err.message : "unknown");
        }
      }
    } catch (err) {
      if (!isBudgetError(err)) throw err;
      budgetExhausted = true;
    }

    const delivery = await deliverPendingNotifications(store, master, clock(), budget);
    notificationsSent = delivery.sent;
    budgetExhausted ||= delivery.deferred;

    if (!budgetExhausted) {
      for (const item of checked) {
        if (!hasBudget(store, budget, 5, 5)) {
          budgetExhausted = true;
          break;
        }
        try {
          await refreshAccountBillingSnapshot(item.account, item.client, store, clock(), item.bills);
          if (!(await discoverInstances(context, item))) {
            budgetExhausted = true;
            break;
          }
        } catch (err) {
          if (!isBudgetError(err)) throw err;
          budgetExhausted = true;
          break;
        }
      }
    }

    outcome = budgetExhausted ? "partial_budget" : accountFailed ? "partial_error" : "complete";
    return { skipped: false, accountsChecked: checked.length, instancesChecked, notificationsSent, budgetExhausted };
  } finally {
    release?.();
    if (claimed) {
      const message = `检查 ${checked.length} 账号 / ${instancesChecked} 实例，推送 ${notificationsSent} 条`;
      const details = [...summary, ...(budgetExhausted ? ["剩余工作已延后"] : [])].join("；");
      await store.finishRun(slot, outcome, details ? `${message}：${details}` : message, startedAt, clock());
    }
  }
}
