import assert from "node:assert/strict";
import test from "node:test";
import { sendNotification } from "../src/notify.ts";

test("sendNotification supports telegram, signed dingtalk_webhook, feishu, bark, and webhook", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("oapi.dingtalk.com")) {
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    }
    if (url.includes("open.feishu.cn")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    if (url.includes("api.day.app")) {
      return new Response(JSON.stringify({ code: 200 }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const payload = { title: "Alert", message: "Usage 180 GB", level: "warn" as const, timestamp: 1700000000000 };

    await sendNotification("telegram", { bot_token: "123:abc", chat_id: "999" }, payload);
    assert.ok(calls[0].url.endsWith("/bot123:abc/sendMessage"));
    assert.equal(calls[0].body.chat_id, "999");

    await sendNotification(
      "dingtalk_webhook",
      { webhook: "https://oapi.dingtalk.com/robot/send?access_token=tok", secret: "SEC123" },
      payload,
    );
    const dingUrl = new URL(calls[1].url);
    assert.ok(dingUrl.searchParams.get("sign"));
    assert.ok(dingUrl.searchParams.get("timestamp"));

    await sendNotification("feishu", { webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/abc", secret: "sec" }, payload);
    assert.ok(calls[2].body.sign);

    await sendNotification("bark", { device_key: "dev123" }, payload);
    assert.equal(calls[3].body.device_key, "dev123");

    await sendNotification("webhook", { url: "https://hooks.example.com/cdt" }, payload);
    assert.equal(calls[4].body.level, "warn");

    await assert.rejects(() =>
      sendNotification("dingtalk_webhook", { webhook: "https://evil.example.com/robot/send?access_token=1" }, payload),
    );
    await assert.rejects(() => sendNotification("webhook", { url: "http://insecure.example.com/hook" }, payload));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
