import { AliyunClient, getRequestId } from "./aliyun.ts";
import { cdtStateKeys, currentCdtStatus, currentTraffic, readAccountCdtState } from "./cdt.ts";
import { getMasterSecret, type RuntimeEnv } from "./config.ts";
import { decryptSecret } from "./crypto.ts";
import type { Db } from "./db.ts";
import { runCronTick } from "./monitor.ts";
import { sendNotification } from "./notify.ts";
import { billingCycle, forecastMonthUsage, GB } from "./policy.ts";
import { startWithIntent, stopWithIntent } from "./power.ts";
import { regionNameZh } from "./regions.ts";
import { Store, type ChannelRow } from "./store.ts";

const gb = (bytes: number) => (bytes / GB).toFixed(2) + " GB";

const STATUS_ZH: Record<string, string> = {
  Running: "运行中",
  Stopped: "已停止",
  Starting: "启动中",
  Stopping: "停止中",
  Missing: "未找到",
};

export interface TelegramConfig {
  bot_token: string;
  chat_id: string;
  api_base: string;
}

async function findMatchingTelegramChannel(
  store: Store,
  masterSecret: string,
  chatId: string,
): Promise<{ row: ChannelRow; cfg: TelegramConfig } | null> {
  const channels = await store.listChannels(true);
  for (const row of channels) {
    if (row.type !== "telegram") continue;
    try {
      const cfg = JSON.parse(await decryptSecret(row.config_enc, masterSecret)) as Record<string, unknown>;
      if (String(cfg.chat_id ?? "").trim() === chatId) {
        return {
          row,
          cfg: {
            bot_token: String(cfg.bot_token ?? "").trim(),
            chat_id: String(cfg.chat_id ?? "").trim(),
            api_base: String(cfg.api_base ?? "https://api.telegram.org").trim().replace(/\/+$/, ""),
          },
        };
      }
    } catch {
      // ignore broken secret
    }
  }
  return null;
}

async function replyTg(cfg: TelegramConfig, title: string, message: string): Promise<void> {
  await sendNotification("telegram", cfg as unknown as Record<string, unknown>, {
    title,
    message,
    level: "info",
    timestamp: Date.now(),
  });
}

export async function handleTelegramUpdate(
  update: Record<string, unknown>,
  env: RuntimeEnv,
  db: Db,
  subrequestLimit: number | null = 40,
): Promise<{ handled: boolean; reply?: string }> {
  const msg = (update.message ?? update.edited_message) as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return { handled: false };
  const chat = msg.chat as Record<string, unknown> | undefined;
  const chatId = chat?.id !== undefined ? String(chat.id) : "";
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  if (!chatId || !text.startsWith("/")) return { handled: false };

  const store = new Store(db);
  const master = getMasterSecret(env);
  const matched = await findMatchingTelegramChannel(store, master, chatId);
  if (!matched) {
    return { handled: false };
  }

  const parts = text.split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();
  const arg = parts.slice(1).join(" ").trim();
  const now = Date.now();
  const cycle = billingCycle(now);

  if (cmd === "/help" || (cmd === "/start" && !arg)) {
    const helpText = [
      "可用控制指令：",
      "/status - 查看当前全部账号流量、余额、预测与实例状态",
      "/run - 立即触发一次全量巡检",
      "/stop <实例ID或后4位> - 执行普通停机 (KeepCharging)",
      "/stop_charging <实例ID或后4位> - 执行节省停机 (StopCharging)",
      "/start <实例ID或后4位> - 启动指定实例",
    ].join("\n");
    await replyTg(matched.cfg, "🤖 Aliyun CDT Guard 指令帮助", helpText);
    return { handled: true, reply: helpText };
  }

  if (cmd === "/status") {
    const accounts = await store.listAccounts();
    const instances = await store.listInstances();
    const states = await store.getStates(accounts.flatMap((account) => cdtStateKeys(account.id)));
    const lines: string[] = [];
    for (const acc of accounts) {
      const state = readAccountCdtState(states, acc.id);
      const os = currentTraffic(state, "overseas", cycle);
      const ml = currentTraffic(state, "mainland", cycle);
      const osStr = acc.enable_overseas ? (os ? `海外 ${gb(os.bytes)} / ${acc.overseas_quota_gb} GB` : "海外本月暂无数据") : "";
      const mlStr = acc.enable_mainland ? (ml ? `内地 ${gb(ml.bytes)} / ${acc.mainland_quota_gb} GB` : "内地本月暂无数据") : "";
      const fc = acc.enable_overseas && os && currentCdtStatus(state, "overseas", cycle)?.code === "ok"
        ? forecastMonthUsage(os.bytes, now, acc.overseas_stop_gb * GB) : null;
      const fcStr = fc ? `预计月底 ${gb(fc.projectedBytes)}` : "";
      const fin = [acc.last_balance_text ? `余额 ${acc.last_balance_text}` : "",
        state.bills?.billCycle === cycle && acc.last_bill_text ? `账单 ${acc.last_bill_text}` : ""]
        .filter(Boolean)
        .join(" | ");
      lines.push(`【${acc.name}】(${acc.mode})`);
      if (osStr || mlStr) lines.push(`流量: ${[osStr, mlStr].filter(Boolean).join(" · ")}${fcStr ? ` (${fcStr})` : ""}`);
      if (fin) lines.push(fin);
    }
    if (instances.length > 0) {
      lines.push("\n托管实例：");
      for (const inst of instances) {
        const st = STATUS_ZH[inst.last_status ?? ""] ?? inst.last_status ?? "未知";
        lines.push(`• ${inst.name} (${inst.instance_id.slice(-6)}) | ${regionNameZh(inst.region)} | ${st}`);
      }
    }
    const body = lines.join("\n") || "当前暂无账号或实例配置。";
    await replyTg(matched.cfg, `📊 CDT 状态总览 (${cycle})`, body);
    return { handled: true, reply: body };
  }

  if (cmd === "/run") {
    const res = await runCronTick(env, db, now, now, { force: true, subrequestLimit });
    await store.addAuditLog("tg-bot", "manual_run_now", chatId, JSON.stringify(res));
    const msgText = res.reason === "lock_busy"
      ? "已有巡检正在执行。"
      : `检查 ${res.accountsChecked} 个账号 / ${res.instancesChecked} 台实例，投递 ${res.notificationsSent} 条通知。` +
        (res.budgetExhausted ? "达到调用预算，剩余工作将延后。" : "");
    await replyTg(matched.cfg, "立即巡检", msgText);
    return { handled: true, reply: msgText };
  }

  if (cmd === "/stop" || cmd === "/stop_charging" || cmd === "/start") {
    if (!arg) {
      const tip = `请在指令后附带实例 ID 或后 4 位，例如：${cmd} a1b2`;
      await replyTg(matched.cfg, "⚠️ 缺少实例标识", tip);
      return { handled: true, reply: tip };
    }
    const allInst = await store.listInstances();
    const matches = allInst.filter(
      (i) => i.instance_id.toLowerCase() === arg.toLowerCase() || i.instance_id.toLowerCase().endsWith(arg.toLowerCase()),
    );
    if (matches.length !== 1) {
      const tip = matches.length === 0 ? `未找到匹配 "${arg}" 的实例。` : `匹配到多台实例，请输入更完整的实例 ID。`;
      await replyTg(matched.cfg, "⚠️ 实例匹配失败", tip);
      return { handled: true, reply: tip };
    }
    const inst = matches[0];
    const acc = await store.getAccount(inst.account_id);
    if (!acc) {
      await replyTg(matched.cfg, "⚠️ 执行失败", "关联账号不存在");
      return { handled: true };
    }
    try {
      const secret = await decryptSecret(acc.key_secret_enc, master);
      const client = new AliyunClient(acc.key_id, secret, acc.site);
      let result: Record<string, unknown>;
      if (cmd === "/start") {
        result = await startWithIntent(store, client, inst);
        await store.updateInstanceRuntime(inst.id, "Starting", inst.last_public_ip, inst.last_public_ipv6, inst.last_rate_mbps, now);
      } else {
        const mode = cmd === "/stop_charging" ? "StopCharging" : "KeepCharging";
        result = await stopWithIntent(store, client, inst, mode, "manual", Date.now());
        await store.updateInstanceRuntime(inst.id, "Stopping", inst.last_public_ip, inst.last_public_ipv6, inst.last_rate_mbps, now);
      }
      const requestId = getRequestId(result);
      await store.addAuditLog("tg-bot", `tg_${cmd.slice(1)}`, inst.instance_id, requestId ? `RequestId ${requestId}` : inst.region);
      const okMsg = `已向 ${inst.name} (${inst.instance_id}) 提交 ${cmd.slice(1)} 指令。`;
      await replyTg(matched.cfg, "✅ 远程指令已提交", okMsg);
      return { handled: true, reply: okMsg };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "unknown";
      await replyTg(matched.cfg, "❌ 指令执行失败", errMsg);
      return { handled: true, reply: errMsg };
    }
  }

  return { handled: false };
}

