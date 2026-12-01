import { AliyunClient, ApiError, BudgetExceededError, CdtResponseError, FetchBudget, isPermissionDeniedError } from "./aliyun.ts";
import type { DbStatement } from "./db.ts";
import { billingCycle, GB, type Pool, type TrafficPoolResult, type TrafficSample } from "./policy.ts";
import { eventStatements, stateStatement, trafficHistoryStatement, type AccountRow, type PollEvent, type Store } from "./store.ts";
import { formatBillingTime } from "./time.ts";

export const CDT_STATUS_LABELS = {
  ok: "采集正常",
  empty_traffic: "接口返回空明细",
  counter_regressed: "本月计数回退",
  invalid_response: "响应格式异常",
  permission_denied: "权限不足",
  throttled: "接口限流",
  transport: "网络异常",
  timeout: "请求超时",
  api_error: "上游接口错误",
  cycle_boundary: "请求跨越月界",
  month_pending: "月初读数待确认",
} as const;

type CdtCode = keyof typeof CDT_STATUS_LABELS;

export interface CdtPoolStatus {
  code: CdtCode;
  checkedAt: number;
  requestId: string | null;
  detail: string | null;
  referenceBytes: number | null;
  failureCount: number;
  failureSince: number | null;
  alerted: boolean;
}

interface CdtPollState {
  cycle: string;
  scheduledAt: number;
  requestStartedAt: number;
  checkedAt: number;
  attempts: number;
  pools: Partial<Record<Pool, CdtPoolStatus>>;
}

export interface BillingSnapshot {
  cycle: string;
  checkedAt: number;
  billCycle: string | null;
}

type TrafficByPool = Record<Pool, TrafficSample | null>;
export interface AccountCdtState {
  poll: CdtPollState | null;
  lastValid: TrafficByPool;
  bills: BillingSnapshot | null;
}

type Assessment = Omit<CdtPoolStatus, "failureCount" | "failureSince" | "alerted"> & { sample: TrafficSample | null };
type AssessmentFields = Pick<Assessment, "code" | "detail" | "referenceBytes">;

interface Attempt {
  startedAt: number;
  checkedAt: number;
  regions: TrafficPoolResult["regions"];
  assessments: Partial<Record<Pool, Assessment>>;
  retry: boolean;
}

const POOLS: Pool[] = ["overseas", "mainland"];
const POOL_LABELS = { overseas: "海外", mainland: "内地" };
const pollKey = (id: string) => `cdt-poll:${id}`;
const sampleKey = (id: string, pool: Pool) => `traffic:${id}:${pool}`;
export const billingSnapshotKey = (id: string) => `billing-poll:${id}`;
const formatGb = (bytes: number) => (bytes / GB).toFixed(2) + " GB";

export function cdtStateKeys(id: string): string[] {
  return [pollKey(id), ...POOLS.map((pool) => sampleKey(id, pool)), billingSnapshotKey(id)];
}

export function readAccountCdtState(states: Map<string, unknown>, id: string): AccountCdtState {
  return {
    poll: (states.get(pollKey(id)) as CdtPollState | undefined) ?? null,
    lastValid: {
      overseas: (states.get(sampleKey(id, "overseas")) as TrafficSample | undefined) ?? null,
      mainland: (states.get(sampleKey(id, "mainland")) as TrafficSample | undefined) ?? null,
    },
    bills: (states.get(billingSnapshotKey(id)) as BillingSnapshot | undefined) ?? null,
  };
}

export function currentTraffic(state: AccountCdtState, pool: Pool, cycle: string): TrafficSample | null {
  const last = state.lastValid[pool];
  return last?.cycle === cycle ? last : null;
}

export function currentCdtStatus(state: AccountCdtState, pool: Pool, cycle: string): CdtPoolStatus | null {
  return state.poll?.cycle === cycle ? state.poll.pools[pool] ?? null : null;
}

function classifyFailure(err: unknown): CdtCode {
  if (err instanceof CdtResponseError) return err.code === "empty_traffic" ? "empty_traffic" : "invalid_response";
  if (!(err instanceof ApiError)) return "invalid_response";
  if (isPermissionDeniedError(err)) return "permission_denied";
  if (/HTTP_429|Throttl|FlowControl/i.test(err.code)) return "throttled";
  if (/timeout/i.test(err.code)) return "timeout";
  if (err.code === "transport") return "transport";
  if (/invalid_response/.test(err.code)) return "invalid_response";
  return "api_error";
}

