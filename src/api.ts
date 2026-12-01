import { AliyunClient, getRequestId, probeAccountPermissions, type AccountCapabilities } from "./aliyun.ts";
import { cdtStateKeys, currentCdtStatus, currentTraffic, readAccountCdtState } from "./cdt.ts";
import {
  bootstrapFromEnv,
  getDailyReportHourUtc8,
  getLogRetentionDays,
  getMasterSecret,
  getPollIntervalMinutes,
  normalizeAdminPath,
  resolveAdminPath,
  type RuntimeEnv,
} from "./config.ts";
import { decryptSecret, encryptSecret, maskSecret, signToken, timingSafeEqual, verifyToken } from "./crypto.ts";
import type { Db } from "./db.ts";
import { getRegionCatalogForAccount, runCronTick } from "./monitor.ts";
import { maskChannelConfig, sendNotification } from "./notify.ts";
import {
  billingCycle,
  forecastMonthUsage,
  GB,
  normalizeHistoryRange,
  poolOfRegion,
  type AccountMode,
  type AccountSite,
  type StopPolicy,
} from "./policy.ts";
import { startWithIntent, stopWithIntent } from "./power.ts";
import { getFallbackRegions, normalizeRegionCatalog, type RegionInfo } from "./regions.ts";
import { Store, type AccountRow, type ChannelRow, type ChannelType, type InstanceRow } from "./store.ts";
import { handleTelegramUpdate, registerTelegramWebhook } from "./telegram-bot.ts";
import { BILLING_TIME_ZONE, normalizeDisplayTimeZone } from "./time.ts";
import { renderDashboardHtml } from "./ui.ts";

const COOKIE_NAME = "cdt_guard_session";

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function buildSessionCookie(value: string, path: string, secure: boolean, maxAge: number): string {
  const cookiePath = path === "/" ? "/" : path;
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(value)}`, `Path=${cookiePath}`, "HttpOnly", "SameSite=Strict", `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const parsed = await request.json();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_json_body");
  }
  return parsed as Record<string, unknown>;
}

function clientKey(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "local"
  );
}

function safeParseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function handleHttpRequest(
  request: Request,
  env: RuntimeEnv,
  db: Db,
  options: { subrequestLimit?: number | null } = {},
): Promise<Response> {
  const adminPassword = env.ADMIN_PASSWORD?.trim();
  if (!adminPassword) {
    return new Response("Not Found", { status: 404 });
  }

  const store = new Store(db);
  const master = getMasterSecret(env);
  const resolvedPath = await resolveAdminPath(env, store);
  const adminPath = resolvedPath.path;

  const url = new URL(request.url);
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const isRoot = adminPath === "/";

  const isUiRoute = pathname === adminPath;
  const apiPrefix = isRoot ? "/api/" : `${adminPath}/api/`;
  const isApiRoute = pathname.startsWith(apiPrefix);

  if (!isUiRoute && !isApiRoute) {
    return new Response("Not Found", { status: 404 });
  }

  if (isUiRoute && request.method === "GET") {
    return new Response(renderDashboardHtml(adminPath), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (!isApiRoute) {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const subPath = pathname.slice(isRoot ? 0 : adminPath.length);
  const isHttps = url.protocol === "https:";
  const now = Date.now();

  // Telegram Bot Webhook endpoint (authenticated by secret_token + chat_id whitelist)
  if (subPath === "/api/tg-webhook" && request.method === "POST") {
    const expectedSecret = await store.getSetting("tg_webhook_secret");
    const gotSecret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (!expectedSecret || !(await timingSafeEqual(gotSecret, expectedSecret))) {
      return json({ error: "unauthorized" }, 401);
    }
    try {
      const update = await readJsonBody(request);
      const res = await handleTelegramUpdate(update, env, db, options.subrequestLimit ?? 40);
      return json({ ok: true, handled: res.handled });
    } catch {
      return json({ error: "invalid_update" }, 400);
    }
  }

  if (subPath === "/api/auth/login" && request.method === "POST") {
    const cKey = clientKey(request);
    if (await store.isAuthLocked(cKey, now)) {
      return json({ error: "登录失败次数过多，请 15 分钟后再试" }, 429);
    }
    try {
      const body = await readJsonBody(request);
      const pwd = String(body.password ?? "");
      if (!(await timingSafeEqual(pwd, adminPassword))) {
        await store.recordAuthFailure(cKey, now);
        return json({ error: "密码错误" }, 401);
      }
      await store.clearAuthFailures(cKey);
      const token = await signToken({ role: "admin", exp: now + 86400_000 }, master);
      return json(
        { ok: true },
        200,
        { "set-cookie": buildSessionCookie(token, adminPath, isHttps, 86400) },
      );
    } catch {
      return json({ error: "请求格式错误" }, 400);
    }
  }

  if (subPath === "/api/auth/logout" && request.method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": buildSessionCookie("", adminPath, isHttps, 0) });
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  const sessionToken = cookies[COOKIE_NAME];
  const session = sessionToken ? await verifyToken(sessionToken, master) : null;
  if (!session) {
    return json({ error: "unauthorized" }, 401);
  }

  if (subPath === "/api/auth/me" && request.method === "GET") {
    return json({ ok: true, role: session.role });
  }

  if (!(await store.getState("env_bootstrapped"))) {
    await bootstrapFromEnv(env, store);
    await store.putState("env_bootstrapped", true);
  }

  if (subPath === "/api/overview" && request.method === "GET") {
    const accounts = await store.listAccounts();
    const instances = await store.listInstances();
    const channels = await store.listChannels();
    const pollInterval = await getPollIntervalMinutes(env, store);
    const reportHour = await getDailyReportHourUtc8(env, store);
    const retentionDays = await getLogRetentionDays(store);
    const historyRange = normalizeHistoryRange(url.searchParams.get("range"));
    const hist = await store.listTrafficHistoryWindow(historyRange, now);
    const tgCommandsEnabled = (await store.getSetting("tg_commands_enabled")) === "1";
    const displayTimeZone = normalizeDisplayTimeZone(await store.getSetting("display_time_zone")) ?? BILLING_TIME_ZONE;

    const intlCache = await store.getState<{ regions: RegionInfo[] }>("regions-cache:intl");
    const cnCache = await store.getState<{ regions: RegionInfo[] }>("regions-cache:cn");
    const regionsCatalog = intlCache?.regions ?? cnCache?.regions ?? getFallbackRegions();

    const cycle = billingCycle(now);
    const trafficStates = await store.getStates(accounts.flatMap((account) => cdtStateKeys(account.id)));
    const accountsWithTraffic = accounts.map((acc) => {
      const traffic = readAccountCdtState(trafficStates, acc.id);
      const overseas = currentTraffic(traffic, "overseas", cycle);
      const mainland = currentTraffic(traffic, "mainland", cycle);
      const overseasStatus = currentCdtStatus(traffic, "overseas", cycle);
      const mainlandStatus = currentCdtStatus(traffic, "mainland", cycle);
      return {
        id: acc.id,
        name: acc.name,
        site: acc.site,
        key_id_masked: maskSecret(acc.key_id),
        mode: acc.mode,
        overseas_quota_gb: acc.overseas_quota_gb,
        overseas_warn_gb: acc.overseas_warn_gb,
        overseas_stop_gb: acc.overseas_stop_gb,
        mainland_quota_gb: acc.mainland_quota_gb,
        mainland_warn_gb: acc.mainland_warn_gb,
        mainland_stop_gb: acc.mainland_stop_gb,
        enable_overseas: acc.enable_overseas,
        enable_mainland: acc.enable_mainland,
        enable_cloudmonitor: acc.enable_cloudmonitor,
        enable_billing: acc.enable_billing,
        capabilities: safeParseJson<AccountCapabilities>(acc.capabilities_json),
        last_balance_text: acc.last_balance_text,
        last_bill_text: traffic.bills?.billCycle === cycle ? acc.last_bill_text : null,
        enabled: acc.enabled,
        source: acc.source,
        overseas,
        mainland,
        last_valid_traffic: traffic.lastValid,
        cdt: { overseas: overseasStatus, mainland: mainlandStatus },
        overseas_forecast: overseas && overseasStatus?.code === "ok"
          ? forecastMonthUsage(overseas.bytes, now, acc.overseas_stop_gb * GB) : null,
        mainland_forecast: mainland && mainlandStatus?.code === "ok"
          ? forecastMonthUsage(mainland.bytes, now, acc.mainland_stop_gb * GB) : null,
      };
    });

    const maskedChannels = await Promise.all(
      channels.map(async (ch) => {
        let masked: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(await decryptSecret(ch.config_enc, master)) as Record<string, unknown>;
          masked = maskChannelConfig(ch.type, parsed);
        } catch {
          masked = { error: "decrypt_failed" };
        }
        return {
          id: ch.id,
          name: ch.name,
          type: ch.type,
          enabled: ch.enabled,
          source: ch.source,
          config_masked: masked,
        };
      }),
    );

    return json({
      accounts: accountsWithTraffic,
      instances,
      channels: maskedChannels,
      history: hist.points,
      history_range: hist.range,
      history_bucket_ms: hist.bucketMs,
      billing_cycle: cycle,
      regions_catalog: regionsCatalog,
      settings: {
        poll_interval_minutes: pollInterval,
        daily_report_hour_utc8: reportHour,
        log_retention_days: retentionDays,
        tg_commands_enabled: tgCommandsEnabled,
        display_time_zone: displayTimeZone,
        admin_path: adminPath,
        admin_path_locked: resolvedPath.lockedByEnv,
      },
    });
  }

  if (subPath === "/api/history" && request.method === "GET") {
    const historyRange = normalizeHistoryRange(url.searchParams.get("range"));
    const hist = await store.listTrafficHistoryWindow(historyRange, now);
    return json({
      history: hist.points,
      history_range: hist.range,
      history_bucket_ms: hist.bucketMs,
    });
  }

  if (subPath === "/api/settings" && request.method === "PUT") {
    try {
      const body = await readJsonBody(request);
      const settings: Array<[string, string]> = [];
      if (body.display_time_zone !== undefined) {
        const timeZone = normalizeDisplayTimeZone(body.display_time_zone);
        if (!timeZone) return json({ error: "请选择有效的 IANA 时区" }, 400);
        settings.push(["display_time_zone", timeZone]);
      }
      if (body.poll_interval_minutes !== undefined) {
        const interval = Math.floor(Number(body.poll_interval_minutes));
        if (!Number.isFinite(interval) || interval < 1 || interval > 60) {
          return json({ error: "巡检间隔必须为 1~60 分钟" }, 400);
        }
        settings.push(["poll_interval_minutes", String(interval)]);
      }
      if (body.daily_report_hour_utc8 !== undefined) {
        const hour = Math.floor(Number(body.daily_report_hour_utc8));
        if (!Number.isFinite(hour) || hour < 0 || hour > 23) {
          return json({ error: "日报时间必须为 0~23" }, 400);
        }
        settings.push(["daily_report_hour_utc8", String(hour)]);
      }
      if (body.log_retention_days !== undefined) {
        const days = Math.floor(Number(body.log_retention_days));
        if (!Number.isFinite(days) || days < 1 || days > 365) {
          return json({ error: "日志保留天数必须为 1~365 天" }, 400);
        }
        settings.push(["log_retention_days", String(days)]);
      }
      if (body.tg_commands_enabled !== undefined) {
        settings.push(["tg_commands_enabled", body.tg_commands_enabled ? "1" : "0"]);
      }
      let nextPath = adminPath;
      if (!resolvedPath.lockedByEnv) {
        if (body.regenerate_admin_path === true) {
          nextPath = `/${crypto.randomUUID()}`;
          settings.push(["admin_path", nextPath]);
        } else if (typeof body.admin_path === "string") {
          const cleaned = body.admin_path.trim().replace(/^\/+|\/+$/g, "");
          nextPath = cleaned ? normalizeAdminPath(cleaned) : `/${crypto.randomUUID()}`;
          settings.push(["admin_path", nextPath]);
        }
      }
      await store.setSettings(settings);
      await store.addAuditLog("admin", "update_settings", "system", settings.map(([key]) => key).join(", "));
      return json({ ok: true, admin_path: nextPath });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "invalid_settings" }, 400);
    }
  }

  if (subPath === "/api/accounts" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const rawName = String(body.name ?? "").trim();
      const name = rawName || (await store.nextAccountName());
      let site = (body.site === "cn" ? "cn" : "intl") as AccountSite;
      const keyId = String(body.key_id ?? "").trim();
      const keySecret = String(body.key_secret ?? "").trim();
      let mode = (["readonly", "simulate", "stop", "paused"].includes(String(body.mode))
        ? String(body.mode)
        : "simulate") as AccountMode;
      if (!keyId || !keySecret) return json({ error: "AccessKey ID 与 Secret 必填" }, 400);

      const enableOverseas = body.enable_overseas === undefined ? 1 : body.enable_overseas ? 1 : 0;
      const enableMainland = body.enable_mainland === undefined ? (site === "cn" ? 1 : 0) : body.enable_mainland ? 1 : 0;
      let enableCloudMonitor = body.enable_cloudmonitor === undefined ? 1 : body.enable_cloudmonitor ? 1 : 0;
      let enableBilling = body.enable_billing === undefined ? 1 : body.enable_billing ? 1 : 0;

      // Zero-side-effect permission probe (skip only if skip_probe explicitly set)
      const client = new AliyunClient(keyId, keySecret, site);
      const probe = body.skip_probe
        ? null
        : await probeAccountPermissions(client, site === "cn" ? ["cn-hangzhou", "cn-hongkong"] : ["ap-northeast-1", "cn-hongkong", "ap-southeast-1"]);

      if (probe) {
        if (probe.detectedSite) site = probe.detectedSite;
        if (!probe.capabilities.cms) enableCloudMonitor = 0;
        if (!probe.capabilities.bss) enableBilling = 0;
        if (probe.capabilities.ecs_power === false && mode === "stop") mode = "readonly";
        if (probe.regions.length > 0) {
          await store.putState(`regions-cache:${site}`, {
            time: now,
            regions: normalizeRegionCatalog(probe.regions),
          });
        }
      }

      const id = crypto.randomUUID();
      await store.upsertAccount({
        id,
        name,
        site,
        key_id: keyId,
        key_secret_enc: await encryptSecret(keySecret, master),
        mode,
        overseas_quota_gb: Number(body.overseas_quota_gb ?? 200) || 200,
        overseas_warn_gb: Number(body.overseas_warn_gb ?? 160) || 160,
        overseas_stop_gb: Number(body.overseas_stop_gb ?? 180) || 180,
        mainland_quota_gb: Number(body.mainland_quota_gb ?? 20) || 20,
        mainland_warn_gb: Number(body.mainland_warn_gb ?? 16) || 16,
        mainland_stop_gb: Number(body.mainland_stop_gb ?? 18) || 18,
        enable_overseas: enableOverseas,
        enable_mainland: enableMainland,
        enable_cloudmonitor: enableCloudMonitor,
        enable_billing: enableBilling,
        capabilities_json: probe ? JSON.stringify(probe.capabilities) : null,
        last_balance_text: null,
        last_bill_text: null,
        enabled: 1,
        source: "ui",
        created_at: now,
        updated_at: now,
      });

      let discoveredCount = 0;
      if (probe && probe.discoveredInstances.length > 0) {
        for (const item of probe.discoveredInstances) {
          const autoName = await store.nextInstanceName(id, name);
          const inserted = await store.insertInstanceIfMissing({
            id: `${id}:${item.region}:${item.instanceId}`,
            account_id: id,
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
          if (inserted) discoveredCount++;
        }
      }

      await store.addAuditLog("admin", "create_account", id, `${name} discovered=${discoveredCount}`);
      return json({
        ok: true,
        id,
        name,
        mode,
        enable_cloudmonitor: enableCloudMonitor,
        enable_billing: enableBilling,
        capabilities: probe?.capabilities ?? null,
        warnings: probe?.warnings ?? [],
        discoveredCount,
      });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "create_account_failed" }, 400);
    }
  }

  const accMatch = subPath.match(/^\/api\/accounts\/([^/]+)$/);
  if (accMatch && request.method === "PUT") {
    const id = decodeURIComponent(accMatch[1]);
    const existing = await store.getAccount(id);
    if (!existing) return json({ error: "account_not_found" }, 404);
    try {
      const body = await readJsonBody(request);
      const name = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
      const site = (body.site === "cn" || body.site === "intl" ? body.site : existing.site) as AccountSite;
      const mode = (["readonly", "simulate", "stop", "paused"].includes(String(body.mode))
        ? String(body.mode)
        : existing.mode) as AccountMode;
      const keyId = typeof body.key_id === "string" && body.key_id.trim() ? body.key_id.trim() : existing.key_id;
      const keySecretEnc =
        typeof body.key_secret === "string" && body.key_secret.trim()
          ? await encryptSecret(body.key_secret.trim(), master)
          : existing.key_secret_enc;
      await store.upsertAccount({
        ...existing,
        name,
        site,
        key_id: keyId,
        key_secret_enc: keySecretEnc,
        mode,
        overseas_quota_gb: Number(body.overseas_quota_gb ?? existing.overseas_quota_gb) || existing.overseas_quota_gb,
        overseas_warn_gb: Number(body.overseas_warn_gb ?? existing.overseas_warn_gb) || existing.overseas_warn_gb,
        overseas_stop_gb: Number(body.overseas_stop_gb ?? existing.overseas_stop_gb) || existing.overseas_stop_gb,
        mainland_quota_gb: Number(body.mainland_quota_gb ?? existing.mainland_quota_gb) || existing.mainland_quota_gb,
        mainland_warn_gb: Number(body.mainland_warn_gb ?? existing.mainland_warn_gb) || existing.mainland_warn_gb,
        mainland_stop_gb: Number(body.mainland_stop_gb ?? existing.mainland_stop_gb) || existing.mainland_stop_gb,
        enable_overseas: body.enable_overseas !== undefined ? (body.enable_overseas ? 1 : 0) : existing.enable_overseas,
        enable_mainland: body.enable_mainland !== undefined ? (body.enable_mainland ? 1 : 0) : existing.enable_mainland,
        enable_cloudmonitor:
          body.enable_cloudmonitor !== undefined ? (body.enable_cloudmonitor ? 1 : 0) : existing.enable_cloudmonitor,
        enable_billing: body.enable_billing !== undefined ? (body.enable_billing ? 1 : 0) : existing.enable_billing,
        enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
        updated_at: now,
      });
      await store.addAuditLog("admin", "update_account", id, `mode=${mode} site=${site}`);
      return json({ ok: true });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "update_account_failed" }, 400);
    }
  }
  if (accMatch && request.method === "DELETE") {
    const id = decodeURIComponent(accMatch[1]);
    await store.deleteAccount(id);
    await store.addAuditLog("admin", "delete_account", id, "");
    return json({ ok: true });
  }

  const probeMatch = subPath.match(/^\/api\/accounts\/([^/]+)\/probe$/);
  if (probeMatch && request.method === "POST") {
    const id = decodeURIComponent(probeMatch[1]);
    const acc = await store.getAccount(id);
    if (!acc) return json({ error: "account_not_found" }, 404);
    try {
      const secret = await decryptSecret(acc.key_secret_enc, master);
      const client = new AliyunClient(acc.key_id, secret, acc.site);
      const insts = await store.listInstances(acc.id);
      const candidateRegions = [...new Set([...insts.map((i) => i.region), "ap-northeast-1", "cn-hongkong", "ap-southeast-1", "cn-hangzhou"])];
      const probe = await probeAccountPermissions(client, candidateRegions);
      const patches: { enable_cloudmonitor?: number; enable_billing?: number; mode?: AccountMode; site?: AccountSite } = {
        enable_cloudmonitor: probe.capabilities.cms ? 1 : 0,
        enable_billing: probe.capabilities.bss ? 1 : 0,
      };
      if (probe.detectedSite) {
        patches.site = probe.detectedSite;
      }
      if (probe.capabilities.ecs_power === false && acc.mode === "stop") {
        patches.mode = "readonly";
      }
      await store.updateAccountCapabilities(acc.id, JSON.stringify(probe.capabilities), patches);
      if (probe.regions.length > 0) {
        await store.putState(`regions-cache:${probe.detectedSite ?? acc.site}`, {
          time: now,
          regions: normalizeRegionCatalog(probe.regions),
        });
      }
      await store.addAuditLog("admin", "probe_permissions", acc.id, JSON.stringify(probe.capabilities));
      return json({ ok: true, capabilities: probe.capabilities, warnings: probe.warnings, patches });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "probe_failed" }, 400);
    }
  }

  const discoverMatch = subPath.match(/^\/api\/accounts\/([^/]+)\/discover$/);
  if (discoverMatch && request.method === "POST") {
    const id = decodeURIComponent(discoverMatch[1]);
    const acc = await store.getAccount(id);
    if (!acc) return json({ error: "account_not_found" }, 404);
    try {
      const body = await readJsonBody(request).catch(() => ({} as Record<string, unknown>));
      const secret = await decryptSecret(acc.key_secret_enc, master);
      const client = new AliyunClient(acc.key_id, secret, acc.site);
      let regions: string[] = [];
      if (Array.isArray(body.regions) && body.regions.length > 0) {
        regions = body.regions.map(String).slice(0, 15);
      } else {
        const catalog = await getRegionCatalogForAccount(acc, client, store);
        const filtered = catalog.filter((r) =>
          (r.pool === "overseas" && acc.enable_overseas === 1) || (r.pool === "mainland" && acc.enable_mainland === 1),
        );
        regions = (filtered.length > 0 ? filtered : catalog).map((r) => r.id).slice(0, 20);
      }

      const discovered = [];
      const errors: string[] = [];
      for (const region of regions) {
        try {
          const list = await client.describeInstances(region);
          for (const item of list) {
            const autoName = await store.nextInstanceName(acc.id, acc.name);
            await store.insertInstanceIfMissing({
              id: `${acc.id}:${item.region}:${item.instanceId}`,
              account_id: acc.id,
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
              source: "discover",
            });
            await store.updateInstanceRuntime(
              `${acc.id}:${item.region}:${item.instanceId}`,
              item.status,
              item.publicIp,
              item.publicIpv6,
              null,
              now,
              item.name,
            );
            discovered.push(item);
          }
        } catch (err) {
          errors.push(`${region}: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }
      if (discovered.length === 0 && errors.length > 0) {
        return json({ error: errors.slice(0, 3).join(" | ") }, 400);
      }
      await store.addAuditLog("admin", "discover_instances", acc.id, `count=${discovered.length} errors=${errors.length}`);
      return json({ ok: true, discovered, errors });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "discover_failed" }, 400);
    }
  }

  if (subPath === "/api/instances" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const accountId = String(body.account_id ?? "").trim();
      const region = String(body.region ?? "").trim();
      const instanceId = String(body.instance_id ?? "").trim();
      const acc = await store.getAccount(accountId);
      const rawName = String(body.name ?? "").trim();
      const name = rawName || (acc ? await store.nextInstanceName(acc.id, acc.name) : instanceId);
      const stopPolicy = (["alert_only", "stop_keep_charging", "stop_charging"].includes(String(body.stop_policy))
        ? String(body.stop_policy)
        : "stop_keep_charging") as StopPolicy;
      if (!accountId || !region || !instanceId) return json({ error: "缺少必要参数" }, 400);
      const id = `${accountId}:${region}:${instanceId}`;
      await store.upsertInstance({
        id,
        account_id: accountId,
        region,
        instance_id: instanceId,
        name,
        raw_name: null,
        pool: poolOfRegion(region),
        stop_policy: stopPolicy,
        auto_resume_monthly: body.auto_resume_monthly ? 1 : 0,
        spot_keepalive: body.spot_keepalive ? 1 : 0,
        schedule_stop_hour: body.schedule_stop_hour !== undefined && body.schedule_stop_hour !== null && body.schedule_stop_hour !== "" ? Number(body.schedule_stop_hour) : null,
        schedule_start_hour: body.schedule_start_hour !== undefined && body.schedule_start_hour !== null && body.schedule_start_hour !== "" ? Number(body.schedule_start_hour) : null,
        rate_warn_mbps: Number(body.rate_warn_mbps ?? 18) || 18,
        last_status: null,
        last_public_ip: null,
        last_public_ipv6: null,
        last_rate_mbps: null,
        last_checked_at: null,
        enabled: 1,
        source: "ui",
      });
      await store.addAuditLog("admin", "create_instance", instanceId, `${region} policy=${stopPolicy}`);
      return json({ ok: true, id });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "create_instance_failed" }, 400);
    }
  }

  const instMatch = subPath.match(/^\/api\/instances\/([^/]+)$/);
  if (instMatch && request.method === "PUT") {
    const id = decodeURIComponent(instMatch[1]);
    const existing = await store.getInstance(id);
    if (!existing) return json({ error: "instance_not_found" }, 404);
    try {
      const body = await readJsonBody(request);
      const stopPolicy = (["alert_only", "stop_keep_charging", "stop_charging"].includes(String(body.stop_policy))
        ? String(body.stop_policy)
        : existing.stop_policy) as StopPolicy;
      const parseHour = (val: unknown, fallback: number | null): number | null => {
        if (val === "" || val === null) return null;
        if (val === undefined) return fallback;
        const h = Math.floor(Number(val));
        return Number.isFinite(h) && h >= 0 && h <= 23 ? h : fallback;
      };
      await store.upsertInstance({
        ...existing,
        name: body.name !== undefined ? String(body.name).trim() || existing.name : existing.name,
        stop_policy: stopPolicy,
        auto_resume_monthly: body.auto_resume_monthly !== undefined ? (body.auto_resume_monthly ? 1 : 0) : existing.auto_resume_monthly,
        spot_keepalive: body.spot_keepalive !== undefined ? (body.spot_keepalive ? 1 : 0) : existing.spot_keepalive,
        schedule_stop_hour: parseHour(body.schedule_stop_hour, existing.schedule_stop_hour),
        schedule_start_hour: parseHour(body.schedule_start_hour, existing.schedule_start_hour),
        rate_warn_mbps: Number(body.rate_warn_mbps ?? existing.rate_warn_mbps) || existing.rate_warn_mbps,
        enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
      });
      await store.addAuditLog("admin", "update_instance", existing.instance_id, `policy=${stopPolicy}`);
      return json({ ok: true });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "update_instance_failed" }, 400);
    }
  }
  if (instMatch && request.method === "DELETE") {
    const id = decodeURIComponent(instMatch[1]);
    await store.deleteInstance(id);
    await store.addAuditLog("admin", "delete_instance", id, "");
    return json({ ok: true });
  }

  const instActMatch = subPath.match(/^\/api\/instances\/([^/]+)\/action$/);
  if (instActMatch && request.method === "POST") {
    const id = decodeURIComponent(instActMatch[1]);
    const inst = await store.getInstance(id);
    if (!inst) return json({ error: "instance_not_found" }, 404);
    const acc = await store.getAccount(inst.account_id);
    if (!acc) return json({ error: "account_not_found" }, 404);
    try {
      const body = await readJsonBody(request);
      const action = String(body.action ?? "");
      const secret = await decryptSecret(acc.key_secret_enc, master);
      const client = new AliyunClient(acc.key_id, secret, acc.site);
      let result: Record<string, unknown>;
      if (action === "start") {
        result = await startWithIntent(store, client, inst);
        await store.updateInstanceRuntime(inst.id, "Starting", inst.last_public_ip, inst.last_public_ipv6, inst.last_rate_mbps, now);
      } else if (action === "stop_keep_charging" || action === "stop_charging") {
        result = await stopWithIntent(store, client, inst, action === "stop_charging" ? "StopCharging" : "KeepCharging", "manual", Date.now());
        await store.updateInstanceRuntime(inst.id, "Stopping", inst.last_public_ip, inst.last_public_ipv6, inst.last_rate_mbps, now);
      } else if (action === "reboot") {
        result = await client.rebootInstance(inst.region, inst.instance_id);
      } else {
        return json({ error: "unsupported_action" }, 400);
      }
      const requestId = getRequestId(result);
      await store.addAuditLog("admin", `manual_${action}`, inst.instance_id, inst.region + (requestId ? ` · RequestId ${requestId}` : ""));
      return json({ ok: true, request_id: requestId });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "instance_action_failed" }, 400);
    }
  }

  if (subPath === "/api/channels" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const type = String(body.type ?? "").trim() as ChannelType;
      const rawName = String(body.name ?? "").trim();
      const cfg = body.config;
      if (!["telegram", "dingtalk_webhook", "dingtalk_app", "feishu", "bark", "webhook"].includes(type)) {
        return json({ error: "无效渠道类型" }, 400);
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return json({ error: "缺少渠道配置" }, 400);
      const name = rawName || (await store.nextChannelName(type));
      const id = crypto.randomUUID();
      await store.upsertChannel({
        id,
        name,
        type,
        config_enc: await encryptSecret(JSON.stringify(cfg), master),
        enabled: body.enabled === undefined ? 1 : body.enabled ? 1 : 0,
        source: "ui",
        created_at: now,
      });
      await store.addAuditLog("admin", "create_channel", id, `${type}:${name}`);
      return json({ ok: true, id, name });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "create_channel_failed" }, 400);
    }
  }

  const chMatch = subPath.match(/^\/api\/channels\/([^/]+)$/);
  if (chMatch && request.method === "PUT") {
    const id = decodeURIComponent(chMatch[1]);
    const existing = await store.getChannel(id);
    if (!existing) return json({ error: "channel_not_found" }, 404);
    try {
      const body = await readJsonBody(request);
      const oldCfg = JSON.parse(await decryptSecret(existing.config_enc, master)) as Record<string, unknown>;
      const nextCfg = { ...oldCfg };
      if (body.config && typeof body.config === "object" && !Array.isArray(body.config)) {
        for (const [k, v] of Object.entries(body.config as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim() === "" && oldCfg[k]) continue;
          nextCfg[k] = v;
        }
      }
      const nextName = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
      const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
      await store.upsertChannel({
        ...existing,
        name: nextName,
        enabled: nextEnabled,
        config_enc: await encryptSecret(JSON.stringify(nextCfg), master),
      });
      await store.addAuditLog("admin", "update_channel", id, `enabled=${nextEnabled}`);
      return json({ ok: true });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "update_channel_failed" }, 400);
    }
  }
  if (chMatch && request.method === "DELETE") {
    const id = decodeURIComponent(chMatch[1]);
    await store.deleteChannel(id);
    await store.addAuditLog("admin", "delete_channel", id, "");
    return json({ ok: true });
  }

  const chTestMatch = subPath.match(/^\/api\/channels\/([^/]+)\/test$/);
  if (chTestMatch && request.method === "POST") {
    const id = decodeURIComponent(chTestMatch[1]);
    const ch = await store.getChannel(id);
    if (!ch) return json({ error: "channel_not_found" }, 404);
    try {
      const cfg = JSON.parse(await decryptSecret(ch.config_enc, master)) as Record<string, unknown>;
      await sendNotification(ch.type, cfg, {
        title: "【Aliyun CDT Guard】通道测试",
        message: `渠道「${ch.name}」连通性测试成功！时间：${new Date(now).toISOString()}`,
        level: "info",
        timestamp: now,
      });
      return json({ ok: true });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "test_failed" }, 400);
    }
  }

  if (subPath === "/api/telegram/webhook" && request.method === "POST") {
    try {
      const body = await readJsonBody(request).catch(() => ({} as Record<string, unknown>));
      const chId = typeof body.channel_id === "string" ? body.channel_id : null;
      const channels = await store.listChannels(true);
      const tgChannel = chId
        ? channels.find((c) => c.id === chId && c.type === "telegram")
        : channels.find((c) => c.type === "telegram");
      if (!tgChannel) return json({ error: "请先添加并启用一个 Telegram 渠道" }, 400);
      const cfg = JSON.parse(await decryptSecret(tgChannel.config_enc, master)) as Record<string, unknown>;
      const botToken = String(cfg.bot_token ?? "").trim();
      const apiBase = String(cfg.api_base ?? "https://api.telegram.org").trim();
      let secret = await store.getSetting("tg_webhook_secret");
      if (!secret) {
        secret = crypto.randomUUID().replace(/-/g, "");
        await store.setSetting("tg_webhook_secret", secret);
      }
      const webhookUrl = `${url.origin}${isRoot ? "" : adminPath}/api/tg-webhook`;
      await registerTelegramWebhook(botToken, apiBase, webhookUrl, secret);
      await store.setSetting("tg_commands_enabled", "1");
      await store.addAuditLog("admin", "enable_tg_webhook", tgChannel.id, webhookUrl);
      return json({ ok: true, webhookUrl });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "webhook_register_failed" }, 400);
    }
  }

  if (subPath === "/api/run-now" && request.method === "POST") {
    const res = await runCronTick(env, db, now, now, {
      force: true,
      subrequestLimit: options.subrequestLimit,
    });
    await store.addAuditLog("admin", "manual_run_now", "system", JSON.stringify(res));
    return json(res);
  }

  if (subPath === "/api/logs" && request.method === "GET") {
    const tab = url.searchParams.get("tab") ?? "all";
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);
    const pageSize = Math.max(1, Math.min(50, Number(url.searchParams.get("pageSize") ?? "10") || 10));
    const query = (url.searchParams.get("q") ?? "").trim();
    if ([...query].length > 120 || query.includes("\0")) {
      return json({ error: "日志关键词最多 120 个字符" }, 400);
    }
    if (tab === "runs") {
      return json({ tab, ...(await store.listRunsPaginated(page, pageSize, query)) });
    }
    if (tab === "events") {
      return json({ tab, ...(await store.listEventsPaginated(page, pageSize, query)) });
    }
    if (tab === "audits") {
      return json({ tab, ...(await store.listAuditLogsPaginated(page, pageSize, query)) });
    }
    const [runs, events, audits] = await Promise.all([
      store.listRunsPaginated(page, pageSize, query),
      store.listEventsPaginated(page, pageSize, query),
      store.listAuditLogsPaginated(page, pageSize, query),
    ]);
    return json({ runs, events, audits });
  }

  if (subPath === "/api/backup/export" && request.method === "POST") {
    try {
      const body = await readJsonBody(request).catch(() => ({} as Record<string, unknown>));
      const passphrase = (typeof body.passphrase === "string" && body.passphrase.trim()) || master;
      const [accounts, instances, channels, settings] = await Promise.all([
        store.listAccounts(),
        store.listInstances(),
        store.listChannels(),
        store.listSettings(),
      ]);
      const decAccounts = await Promise.all(
        accounts.map(async (a) => ({
          ...a,
          key_secret: await decryptSecret(a.key_secret_enc, master),
        })),
      );
      const decChannels = await Promise.all(
        channels.map(async (c) => ({
          ...c,
          config: JSON.parse(await decryptSecret(c.config_enc, master)),
        })),
      );
      const inner = JSON.stringify({
        accounts: decAccounts,
        instances,
        channels: decChannels,
        settings: settings.filter((s) => s.key !== "admin_path" && s.key !== "tg_webhook_secret"),
      });
      const encrypted = await encryptSecret(inner, passphrase);
      await store.addAuditLog("admin", "export_backup", "system", `accounts=${accounts.length}`);
      return json({ format: "aliyun-cdt-guard-backup-v1", exported_at: now, encrypted });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "export_failed" }, 400);
    }
  }

  if (subPath === "/api/backup/import" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const encrypted = String(body.encrypted ?? "");
      const passphrase = (typeof body.passphrase === "string" && body.passphrase.trim()) || master;
      if (!encrypted.startsWith("v1:")) return json({ error: "无效备份文件格式" }, 400);
      const parsed = JSON.parse(await decryptSecret(encrypted, passphrase)) as {
        accounts?: Array<AccountRow & { key_secret?: string }>;
        instances?: InstanceRow[];
        channels?: Array<ChannelRow & { config?: Record<string, unknown> }>;
        settings?: Array<{ key: string; value: string }>;
      };

      let accCount = 0;
      let instCount = 0;
      let chCount = 0;
      for (const a of parsed.accounts ?? []) {
        const secretEnc = a.key_secret ? await encryptSecret(a.key_secret, master) : a.key_secret_enc;
        await store.upsertAccount({
          ...a,
          key_secret_enc: secretEnc,
          enable_overseas: a.enable_overseas ?? 1,
          enable_mainland: a.enable_mainland ?? 0,
          enable_cloudmonitor: a.enable_cloudmonitor ?? 1,
          enable_billing: a.enable_billing ?? 1,
          updated_at: now,
        });
        accCount++;
      }
      for (const i of parsed.instances ?? []) {
        await store.upsertInstance({
          ...i,
          raw_name: i.raw_name ?? null,
          spot_keepalive: i.spot_keepalive ?? 0,
          last_public_ipv6: i.last_public_ipv6 ?? null,
        });
        instCount++;
      }
      for (const c of parsed.channels ?? []) {
        const cfgEnc = c.config ? await encryptSecret(JSON.stringify(c.config), master) : c.config_enc;
        await store.upsertChannel({ ...c, config_enc: cfgEnc });
        chCount++;
      }
      for (const s of parsed.settings ?? []) {
        if (["poll_interval_minutes", "daily_report_hour_utc8", "log_retention_days"].includes(s.key)) {
          await store.setSetting(s.key, s.value);
        }
        if (s.key === "display_time_zone") {
          const timeZone = normalizeDisplayTimeZone(s.value);
          if (timeZone) await store.setSetting(s.key, timeZone);
        }
      }
      await store.addAuditLog("admin", "import_backup", "system", `acc=${accCount} inst=${instCount} ch=${chCount}`);
      return json({ ok: true, accCount, instCount, chCount });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "解密或导入失败，请检查密钥" }, 400);
    }
  }

  return json({ error: "not_found" }, 404);
}
