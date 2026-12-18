import { ClientErrorBridge } from "./client-error.ts";
import { handleScheduled } from "./cron.ts";
import { BridgeStateDO } from "./issue-do.ts";
import { app, getBridgeDoStub } from "./router.ts";
import type { Env } from "./types.ts";

export { app, BridgeStateDO, ClientErrorBridge };

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(handleScheduled(controller, env, getBridgeDoStub(env)));
  },
};