async function sampleCdt(
  client: AliyunClient,
  previous: AccountCdtState,
  enabled: Pool[],
  clock: () => number,
): Promise<Attempt> {
  const startedAt = clock();
  let data: Awaited<ReturnType<AliyunClient["listTraffic"]>> | null = null;
  let cause: unknown;
  try {
    data = await client.listTraffic(false);
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    cause = err;
  }
  const checkedAt = clock();
  const cycle = billingCycle(checkedAt);
  const crossedBoundary = cycle !== billingCycle(startedAt);
  const requestId = data?.requestId ?? (cause instanceof ApiError || cause instanceof CdtResponseError ? cause.requestId : null);
  const assessments: Attempt["assessments"] = {};
  for (const pool of enabled) {
    let assessment: AssessmentFields;
    let sample: TrafficSample | null = null;
    if (crossedBoundary) {
      assessment = { code: "cycle_boundary", detail: `${billingCycle(startedAt)}→${cycle}`, referenceBytes: null };
    } else if (!data) {
      assessment = {
        code: classifyFailure(cause),
        detail: cause instanceof CdtResponseError || cause instanceof ApiError ? cause.code : null,
        referenceBytes: null,
      };
    } else {
      const bytes = pool === "overseas" ? data.overseasBytes : data.mainlandBytes;
      const last = currentTraffic(previous, pool, cycle);
      if (cycle !== billingCycle(checkedAt - 2 * 3600_000)) {
        assessment = { code: "month_pending", detail: null, referenceBytes: bytes };
      } else if (last && bytes < last.bytes) {
        assessment = { code: "counter_regressed", detail: `${last.bytes}→${bytes} bytes`, referenceBytes: null };
      } else {
        assessment = { code: "ok", detail: null, referenceBytes: null };
        sample = { bytes, cycle, time: checkedAt };
      }
    }
    assessments[pool] = { ...assessment, checkedAt, requestId, sample };
  }
  const retry = enabled.some((pool) => ["empty_traffic", "counter_regressed", "cycle_boundary"].includes(assessments[pool]!.code))
    || (cause instanceof ApiError && cause.retryable);
  return { startedAt, checkedAt, assessments, regions: crossedBoundary ? [] : data?.regions ?? [], retry };
}

function updateFailure(assessment: Assessment, previous: CdtPoolStatus | undefined): CdtPoolStatus {
  const { sample: _sample, ...diagnostic } = assessment;
  if (assessment.code === "month_pending") {
    return { ...diagnostic, failureCount: 0, failureSince: previous?.alerted ? previous.failureSince : null, alerted: previous?.alerted ?? false };
  }
  if (assessment.code === "ok") {
    return { ...diagnostic, failureCount: 0, failureSince: null, alerted: false };
  }
  const failureCount = (previous?.failureCount ?? 0) + 1;
  return {
    ...diagnostic,
    failureCount,
    failureSince: previous?.failureSince ?? assessment.checkedAt,
    alerted: previous?.alerted === true || failureCount >= 3,
  };
}

function trafficDiagnostic(status: CdtPoolStatus, cycle: string): string {
  const { code, detail, requestId } = status;
  const codeText = detail && code !== detail ? `${code}, ${detail}` : code;
  return `${CDT_STATUS_LABELS[code]}（${codeText} · 账期 ${cycle}${requestId ? ` · RequestId ${requestId}` : ""}）`;
}

