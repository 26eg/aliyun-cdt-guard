import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleHttpRequest } from "../src/api.ts";
import { normalizeAdminPath, resolveAdminPath, type RuntimeEnv } from "../src/config.ts";
import { decryptSecret, encryptSecret, maskSecret, signToken, timingSafeEqual, verifyToken } from "../src/crypto.ts";
import { SqliteAdapter } from "../src/db-sqlite.ts";
import { Store } from "../src/store.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

function makeDb(): SqliteAdapter {
  const db = new SqliteAdapter(":memory:");
  db.migrate(migrationsDir);
  return db;
}

test("AES-256-GCM encrypt/decrypt and wrong key rejection", async () => {
  const cipher = await encryptSecret("my-aliyun-secret-xyz", "master-pass-1");
  assert.ok(cipher.startsWith("v1:"));
  assert.notEqual(cipher.includes("my-aliyun-secret-xyz"), true);
  assert.equal(await decryptSecret(cipher, "master-pass-1"), "my-aliyun-secret-xyz");
  await assert.rejects(() => decryptSecret(cipher, "wrong-pass"));
});

test("HMAC session token sign/verify and expiry", async () => {
  const valid = await signToken({ role: "admin", exp: Date.now() + 60_000 }, "secret-k");
  const parsed = await verifyToken<{ role: string }>(valid, "secret-k");
  assert.equal(parsed?.role, "admin");
  assert.equal(await verifyToken(valid, "other-k"), null);

  const expired = await signToken({ role: "admin", exp: Date.now() - 1000 }, "secret-k");
  assert.equal(await verifyToken(expired, "secret-k"), null);
});

test("timingSafeEqual and maskSecret", async () => {
  assert.equal(await timingSafeEqual("alpha-123", "alpha-123"), true);
  assert.equal(await timingSafeEqual("alpha-123", "alpha-124"), false);
  assert.equal(await timingSafeEqual("short", "much-longer-string"), false);
  assert.equal(maskSecret("LTAI5tDummyKey9876"), "LTAI****9876");
  assert.equal(maskSecret("abc"), "****");
});

test("resolveAdminPath auto-generates UUID and honors explicit env override", async () => {
  const db = makeDb();
  try {
    const store = new Store(db);
    const first = await resolveAdminPath({ ADMIN_PATH: "" }, store);
    assert.match(first.path, /^\/[0-9a-f-]{36}$/);
    assert.equal(first.newlyGenerated, true);
    assert.equal(first.lockedByEnv, false);

    const second = await resolveAdminPath({}, store);
    assert.equal(second.path, first.path);
    assert.equal(second.newlyGenerated, false);

    const noSlash = await resolveAdminPath({ ADMIN_PATH: "my-guard" }, store);
    assert.equal(noSlash.path, "/my-guard");
    assert.equal(noSlash.lockedByEnv, true);

    const multiSlash = await resolveAdminPath({ ADMIN_PATH: "///secret-panel///" }, store);
    assert.equal(multiSlash.path, "/secret-panel");
    assert.equal(multiSlash.lockedByEnv, true);

    assert.throws(() => normalizeAdminPath("/api/hack"));
    assert.throws(() => normalizeAdminPath("/../etc"));
  } finally {
    db.close();
  }
});

test("handleHttpRequest enforces hidden entry, 404 isolation, cookie path, and lockout", async () => {
  const db = makeDb();
  try {
    // 1. Disabled when ADMIN_PASSWORD is unset
    const disabledRes = await handleHttpRequest(new Request("https://guard.example/"), {}, db);
    assert.equal(disabledRes.status, 404);

    const env: RuntimeEnv = { ADMIN_PASSWORD: "StrongPassword!1", ADMIN_PATH: "auto" };

    // 2. Root returns 404 when auto UUID entry is active
    const rootRes = await handleHttpRequest(new Request("https://guard.example/"), env, db);
    assert.equal(rootRes.status, 404);

    const store = new Store(db);
    const generatedPath = await store.getSetting("admin_path");
    assert.ok(generatedPath && generatedPath.startsWith("/"));

    // 3. UI loads on secret path
    const uiRes = await handleHttpRequest(new Request(`https://guard.example${generatedPath}`), env, db);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(html.includes(generatedPath));

    // 4. Protected API requires auth
    const unauthRes = await handleHttpRequest(
      new Request(`https://guard.example${generatedPath}/api/overview`),
      env,
      db,
    );
    assert.equal(unauthRes.status, 401);

    // 5. Brute-force lockout after 5 failed attempts
    for (let i = 0; i < 5; i++) {
      const failRes = await handleHttpRequest(
        new Request(`https://guard.example${generatedPath}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.7" },
          body: JSON.stringify({ password: "wrong" }),
        }),
        env,
        db,
      );
      assert.equal(failRes.status, 401);
    }
    const lockedRes = await handleHttpRequest(
      new Request(`https://guard.example${generatedPath}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.7" },
        body: JSON.stringify({ password: "StrongPassword!1" }),
      }),
      env,
      db,
    );
    assert.equal(lockedRes.status, 429);

    // 6. Valid login from non-locked IP issues scoped HttpOnly cookie
    const okRes = await handleHttpRequest(
      new Request(`https://guard.example${generatedPath}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.8" },
        body: JSON.stringify({ password: "StrongPassword!1" }),
      }),
      env,
      db,
    );
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes(`Path=${generatedPath}`));
    assert.ok(setCookie.includes("Secure"));
  } finally {
    db.close();
  }
});
