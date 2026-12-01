import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { handleHttpRequest } from "../src/api.ts";
import { cdtStateKeys, readAccountCdtState } from "../src/cdt.ts";
import { encryptSecret } from "../src/crypto.ts";
import { D1Adapter } from "../src/db-d1.ts";
import type { DbStatement, RunResult, SqlParam } from "../src/db.ts";
import { SqliteAdapter } from "../src/db-sqlite.ts";
import { runCronTick } from "../src/monitor.ts";
import { GB } from "../src/policy.ts";
import { listPowerStates } from "../src/power.ts";
import { buildDailyReport } from "../src/report.ts";
import { ensureSchema } from "../src/schema.ts";
import { Store, type AccountRow, type InstanceRow } from "../src/store.ts";
import { handleTelegramUpdate } from "../src/telegram-bot.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const ENV = { ADMIN_PASSWORD: "synthetic-password", ADMIN_PATH: "/guard-test", POLL_INTERVAL_MINUTES: "5" };
const MIN = 60_000;
const NOON = Date.parse("2026-12-15T04:00:00Z"); // 12:00 in the billing timezone
const ROLLOVER = Date.parse("2026-11-30T16:00:00Z");
const PUSH_URL = "https://example.invalid/notify";

function simulatedD1(db: SqliteAdapter): D1Database {
  const result = (r: RunResult) => ({ meta: { changes: r.changes, last_row_id: r.lastInsertRowid } });
  const prepare = (sql: string, params: SqlParam[] = []) => ({
    source: { sql, params } satisfies DbStatement,
    bind: (...args: SqlParam[]) => prepare(sql, args),
    all: async () => ({ results: await db.all(sql, params) }),
    first: async () => db.first(sql, params),
    run: async () => result(await db.run(sql, params)),
  });
  return {
    prepare,
    batch: async (stmts: Array<ReturnType<typeof prepare>>) => (await db.batch(stmts.map((s) => s.source))).map(result),
  } as unknown as D1Database;
}

