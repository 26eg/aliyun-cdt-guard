export const GB = 1024 ** 3;
export const DECIMAL_GB = 1_000_000_000;

export type Pool = "overseas" | "mainland";
export type AccountSite = "intl" | "cn";
export type AccountMode = "readonly" | "simulate" | "stop" | "paused";
export type StopPolicy = "alert_only" | "stop_keep_charging" | "stop_charging";

export type TrafficSample = { bytes: number; time: number; cycle: string };

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid_object");
  }
  return value as Record<string, unknown>;
}

export function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("invalid_list");
  return value.map(record);
}

export function numeric(value: unknown): number {
  const num =
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? Number(value)
      : NaN;
  if (!Number.isFinite(num)) throw new Error("invalid_number");
  return num;
}

export function poolOfRegion(region: string): Pool {
  return region.startsWith("cn-") && region !== "cn-hongkong" ? "mainland" : "overseas";
}

export interface TrafficPoolResult {
  overseasBytes: number;
  mainlandBytes: number;
  regions: Array<{ region: string; pool: Pool; bytes: number }>;
}

/**
 * Parses Aliyun ListCdtInternetTraffic TrafficDetails into overseas vs mainland pools.
 */
export function trafficPools(value: unknown): TrafficPoolResult {
  const details = rows(value);
  if (details.length === 0) throw new Error("empty_traffic");
  let overseasBytes = 0;
  let mainlandBytes = 0;
  const regions: Array<{ region: string; pool: Pool; bytes: number }> = [];

  for (const detail of details) {
    const code = detail.BusinessRegionId ?? detail.RegionId ?? detail.RegionID;
    if (typeof code !== "string" || !/^[a-z]{2}(?:-[a-z0-9]+)+$/.test(code)) {
      throw new Error("unknown_traffic_region");
    }
    const bytes = numeric(detail.Traffic);
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("invalid_traffic");
    const p = poolOfRegion(code);
    if (p === "overseas") overseasBytes += bytes;
    else mainlandBytes += bytes;
    regions.push({ region: code, pool: p, bytes });
  }

  if (!Number.isSafeInteger(overseasBytes) || !Number.isSafeInteger(mainlandBytes)) {
    throw new Error("traffic_overflow");
  }
  return { overseasBytes, mainlandBytes, regions };
}

/** Returns UTC+8 billing cycle string (YYYY-MM). */
export function billingCycle(timeMs: number): string {
  return new Date(timeMs + 8 * 3600_000).toISOString().slice(0, 7);
}

/** Returns UTC+8 hour (0-23) and day of month (1-31). */
export function utc8Calendar(timeMs: number): { year: number; month: number; day: number; hour: number; dateKey: string } {
  const d = new Date(timeMs + 8 * 3600_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    dateKey: d.toISOString().slice(0, 10),
  };
}

/**
 * Determines whether a scheduled tick should run a full poll based on intervalMinutes (1-60).
 */
export function isPollDue(scheduledTimeMs: number, intervalMinutes: number, lastPollMs: number | null): boolean {
  const interval = Math.max(1, Math.min(60, Math.floor(intervalMinutes)));
  if (lastPollMs === null) return true;
  if (interval === 1) return scheduledTimeMs - lastPollMs >= 45_000;
  const currentBucket = Math.floor(scheduledTimeMs / 60_000);
  const lastBucket = Math.floor(lastPollMs / 60_000);
  if (currentBucket <= lastBucket) return false;
  return currentBucket % interval === 0 || scheduledTimeMs - lastPollMs >= interval * 60_000 - 15_000;
}

/**
 * Double-sample threshold confirmation with UTC+8 month-start guard.
 * Prevents single-glitch stops and prevents stale previous-month counters from stopping on day 1 00:00-02:00 UTC+8.
 */
export function shouldStop(input: {
  current: TrafficSample;
  previous: TrafficSample | null;
  now: number;
  intervalMinutes: number;
  thresholdBytes: number;
  status: string;
  mode: AccountMode;
}): boolean {
  const { current, previous, now, intervalMinutes, thresholdBytes, status, mode } = input;
  const maxGapMs = Math.max(2, intervalMinutes) * 120_000;
  return (
    (mode === "simulate" || mode === "stop") &&
    status === "Running" &&
    previous !== null &&
    previous.cycle === current.cycle &&
    current.cycle === billingCycle(now) &&
    current.cycle === billingCycle(now - 2 * 3600_000) &&
    current.time > previous.time &&
    now >= current.time &&
    now - current.time <= 60_000 &&
    current.time - previous.time <= maxGapMs &&
    previous.bytes >= thresholdBytes &&
    current.bytes >= previous.bytes
  );
}

