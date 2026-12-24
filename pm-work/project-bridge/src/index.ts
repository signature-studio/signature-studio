import { ClientErrorBridge } from "./client-error.ts";
import { handleScheduled } from "./cron.ts";
import { app } from "./router.ts";
import type { Env } from "./types.ts";

export { app, ClientErrorBridge };

const worker: ExportedHandler<Env> = {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(handleScheduled(controller, env));
  },
};

export default worker;