async function fixture(t: TestContext, initial = NOON) {
  const db = new SqliteAdapter(":memory:");
  db.migrate(MIGRATIONS);
  const store = new Store(db);
  t.after(() => db.close());
  let now = initial;
  t.mock.method(Date, "now", () => now);
  const accounts: AccountRow[] = [];
  const instances: InstanceRow[] = [];
  const statuses = new Map<string, string>();
  const traffic = new Map<string, number | null>();
  const requests: Array<{ action: string; account: string | null; time: number; billingCycle: string | null }> = [];
  const messages: Array<{ title: string; message: string }> = [];

  const hooks = {
    cdt: (_account: string | null): Response | undefined => undefined,
    start: (_id: string | null): Response | Promise<Response> => Response.json({ RequestId: "start-request-1" }),
    events: (_name: string | null): object[] => [],
    bill: (cycle: string | null) => Response.json({ Data: { Items: { Item: [{ Currency: "USD", PretaxAmount: cycle === "2026-11" ? 1 : 2 }] } } }),
  };

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === PUSH_URL) {
      messages.push(JSON.parse(String(init?.body)) as typeof messages[number]);
      return Response.json({ ok: true });
    }
    if (url.hostname === "api.telegram.org") return Response.json({ ok: true });
    const params = new URLSearchParams(String(init?.body));
    const action = params.get("Action") ?? "";
    const account = params.get("AccessKeyId");
    requests.push({ action, account, time: now, billingCycle: params.get("BillingCycle") });
    switch (action) {
      case "ListCdtInternetTraffic": {
        const response = hooks.cdt(account);
        if (response) return response;
        const amount = traffic.get(account ?? "");
        return Response.json({
          RequestId: "cdt-request-" + account,
          TrafficDetails: amount === null ? [] : [{ BusinessRegionId: "ap-northeast-1", Traffic: amount }],
        });
      }
      case "DescribeInstances": {
        const accountInstances = instances.filter((inst) => inst.account_id === account && inst.region === params.get("RegionId"));
        const ids = params.get("InstanceIds");
        const found = accountInstances.filter((inst) => statuses.get(inst.instance_id) !== "Missing" &&
          (!ids || (JSON.parse(ids) as string[]).includes(inst.instance_id)));
        return Response.json({ Instances: { Instance: found.map((inst) => ({
          InstanceId: inst.instance_id, InstanceName: inst.name, Status: statuses.get(inst.instance_id),
          SpotStrategy: inst.id.includes("ordinary") ? "NoSpot" : "SpotAsPriceGo",
        })) } });
      }
      case "DescribeRegions":
        return Response.json({ Regions: { Region: [{ RegionId: "ap-northeast-1", LocalName: "东京" }] } });
      case "StopInstance":
        if (params.get("DryRun") !== "true") statuses.set(params.get("InstanceId") ?? "", "Stopped");
        return Response.json({ RequestId: "stop-request-1" });
      case "StartInstance":
        return hooks.start(params.get("InstanceId"));
      case "DescribeSystemEventAttribute":
        return Response.json({ SystemEvents: { SystemEvent: hooks.events(params.get("Name")) } });
      case "DescribeMetricList":
        return Response.json({ Datapoints: JSON.stringify([{ timestamp: now - 30_000, Average: 10_000 }]) });
      case "QueryBillOverview":
        return hooks.bill(params.get("BillingCycle"));
      case "QueryAccountBalance":
        return Response.json({ Data: { Currency: "USD", AvailableAmount: 1 } });
      default:
        throw new Error("unexpected_synthetic_request");
    }
  });

  await store.upsertChannel({
    id: "synthetic-webhook", name: "合成通知", type: "webhook", source: "ui", enabled: 1, created_at: now,
    config_enc: await encryptSecret(JSON.stringify({ url: PUSH_URL }), ENV.ADMIN_PASSWORD),
  });

  async function addAccount(id: string, accountEdits: Partial<AccountRow> = {}, instanceEdits: Partial<InstanceRow> = {}) {
    const account: AccountRow = {
      id, name: "合成账号 " + id, site: "intl", key_id: id,
      key_secret_enc: await encryptSecret("synthetic-key-value", ENV.ADMIN_PASSWORD),
      mode: "stop", overseas_quota_gb: 200, overseas_warn_gb: 160, overseas_stop_gb: 180,
      mainland_quota_gb: 20, mainland_warn_gb: 16, mainland_stop_gb: 18,
      enable_overseas: 1, enable_mainland: 0, enable_cloudmonitor: 0, enable_billing: 0, enabled: 1,
      capabilities_json: null, last_balance_text: null, last_bill_text: null, source: "ui",
      created_at: now, updated_at: now, ...accountEdits,
    };
    const inst: InstanceRow = {
      id: id + "-instance", account_id: id, instance_id: "i-synthetic-" + id, name: "合成实例 " + id,
      region: "ap-northeast-1", raw_name: null, pool: "overseas", stop_policy: "stop_charging",
      auto_resume_monthly: 0, spot_keepalive: 1, schedule_stop_hour: null, schedule_start_hour: null, rate_warn_mbps: 18,
      last_status: null, last_public_ip: null, last_public_ipv6: null, last_rate_mbps: null, last_checked_at: null,
      enabled: 1, source: "ui", ...instanceEdits,
    };
    await store.upsertAccount(account);
    await store.upsertInstance(inst);
    accounts.push(account);
    instances.push(inst);
    traffic.set(id, GB);
    statuses.set(inst.instance_id, "Running");
    return inst;
  }

  async function login() {
    const response = await handleHttpRequest(new Request("http://localhost/guard-test/api/auth/login", {
      method: "POST", body: JSON.stringify({ password: ENV.ADMIN_PASSWORD }),
    }), ENV, db);
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie")!.split(";")[0];
  }

  return {
    db, store, addAccount, statuses, traffic, requests, messages, hooks, login,
    advance: (to: number) => { now = to; },
    count: (action: string) => requests.filter((req) => req.action === action).length,
    async run(time: number, limit?: number, force = false) {
      now = time;
      const d1 = limit === undefined ? null : new D1Adapter(simulatedD1(db), limit);
      return runCronTick(ENV, d1 ?? db, time, time, { subrequestLimit: d1 ? 40 : null, force });
    },
    async overview(cookie: string) {
      const res = await handleHttpRequest(new Request("http://localhost/guard-test/api/overview", { headers: { cookie } }), ENV, db);
      assert.equal(res.status, 200);
      return res.json() as Promise<{ billing_cycle: string; accounts: Array<{
        overseas: { bytes: number } | null;
        last_valid_traffic: { overseas: { bytes: number; cycle: string } | null };
        cdt: { overseas: { code: string; requestId: string | null } | null };
        last_bill_text: string | null;
      }> }>;
    },
  };
}