/**
 * Checks if an instance stopped by circuit-breaker in a prior cycle can be auto-resumed on the 1st of the new month.
 */
export function shouldAutoResumeMonthly(input: {
  now: number;
  status: string;
  mode: AccountMode;
  autoResumeMonthly: boolean;
  currentPoolBytes: number;
  lastCircuitBreakerCycle: string | null;
}): boolean {
  if (input.mode !== "stop" || !input.autoResumeMonthly || input.status !== "Stopped") return false;
  const cal = utc8Calendar(input.now);
  const currentCycle = billingCycle(input.now);
  if (cal.day !== 1 || cal.hour < 2) return false;
  if (!input.lastCircuitBreakerCycle || input.lastCircuitBreakerCycle >= currentCycle) return false;
  return input.currentPoolBytes < 5 * GB;
}

/**
 * Evaluates optional UTC+8 hourly power schedule (e.g., stop at 23:00, start at 08:00).
 */
export function shouldScheduledPowerAction(input: {
  now: number;
  status: string;
  mode: AccountMode;
  scheduleStopHour: number | null;
  scheduleStartHour: number | null;
}): "stop" | "start" | null {
  if (input.mode !== "stop") return null;
  const { hour } = utc8Calendar(input.now);
  if (input.scheduleStopHour !== null && hour === input.scheduleStopHour && input.status === "Running") {
    return "stop";
  }
  if (input.scheduleStartHour !== null && hour === input.scheduleStartHour && input.status === "Stopped") {
    return "start";
  }
  return null;
}

export interface MonthForecast {
  projectedBytes: number;
  dailyAvgBytes: number;
  estimatedHitDay: number | null;
}

/**
 * Computes projected month-end CDT usage based on elapsed UTC+8 time in the current month.
 * Returns null in the first 6 hours of the month to avoid noisy division spikes.
 */
export function forecastMonthUsage(
  currentBytes: number,
  nowMs: number,
  stopThresholdBytes?: number,
): MonthForecast | null {
  if (currentBytes < 0) return null;
  const cal = utc8Calendar(nowMs);
  const daysInMonth = new Date(Date.UTC(cal.year, cal.month, 0)).getUTCDate();
  const monthStartMs = Date.UTC(cal.year, cal.month - 1, 1) - 8 * 3600_000;
  const elapsedHours = (nowMs - monthStartMs) / 3600_000;
  if (elapsedHours < 6) return null;

  const totalMonthHours = daysInMonth * 24;
  const projectedBytes = Math.round((currentBytes / elapsedHours) * totalMonthHours);
  const dailyAvgBytes = Math.round((currentBytes / elapsedHours) * 24);
  let estimatedHitDay: number | null = null;
  if (stopThresholdBytes && stopThresholdBytes > 0 && dailyAvgBytes > 0 && currentBytes < stopThresholdBytes) {
    const remainingDays = (stopThresholdBytes - currentBytes) / dailyAvgBytes;
    const hitDay = Math.ceil(elapsedHours / 24 + remainingDays);
    if (hitDay <= daysInMonth) estimatedHitDay = hitDay;
  }
  return { projectedBytes, dailyAvgBytes, estimatedHitDay };
}

/**
 * Spot instance keep-alive: attempts to restart an unexpectedly stopped spot instance
 * only when mode === "stop", traffic is well below stop threshold, and the instance was NOT
 * stopped by circuit-breaker in the current billing cycle.
 */
