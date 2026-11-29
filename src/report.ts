import { AliyunClient, BudgetExceededError, FetchBudget } from "./aliyun.ts";
import { decryptSecret } from "./crypto.ts";
import { billingCycle, GB, numeric, record, rows, type TrafficSample } from "./policy.ts";
import type { AccountRow, Store } from "./store.ts";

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

export async function buildDailyReport(
  accounts: AccountRow[],
  store: Store,
  masterSecret: string,
  now: number,
  budget?: FetchBudget,
): Promise<{ title: string; body: string }> {
  const cycle = billingCycle(now);
  const sections: string[] = [];

  for (const acc of accounts) {
    if (acc.mode === "paused") continue;
    const instances = await store.listInstances(acc.id, true);
    const overseas = await store.getState<TrafficSample>(`traffic:${acc.id}:overseas`);
    const mainland = await store.getState<TrafficSample>(`traffic:${acc.id}:mainland`);

    let balanceStr = "未查询";
    let billStr = "未查询";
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
      balanceStr = balRes.status === "fulfilled" ? balRes.value : "不可用";
      billStr = billRes.status === "fulfilled" ? billRes.value : "不可用";
    } catch (err) {
      if (err instanceof BudgetExceededError) throw err;
      balanceStr = "查询受限";
      billStr = "查询受限";
    }

    const overseasLine =
      overseas && overseas.cycle === cycle
        ? `海外池(含香港): ${gb(overseas.bytes)} / ${acc.overseas_quota_gb} GB`
        : "海外池: 暂无本月数据";
    const mainlandLine =
      mainland && mainland.cycle === cycle && (mainland.bytes > 0 || instances.some((i) => i.pool === "mainland"))
        ? `\n内地池: ${gb(mainland.bytes)} / ${acc.mainland_quota_gb} GB`
        : "";

    const instLines = instances.map(
      (i) =>
        `  - ${i.name} (${i.region}): ${i.last_status ?? "未知"}${i.last_rate_mbps !== null ? ` · ${i.last_rate_mbps.toFixed(2)} Mbps` : ""}`,
    );

    sections.push(
      [
        `[${acc.name}] (${acc.site === "cn" ? "中国站" : "国际站"} · ${acc.mode})`,
        `${overseasLine}${mainlandLine}`,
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
