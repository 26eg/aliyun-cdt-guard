import { AliyunClient, BudgetExceededError, FetchBudget } from "./aliyun.ts";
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
import type { Db } from "./db.ts";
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
  type TrafficSample,
} from "./policy.ts";
import { getFallbackRegions, normalizeRegionCatalog, regionNameZh, type RegionInfo } from "./regions.ts";
import { buildDailyReport } from "./report.ts";
import { Store, type AccountRow, type InstanceRow } from "./store.ts";

const gb = (bytes: number) => (bytes / GB).toFixed(2) + " GB";

async function safeCollect<T>(
  store: Store,
  scope: string,
  label: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  const key = `failure:${scope}:${label}`;
  try {
    const val = await fn();
    const prev = await store.getState<{ count: number; started: number }>(key);
    if (prev && prev.count >= 3) {
      await store.enqueueEvent(
        `recovered:${scope}:${label}:${prev.started}`,
        "【阿里云 CDT】采集已恢复",
        `${scope} · ${label} 采集已恢复正常。`,
        "info",
      );
    }
    if (prev) await store.putState(key, null);
    return val;
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    const prev = await store.getState<{ count: number; started: number }>(key);
    const episode = { count: (prev?.count ?? 0) + 1, started: prev?.started ?? Date.now() };
    const reason = err instanceof Error ? err.message : "unknown";
    console.warn("collection_failed", scope, label, reason);
    if (episode.count >= 3) {
      await store.enqueueEvent(
        `failure:${scope}:${label}:${episode.started}`,
        "【阿里云 CDT】连续采集失败",
        `${scope} · ${label} 已连续 ${episode.count} 次采集失败（原因: ${reason}），请检查 RAM 权限与日志。`,
        "warn",
      );
    }
    await store.putState(key, episode);
    return null;
  }
}

async function reconcileStopAction(store: Store, inst: InstanceRow, cycle: string, status: string | null, now: number) {
  const actionKey = `stop:${inst.id}:${cycle}`;
  const action = await store.getAction(actionKey);
  if (!action || !["requesting", "submitted", "uncertain"].includes(action.status)) return;
  if (status === "Stopped") {
    await store.updateAction(actionKey, "confirmed");
    await store.addAuditLog("cron", "stop_confirmed", inst.instance_id, `cycle=${cycle}`);
    await store.enqueueEvent(
      `stop-confirmed:${inst.id}:${cycle}`,
      "【阿里云 CDT】实例已确认停机",
      `${inst.name} (${regionNameZh(inst.region)}) 止损请求后已确认进入 Stopped 状态。`,
      "critical",
    );
  } else if (now - action.updated >= 300_000) {
    await store.updateAction(actionKey, "unconfirmed");
    await store.enqueueEvent(
      `stop-timeout:${inst.id}:${cycle}`,
      "【阿里云 CDT】停机状态未确认",
      `${inst.name} (${regionNameZh(inst.region)}) 停机请求超过 5 分钟未观测到 Stopped，请登录控制台核对，系统不会重复发停机请求。`,
      "critical",
    );
  }
}

async function refreshAccountBillingSnapshot(
  account: AccountRow,
  client: AliyunClient,
  store: Store,
  now: number,
): Promise<void> {
  if (account.enable_billing !== 1) return;
  const cacheKey = `last-bill-sync:${account.id}`;
  const lastSync = await store.getState<number>(cacheKey);
  if (lastSync && now - lastSync < 3600_000) return;

  const cycle = billingCycle(now);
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
    if (items.length === 0) {
      billText = "0.00";
    } else {
      const byCur = new Map<string, number>();
      for (const item of items) {
        if (typeof item.Currency === "string") {
          byCur.set(item.Currency, (byCur.get(item.Currency) ?? 0) + numeric(item.PretaxAmount));
        }
      }
      billText = [...byCur].map(([c, v]) => `${c} ${v.toFixed(2)}`).join(" / ");
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
  }

  if (balanceText !== null || billText !== null) {
    await store.updateAccountFinance(account.id, balanceText, billText);
    await store.putState(cacheKey, now);
  }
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
    if (err instanceof BudgetExceededError) throw err;
    return getFallbackRegions();
  }
}