export async function collectAccountCdt(
  store: Store,
  client: AliyunClient,
  account: AccountRow,
  previous: AccountCdtState,
  budget: FetchBudget,
  clock: () => number,
  scheduledAt: number,
  previousScheduledAt: number | null,
  reserveForOtherChecks: number,
): Promise<{ current: TrafficByPool; prior: TrafficByPool; summary: string; regions: TrafficPoolResult["regions"] }> {
  const enabled = POOLS.filter((pool) => pool === "overseas" ? account.enable_overseas === 1 : account.enable_mainland === 1);
  const first = await sampleCdt(client, previous, enabled, clock);
  let result = first;
  if (first.retry && (budget.remaining === null || budget.remaining > reserveForOtherChecks)) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    result = await sampleCdt(client, previous, enabled, clock);
  }
  const cycle = billingCycle(result.checkedAt);
  const consecutive = previous.poll?.scheduledAt === previousScheduledAt;
  const poll: CdtPollState = {
    cycle,
    scheduledAt,
    requestStartedAt: first.startedAt,
    checkedAt: result.checkedAt,
    attempts: result === first ? 1 : 2,
    pools: {},
  };
  const current: TrafficByPool = { overseas: null, mainland: null };
  const prior: TrafficByPool = { overseas: null, mainland: null };
  const statements: DbStatement[] = [];
  const events: PollEvent[] = [];
  const summaries = [];
  for (const pool of enabled) {
    const label = POOL_LABELS[pool];
    const last = currentTraffic(previous, pool, cycle);
    const olderAttempt = first.assessments[pool]!;
    const newestAttempt = result.assessments[pool]!;
    const assessment = !newestAttempt.sample && olderAttempt.sample?.cycle === cycle ? olderAttempt : newestAttempt;
    const episode = previous.poll?.pools[pool];
    const status = updateFailure(assessment, episode);
    poll.pools[pool] = status;
    const scope = `${account.name} · CDT ${label}池`;
    const sample = assessment.sample;
    if (sample) {
      current[pool] = sample;
      if (last && consecutive && episode?.code === "ok" && episode.checkedAt === last.time) prior[pool] = last;
      statements.push(stateStatement(sampleKey(account.id, pool), sample), trafficHistoryStatement(account.id, pool, sample));
      summaries.push(`${label} ${formatGb(sample.bytes)}${status.requestId ? ` [RequestId ${status.requestId}]` : ""}`);
      const warnGb = pool === "overseas" ? account.overseas_warn_gb : account.mainland_warn_gb;
      if (sample.bytes >= warnGb * GB) {
        const quota = pool === "overseas" ? account.overseas_quota_gb : account.mainland_quota_gb;
        events.push({
          key: `warn:${account.id}:${pool}:${cycle}`,
          title: `【阿里云 CDT】${label}流量池预警`,
          message: `${scope}已用 ${formatGb(sample.bytes)} / ${quota} GB（预警阈值 ${warnGb} GB）。`,
          level: "warn",
        });
      }
      if (episode?.alerted) {
        events.push({
          key: `cdt-recovered:${account.id}:${pool}:${episode.failureSince}`,
          title: "【阿里云 CDT】采集已恢复",
          message: `${scope}采集已恢复，账期 ${cycle}，用量 ${formatGb(sample.bytes)}${status.requestId ? `，RequestId ${status.requestId}` : ""}。`,
        });
      }
    } else {
      summaries.push(`${label} ${trafficDiagnostic(status, cycle)}`);
      if (status.alerted && !episode?.alerted) {
        events.push({
          key: `cdt-failure:${account.id}:${pool}:${status.failureSince}`,
          title: "【阿里云 CDT】连续采集失败",
          message: `${scope}已连续 ${status.failureCount} 轮无有效读数。\n${trafficDiagnostic(status, cycle)}` +
            (previous.lastValid[pool] ? `\n上次有效读数 ${formatGb(previous.lastValid[pool].bytes)}，${formatBillingTime(previous.lastValid[pool].time)}。` : ""),
          level: "warn",
        });
      }
    }
  }
  await store.db.batch([
    stateStatement(pollKey(account.id), poll),
    ...statements,
    ...events.flatMap((event) => eventStatements(event, poll.checkedAt)),
  ]);
  const summary = summaries.join(" / ");
  if (first.retry || enabled.some((pool) => poll.pools[pool]?.code !== "ok")) {
    console.warn("cdt_collection", {
      accountId: account.id,
      cycle,
      requestStartedAt: poll.requestStartedAt,
      checkedAt: poll.checkedAt,
      attempts: poll.attempts,
      pools: poll.pools,
      ...(result !== first ? {
        initialRequest: {
          checkedAt: first.checkedAt,
          pools: enabled.map((pool) => ({ pool, code: first.assessments[pool]?.code, requestId: first.assessments[pool]?.requestId })),
        },
      } : {}),
    });
  }
  return { current, prior, summary, regions: result.regions.length ? result.regions : first.regions };
}
