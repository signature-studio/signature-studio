import { ClientErrorBridge } from "./client-error.ts";
import { handleScheduled } from "./cron.ts";
import { BridgeStateDO } from "./issue-do.ts";
import { app, getBridgeDoStub } from "./router.ts";
import type { Env } from "./types.ts";
export { app, BridgeStateDO, ClientErrorBridge };
const worker: ExportedHandler<Env> = {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(handleScheduled(controller, env, getBridgeDoStub(env)));
  },
};
export default worker;
