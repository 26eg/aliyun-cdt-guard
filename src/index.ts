import { handleHttpRequest } from "./api.ts";
import type { RuntimeEnv } from "./config.ts";
import { D1Adapter } from "./db-d1.ts";
import { runCronTick } from "./monitor.ts";

export default {
  async scheduled(controller, env) {
    const now = Date.now();
    if (now - controller.scheduledTime > 180_000) {
      console.warn("stale_cron_trigger");
      return;
    }
    const db = new D1Adapter(env.DB);
    await runCronTick(env as unknown as RuntimeEnv, db, now, controller.scheduledTime, {
      subrequestLimit: 40,
    });
  },

  async fetch(request, env) {
    const db = new D1Adapter(env.DB);
    return handleHttpRequest(request, env as unknown as RuntimeEnv, db, {
      subrequestLimit: 40,
    });
  },
} satisfies ExportedHandler<Env>;