test("UTC+8 rollover preserves old traffic, reports empty results once and recovers after provisional readings", async (t) => {
  const f = await fixture(t, ROLLOVER - 5 * MIN);
  await f.addAccount("one", { enable_billing: 1 });
  await f.addAccount("two", { site: "cn" });
  const cookie = await f.login();
  await f.run(ROLLOVER - 5 * MIN);
  assert.equal((await f.overview(cookie)).accounts[0].last_bill_text, "USD 1.00");
  f.traffic.set("one", null);
  f.traffic.set("two", null);
  f.hooks.bill = () => Response.json({ Code: "InternalError" }, { status: 400 });
  for (const offset of [0, 5, 10]) await f.run(ROLLOVER + offset * MIN);
  assert.equal(f.count("ListCdtInternetTraffic"), 14);
  assert.equal(f.messages.filter((msg) => msg.title.includes("连续采集失败")).length, 2);
  const during = await f.overview(cookie);
  assert.equal(during.billing_cycle, "2026-12");
  assert.equal(during.accounts[0].overseas, null);
  assert.equal(during.accounts[0].last_valid_traffic.overseas?.cycle, "2026-11");
  assert.equal(during.accounts[0].cdt.overseas?.code, "empty_traffic");
  assert.equal(during.accounts[0].cdt.overseas?.requestId, "cdt-request-one");
  assert.equal(during.accounts[0].last_bill_text, null);
  const report = await buildDailyReport(await f.store.listAccounts(), f.store, ENV.ADMIN_PASSWORD, ROLLOVER + 10 * MIN);
  assert.match(report.body, /本月暂无数据.*接口返回空明细.*上次有效.*2026-11-30 23:55:00/);

  f.traffic.set("one", 190 * GB);
  f.traffic.set("two", 0);
  await f.run(ROLLOVER + 20 * MIN);
  assert.equal((await f.overview(cookie)).accounts[0].cdt.overseas?.code, "month_pending");
  assert.equal((await f.overview(cookie)).accounts[0].overseas, null);
  f.traffic.set("one", 30_000);
  await f.run(ROLLOVER + 145 * MIN);
  await f.run(ROLLOVER + 150 * MIN);
  assert.equal(f.messages.filter((msg) => msg.title.includes("采集已恢复")).length, 2);
  const after = await f.overview(cookie);
  assert.equal(after.accounts[0].overseas?.bytes, 30_000);
  assert.equal(after.accounts[1].overseas?.bytes, 0);
  assert.equal(f.count("StopInstance"), 0);
});

test("a CDT request spanning the UTC+8 boundary is retried in the new cycle and remains provisional", async (t) => {
  const f = await fixture(t, ROLLOVER - 2000);
  await f.addAccount("boundary");
  let calls = 0;
  f.hooks.cdt = () => {
    if (++calls === 1) f.advance(ROLLOVER + 2000);
    return Response.json({ RequestId: "request-" + calls, TrafficDetails: [{ BusinessRegionId: "ap-northeast-1", Traffic: calls === 1 ? 190 * GB : 7 }] });
  };
  await f.run(ROLLOVER - 2000);
  const state = readAccountCdtState(await f.store.getStates(cdtStateKeys("boundary")), "boundary");
  assert.equal(calls, 2);
  assert.equal(state.poll?.cycle, "2026-12");
  assert.equal(state.poll?.pools.overseas?.code, "month_pending");
  assert.equal(state.poll?.pools.overseas?.referenceBytes, 7);
  assert.equal(state.lastValid.overseas, null);
  assert.equal(f.count("StopInstance"), 0);
});

