import { encryptSecret } from "./crypto.ts";
import { numeric, poolOfRegion, type AccountMode, type AccountSite, type StopPolicy } from "./policy.ts";
import type { Store } from "./store.ts";

export interface RuntimeEnv {
  ADMIN_PASSWORD?: string;
  ADMIN_PATH?: string;
  ENCRYPTION_KEY?: string;
  POLL_INTERVAL_MINUTES?: string;
  DAILY_REPORT_HOUR_UTC8?: string;
  MODE?: string;
  ALIYUN_SITE?: string;
  ALIYUN_KEY_ID?: string;
  ALIYUN_KEY_SECRET?: string;
  ECS_REGION?: string;
  ECS_INSTANCE_ID?: string;
  QUOTA_GB?: string;
  WARN_GB?: string;
  STOP_GB?: string;
  MAINLAND_QUOTA_GB?: string;
  MAINLAND_WARN_GB?: string;
  MAINLAND_STOP_GB?: string;
  RATE_WARN_MBPS?: string;
  STOP_POLICY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_API_BASE?: string;
  DINGTALK_WEBHOOK?: string;
  DINGTALK_WEBHOOK_SECRET?: string;
  DINGTALK_CLIENT_ID?: string;
  DINGTALK_CLIENT_SECRET?: string;
  DINGTALK_CONVERSATION_ID?: string;
}

export function getMasterSecret(env: RuntimeEnv): string {
  return (
    env.ENCRYPTION_KEY?.trim() ||
    env.ADMIN_PASSWORD?.trim() ||
    env.ALIYUN_KEY_ID?.trim() ||
    "aliyun-cdt-guard-local-fallback"
  );
}

export function normalizeAdminPath(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "/";
  const trimmed = "/" + cleaned;
  if (trimmed.includes("..") || /[\s?#\\]/.test(trimmed) || trimmed.startsWith("/api")) {
    throw new Error("invalid_admin_path");
  }
  return trimmed;
}

export interface ResolvedAdminPath {
  path: string;
  newlyGenerated: boolean;
  lockedByEnv: boolean;
}

export async function resolveAdminPath(env: RuntimeEnv, store: Store): Promise<ResolvedAdminPath> {
  const rawEnv = env.ADMIN_PATH?.trim().replace(/^\/+|\/+$/g, "") ?? "";
  if (rawEnv && rawEnv.toLowerCase() !== "auto") {
    return {
      path: normalizeAdminPath(rawEnv),
      newlyGenerated: false,
      lockedByEnv: true,
    };
  }

  const existing = await store.getSetting("admin_path");
  if (existing) {
    return {
      path: normalizeAdminPath(existing),
      newlyGenerated: false,
      lockedByEnv: false,
    };
  }

  const generated = `/${crypto.randomUUID()}`;
  await store.setSetting("admin_path", generated);
  return {
    path: generated,
    newlyGenerated: true,
    lockedByEnv: false,
  };
}

export async function getPollIntervalMinutes(env: RuntimeEnv, store: Store): Promise<number> {
  const fromDb = await store.getSetting("poll_interval_minutes");
  const raw = fromDb ?? env.POLL_INTERVAL_MINUTES ?? "5";
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 60) return 5;
  return parsed;
}

export async function getDailyReportHourUtc8(env: RuntimeEnv, store: Store): Promise<number> {
  const fromDb = await store.getSetting("daily_report_hour_utc8");
  const raw = fromDb ?? env.DAILY_REPORT_HOUR_UTC8 ?? "9";
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 23) return 9;
  return parsed;
}

export async function getLogRetentionDays(store: Store): Promise<number> {
  const fromDb = await store.getSetting("log_retention_days");
  const parsed = Math.floor(Number(fromDb ?? "30"));
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 365) return 30;
  return parsed;
}