async function checkInstance(
  account: AccountRow,
  inst: InstanceRow,
  client: AliyunClient,
  store: Store,
  pools: { overseas: TrafficSample | null; mainland: TrafficSample | null; overseasFailed: boolean; mainlandFailed: boolean },
  prevPools: { overseas: TrafficSample | null; mainland: TrafficSample | null },
  intervalMinutes: number,
  now: number,
): Promise<void> {
  const cycle = billingCycle(now);
  const desc = await safeCollect(store, inst.instance_id, "ECS 状态", async () => {
    const list = await client.describeInstances(inst.region, [inst.instance_id]);
    return (
      list.find((item) => item.instanceId === inst.instance_id) ?? {
        status: "Missing",
        publicIp: null,
        publicIpv6: null,
        eipAllocationId: null,
        name: inst.raw_name ?? inst.name,
      }
    );
  });

  const status = desc?.status ?? null;
  if (status === "Missing") {
    await store.enqueueEvent(
      `missing:${inst.id}:${cycle}`,
      "【阿里云 CDT】实例未找到",
      `账号 ${account.name} 下实例 ${inst.name} (${inst.instance_id} · ${regionNameZh(inst.region)}) 返回 Missing，请核对是否已被抢占释放。`,
      "warn",
    );
  }

  let latestMbps: number | null = null;
  if (account.enable_cloudmonitor === 1 && status === "Running") {
    const point = await safeCollect(store, inst.instance_id, "公网出向速率", () =>
      client.outboundRate(inst.region, inst.instance_id, desc?.publicIp ?? null, now, desc?.eipAllocationId ?? null),
    );
    if (point) {
      latestMbps = point.rateBps / 1_000_000;
      if (latestMbps >= inst.rate_warn_mbps) {
        await store.enqueueEvent(
          `rate:${inst.id}:${Math.floor(point.time / 1800_000)}`,
          "【阿里云 CDT】公网出向速率突增告警",
          `${inst.name} (${regionNameZh(inst.region)}) 当前出向速率 ${latestMbps.toFixed(2)} Mbps，超过阈值 ${inst.rate_warn_mbps} Mbps。`,
          "warn",
        );
      }
    }
  }

  if (status) {
    await store.updateInstanceRuntime(
      inst.id,
      status,
      desc?.publicIp ?? null,
      desc?.publicIpv6 ?? null,
      latestMbps,
      now,
      desc?.name ?? null,
    );
  }

  await reconcileStopAction(store, inst, cycle, status, now);
  const prevCycle = billingCycle(now - 2 * 3600_000);
  if (prevCycle !== cycle) {
    await reconcileStopAction(store, inst, prevCycle, status, now);
  }

  if (account.enable_cloudmonitor === 1) {
    const interruptions = await safeCollect(store, inst.instance_id, "抢占回收事件", () =>
      client.interruptions(inst.region, inst.instance_id, now),
    );
    for (const eventId of interruptions ?? []) {
      await store.enqueueEvent(
        `spot:${inst.id}:${eventId}`,
        "【阿里云 CDT】抢占式实例回收预警",
        `${inst.name} (${regionNameZh(inst.region)}) 收到阿里云抢占回收通知 (Event: ${eventId})，请提前做好切换准备。`,
        "critical",
      );
    }
  }

  const poolKey: Pool = inst.pool;
  const poolEnabled = poolKey === "overseas" ? account.enable_overseas === 1 : account.enable_mainland === 1;
  const currentSample = poolEnabled ? (poolKey === "overseas" ? pools.overseas : pools.mainland) : null;
  const previousSample = poolEnabled ? (poolKey === "overseas" ? prevPools.overseas : prevPools.mainland) : null;
  const cdtFailed = poolKey === "overseas" ? pools.overseasFailed : pools.mainlandFailed;
  const stopGb = poolKey === "overseas" ? account.overseas_stop_gb : account.mainland_stop_gb;

  if (
    poolEnabled &&
    status &&
    currentSample &&
    shouldStop({
      current: currentSample,
      previous: cdtFailed ? null : previousSample,
      now,
      intervalMinutes,
      thresholdBytes: stopGb * GB,
      status,
      mode: account.mode,
    })
  ) {
    if (inst.stop_policy === "alert_only") {
      await store.enqueueEvent(
        `alert-only:${inst.id}:${cycle}`,
        "【阿里云 CDT】流量超阈值告警 (仅提醒不关机)",
        `${account.name} · ${inst.name} 所在 ${poolKey === "overseas" ? "海外池" : "内地池"} 已达 ${gb(currentSample.bytes)}（阈值 ${stopGb} GB）。当前策略为仅提醒，请手动断开代理或检查节点。`,
        "critical",
      );
    } else if (account.mode === "simulate") {
      await store.enqueueEvent(
        `simulate:${inst.id}:${cycle}`,
        "【阿里云 CDT】模拟止损触发",
        `${account.name} · ${inst.name} 已满足停机条件（当前 ${gb(currentSample.bytes)} ≥ ${stopGb} GB），当前处于 simulate 模式，未执行实际关机。`,
        "warn",
      );
    } else if (account.mode === "stop") {
      const actionKey = `stop:${inst.id}:${cycle}`;
      if (await store.reserveAction(actionKey)) {
        const stoppedMode = inst.stop_policy === "stop_charging" ? "StopCharging" : "KeepCharging";
        try {
          await client.stopInstance(inst.region, inst.instance_id, stoppedMode);
          await store.updateAction(actionKey, "submitted");
          await store.putState(`last-cb-cycle:${inst.id}`, cycle);
          await store.addAuditLog("cron", "auto_stop", inst.instance_id, `mode=${stoppedMode} bytes=${currentSample.bytes}`);
          await store.enqueueEvent(
            `stop-submitted:${inst.id}:${cycle}`,
            "【阿里云 CDT】已触发自动止损停机",
            `${account.name} · ${inst.name} (${regionNameZh(inst.region)}) 流量达到 ${gb(currentSample.bytes)}（≥ ${stopGb} GB），已提交 ${stoppedMode} 停机请求。`,
            "critical",
          );
        } catch (err) {
          await store.updateAction(actionKey, "uncertain");
          await store.addAuditLog(
            "cron",
            "auto_stop_uncertain",
            inst.instance_id,
            err instanceof Error ? err.message : "unknown",
          );
          await store.enqueueEvent(
            `stop-uncertain:${inst.id}:${cycle}`,
            "【阿里云 CDT】自动停机请求结果不确定",
            `${inst.name} 提交停机请求失败或超时，正在等待后续状态核对。`,
            "critical",
          );
        }
      }
    }
  }

  const lastCbCycle = await store.getState<string>(`last-cb-cycle:${inst.id}`);

  // Optional monthly auto-resume
  if (poolEnabled && status && currentSample) {
    if (
      shouldAutoResumeMonthly({
        now,
        status,
        mode: account.mode,
        autoResumeMonthly: inst.auto_resume_monthly === 1,
        currentPoolBytes: currentSample.bytes,
        lastCircuitBreakerCycle: lastCbCycle,
      })
    ) {
      const resumeKey = `resume:${inst.id}:${cycle}`;
      if (await store.reserveAction(resumeKey)) {
        try {
          await client.startInstance(inst.region, inst.instance_id);
          await store.updateAction(resumeKey, "submitted");
          await store.addAuditLog("cron", "auto_resume_monthly", inst.instance_id, `cycle=${cycle}`);
          await store.enqueueEvent(
            resumeKey,
            "【阿里云 CDT】跨月自动恢复开机",
            `${inst.name} (${regionNameZh(inst.region)}) 新账期 ${cycle} 流量已清零 (${gb(currentSample.bytes)})，已自动发起开机。`,
            "info",
          );
        } catch (err) {
          await store.updateAction(resumeKey, "failed");
          await store.enqueueEvent(
            `${resumeKey}:failed`,
            "【阿里云 CDT】跨月自动开机失败",
            `${inst.name} (${regionNameZh(inst.region)}) 跨月恢复开机失败（抢占库存可能不足）: ${err instanceof Error ? err.message : "unknown"}`,
            "warn",
          );
        }
      }
    }
  }

  // Optional spot keep-alive (when unexpectedly stopped & traffic still below stop threshold)
  if (poolEnabled && status && currentSample) {
    if (
      shouldSpotKeepAlive({
        now,
        status,
        mode: account.mode,
        spotKeepAlive: inst.spot_keepalive === 1,
        currentPoolBytes: currentSample.bytes,
        stopThresholdBytes: stopGb * GB,
        lastCircuitBreakerCycle: lastCbCycle,
        scheduleStopHour: inst.schedule_stop_hour,
      })
    ) {
      const keepKey = `keepalive:${inst.id}:${Math.floor(now / 1800_000)}`;
      if (await store.reserveAction(keepKey)) {
        try {
          await client.startInstance(inst.region, inst.instance_id);
          await store.updateAction(keepKey, "submitted");
          await store.addAuditLog("cron", "spot_keepalive_start", inst.instance_id, inst.region);
          await store.enqueueEvent(
            keepKey,
            "【阿里云 CDT】抢占保活自动拉起",
            `${inst.name} (${regionNameZh(inst.region)}) 检测到意外停机且流量未超限，已自动尝试重新开机。`,
            "info",
          );
        } catch (err) {
          await store.updateAction(keepKey, "failed");
          await store.addAuditLog("cron", "spot_keepalive_failed", inst.instance_id, String(err));
        }
      }
    }
  }

  // Optional UTC+8 daily power schedule
  if (status) {
    const sched = shouldScheduledPowerAction({
      now,
      status,
      mode: account.mode,
      scheduleStopHour: inst.schedule_stop_hour,
      scheduleStartHour: inst.schedule_start_hour,
    });
    if (sched) {
      const cal = utc8Calendar(now);
      const schedKey = `sched:${sched}:${inst.id}:${cal.dateKey}:${cal.hour}`;
      if (await store.reserveAction(schedKey)) {
        try {
          if (sched === "stop") {
            const stoppedMode = inst.stop_policy === "stop_charging" ? "StopCharging" : "KeepCharging";
            await client.stopInstance(inst.region, inst.instance_id, stoppedMode);
          } else {
            await client.startInstance(inst.region, inst.instance_id);
          }
          await store.updateAction(schedKey, "submitted");
          await store.addAuditLog("cron", `scheduled_${sched}`, inst.instance_id, `hour_utc8=${cal.hour}`);
          await store.enqueueEvent(
            schedKey,
            `【阿里云 CDT】定时${sched === "stop" ? "关机" : "开机"}已执行`,
            `${inst.name} (${regionNameZh(inst.region)}) 已按计划在 UTC+8 ${cal.hour}:00 执行${sched === "stop" ? "关机" : "开机"}。`,
            "info",
          );
        } catch (err) {
          await store.updateAction(schedKey, "failed");
          await store.addAuditLog("cron", `scheduled_${sched}_failed`, inst.instance_id, String(err));
        }
      }
    }
  }
}

