import { FetchBudget, hmacBase64 } from "./aliyun.ts";
import { maskSecret } from "./crypto.ts";
import { record } from "./policy.ts";
import type { ChannelType } from "./store.ts";

export interface NotificationPayload {
  title: string;
  message: string;
  level: "info" | "warn" | "critical";
  timestamp: number;
}

function assertAllowedUrl(rawUrl: string, allowedHosts?: string[]): URL {
  const url = new URL(rawUrl);
  const isLocal = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
    throw new Error("invalid_channel_url_protocol");
  }
  if (url.username || url.password) {
    throw new Error("invalid_channel_url_auth");
  }
  if (allowedHosts && !isLocal && !allowedHosts.includes(url.hostname)) {
    throw new Error("invalid_channel_url_host");
  }
  return url;
}

async function postJson(
  url: URL | string,
  body: unknown,
  headers: Record<string, string> = {},
  budget?: FetchBudget,
): Promise<Record<string, unknown>> {
  budget?.consume();
  const response = await fetch(url, {
    method: "POST",
    body: JSON.stringify(body),
    redirect: "manual",
    headers: { "content-type": "application/json", ...headers },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`notify_redirect_${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`notify_http_${response.status}`);
  }
  const text = await response.text();
  if (!text.trim()) return { ok: true };
  try {
    return record(JSON.parse(text));
  } catch {
    return { raw: text };
  }
}

export async function sendNotification(
  type: ChannelType,
  rawConfig: Record<string, unknown>,
  payload: NotificationPayload,
  budget?: FetchBudget,
): Promise<void> {
  const fullText = `${payload.title}\n\n${payload.message}`;

  switch (type) {
    case "telegram": {
      const botToken = String(rawConfig.bot_token ?? "").trim();
      const chatId = String(rawConfig.chat_id ?? "").trim();
      const apiBase = String(rawConfig.api_base ?? "https://api.telegram.org").trim().replace(/\/+$/, "");
      if (!botToken || !chatId) throw new Error("missing_telegram_config");
      const url = assertAllowedUrl(`${apiBase}/bot${botToken}/sendMessage`);
      const reply = await postJson(
        url,
        {
          chat_id: chatId,
          text: fullText,
          disable_web_page_preview: true,
        },
        {},
        budget,
      );
      if (reply.ok !== true) throw new Error("telegram_rejected");
      return;
    }

    case "dingtalk_webhook": {
      const webhook = String(rawConfig.webhook ?? "").trim();
      const secret = String(rawConfig.secret ?? "").trim();
      const url = assertAllowedUrl(webhook, ["oapi.dingtalk.com"]);
      if (url.pathname !== "/robot/send" || !url.searchParams.get("access_token")) {
        throw new Error("invalid_dingtalk_webhook");
      }
      if (secret) {
        const time = String(Date.now());
        url.searchParams.set("timestamp", time);
        url.searchParams.set("sign", await hmacBase64(secret, `${time}\n${secret}`, "SHA-256"));
      }
      const reply = await postJson(url, { msgtype: "text", text: { content: fullText } }, {}, budget);
      if (reply.errcode !== 0) throw new Error("dingtalk_webhook_rejected");
      return;
    }

    case "dingtalk_app": {
      const clientId = String(rawConfig.client_id ?? "").trim();
      const clientSecret = String(rawConfig.client_secret ?? "").trim();
      const conversationId = String(rawConfig.conversation_id ?? "").trim();
      if (!clientId || !clientSecret || !conversationId) throw new Error("missing_dingtalk_app_config");
      const token = await postJson(
        "https://api.dingtalk.com/v1.0/oauth2/accessToken",
        { appKey: clientId, appSecret: clientSecret },
        {},
        budget,
      );
      if (typeof token.accessToken !== "string" || !token.accessToken) {
        throw new Error("dingtalk_token_rejected");
      }
      const reply = await postJson(
        "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
        {
          openConversationId: conversationId,
          robotCode: clientId,
          msgKey: "sampleText",
          msgParam: JSON.stringify({ content: fullText }),
        },
        { "x-acs-dingtalk-access-token": token.accessToken },
        budget,
      );
      if (typeof reply.processQueryKey !== "string" || !reply.processQueryKey) {
        throw new Error("dingtalk_group_rejected");
      }
      return;
    }

    case "feishu": {
      const webhook = String(rawConfig.webhook ?? "").trim();
      const secret = String(rawConfig.secret ?? "").trim();
      const url = assertAllowedUrl(webhook, ["open.feishu.cn", "open.larksuite.com"]);
      const body: Record<string, unknown> = {
        msg_type: "text",
        content: { text: fullText },
      };
      if (secret) {
        const ts = String(Math.floor(Date.now() / 1000));
        body.timestamp = ts;
        body.sign = await hmacBase64(`${ts}\n${secret}`, "", "SHA-256");
      }
      const reply = await postJson(url, body, {}, budget);
      const code = reply.code ?? reply.StatusCode;
      if (code !== 0 && code !== undefined) throw new Error("feishu_rejected");
      return;
    }

    case "bark": {
      const serverUrl = String(rawConfig.server_url ?? "https://api.day.app").trim().replace(/\/+$/, "");
      const deviceKey = String(rawConfig.device_key ?? "").trim();
      if (!deviceKey) throw new Error("missing_bark_device_key");
      const url = assertAllowedUrl(`${serverUrl}/push`);
      const reply = await postJson(
        url,
        {
          device_key: deviceKey,
          title: payload.title,
          body: payload.message,
        },
        {},
        budget,
      );
      if (reply.code !== 200) throw new Error("bark_rejected");
      return;
    }

    case "webhook": {
      const rawUrl = String(rawConfig.url ?? "").trim();
      const url = assertAllowedUrl(rawUrl);
      const customHeaders: Record<string, string> = {};
      if (rawConfig.headers && typeof rawConfig.headers === "object" && !Array.isArray(rawConfig.headers)) {
        for (const [k, v] of Object.entries(rawConfig.headers as Record<string, unknown>)) {
          if (typeof v === "string") customHeaders[k] = v;
        }
      }
      await postJson(
        url,
        {
          title: payload.title,
          message: payload.message,
          level: payload.level,
          timestamp: payload.timestamp,
        },
        customHeaders,
        budget,
      );
      return;
    }
  }
}

export function maskChannelConfig(type: ChannelType, rawConfig: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case "telegram":
      return {
        bot_token_masked: maskSecret(String(rawConfig.bot_token ?? "")),
        chat_id: String(rawConfig.chat_id ?? ""),
        api_base: String(rawConfig.api_base ?? "https://api.telegram.org"),
      };
    case "dingtalk_webhook":
      return {
        webhook_masked: maskSecret(String(rawConfig.webhook ?? "")),
        has_secret: Boolean(rawConfig.secret),
      };
    case "dingtalk_app":
      return {
        client_id: String(rawConfig.client_id ?? ""),
        client_secret_masked: maskSecret(String(rawConfig.client_secret ?? "")),
        conversation_id: String(rawConfig.conversation_id ?? ""),
      };
    case "feishu":
      return {
        webhook_masked: maskSecret(String(rawConfig.webhook ?? "")),
        has_secret: Boolean(rawConfig.secret),
      };
    case "bark":
      return {
        server_url: String(rawConfig.server_url ?? "https://api.day.app"),
        device_key_masked: maskSecret(String(rawConfig.device_key ?? "")),
      };
    case "webhook":
      return {
        url_masked: maskSecret(String(rawConfig.url ?? "")),
      };
  }
}
