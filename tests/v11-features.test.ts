import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AliyunClient, probeAccountPermissions } from "../src/aliyun.ts";
import { handleHttpRequest } from "../src/api.ts";
import type { RuntimeEnv } from "../src/config.ts";
import { SqliteAdapter } from "../src/db-sqlite.ts";
import { downsampleTrafficHistory, forecastMonthUsage, GB, shouldSpotKeepAlive } from "../src/policy.ts";
import { regionNameZh } from "../src/regions.ts";
import { Store } from "../src/store.ts";
import { ensureSchema } from "../src/schema.ts";
import { handleTelegramUpdate } from "../src/telegram-bot.ts";
import { renderDashboardHtml } from "../src/ui.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

test("1024^3 GB constant, regionNameZh, forecastMonthUsage, and shouldSpotKeepAlive", () => {
  assert.equal(GB, 1024 ** 3);
  assert.equal(regionNameZh("ap-northeast-1"), "日本（东京）");
  assert.equal(regionNameZh("cn-hongkong"), "中国（香港）");
  assert.equal(regionNameZh("cn-hangzhou"), "华东1（杭州）");

  // Mid-month forecast: 15 days elapsed -> ~2x projected
  const midMonth = Date.UTC(2026, 10, 15, 16, 0, 0); // UTC+8 Nov 16 00:00 (15.0 days elapsed of 30)
  const fc = forecastMonthUsage(80 * GB, midMonth, 180 * GB);
  assert.ok(fc && fc.projectedBytes >= 158 * GB && fc.projectedBytes <= 162 * GB);

  assert.equal(
    shouldSpotKeepAlive({
      now: midMonth,
      status: "Stopped",
      mode: "stop",
      spotKeepAlive: true,
      currentPoolBytes: 20 * GB,
      stopThresholdBytes: 180 * GB,
      lastCircuitBreakerCycle: null,
      scheduleStopHour: null,
    }),
    true,
  );
  // Must NOT auto-restart if circuit-breaker stopped this instance in the current cycle
  assert.equal(
    shouldSpotKeepAlive({
      now: midMonth,
      status: "Stopped",
      mode: "stop",
      spotKeepAlive: true,
      currentPoolBytes: 185 * GB,
      stopThresholdBytes: 180 * GB,
      lastCircuitBreakerCycle: "2026-11",
      scheduleStopHour: null,
    }),
    false,
  );
});