test("CDT differentiates permission, throttling, transport and malformed responses", async (t) => {
  const f = await fixture(t);
  await f.addAccount("api-errors");
  const scenarios: Array<{ code: string; response: () => Response; calls: number; requestId: string | null }> = [
    { code: "permission_denied", response: () => Response.json({ Code: "AccessDenied", RequestId: "permission-request" }, { status: 403 }), calls: 1, requestId: "permission-request" },
    { code: "throttled", response: () => Response.json({ Code: "Throttling", RequestId: "throttle-request" }, { status: 429 }), calls: 2, requestId: "throttle-request" },
    { code: "transport", response: () => { throw new TypeError("synthetic transport error"); }, calls: 2, requestId: null },
    { code: "invalid_response", response: () => Response.json({ RequestId: "invalid-request", TrafficDetails: {} }), calls: 1, requestId: "invalid-request" },
  ];
  let total = 0;
  for (const [index, scenario] of scenarios.entries()) {
    f.hooks.cdt = scenario.response;
    await f.run(NOON + index * 5 * MIN);
    total += scenario.calls;
    const state = readAccountCdtState(await f.store.getStates(cdtStateKeys("api-errors")), "api-errors");
    assert.equal(state.poll?.pools.overseas?.code, scenario.code);
    assert.equal(state.poll?.pools.overseas?.requestId, scenario.requestId);
    assert.equal(state.lastValid.overseas, null);
    assert.equal(f.count("ListCdtInternetTraffic"), total);
  }
  assert.equal(f.messages.filter((msg) => msg.title.includes("连续采集失败")).length, 1);
});

test("same-cycle counter regression interrupts stop confirmation and an intentional circuit stop persists into the next month", async (t) => {
  const f = await fixture(t);
  const inst = await f.addAccount("regression");
  f.traffic.set("regression", 185 * GB);
  await f.run(NOON);
  f.traffic.set("regression", 183 * GB);
  await f.run(NOON + 5 * MIN);
  const state = readAccountCdtState(await f.store.getStates(cdtStateKeys("regression")), "regression");
  assert.equal(state.lastValid.overseas?.bytes, 185 * GB);
  assert.equal(state.poll?.pools.overseas?.code, "counter_regressed");
  f.traffic.set("regression", 190 * GB);
  await f.run(NOON + 10 * MIN);
  assert.equal(f.count("StopInstance"), 0);
  await f.run(NOON + 15 * MIN);
  assert.equal(f.count("StopInstance"), 1);
  assert.equal((await listPowerStates(f.store, "regression")).get(inst.id)?.stop_source, "circuit_breaker");
  f.traffic.set("regression", GB);
  await f.run(Date.parse("2027-01-01T04:00:00Z"));
  assert.equal(f.count("StartInstance"), 0);
});

test("Spot restart works without an interruption warning and confirms Running and the matching cloud timestamps", async (t) => {
  const f = await fixture(t);
  const inst = await f.addAccount("spot", { enable_cloudmonitor: 1 });
  await f.run(NOON);
  f.statuses.set(inst.instance_id, "Stopped");
  await f.run(NOON + 5 * MIN);
  assert.equal(f.count("StartInstance"), 1);
  assert.equal(f.messages.filter((msg) => msg.title.includes("拉起成功")).length, 0);
  f.statuses.set(inst.instance_id, "Starting");
  await f.run(NOON + 10 * MIN);
  assert.equal(f.count("StartInstance"), 1);

  f.hooks.events = (name) => name === "Instance:StateChange" ? [
    { Name: name, Time: NOON + 2 * MIN, Content: JSON.stringify({ resourceId: inst.instance_id, state: "Stopped" }) },
    { Name: name, Time: NOON + 9 * MIN, Content: JSON.stringify({ resourceId: inst.instance_id, state: "Running" }) },
  ] : [];
  f.traffic.set("spot", null);
  f.statuses.set(inst.instance_id, "Running");
  await f.run(NOON + 15 * MIN);
  const success = f.messages.filter((msg) => msg.title.includes("拉起成功"));
  assert.equal(success.length, 1);
  assert.match(success[0].message, /RequestId start-request-1/);
  assert.match(success[0].message, /云事件记录停机 420 秒/);
  assert.equal((await listPowerStates(f.store, "spot")).get(inst.id)?.confirmed_running_at, NOON + 15 * MIN);
  await f.run(NOON + 20 * MIN);
  assert.equal(f.messages.filter((msg) => msg.title.includes("拉起成功")).length, 1);
});