export function shouldSpotKeepAlive(input: {
  now: number;
  status: string;
  mode: AccountMode;
  spotKeepAlive: boolean;
  currentPoolBytes: number;
  stopThresholdBytes: number;
  lastCircuitBreakerCycle: string | null;
  scheduleStopHour: number | null;
}): boolean {
  if (input.mode !== "stop" || !input.spotKeepAlive || input.status !== "Stopped") return false;
  const currentCycle = billingCycle(input.now);
  if (input.lastCircuitBreakerCycle === currentCycle) return false;
  const { hour } = utc8Calendar(input.now);
  if (input.scheduleStopHour !== null && hour === input.scheduleStopHour) return false;
  return input.currentPoolBytes < input.stopThresholdBytes;
}

export type HistoryRange = "6h" | "24h" | "7d" | "month";

export interface TrafficHistoryPoint {
  account_id: string;
  pool: Pool;
  bucket_hour: number;
  bytes: number;
  cycle: string;
}

export function normalizeHistoryRange(value: string | null | undefined): HistoryRange {
  if (value === "6h" || value === "24h" || value === "7d" || value === "month") {
    return value;
  }
  return "24h";
}

export function resolveHistoryWindow(
  range: HistoryRange,
  nowMs: number,
): { range: HistoryRange; sinceMs: number; sqlBucketMs: number; targetBucketMs: number } {
  if (range === "6h") {
    return { range, sinceMs: nowMs - 6 * 3600_000, sqlBucketMs: 600_000, targetBucketMs: 600_000 };
  }
  if (range === "7d") {
    return { range, sinceMs: nowMs - 7 * 86400_000, sqlBucketMs: 3 * 3600_000, targetBucketMs: 3 * 3600_000 };
  }
  if (range === "month") {
    const cal = utc8Calendar(nowMs);
    const monthStartMs = Date.UTC(cal.year, cal.month - 1, 1, 0, 0, 0) - 8 * 3600_000;
    return { range, sinceMs: monthStartMs, sqlBucketMs: 12 * 3600_000, targetBucketMs: 12 * 3600_000 };
  }
  return { range: "24h", sinceMs: nowMs - 24 * 3600_000, sqlBucketMs: 600_000, targetBucketMs: 1_800_000 };
}

/**
 * Downsamples 10-minute CDT traffic buckets for clean visualization while preserving billing-cycle resets.
 */
export function downsampleTrafficHistory(
  points: TrafficHistoryPoint[],
  range: HistoryRange,
): { points: TrafficHistoryPoint[]; bucketMs: number } {
  const sorted = [...points].sort(
    (a, b) => a.bucket_hour - b.bucket_hour || a.account_id.localeCompare(b.account_id) || a.pool.localeCompare(b.pool),
  );
  if (sorted.length === 0 || range === "6h") {
    return { points: sorted, bucketMs: 600_000 };
  }

  const seriesCounts = new Map<string, number>();
  for (const pt of sorted) {
    const k = `${pt.account_id}:${pt.pool}`;
    seriesCounts.set(k, (seriesCounts.get(k) ?? 0) + 1);
  }
  const maxSeriesLen = Math.max(0, ...seriesCounts.values());

  let bucketMs = 600_000;
  if (range === "24h") {
    bucketMs = maxSeriesLen <= 48 ? 600_000 : 1_800_000;
  } else if (range === "7d") {
    bucketMs = maxSeriesLen <= 48 ? 600_000 : 3 * 3600_000;
  } else if (range === "month") {
    bucketMs = maxSeriesLen <= 48 ? 600_000 : 12 * 3600_000;
  }

  if (bucketMs === 600_000) {
    return { points: sorted, bucketMs: 600_000 };
  }

  const aggregated = new Map<string, TrafficHistoryPoint>();
  for (const pt of sorted) {
    const bucket = Math.floor(pt.bucket_hour / bucketMs) * bucketMs;
    const key = `${pt.account_id}|${pt.pool}|${pt.cycle}|${bucket}`;
    const prev = aggregated.get(key);
    if (!prev) {
      aggregated.set(key, {
        account_id: pt.account_id,
        pool: pt.pool,
        bucket_hour: bucket,
        bytes: pt.bytes,
        cycle: pt.cycle,
      });
    } else if (pt.bytes > prev.bytes) {
      prev.bytes = pt.bytes;
    }
  }

  const out = [...aggregated.values()].sort(
    (a, b) => a.bucket_hour - b.bucket_hour || a.account_id.localeCompare(b.account_id) || a.pool.localeCompare(b.pool),
  );
  return { points: out, bucketMs };
}