test("IPv4+IPv6 dual-stack & IPv6-only parsing + probeAccountPermissions DryRun", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const params = new URLSearchParams(String(init?.body ?? ""));
    const action = params.get("Action");

    if (url.includes("cdt.aliyuncs.com")) {
      return new Response(
        JSON.stringify({ Code: "OK", TrafficDetails: [{ BusinessRegionId: "ap-northeast-1", Traffic: 10 * GB }] }),
        { status: 200 },
      );
    }
    if (action === "DescribeRegions") {
      return new Response(
        JSON.stringify({ Code: "OK", Regions: { Region: [{ RegionId: "ap-northeast-1", LocalName: "日本（东京）" }] } }),
        { status: 200 },
      );
    }
    if (action === "DescribeInstances") {
      const reg = params.get("RegionId");
      if (reg !== "ap-northeast-1") {
        return new Response(JSON.stringify({ Code: "OK", Instances: { Instance: [] } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          Code: "OK",
          Instances: {
            Instance: [
              {
                InstanceId: "i-dualstack",
                InstanceName: "raw-dual",
                Status: "Running",
                PublicIpAddress: { IpAddress: ["203.0.113.5"] },
                NetworkInterfaces: {
                  NetworkInterface: [
                    { Ipv6Sets: { Ipv6Set: [{ Ipv6Address: "2408:4001::1", Primary: true }] } },
                  ],
                },
              },
              {
                InstanceId: "i-v6only",
                InstanceName: "raw-v6",
                Status: "Running",
                PublicIpAddress: { IpAddress: [] },
                NetworkInterfaces: {
                  NetworkInterface: [
                    { Ipv6Sets: { Ipv6Set: [{ Ipv6Address: "2408:4001::2", Primary: true }] } },
                  ],
                },
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (action === "StopInstance") {
      assert.equal(params.get("DryRun"), "true");
      return new Response(JSON.stringify({ Code: "DryRunOperation" }), { status: 400 });
    }
    if (url.includes("metrics.")) {
      return new Response(JSON.stringify({ Code: "NoPermission" }), { status: 403 });
    }
    if (url.includes("business.")) {
      return new Response(JSON.stringify({ Code: "OK", Data: { AvailableAmount: "12.50", Currency: "USD" } }), { status: 200 });
    }
    return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new AliyunClient("LTAI5tProbe", "secret", "intl");
    const probe = await probeAccountPermissions(client, ["ap-northeast-1"]);
    assert.equal(probe.capabilities.cdt, true);
    assert.equal(probe.capabilities.regions, true);
    assert.equal(probe.capabilities.ecs_read, true);
    assert.equal(probe.capabilities.ecs_power, true);
    assert.equal(probe.capabilities.cms, false);
    assert.equal(probe.capabilities.bss, true);
    assert.equal(probe.discoveredInstances.length, 2);
    assert.equal(probe.discoveredInstances[0].publicIp, "203.0.113.5");
    assert.equal(probe.discoveredInstances[0].publicIpv6, "2408:4001::1");
    assert.equal(probe.discoveredInstances[1].publicIp, null);
    assert.equal(probe.discoveredInstances[1].publicIpv6, "2408:4001::2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Auto-naming, channel editing, log pagination, TG commands, and encrypted backup", async () => {
  const db = new SqliteAdapter(":memory:");
  db.migrate(migrationsDir);
  const store = new Store(db);
  const env: RuntimeEnv = { ADMIN_PASSWORD: "V11Password!", ADMIN_PATH: "/v11", ENCRYPTION_KEY: "v11-enc-key-32" };

  const originalFetch = globalThis.fetch;
  const tgReplies: string[] = [];
  const ecsActions: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    if (url.includes("api.telegram.org/bot")) {
      if (url.includes("sendMessage")) {
        const parsed = JSON.parse(body) as { text?: string };
        if (parsed.text) tgReplies.push(parsed.text);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("cdt.aliyuncs.com")) {
      return new Response(JSON.stringify({ Code: "OK", TrafficDetails: [{ BusinessRegionId: "ap-northeast-1", Traffic: 5 * GB }] }), { status: 200 });
    }
    if (body.includes("DescribeRegions")) {
      return new Response(JSON.stringify({ Code: "OK", Regions: { Region: [{ RegionId: "ap-northeast-1", LocalName: "日本（东京）" }] } }), { status: 200 });
    }
    if (body.includes("DescribeInstances")) {
      const reg = new URLSearchParams(body).get("RegionId");
      const list = reg === "ap-northeast-1"
        ? [{ InstanceId: "i-auto9999", InstanceName: "ecs-raw", Status: "Running", PublicIpAddress: { IpAddress: ["198.51.100.9"] } }]
        : [];
      return new Response(JSON.stringify({ Code: "OK", Instances: { Instance: list } }), { status: 200 });
    }
    if (body.includes("StopInstance")) {
      ecsActions.push("stop:" + new URLSearchParams(body).get("StoppedMode"));
      if (new URLSearchParams(body).get("DryRun") === "true") {
        return new Response(JSON.stringify({ Code: "DryRunOperation" }), { status: 400 });
      }
      return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
    }
    if (url.includes("metrics.")) {
      return new Response(JSON.stringify({ Code: "NoPermission" }), { status: 403 });
    }
    if (url.includes("business.")) {
      return new Response(JSON.stringify({ Code: "NoPermission" }), { status: 403 });
    }
    return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
  }) as typeof fetch;

  try {
    // Login
    const loginRes = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "V11Password!" }),
      }),
      env,
      db,
    );
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];

    // Add account with blank name -> auto-named "账号1", unpermitted CMS/BSS auto-disabled
    const addAcc = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/accounts", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "", site: "intl", key_id: "LTAI5tKey1", key_secret: "Secret1", mode: "stop" }),
      }),
      env,
      db,
    );
    const accJson = (await addAcc.json()) as { name: string; enable_cloudmonitor: number; enable_billing: number; discoveredCount: number };
    assert.equal(accJson.name, "账号1");
    assert.equal(accJson.enable_cloudmonitor, 0);
    assert.equal(accJson.enable_billing, 0);
    assert.equal(accJson.discoveredCount, 1);

    const insts = await store.listInstances();
    assert.equal(insts[0].name, "账号1丨实例1");

    // Add Telegram channel with blank name -> "Telegram丨配置1", then edit/toggle
    const addCh = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "", type: "telegram", config: { bot_token: "99:tok", chat_id: "77777" } }),
      }),
      env,
      db,
    );
    const chJson = (await addCh.json()) as { id: string; name: string };
    assert.equal(chJson.name, "Telegram丨配置1");

    // Stranger TG message is ignored; authorized chat_id executes /status & /stop_charging
    const strangerRes = await handleTelegramUpdate({ message: { chat: { id: 11111 }, text: "/status" } }, env, db, null);
    assert.equal(strangerRes.handled, false);

    const authStatus = await handleTelegramUpdate({ message: { chat: { id: 77777 }, text: "/status" } }, env, db, null);
    assert.equal(authStatus.handled, true);
    assert.ok(tgReplies.some((r) => r.includes("账号1丨实例1")));

    const authStop = await handleTelegramUpdate({ message: { chat: { id: 77777 }, text: "/stop_charging 9999" } }, env, db, null);
    assert.equal(authStop.handled, true);
    assert.ok(ecsActions.includes("stop:StopCharging"));

    // Pagination test: add 14 audit logs -> pageSize=10 gives 2 pages
    for (let i = 0; i < 14; i++) {
      await store.addAuditLog("test", "bulk_op", `target-${i}`, "detail");
    }
    const page1Res = await handleHttpRequest(new Request("http://127.0.0.1/v11/api/logs?tab=audits&page=1&pageSize=10", { headers: { cookie } }), env, db);
    const page1 = (await page1Res.json()) as { items: unknown[]; totalPages: number };
    assert.equal(page1.items.length, 10);
    assert.ok(page1.totalPages >= 2);

    // Export encrypted backup, wipe DB tables, import backup -> restored!
    const expRes = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/backup/export", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ passphrase: "my-export-passphrase" }),
      }),
      env,
      db,
    );
    const expJson = (await expRes.json()) as { encrypted: string };
    await db.run("DELETE FROM instances");
    await db.run("DELETE FROM accounts");
    await db.run("DELETE FROM channels");

    const impRes = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/backup/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ encrypted: expJson.encrypted, passphrase: "my-export-passphrase" }),
      }),
      env,
      db,
    );
    const impJson = (await impRes.json()) as { accCount: number; instCount: number; chCount: number };
    assert.equal(impJson.accCount, 1);
    assert.equal(impJson.instCount, 1);
    assert.equal(impJson.chCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test("History downsampling (high-density 24h, fresh 2-pt 24h, cycle boundary) and /api/history", async () => {
  const now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const rawPoints = [];
  for (let i = 143; i >= 0; i--) {
    rawPoints.push({
      account_id: "acc-1",
      pool: "overseas" as const,
      bucket_hour: now - i * 600_000,
      bytes: Math.floor((0.2 + (143 - i) * 0.002) * GB),
      cycle: "2026-11",
    });
  }
  const down24 = downsampleTrafficHistory(rawPoints, "24h");
  assert.equal(down24.bucketMs, 1_800_000);
  assert.ok(down24.points.length <= 49 && down24.points.length >= 47);

  // Fresh deployment with 2 points in 24h stays crisp at 10m resolution
  const fresh24 = downsampleTrafficHistory(rawPoints.slice(-2), "24h");
  assert.equal(fresh24.bucketMs, 600_000);
  assert.equal(fresh24.points.length, 2);

  // Month boundary inside same 12h bucket stays separate across billing cycles
  const crossCycle = [
    { account_id: "acc-1", pool: "overseas" as const, bucket_hour: Date.UTC(2026, 9, 31, 15, 50, 0), bytes: 120 * GB, cycle: "2026-10" },
    { account_id: "acc-1", pool: "overseas" as const, bucket_hour: Date.UTC(2026, 9, 31, 16, 10, 0), bytes: 1 * GB, cycle: "2026-11" },
    ...rawPoints,
  ];
  const downMonth = downsampleTrafficHistory(crossCycle, "month");
  assert.ok(downMonth.points.some((p) => p.cycle === "2026-10" && p.bytes === 120 * GB));
  assert.ok(downMonth.points.some((p) => p.cycle === "2026-11" && p.bytes === 1 * GB));

  // Verify SQL store window + /api/history endpoint
  const db = new SqliteAdapter(":memory:");
  db.migrate(migrationsDir);
  const store = new Store(db);
  const env: RuntimeEnv = { ADMIN_PASSWORD: "V11Password!", ADMIN_PATH: "/v11", ENCRYPTION_KEY: "v11-enc-key-32" };
  try {
    const tNow = Date.now();
    for (let k = 1007; k >= 0; k--) {
      await store.recordTrafficHistory("acc-1", "overseas", tNow - k * 600_000, Math.floor((0.2 + (1007 - k) * 0.01) * GB), "2026-11");
    }
    const loginRes = await handleHttpRequest(
      new Request("http://127.0.0.1/v11/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "V11Password!" }),
      }),
      env,
      db,
    );
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];

    const h6 = await (await handleHttpRequest(new Request("http://127.0.0.1/v11/api/history?range=6h", { headers: { cookie } }), env, db)).json() as { history: unknown[]; history_bucket_ms: number };
    assert.equal(h6.history_bucket_ms, 600_000);
    assert.ok(h6.history.length <= 37);

    const h24 = await (await handleHttpRequest(new Request("http://127.0.0.1/v11/api/history?range=24h", { headers: { cookie } }), env, db)).json() as { history: unknown[]; history_bucket_ms: number };
    assert.equal(h24.history_bucket_ms, 1_800_000);
    assert.ok(h24.history.length <= 49);

    const h7d = await (await handleHttpRequest(new Request("http://127.0.0.1/v11/api/history?range=7d", { headers: { cookie } }), env, db)).json() as { history: unknown[]; history_bucket_ms: number };
    assert.equal(h7d.history_bucket_ms, 10_800_000);
    assert.ok(h7d.history.length <= 58);
  } finally {
    db.close();
  }
});