export async function registerTelegramWebhook(
  botToken: string,
  apiBase: string,
  webhookUrl: string,
  secretToken: string,
): Promise<void> {
  const base = apiBase.trim().replace(/\/+$/, "") || "https://api.telegram.org";
  const res = await fetch(`${base}/bot${botToken}/setWebhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: secretToken,
      allowed_updates: ["message"],
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  const data = (await res.json()) as { ok?: boolean; description?: string };
  if (!res.ok || data.ok !== true) {
    throw new Error(data.description || `setWebhook HTTP ${res.status}`);
  }
}

export async function pollTelegramUpdatesOnce(env: RuntimeEnv, db: Db): Promise<void> {
  const store = new Store(db);
  if ((await store.getSetting("tg_commands_enabled")) !== "1") return;
  const master = getMasterSecret(env);
  const channels = await store.listChannels(true);
  const seenTokens = new Set<string>();

  for (const ch of channels) {
    if (ch.type !== "telegram") continue;
    try {
      const cfg = JSON.parse(await decryptSecret(ch.config_enc, master)) as Record<string, unknown>;
      const botToken = String(cfg.bot_token ?? "").trim();
      const apiBase = String(cfg.api_base ?? "https://api.telegram.org").trim().replace(/\/+$/, "") || "https://api.telegram.org";
      if (!botToken || seenTokens.has(botToken)) continue;
      seenTokens.add(botToken);

      const offsetKey = `tg-offset:${ch.id}`;
      const offset = (await store.getState<number>(offsetKey)) ?? 0;
      const res = await fetch(`${apiBase}/bot${botToken}/getUpdates?offset=${offset}&timeout=0&limit=10`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const payload = (await res.json()) as { ok?: boolean; result?: Array<Record<string, unknown>> };
      if (!payload.ok || !Array.isArray(payload.result) || payload.result.length === 0) continue;

      let nextOffset = offset;
      for (const upd of payload.result) {
        const uid = Number(upd.update_id ?? 0);
        if (uid >= nextOffset) nextOffset = uid + 1;
        await handleTelegramUpdate(upd, env, db, null);
      }
      await store.putState(offsetKey, nextOffset);
    } catch {
      // keep polling resilient
    }
  }
}
