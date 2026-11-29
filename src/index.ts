import { handleHttpRequest } from "./api.ts";
import type { RuntimeEnv } from "./config.ts";
import { D1Adapter } from "./db-d1.ts";
import { runCronTick } from "./monitor.ts";
import { ensureSchema } from "./schema.ts";

let schemaPromise: Promise<void> | null = null;

async function initDb(d1: D1Database): Promise<D1Adapter> {
  const db = new D1Adapter(d1);
  if (!schemaPromise) {
    schemaPromise = ensureSchema(db).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  await schemaPromise;
  return db;
}

export default {
  async scheduled(controller, env) {
    const now = Date.now();
    if (now - controller.scheduledTime > 180_000) {
      console.warn("stale_cron_trigger");
      return;
    }
    const db = await initDb(env.DB);
    await runCronTick(env as unknown as RuntimeEnv, db, now, controller.scheduledTime, {
      subrequestLimit: 40,
    });
  },

  async fetch(request, env) {
    const db = await initDb(env.DB);
    return handleHttpRequest(request, env as unknown as RuntimeEnv, db, {
      subrequestLimit: 40,
    });
  },
} satisfies ExportedHandler<Env>;