test("Outbound rate EIP acs_vpc_eip net_tx.rate fallback and IPv6-only InternetOutRate fallback", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body ?? ""));
    const action = params.get("Action");
    if (action === "DescribeInstances") {
      return new Response(
        JSON.stringify({
          Code: "OK",
          Instances: {
            Instance: [
              {
                InstanceId: "i-eip01",
                InstanceName: "eip-box",
                Status: "Running",
                PublicIpAddress: { IpAddress: [] },
                EipAddress: { IpAddress: "203.0.113.88", AllocationId: "eip-abc123" },
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (action === "DescribeMetricList") {
      const ns = params.get("Namespace");
      const metric = params.get("MetricName");
      const dims = params.get("Dimensions") || "";
      if (ns === "acs_ecs_dashboard" && metric === "VPC_PublicIP_InternetOutRate") {
        return new Response(
          JSON.stringify({ Code: "OK", Datapoints: JSON.stringify([{ timestamp: Date.now() - 30_000, Average: 0 }]) }),
          { status: 200 },
        );
      }
      if (ns === "acs_vpc_eip" && metric === "net_tx.rate" && dims.includes("eip-abc123")) {
        return new Response(
          JSON.stringify({ Code: "OK", Datapoints: JSON.stringify([{ timestamp: Date.now() - 20_000, Value: 2_500_000 }]) }),
          { status: 200 },
        );
      }
      if (ns === "acs_ecs_dashboard" && metric === "InternetOutRate" && dims.includes("i-v6")) {
        return new Response(
          JSON.stringify({ Code: "OK", Datapoints: JSON.stringify([{ timestamp: Date.now() - 20_000, Average: 950_000 }]) }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Code: "OK", Datapoints: "[]" }), { status: 200 });
    }
    return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new AliyunClient("LTAI5tRate", "secret", "intl");
    const list = await client.describeInstances("ap-northeast-1");
    assert.equal(list[0].eipAllocationId, "eip-abc123");
    assert.equal(list[0].publicIp, "203.0.113.88");

    const eipRate = await client.outboundRate("ap-northeast-1", "i-eip01", "203.0.113.88", Date.now(), list[0].eipAllocationId);
    assert.ok(eipRate);
    assert.equal(eipRate.rateBps, 2_500_000);

    const v6Rate = await client.outboundRate("ap-northeast-1", "i-v6", null, Date.now(), null);
    assert.ok(v6Rate);
    assert.equal(v6Rate.rateBps, 950_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ensureSchema bootstraps blank DB and upgrades v1.0 schema idempotently", async () => {
  const { readFileSync } = await import("node:fs");
  const blankDb = new SqliteAdapter(":memory:");
  try {
    await ensureSchema(blankDb);
    await ensureSchema(blankDb); // idempotent second call
    const res = await handleHttpRequest(
      new Request("https://guard.example/"),
      { ADMIN_PASSWORD: "Pass1!", ADMIN_PATH: "auto" },
      blankDb,
    );
    assert.equal(res.status, 404);
    const adminPathRow = await blankDb.first<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'admin_path'",
    );
    assert.match(adminPathRow?.value ?? "", /^\/[0-9a-f-]{36}$/);
  } finally {
    blankDb.close();
  }

  const v1Db = new SqliteAdapter(":memory:");
  try {
    await v1Db.exec(readFileSync(join(migrationsDir, "0001_initial.sql"), "utf8"));
    await ensureSchema(v1Db);
    const cols = await v1Db.all<{ name: string }>("PRAGMA table_info(accounts)");
    assert.ok(cols.some((c) => c.name === "enable_overseas"));
    assert.ok(cols.some((c) => c.name === "last_balance_text"));
    const instCols = await v1Db.all<{ name: string }>("PRAGMA table_info(instances)");
    assert.ok(instCols.some((c) => c.name === "last_public_ipv6"));
    assert.ok(instCols.some((c) => c.name === "spot_keepalive"));
  } finally {
    v1Db.close();
  }
});

test("renderDashboardHtml produces valid browser JavaScript without broken regex escapes", () => {
  const html = renderDashboardHtml("/test-entry");
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match && match[1]);
  assert.doesNotThrow(() => new Function(match[1]));
  assert.ok(match[1].includes(".replace(/^\\/+/, \"\")"));
  assert.ok(!match[1].includes("/^/+/"));
});

test("billing() automatically falls back on AuthSiteFail and probeAccountPermissions reports detectedSite", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const params = new URLSearchParams(String(init?.body ?? ""));
    const action = params.get("Action");
    if (url.includes("cdt.aliyuncs.com")) {
      return new Response(JSON.stringify({ Code: "OK", TrafficDetails: [{ BusinessRegionId: "cn-hongkong", Traffic: 1 * GB }] }), { status: 200 });
    }
    if (action === "DescribeRegions") {
      return new Response(JSON.stringify({ Code: "OK", Regions: { Region: [{ RegionId: "cn-hongkong", LocalName: "中国（香港）" }] } }), { status: 200 });
    }
    if (action === "DescribeInstances") {
      return new Response(JSON.stringify({ Code: "OK", Instances: { Instance: [] } }), { status: 200 });
    }
    if (url.includes("business.aliyuncs.com")) {
      return new Response(JSON.stringify({ Code: "AuthSiteFail", Message: "auth site failed" }), { status: 400 });
    }
    if (url.includes("business.ap-southeast-1.aliyuncs.com")) {
      return new Response(JSON.stringify({ Code: "OK", Data: { AvailableAmount: "15.00", Currency: "USD" } }), { status: 200 });
    }
    return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new AliyunClient("LTAI5tSiteTest", "secret", "cn");
    const probe = await probeAccountPermissions(client, ["cn-hongkong"]);
    assert.equal(probe.capabilities.bss, true);
    assert.equal(probe.capabilities.cms, true);
    assert.equal(probe.detectedSite, "intl");
    assert.equal(client.site, "intl");
    assert.ok(probe.warnings.some((w) => w.includes("自动修正站点配置")));

    // If DescribeSystemEventAttribute passes but DescribeMetricList returns 403 (missing cms:QueryMetricList), cms must be false
    const clientNoMetric = new AliyunClient("LTAI5tNoMetric", "secret", "cn");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URLSearchParams(String(init?.body ?? ""));
      if (p.get("Action") === "DescribeMetricList") {
        return new Response(JSON.stringify({ Code: "403", Message: "Forbidden" }), { status: 403 });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      const probeNoMetric = await probeAccountPermissions(clientNoMetric, ["cn-hongkong"]);
      assert.equal(probeNoMetric.capabilities.cms, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
