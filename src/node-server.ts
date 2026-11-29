import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleHttpRequest } from "./api.ts";
import { resolveAdminPath, type RuntimeEnv } from "./config.ts";
import { SqliteAdapter } from "./db-sqlite.ts";
import { runCronTick } from "./monitor.ts";
import { Store } from "./store.ts";
import { pollTelegramUpdatesOnce } from "./telegram-bot.ts";

function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export interface NodeServerHandle {
  port: number;
  host: string;
  adminPath: string | null;
  close: () => Promise<void>;
}

export async function startNodeServer(options: {
  env?: RuntimeEnv & { HOST?: string; PORT?: string; DB_PATH?: string };
  migrationsDir?: string;
  disableScheduler?: boolean;
} = {}): Promise<NodeServerHandle> {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const env = options.env ?? (process.env as unknown as RuntimeEnv & { HOST?: string; PORT?: string; DB_PATH?: string });
  const dbPath = env.DB_PATH?.trim() || join(rootDir, "data", "cdt-guard.db");
  const migrationsDir = options.migrationsDir ?? join(rootDir, "migrations");

  const db = new SqliteAdapter(dbPath);
  db.migrate(migrationsDir);

  let adminPath: string | null = null;
  if (env.ADMIN_PASSWORD?.trim()) {
    const resolved = await resolveAdminPath(env, new Store(db));
    adminPath = resolved.path;
  }

  const host = env.HOST?.trim() || "127.0.0.1";
  const requestedPort = Number(env.PORT ?? "8787");

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${host}:${requestedPort}`}`;
      const url = new URL(req.url || "/", origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyBuf = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const method = req.method || "GET";
      const webReq = new Request(url.toString(), {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : bodyBuf,
      });

      const webRes = await handleHttpRequest(webReq, env, db, { subrequestLimit: null });
      res.statusCode = webRes.status;
      webRes.headers.forEach((val, key) => res.setHeader(key, val));
      const out = Buffer.from(await webRes.arrayBuffer());
      res.end(out);
    } catch (err) {
      console.error("http_handler_error", err);
      res.statusCode = 500;
      res.end("Internal Server Error");
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  let timer: ReturnType<typeof setInterval> | null = null;
  let tgTimer: ReturnType<typeof setInterval> | null = null;
  if (!options.disableScheduler) {
    const tick = async () => {
      const now = Date.now();
      try {
        await runCronTick(env, db, now, now, { subrequestLimit: null });
      } catch (err) {
        console.error("scheduler_tick_error", err);
      }
    };
    void tick();
    timer = setInterval(() => void tick(), 60_000);
    tgTimer = setInterval(() => void pollTelegramUpdatesOnce(env, db), 15_000);
  }

  return {
    port: actualPort,
    host,
    adminPath,
    close: async () => {
      if (timer) clearInterval(timer);
      if (tgTimer) clearInterval(tgTimer);
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnv(process.env.ENV_FILE || ".env");
  startNodeServer()
    .then((handle) => {
      const entry = handle.adminPath ? `http://${handle.host}:${handle.port}${handle.adminPath}` : "disabled (ADMIN_PASSWORD unset)";
      console.log(`[aliyun-cdt-guard] Node.js server listening on ${handle.host}:${handle.port}`);
      console.log(`[aliyun-cdt-guard] Secret Web console entry: ${entry}`);
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("startup_failed", err);
      process.exit(1);
    });
}
