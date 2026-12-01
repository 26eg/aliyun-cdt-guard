import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleHttpRequest } from "../src/api.ts";
import type { RuntimeEnv } from "../src/config.ts";
import { SqliteAdapter } from "../src/db-sqlite.ts";
import { runCronTick } from "../src/monitor.ts";
import { GB } from "../src/policy.ts";
import { Store } from "../src/store.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

test("End-to-end SQLite monitor: multi-account, alert_only vs stop_charging, reconcile, and API", async (t) => {
  const db = new SqliteAdapter(":memory:");
  db.migrate(migrationsDir);

  const originalFetch = globalThis.fetch;
  const instanceStatuses: Record<string, string> = {
    "i-tokyo01": "Running",
    "i-hk02": "Running",
    "i-sg03": "Stopped",
  };
  const stopCalls: Array<{ instanceId: string; mode: string }> = [];
  const telegramMessages: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("cdt.aliyuncs.com")) {
      return new Response(
        JSON.stringify({
          Code: "OK",
          TrafficDetails: [
            { BusinessRegionId: "ap-northeast-1", Traffic: 185 * GB },
            { BusinessRegionId: "cn-hangzhou", Traffic: 2 * GB },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("ecs.")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const action = params.get("Action");
      if (action === "DescribeInstances") {
        const rawIds = params.get("InstanceIds");
        const regionId = params.get("RegionId");
        const list = rawIds
          ? (JSON.parse(rawIds) as string[]).map((id) => ({
              InstanceId: id,
              InstanceName: id,
              Status: instanceStatuses[id] ?? "Running",
              PublicIpAddress: { IpAddress: ["203.0.113.10"] },
            }))
          : regionId === "ap-southeast-1"
            ? [{ InstanceId: "i-sg03", InstanceName: "SG-Auto", Status: "Stopped", PublicIpAddress: { IpAddress: [] } }]
            : [];
        return new Response(
          JSON.stringify({
            Code: "OK",
            Instances: { Instance: list },
          }),
          { status: 200 },
        );
      }
      if (action === "StopInstance") {
        const id = params.get("InstanceId") || "";
        stopCalls.push({
          instanceId: id,
          mode: params.get("StoppedMode") || "",
        });
        instanceStatuses[id] = "Stopped";
        return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
      }
    }
    if (url.includes("metrics.")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const action = params.get("Action");
      if (action === "DescribeMetricList") {
        const end = Number(params.get("EndTime") || Date.now());
        return new Response(
          JSON.stringify({
            Code: "OK",
            Datapoints: JSON.stringify([{ timestamp: end - 30_000, Average: 5_000_000 }]),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Code: "OK", SystemEvents: { SystemEvent: [] } }), { status: 200 });
    }
    if (url.includes("api.telegram.org")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) telegramMessages.push(body.text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ Code: "OK" }), { status: 200 });
  }) as typeof fetch;

  try {
    const env: RuntimeEnv = {
      ADMIN_PASSWORD: "AdminSecret!23",
      ADMIN_PATH: "/guard-secret",
      MODE: "stop",
      ALIYUN_SITE: "intl",
      ALIYUN_KEY_ID: "synthetic-access-key",
      ALIYUN_KEY_SECRET: "TestSecretValue5678",
      ECS_REGION: "ap-northeast-1",
      ECS_INSTANCE_ID: "i-tokyo01",
      STOP_POLICY: "stop_charging",
      POLL_INTERVAL_MINUTES: "5",
      TELEGRAM_BOT_TOKEN: "111:AAA",
      TELEGRAM_CHAT_ID: "222",
    };

    const t1 = Date.UTC(2026, 10, 15, 4, 0, 0); // UTC+8 12:00
    const res1 = await runCronTick(env, db, t1, t1, { subrequestLimit: null, clock: () => t1 });
    assert.equal(res1.skipped, false);
    assert.equal(res1.accountsChecked, 1);
    assert.equal(stopCalls.length, 0); // First sample only, needs second confirmation

    // Add a second instance with alert_only policy via store
    const store = new Store(db);
    await store.upsertInstance({
      id: "env-default:cn-hongkong:i-hk02",
      account_id: "env-default",
      region: "cn-hongkong",
      instance_id: "i-hk02",
      name: "HK-AlertOnly",
      raw_name: null,
      pool: "overseas",
      stop_policy: "alert_only",
      auto_resume_monthly: 0,
      spot_keepalive: 0,
      schedule_stop_hour: null,
      schedule_start_hour: null,
      rate_warn_mbps: 18,
      last_status: null,
      last_public_ip: null,
      last_public_ipv6: null,
      last_rate_mbps: null,
      last_checked_at: null,
      enabled: 1,
      source: "ui",
    });

    // Tick 2 min later: should be skipped due to 5-min poll interval
    const tSkip = t1 + 2 * 60_000;
    const resSkip = await runCronTick(env, db, tSkip, tSkip, { subrequestLimit: null, clock: () => tSkip });
    assert.equal(resSkip.skipped, true);

    // Tick 5 min later: second sample >= 180GB -> triggers StopCharging ONLY for i-tokyo01, NOT i-hk02
    const t2 = t1 + 5 * 60_000;
    const res2 = await runCronTick(env, db, t2, t2, { subrequestLimit: null, clock: () => t2 });
    assert.equal(res2.skipped, false);
    assert.deepEqual(stopCalls, [{ instanceId: "i-tokyo01", mode: "StopCharging" }]);
    assert.ok(telegramMessages.some((m) => m.includes("StopCharging")));
    assert.ok(telegramMessages.some((m) => m.includes("仅提醒")));

    // Login via REST API and inspect overview (verify secrets are masked)
    t.mock.method(Date, "now", () => t2);
    const loginRes = await handleHttpRequest(
      new Request("http://127.0.0.1:8787/guard-secret/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "AdminSecret!23" }),
      }),
      env,
      db,
    );
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];

    const ovRes = await handleHttpRequest(
      new Request("http://127.0.0.1:8787/guard-secret/api/overview", {
        headers: { cookie },
      }),
      env,
      db,
    );
    assert.equal(ovRes.status, 200);
    const ovText = await ovRes.text();
    assert.equal(ovText.includes("TestSecretValue5678"), false);
    assert.equal(ovText.includes("111:AAA"), false);
    const ovJson = JSON.parse(ovText) as {
      accounts: Array<{ mode: string; overseas: { bytes: number } }>;
      instances: Array<{ instance_id: string; stop_policy: string }>;
    };
    assert.equal(ovJson.accounts[0].overseas.bytes, 185 * GB);
    assert.equal(ovJson.instances.length, 3); // i-tokyo01 + i-hk02 + auto-discovered i-sg03
    assert.ok(ovJson.instances.some((i) => i.instance_id === "i-sg03"));

    // Edit account mode & instance policy via PUT APIs
    const putAccRes = await handleHttpRequest(
      new Request("http://127.0.0.1:8787/guard-secret/api/accounts/env-default", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ mode: "readonly" }),
      }),
      env,
      db,
    );
    assert.equal(putAccRes.status, 200);

    const putInstRes = await handleHttpRequest(
      new Request("http://127.0.0.1:8787/guard-secret/api/instances/env-default:cn-hongkong:i-hk02", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ stop_policy: "stop_charging" }),
      }),
      env,
      db,
    );
    assert.equal(putInstRes.status, 200);

    const ov2Res = await handleHttpRequest(
      new Request("http://127.0.0.1:8787/guard-secret/api/overview", { headers: { cookie } }),
      env,
      db,
    );
    const ov2Json = (await ov2Res.json()) as typeof ovJson;
    assert.equal(ov2Json.accounts[0].mode, "readonly");
    assert.equal(ov2Json.instances.find((i) => i.instance_id === "i-hk02")?.stop_policy, "stop_charging");
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
