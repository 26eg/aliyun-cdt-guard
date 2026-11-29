import assert from "node:assert/strict";
import test from "node:test";
import {
  billingCycle,
  GB,
  isPollDue,
  poolOfRegion,
  shouldAutoResumeMonthly,
  shouldScheduledPowerAction,
  shouldStop,
  trafficPools,
} from "../src/policy.ts";

test("poolOfRegion and trafficPools aggregate overseas (incl. hk) vs mainland", () => {
  assert.equal(poolOfRegion("ap-northeast-1"), "overseas");
  assert.equal(poolOfRegion("cn-hongkong"), "overseas");
  assert.equal(poolOfRegion("cn-hangzhou"), "mainland");

  const res = trafficPools([
    { BusinessRegionId: "ap-northeast-1", Traffic: 150 * GB },
    { BusinessRegionId: "cn-hongkong", Traffic: 35 * GB },
    { BusinessRegionId: "cn-shenzhen", Traffic: 12 * GB },
  ]);
  assert.equal(res.overseasBytes, 185 * GB);
  assert.equal(res.mainlandBytes, 12 * GB);
});

test("isPollDue respects 1-60 minute intervals", () => {
  const base = Date.UTC(2026, 10, 10, 4, 0, 0);
  assert.equal(isPollDue(base, 5, null), true);
  assert.equal(isPollDue(base + 60_000, 5, base), false);
  assert.equal(isPollDue(base + 5 * 60_000, 5, base), true);
  assert.equal(isPollDue(base + 60_000, 1, base), true);
});

test("shouldStop enforces double-sample confirmation and UTC+8 month-start guard", () => {
  const normalNow = Date.UTC(2026, 10, 15, 10, 0, 0); // UTC+8 18:00 on day 15
  const cycle = billingCycle(normalNow);
  assert.equal(
    shouldStop({
      current: { bytes: 185 * GB, time: normalNow - 10_000, cycle },
      previous: { bytes: 181 * GB, time: normalNow - 310_000, cycle },
      now: normalNow,
      intervalMinutes: 5,
      thresholdBytes: 180 * GB,
      status: "Running",
      mode: "stop",
    }),
    true,
  );

  // Month-start guard: 2026-11-01 01:00 UTC+8 = 2026-10-31 17:00 UTC
  const monthStartNow = Date.UTC(2026, 9, 31, 17, 0, 0);
  const startCycle = billingCycle(monthStartNow);
  assert.equal(
    shouldStop({
      current: { bytes: 190 * GB, time: monthStartNow - 5_000, cycle: startCycle },
      previous: { bytes: 190 * GB, time: monthStartNow - 305_000, cycle: startCycle },
      now: monthStartNow,
      intervalMinutes: 5,
      thresholdBytes: 180 * GB,
      status: "Running",
      mode: "stop",
    }),
    false,
  );
});

test("shouldAutoResumeMonthly and shouldScheduledPowerAction", () => {
  // 2026-12-01 03:00 UTC+8 = 2026-11-30 19:00 UTC
  const dec1Morning = Date.UTC(2026, 10, 30, 19, 0, 0);
  assert.equal(
    shouldAutoResumeMonthly({
      now: dec1Morning,
      status: "Stopped",
      mode: "stop",
      autoResumeMonthly: true,
      currentPoolBytes: 100_000_000,
      lastCircuitBreakerCycle: "2026-11",
    }),
    true,
  );

  assert.equal(
    shouldScheduledPowerAction({
      now: dec1Morning, // UTC+8 hour = 3
      status: "Running",
      mode: "stop",
      scheduleStopHour: 3,
      scheduleStartHour: 8,
    }),
    "stop",
  );
});
