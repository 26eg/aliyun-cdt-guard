import { AliyunClient, BudgetExceededError, FetchBudget } from "./aliyun.ts";
import { CDT_STATUS_LABELS, cdtStateKeys, currentCdtStatus, currentTraffic, readAccountCdtState, type AccountCdtState } from "./cdt.ts";
import { decryptSecret } from "./crypto.ts";
import { billingCycle, GB, numeric, record, rows, type Pool } from "./policy.ts";
import type { AccountRow, Store } from "./store.ts";
import { formatBillingTime } from "./time.ts";

const gb = (bytes: number) => (bytes / GB).toFixed(2) + " GB";

function formatMoney(value: unknown, currency: unknown): string {
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw new Error("unknown_currency");
  return `${currency} ${numeric(value).toFixed(2)}`;
}

function sumBills(items: Record<string, unknown>[]): string {
  if (!items.length) return "无可核对明细";
  const byCurrency = new Map<string, number>();
  for (const item of items) {
    if (typeof item.Currency !== "string") throw new Error("unknown_currency");
    byCurrency.set(item.Currency, (byCurrency.get(item.Currency) ?? 0) + numeric(item.PretaxAmount));
  }
  return [...byCurrency].map(([c, v]) => formatMoney(v, c)).join(" / ");
}

function trafficLine(acc: AccountRow, state: AccountCdtState, pool: Pool, cycle: string): string {
  const last = state.lastValid[pool];
  const current = currentTraffic(state, pool, cycle);
  const status = currentCdtStatus(state, pool, cycle);
  const label = pool === "overseas" ? "海外池(含香港)" : "内地池";
  const quota = pool === "overseas" ? acc.overseas_quota_gb : acc.mainland_quota_gb;
  const parts = [`${label}: ${current ? `${gb(current.bytes)} / ${quota} GB` : "本月暂无数据"}`];
  if (status?.code !== "ok") {
    if (status) parts.push(`${CDT_STATUS_LABELS[status.code]}${status.requestId ? `，RequestId ${status.requestId}` : ""}`);
    if (last) parts.push(`上次有效 ${gb(last.bytes)}，${formatBillingTime(last.time)}`);
  } else if (current) {
    parts.push(`更新于 ${formatBillingTime(current.time)}`);
  }
  return parts.join(" · ");
}

export async function buildDailyReport(
  accounts: AccountRow[],
  store: Store,
  masterSecret: string,
  now: number,
  budget?: FetchBudget,
): Promise<{ title: string; body: string }> {
  const cycle = billingCycle(now);
  const sections: string[] = [];
  const active = accounts.filter((account) => account.mode !== "paused");
  const states = await store.getStates(active.flatMap((account) => cdtStateKeys(account.id)));
  const managed = await store.listInstances(undefined, true);

  for (const acc of active) {
    const instances = managed.filter((instance) => instance.account_id === acc.id);
    const state = readAccountCdtState(states, acc.id);

    let balanceStr = acc.last_balance_text ?? "未查询";
    let billStr = state.bills?.billCycle === cycle ? acc.last_bill_text ?? "未查询" : "未查询";
    const recent = state.bills?.cycle === cycle && now - state.bills.checkedAt < 3600_000;
    if (acc.enable_billing === 1 && !recent && (budget?.remaining ?? Infinity) >= 4) {
      try {
        const secret = await decryptSecret(acc.key_secret_enc, masterSecret);
        const client = new AliyunClient(acc.key_id, secret, acc.site, budget);
        const [balRes, billRes] = await Promise.allSettled([
          client.billing("QueryAccountBalance", {}).then((r) => {
            const data = record(r.Data);
            return formatMoney(data.AvailableAmount, data.Currency);
          }),
          client.billing("QueryBillOverview", { BillingCycle: cycle }).then((r) => {
            const data = record(r.Data);
            return sumBills(rows(record(data.Items).Item));
          }),
        ]);
        for (const res of [balRes, billRes]) {
          if (res.status === "rejected" && res.reason instanceof BudgetExceededError) throw res.reason;
        }
        balanceStr = balRes.status === "fulfilled" ? balRes.value : balanceStr;
        billStr = billRes.status === "fulfilled" ? billRes.value : billStr;
      } catch (err) {
        if (err instanceof BudgetExceededError) throw err;
      }
    }

    const trafficLines = [];
    if (acc.enable_overseas === 1) trafficLines.push(trafficLine(acc, state, "overseas", cycle));
    if (acc.enable_mainland === 1) trafficLines.push(trafficLine(acc, state, "mainland", cycle));

    const instLines = instances.map(
      (i) =>
        `  - ${i.name} (${i.region}): ${i.last_status ?? "未知"}${i.last_rate_mbps !== null ? ` · ${i.last_rate_mbps.toFixed(2)} Mbps` : ""}`,
    );

    sections.push(
      [
        `[${acc.name}] (${acc.site === "cn" ? "中国站" : "国际站"} · ${acc.mode})`,
        ...trafficLines,
        `可用余额: ${balanceStr} | 本月税前费用: ${billStr}`,
        ...(instLines.length > 0 ? instLines : ["  - 暂无托管实例"]),
      ].join("\n"),
    );
  }

  return {
    title: `【阿里云 CDT 每日巡检日报】${cycle}`,
    body: sections.length > 0 ? sections.join("\n\n") : "当前没有启用的监控账号。",
  };
}