export async function deliverPendingNotifications(
  store: Store,
  masterSecret: string,
  now: number,
  budget?: FetchBudget,
): Promise<number> {
  const pending = await store.pendingDeliveries(now, 8);
  let sentCount = 0;
  for (const item of pending) {
    if (budget && budget.remaining !== null && budget.remaining <= 1) break;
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
      if (err instanceof BudgetExceededError) break;
      await store.markDeliveryFailed(
        item.event_id,
        item.channel_id,
        item.attempts + 1,
        err instanceof Error ? err.message : "delivery_failed",
        now,
      );
    }
  }
  return sentCount;
}

export interface CronRunResult {
  skipped: boolean;
  reason?: string;
  accountsChecked: number;
  instancesChecked: number;
  notificationsSent: number;
  budgetExhausted: boolean;
}

export async function runCronTick(
  env: RuntimeEnv,
  db: Db,
  now: number,
  scheduledTime: number,
  options: { force?: boolean; subrequestLimit?: number | null } = {},
): Promise<CronRunResult> {
  const store = new Store(db);
  const master = getMasterSecret(env);
  const budget = new FetchBudget(options.subrequestLimit === undefined ? 40 : options.subrequestLimit);

  await bootstrapFromEnv(env, store);

  if (env.ADMIN_PASSWORD?.trim()) {
    const adminPath = await resolveAdminPath(env, store);
    if (adminPath.newlyGenerated) {
      console.log("[aliyun-cdt-guard] Generated secret Web admin path:", adminPath.path);
      await store.enqueueEvent(
        `admin-path-generated:${adminPath.path}`,
        "【阿里云 CDT】已自动生成 Web 控制台安全入口",
        `已自动生成随机安全入口路径：${adminPath.path}\n请使用部署域名拼接该路径访问控制台，切勿泄露给他人。`,
        "info",
      );
    }
  }

  const intervalMinutes = await getPollIntervalMinutes(env, store);
  const lastPollMs = await store.getState<number>("last_poll_ms");

  if (!options.force && !isPollDue(scheduledTime, intervalMinutes, lastPollMs)) {
    const sent = await deliverPendingNotifications(store, master, now, budget);
    return { skipped: true, reason: "interval_not_due", accountsChecked: 0, instancesChecked: 0, notificationsSent: sent, budgetExhausted: false };
  }

  const slot = options.force
    ? `manual:${now}:${Math.random().toString(36).slice(2, 6)}`
    : `cron:${Math.floor(scheduledTime / 60_000)}`;
  const startedAt = Date.now();
  if (!options.force && !(await store.claimRun(slot, now, "cron"))) {
    return { skipped: true, reason: "lock_busy", accountsChecked: 0, instancesChecked: 0, notificationsSent: 0, budgetExhausted: false };
  }

  let outcome = "failed";
  let accountsChecked = 0;
  let instancesChecked = 0;
  let notificationsSent = 0;
  let budgetExhausted = false;
  const summaryParts: string[] = [];

  try {
    await store.putState("last_poll_ms", scheduledTime);
    const accounts = await store.listAccounts(true);
    const cursor = (await store.getState<number>("account_cursor")) ?? 0;
    const ordered =
      accounts.length > 0 ? [...accounts.slice(cursor % accounts.length), ...accounts.slice(0, cursor % accounts.length)] : [];

    const cycle = billingCycle(now);

    for (let idx = 0; idx < ordered.length; idx++) {
      const account = ordered[idx];
      if (account.mode === "paused") continue;
      if (account.enable_overseas !== 1 && account.enable_mainland !== 1) continue;
      if (budget.remaining !== null && budget.remaining < 4) {
        budgetExhausted = true;
        break;
      }

      try {
        const secret = await decryptSecret(account.key_secret_enc, master);
        const client = new AliyunClient(account.key_id, secret, account.site, budget);

        const prevOverseas = await store.getState<TrafficSample>(`traffic:${account.id}:overseas`);
        const prevMainland = await store.getState<TrafficSample>(`traffic:${account.id}:mainland`);

        const poolResult = await safeCollect(store, account.name, "CDT 用量", () => client.listTraffic());
        let curOverseas: TrafficSample | null = null;
        let curMainland: TrafficSample | null = null;

        if (poolResult) {
          const checkTime = now;
          if (billingCycle(checkTime) === cycle) {
            if (account.enable_overseas === 1 && (!prevOverseas || prevOverseas.cycle !== cycle || poolResult.overseasBytes >= prevOverseas.bytes)) {
              curOverseas = { bytes: poolResult.overseasBytes, time: checkTime, cycle };
              await store.putState(`traffic:${account.id}:overseas`, curOverseas);
              await store.recordTrafficHistory(account.id, "overseas", checkTime, poolResult.overseasBytes, cycle);
              if (curOverseas.bytes >= account.overseas_warn_gb * GB) {
                await store.enqueueEvent(
                  `warn:${account.id}:overseas:${cycle}`,
                  "【阿里云 CDT】海外流量池预警",
                  `账号 ${account.name} 海外池已用 ${gb(curOverseas.bytes)} / ${account.overseas_quota_gb} GB（预警阈值 ${account.overseas_warn_gb} GB）。`,
                  "warn",
                );
              }
            }
            if (account.enable_mainland === 1 && (!prevMainland || prevMainland.cycle !== cycle || poolResult.mainlandBytes >= prevMainland.bytes)) {
              curMainland = { bytes: poolResult.mainlandBytes, time: checkTime, cycle };
              await store.putState(`traffic:${account.id}:mainland`, curMainland);
              await store.recordTrafficHistory(account.id, "mainland", checkTime, poolResult.mainlandBytes, cycle);
              if (curMainland.bytes >= account.mainland_warn_gb * GB) {
                await store.enqueueEvent(
                  `warn:${account.id}:mainland:${cycle}`,
                  "【阿里云 CDT】内地流量池预警",
                  `账号 ${account.name} 内地池已用 ${gb(curMainland.bytes)} / ${account.mainland_quota_gb} GB（预警阈值 ${account.mainland_warn_gb} GB）。`,
                  "warn",
                );
              }
            }
          }
        }

        await refreshAccountBillingSnapshot(account, client, store, now);

        // Auto-discover new ECS instances across active CDT regions + rolling official regions
        const catalog = await getRegionCatalogForAccount(account, client, store);
        const existingInstances = await store.listInstances(account.id, false);
        const priorityRegions = new Set<string>([
          ...(poolResult ? poolResult.regions.map((r) => r.region) : []),
          ...existingInstances.map((i) => i.region),
        ]);
        const otherRegions = catalog.map((r) => r.id).filter((id) => !priorityRegions.has(id));
        const regCursor = (await store.getState<number>(`region-cursor:${account.id}`)) ?? 0;
        const batchOther: string[] = [];
        for (let i = 0; i < Math.min(4, otherRegions.length); i++) {
          batchOther.push(otherRegions[(regCursor + i) % otherRegions.length]);
        }
        const scanRegions = [...priorityRegions, ...batchOther];

        if (scanRegions.length > 0 && (budget.remaining === null || budget.remaining > 4)) {
          for (const reg of scanRegions) {
            if (budget.remaining !== null && budget.remaining <= 3) break;
            try {
              const found = await client.describeInstances(reg);
              for (const item of found) {
                const autoName = await store.nextInstanceName(account.id, account.name);
                const inserted = await store.insertInstanceIfMissing({
                  id: `${account.id}:${item.region}:${item.instanceId}`,
                  account_id: account.id,
                  region: item.region,
                  instance_id: item.instanceId,
                  name: autoName,
                  raw_name: item.name,
                  pool: poolOfRegion(item.region),
                  stop_policy: "stop_keep_charging",
                  auto_resume_monthly: 0,
                  spot_keepalive: 0,
                  schedule_stop_hour: null,
                  schedule_start_hour: null,
                  rate_warn_mbps: 18,
                  last_status: item.status,
                  last_public_ip: item.publicIp,
                  last_public_ipv6: item.publicIpv6,
                  last_rate_mbps: null,
                  last_checked_at: now,
                  enabled: 1,
                  source: "auto-discover",
                });
                if (inserted) {
                  await store.addAuditLog("cron", "auto_discover_instance", item.instanceId, `${item.region} (${autoName})`);
                  await store.enqueueEvent(
                    `auto-discover:${account.id}:${item.region}:${item.instanceId}`,
                    "【阿里云 CDT】自动发现并纳管新实例",
                    `账号 ${account.name} 在 ${regionNameZh(item.region)} 自动发现新实例 ${autoName} (${item.instanceId})，已纳入监控。`,
                    "info",
                  );
                }
              }
            } catch (err) {
              if (err instanceof BudgetExceededError) throw err;
              console.warn("auto_discover_region_failed", account.id, reg, err instanceof Error ? err.message : "unknown");
            }
          }
          if (otherRegions.length > 0) {
            await store.putState(`region-cursor:${account.id}`, (regCursor + batchOther.length) % otherRegions.length);
          }
        }

        const instances = await store.listInstances(account.id, true);
        for (const inst of instances) {
          await checkInstance(
            account,
            inst,
            client,
            store,
            {
              overseas: curOverseas,
              mainland: curMainland,
              overseasFailed: poolResult === null,
              mainlandFailed: poolResult === null,
            },
            { overseas: prevOverseas, mainland: prevMainland },
            intervalMinutes,
            now,
          );
          instancesChecked++;
        }

        const osText = curOverseas ? `海外 ${gb(curOverseas.bytes)}` : "";
        const mlText = curMainland ? `内地 ${gb(curMainland.bytes)}` : "";
        summaryParts.push(`${account.name}(${[osText, mlText].filter(Boolean).join("/") || "无数据"}, ${instances.length}台)`);
        accountsChecked++;
        await store.putState("account_cursor", (cursor + idx + 1) % Math.max(1, accounts.length));
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          budgetExhausted = true;
          break;
        }
        console.error("account_poll_error", account.id, err instanceof Error ? err.message : "unknown");
      }
    }

    const reportHour = await getDailyReportHourUtc8(env, store);
    const cal = utc8Calendar(now);
    const lastReportDate = await store.getState<string>("last_daily_report_date");
    const retentionDays = await getLogRetentionDays(store);
    if (cal.hour === reportHour && lastReportDate !== cal.dateKey && accounts.length > 0 && !budgetExhausted) {
      try {
        const rep = await buildDailyReport(accounts, store, master, now, budget);
        await store.enqueueEvent(`daily-report:${cal.dateKey}`, rep.title, rep.body, "info");
        await store.putState("last_daily_report_date", cal.dateKey);
        await store.pruneOldData(now, retentionDays);
      } catch (err) {
        if (err instanceof BudgetExceededError) budgetExhausted = true;
        else console.error("daily_report_failed", err instanceof Error ? err.message : "unknown");
      }
    }

    notificationsSent = await deliverPendingNotifications(store, master, now, budget);
    outcome = budgetExhausted ? "partial_budget" : "complete";
    return { skipped: false, accountsChecked, instancesChecked, notificationsSent, budgetExhausted };
  } finally {
    const summaryText =
      summaryParts.length > 0
        ? `检查 ${accountsChecked} 账号 / ${instancesChecked} 实例，推送 ${notificationsSent} 条：${summaryParts.join("；")}`
        : `检查 ${accountsChecked} 个账号，推送 ${notificationsSent} 条`;
    if (options.force) {
      await store.recordRunImmediate(slot, startedAt, Date.now(), outcome, summaryText, "manual");
    } else {
      await store.finishRun(slot, outcome, summaryText, startedAt);
    }
  }
}