function safeNum(val: string | undefined, fallback: number): number {
  if (!val || !val.trim()) return fallback;
  try {
    const n = numeric(val);
    return n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export async function bootstrapFromEnv(env: RuntimeEnv, store: Store): Promise<void> {
  const master = getMasterSecret(env);
  const now = Date.now();

  if (env.ALIYUN_KEY_ID?.trim() && env.ALIYUN_KEY_SECRET?.trim()) {
    const site: AccountSite = env.ALIYUN_SITE?.trim() === "cn" ? "cn" : "intl";
    const modeRaw = env.MODE?.trim() ?? "simulate";
    const mode: AccountMode = (["readonly", "simulate", "stop", "paused"].includes(modeRaw)
      ? modeRaw
      : "simulate") as AccountMode;
    const existing = await store.getAccount("env-default");
    const secretEnc = await encryptSecret(env.ALIYUN_KEY_SECRET.trim(), master);
    await store.upsertAccount({
      id: "env-default",
      name: existing?.name ?? (site === "cn" ? "环境变量账号 (中国站)" : "环境变量账号 (国际站)"),
      site,
      key_id: env.ALIYUN_KEY_ID.trim(),
      key_secret_enc: secretEnc,
      mode,
      overseas_quota_gb: safeNum(env.QUOTA_GB, 200),
      overseas_warn_gb: safeNum(env.WARN_GB, 160),
      overseas_stop_gb: safeNum(env.STOP_GB, 180),
      mainland_quota_gb: safeNum(env.MAINLAND_QUOTA_GB, 20),
      mainland_warn_gb: safeNum(env.MAINLAND_WARN_GB, 16),
      mainland_stop_gb: safeNum(env.MAINLAND_STOP_GB, 18),
      enable_overseas: existing?.enable_overseas ?? 1,
      enable_mainland: existing?.enable_mainland ?? (site === "cn" ? 1 : 0),
      enable_cloudmonitor: existing?.enable_cloudmonitor ?? 1,
      enable_billing: existing?.enable_billing ?? 1,
      capabilities_json: existing?.capabilities_json ?? null,
      last_balance_text: existing?.last_balance_text ?? null,
      last_bill_text: existing?.last_bill_text ?? null,
      enabled: existing?.enabled ?? 1,
      source: "env",
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });

    if (env.ECS_REGION?.trim() && env.ECS_INSTANCE_ID?.trim()) {
      const region = env.ECS_REGION.trim();
      const instanceId = env.ECS_INSTANCE_ID.trim();
      const existingInstance = (await store.listInstances("env-default")).find(
        (instance) => instance.region === region && instance.instance_id === instanceId,
      );
      const policyRaw = env.STOP_POLICY?.trim() ?? "stop_keep_charging";
      const stopPolicy: StopPolicy = (["alert_only", "stop_keep_charging", "stop_charging"].includes(policyRaw)
        ? policyRaw
        : "stop_keep_charging") as StopPolicy;
      await store.upsertInstance({
        id: "env-default-ecs",
        account_id: "env-default",
        region,
        instance_id: instanceId,
        name: existingInstance?.name ?? instanceId,
        raw_name: instanceId,
        pool: poolOfRegion(region),
        stop_policy: stopPolicy,
        auto_resume_monthly: existingInstance?.auto_resume_monthly ?? 0,
        spot_keepalive: existingInstance?.spot_keepalive ?? 0,
        schedule_stop_hour: existingInstance?.schedule_stop_hour ?? null,
        schedule_start_hour: existingInstance?.schedule_start_hour ?? null,
        rate_warn_mbps: safeNum(env.RATE_WARN_MBPS, 18),
        last_status: null,
        last_public_ip: null,
        last_public_ipv6: null,
        last_rate_mbps: null,
        last_checked_at: null,
        enabled: existingInstance?.enabled ?? 1,
        source: "env",
      });
    }
  }

  if (env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim()) {
    const cfg = JSON.stringify({
      bot_token: env.TELEGRAM_BOT_TOKEN.trim(),
      chat_id: env.TELEGRAM_CHAT_ID.trim(),
      api_base: env.TELEGRAM_API_BASE?.trim() || "https://api.telegram.org",
    });
    await store.upsertChannel({
      id: "env-telegram",
      name: "Telegram 机器人 (环境变量)",
      type: "telegram",
      config_enc: await encryptSecret(cfg, master),
      enabled: 1,
      source: "env",
      created_at: now,
    });
  }

  if (env.DINGTALK_WEBHOOK?.trim()) {
    const cfg = JSON.stringify({
      webhook: env.DINGTALK_WEBHOOK.trim(),
      secret: env.DINGTALK_WEBHOOK_SECRET?.trim() || "",
    });
    await store.upsertChannel({
      id: "env-dingtalk-webhook",
      name: "钉钉 Webhook (环境变量)",
      type: "dingtalk_webhook",
      config_enc: await encryptSecret(cfg, master),
      enabled: 1,
      source: "env",
      created_at: now,
    });
  }

  if (env.DINGTALK_CLIENT_ID?.trim() && env.DINGTALK_CLIENT_SECRET?.trim() && env.DINGTALK_CONVERSATION_ID?.trim()) {
    const cfg = JSON.stringify({
      client_id: env.DINGTALK_CLIENT_ID.trim(),
      client_secret: env.DINGTALK_CLIENT_SECRET.trim(),
      conversation_id: env.DINGTALK_CONVERSATION_ID.trim(),
    });
    await store.upsertChannel({
      id: "env-dingtalk-app",
      name: "钉钉应用机器人 (环境变量)",
      type: "dingtalk_app",
      config_enc: await encryptSecret(cfg, master),
      enabled: 1,
      source: "env",
      created_at: now,
    });
  }
}