test("a definite API rejection and Missing produce failure results; timeout remains uncertain until the deadline", async (t) => {
  const f = await fixture(t);
  const rejected = await f.addAccount("reject");
  const timeout = await f.addAccount("timeout");
  const released = await f.addAccount("released");
  await f.run(NOON);
  for (const inst of [rejected, timeout, released]) f.statuses.set(inst.instance_id, "Stopped");
  f.hooks.start = (id) => {
    if (id === rejected.instance_id) {
      return Response.json({ Code: "OperationDenied.NoStock", RequestId: "reject-request" }, { status: 403 });
    }
    if (id === timeout.instance_id) throw new DOMException("synthetic timeout", "TimeoutError");
    return Response.json({ RequestId: "released-request" });
  };
  await f.run(NOON + 5 * MIN);
  assert.equal(f.count("StartInstance"), 3);
  const immediate = f.messages.filter((msg) => msg.title.includes("拉起失败"));
  assert.equal(immediate.length, 1);
  assert.match(immediate[0].message, /OperationDenied.NoStock.*RequestId reject-request/);
  f.statuses.set(released.instance_id, "Missing");
  await f.run(NOON + 10 * MIN);
  assert.ok(f.messages.some((msg) => msg.title.includes("拉起失败") && msg.message.includes("Missing")));
  assert.equal(f.messages.filter((msg) => msg.title.includes("未确认")).length, 0);
  await f.run(NOON + 15 * MIN);
  assert.equal(f.count("StartInstance"), 3);
  assert.equal(f.messages.filter((msg) => msg.title.includes("未确认")).length, 1);
});

test("known manual and scheduled stops are respected, and an old Stopped or non-Spot instance is skipped", async (t) => {
  const f = await fixture(t);
  const manual = await f.addAccount("manual");
  const telegram = await f.addAccount("telegram");
  const scheduled = await f.addAccount("scheduled", {}, { schedule_stop_hour: 12, schedule_start_hour: 14 });
  const old = await f.addAccount("old");
  const ordinary = await f.addAccount("ordinary");
  await f.store.upsertChannel({
    id: "synthetic-tg", name: "合成 Telegram", type: "telegram", source: "ui", enabled: 1, created_at: NOON,
    config_enc: await encryptSecret(JSON.stringify({ bot_token: "111:EXAMPLE", chat_id: "123" }), ENV.ADMIN_PASSWORD),
  });
  f.statuses.set(old.instance_id, "Stopped");
  await f.run(NOON);
  const cookie = await f.login();
  const response = await handleHttpRequest(new Request(`http://localhost/guard-test/api/instances/${manual.id}/action`, {
    method: "POST", headers: { cookie }, body: JSON.stringify({ action: "stop_charging" }),
  }), ENV, f.db);
  assert.equal(response.status, 200);
  const command = await handleTelegramUpdate({ message: { text: `/stop ${telegram.instance_id}`, chat: { id: 123 } } }, ENV, f.db);
  assert.equal(command.handled, true);
  f.statuses.set(ordinary.instance_id, "Stopped");
  await f.run(NOON + 65 * MIN);
  assert.equal(f.count("StartInstance"), 0);
  for (const inst of [manual, telegram, scheduled]) {
    assert.ok((await listPowerStates(f.store, inst.account_id)).get(inst.id)?.stop_source);
  }
  assert.equal((await f.store.listAuditLogs()).filter((row) => row.action === "spot_keepalive_unknown_stop").length, 1);
  await f.run(NOON + 120 * MIN);
  assert.equal(f.count("StartInstance"), 1);
  assert.equal((await listPowerStates(f.store, scheduled.account_id)).get(scheduled.id)?.stop_source, null);
});

test("overlapping manual and cron runs submit one keepalive request", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const inst = await f.addAccount("concurrent");
  await f.run(NOON);
  f.statuses.set(inst.instance_id, "Stopped");
  let didEnter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { didEnter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  f.hooks.start = async () => {
    didEnter();
    await released;
    return Response.json({ RequestId: "concurrent-start-request" });
  };
  const cron = f.run(NOON + 5 * MIN);
  await entered;
  try {
    const manual = await f.run(NOON + 5 * MIN, undefined, true);
    assert.equal(manual.reason, "lock_busy");
  } finally {
    release();
    await cron;
  }
  assert.equal(f.count("StartInstance"), 1);
});

test("D1 batching fits two monitored accounts and reserves the final log write under a tighter budget", async (t) => {
  const f = await fixture(t);
  await f.addAccount("d1-one", { enable_cloudmonitor: 1, enable_billing: 1 });
  await f.addAccount("d1-two", { enable_cloudmonitor: 1, enable_billing: 1 });
  const complete = await f.run(NOON, 50);
  assert.equal(complete.instancesChecked, 2);
  assert.equal(complete.budgetExhausted, false);
  assert.equal((await f.store.listRunsPaginated()).items[0].outcome, "complete");

  const partial = await f.run(NOON + 5 * MIN, 13);
  assert.equal(partial.budgetExhausted, true);
  const run = (await f.store.listRunsPaginated()).items[0];
  assert.equal(run.outcome, "partial_budget");
  assert.ok(run.finished !== null);
});

test("log search paginates all three categories, and the timezone setting validates and round-trips in backup", async (t) => {
  const f = await fixture(t);
  const cookie = await f.login();
  async function api(path: string, method = "GET", body?: object) {
    return handleHttpRequest(new Request("http://localhost/guard-test/api" + path, {
      method, headers: { cookie }, body: body && JSON.stringify(body),
    }), ENV, f.db);
  }
  for (let i = 0; i < 22; i++) {
    await f.store.recordRunImmediate("sample-" + i, NOON, NOON + 100, "complete", `排查 RequestId CASE_%-${i}`);
    await f.store.enqueueEvent("event-" + i, "合成通知", `排查 RequestId CASE_%`);
    await f.store.addAuditLog("test", "测试动作", "目标", `排查 RequestId CASE_%`);
  }
  await f.store.recordRunImmediate("other", NOON + 10, NOON + 30, "complete", "CASE_AX");
  for (const tab of ["runs", "events", "audits"]) {
    const result = await (await api(`/logs?tab=${tab}&page=99&q=case_%25`)).json() as { page: number; total: number; items: unknown[] };
    assert.equal(result.total, 22);
    assert.equal(result.page, 3);
    assert.equal(result.items.length, 2);
  }
  assert.equal((await api("/logs?q=" + "x".repeat(121))).status, 400);
  assert.equal((await api("/settings", "PUT", { display_time_zone: "No/Such_Zone" })).status, 400);
  assert.equal(await f.store.getSetting("display_time_zone"), null);
  assert.equal((await api("/settings", "PUT", { display_time_zone: "Europe/Berlin" })).status, 200);
  const backup = await (await api("/backup/export", "POST", { passphrase: "synthetic-backup" })).json() as { encrypted: string };
  assert.equal((await api("/settings", "PUT", { display_time_zone: "UTC" })).status, 200);
  assert.equal((await api("/backup/import", "POST", { ...backup, passphrase: "synthetic-backup" })).status, 200);
  assert.equal(await f.store.getSetting("display_time_zone"), "Europe/Berlin");
});

test("existing version 2 schema upgrades additively and retains history", async (t) => {
  const db = new SqliteAdapter(":memory:");
  t.after(() => db.close());
  for (const migration of ["0001_initial.sql", "0002_v11_enhancements.sql"]) {
    await db.exec(readFileSync(new URL("../migrations/" + migration, import.meta.url), "utf8"));
  }
  const store = new Store(db);
  await store.setSetting("_schema_version", "2");
  await store.addAuditLog("test", "prior", "synthetic", "history");
  const d1 = new D1Adapter(simulatedD1(db), 5);
  await ensureSchema(d1);
  await ensureSchema(d1);
  assert.equal(await store.getSetting("_schema_version"), "3");
  assert.equal((await store.listAuditLogs()).length, 1);
  assert.ok((await db.all<{ name: string }>("PRAGMA table_info(instance_power)")).some((col) => col.name === "attempt_id"));
});
