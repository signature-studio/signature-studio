import { Hono } from "hono";
import { BRIDGE_VERSION, resolveDispatchMode } from "./config.ts";
import { executeClientErrorRedrive } from "./client-error.ts";
import {
  isKillSwitchEnabled,
  reconcileClosedIssueWithDependents,
  reconcileLiveIssue,
} from "./cron.ts";
import {
  processDependabotWebhook,
  releaseDeferredAgentPrsAfterDependabot,
  releaseDeferredDependabotAfterAgent,
} from "./dependabot.ts";
import { mintInstallationToken, resolveProjectContentNode } from "./github.ts";
import type { Env } from "./types.ts";
import { normalizeWebhook, verifyHmacSha256, type WebhookPayload } from "./webhooks.ts";

export const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) =>
  c.json({
    ok: true,
    version: BRIDGE_VERSION,
    stateless: true,
    dispatchMode: resolveDispatchMode(c.env.DISPATCH_MODE),
  }),
);

app.get("/kill-switch", async (c) => {
  const enabled = await isKillSwitchEnabled(c.env);
  return c.json({ enabled }, 200, { "Cache-Control": "no-store" });
});

app.post("/webhook", async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header("x-hub-signature-256");
  const eventName = c.req.header("x-github-event") ?? "";

  if (!(await verifyHmacSha256(c.env.GITHUB_WEBHOOK_SECRET, rawBody, sig))) {
    return c.json({ ok: false, error: "invalid signature" }, 401);
  }
  if (eventName === "ping") return c.json({ ok: true, pong: true });

  let payload: WebhookPayload;
  try {
    payload = JSON.parse(rawBody) as WebhookPayload;
  } catch {
    return c.json({ ok: false, error: "invalid json" }, 400);
  }

  const nowMs = Date.now();
  const killSwitch = await isKillSwitchEnabled(c.env);
  const deliveryId = c.req.header("x-github-delivery")?.trim() || undefined;
  const normalized = normalizeWebhook(eventName, payload, nowMs, deliveryId);
  if (normalized.kind === "ignore" || normalized.kind === "push-main") {
    return c.json({ ok: true, kind: normalized.kind });
  }

  let cachedToken: string | null = null;
  const getToken = async (): Promise<string> => {
    cachedToken ??= await mintInstallationToken(c.env, nowMs);
    return cachedToken;
  };

  if (normalized.kind === "dependabot") {
    if (killSwitch && normalized.mode !== "disarm") {
      return c.json({ ok: true, killSwitch: true, skipped: "dependabot" });
    }
    const token = await getToken();
    const decision = await processDependabotWebhook(
      token,
      c.env,
      normalized.mode,
      normalized.prNumber,
      normalized.headSha,
      nowMs,
      { fromCheckSuite: Boolean(normalized.conclusion) },
    );
    let releasedAgents: number[] = [];
    if (
      !killSwitch &&
      (normalized.mode === "disarm" ||
        normalized.mode === "dequeued" ||
        (normalized.mode === "verify-failure" && decision.reason === "disarmed"))
    ) {
      releasedAgents = await releaseDeferredAgentPrsAfterDependabot(token, c.env, nowMs);
    }
    return c.json({
      ok: true,
      kind: "dependabot",
      reason: decision.reason,
      ...(releasedAgents.length > 0 ? { releasedAgents } : {}),
    });
  }

  if (normalized.kind === "client-error-redrive") {
    if (killSwitch) {
      // Deferred naturally: the next */2 cron tick replays pending client-error-drain comments once kill switch is off.
      return c.json({
        ok: true,
        kind: "client-error-redrive",
        issue: normalized.issueNumber,
        killSwitch: true,
        deferred: "cron-on-resume",
      });
    }
    try {
      const token = await getToken();
      const outcome = await executeClientErrorRedrive(
        token,
        c.env,
        normalized.issueNumber,
        normalized.rearm,
        nowMs,
      );
      return c.json({
        ok: true,
        kind: "client-error-redrive",
        issue: normalized.issueNumber,
        ...outcome,
      });
    } catch (err) {
      console.error(
        `client-error-redrive #${normalized.issueNumber} failed; cron will retry:`,
        err,
      );
      return c.json(
        {
          ok: false,
          error: "client-error-redrive-failed",
          retryable: true,
          issue: normalized.issueNumber,
        },
        503,
      );
    }
  }

  if (normalized.kind === "project-event") {
    const token = await getToken();
    const resolved = await resolveProjectContentNode(token, normalized.contentNodeId);
    if (!resolved) return c.json({ ok: true, ignored: "project-node-unresolved" });
    const res = await reconcileLiveIssue(token, c.env, resolved.issueNumber, {
      trigger: normalized.trigger,
      killSwitch,
      nowMs,
      senderTrusted: normalized.senderTrusted,
    });
    return c.json({
      ok: true,
      issue: resolved.issueNumber,
      status: res.plan?.desiredStatus ?? null,
      reason: res.plan?.reason ?? "not-found",
      effects: res.completedCount,
    });
  }

  if (normalized.kind === "agent-pr-merged") {
    const releasedDependabot = killSwitch
      ? []
      : await releaseDeferredDependabotAfterAgent(await getToken(), c.env, nowMs);
    return c.json({
      ok: true,
      kind: "agent-pr-merged",
      issue: normalized.issueNumber,
      ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
    });
  }

  // normalized.kind === "reconcile-issue"
  const token = await getToken();
  let unblocked: number[] = [];
  let dependentUnblockFailed = false;
  let res: Awaited<ReturnType<typeof reconcileLiveIssue>> = {
    snapshot: null,
    plan: null,
    completedCount: 0,
    interceptedByMq: false,
    closedOrphanPrs: [],
  };

  if (normalized.trigger === "issue.closed") {
    // Shared with cron.ts Step 1 (`ProjectV2.items` query `"is:closed -status:Done"`):
    // reconciles native + body-only dependents BEFORE marking Done so any transient failure
    // leaves Status != Done and guarantees cron Step 1 retries both unblock and Done!
    const closedOutcome = await reconcileClosedIssueWithDependents(
      token,
      c.env,
      normalized.issueNumber,
      { closedTrigger: "issue.closed", killSwitch, nowMs },
    );
    unblocked = closedOutcome.unblocked;
    dependentUnblockFailed = closedOutcome.dependentUnblockDeferred;
    if (closedOutcome.closedResult) {
      res = closedOutcome.closedResult;
    }
  } else {
    res = await reconcileLiveIssue(token, c.env, normalized.issueNumber, {
      trigger: normalized.trigger,
      killSwitch,
      nowMs,
      senderTrusted: normalized.senderTrusted,
      dequeueReason: normalized.dequeueReason,
      deliveryId: normalized.deliveryId,
      prNumber: normalized.prNumber,
      headSha: normalized.headSha,
      inspectRestChecks: normalized.inspectRestChecks,
      incomingComment: normalized.incomingComment,
      incomingReview: normalized.incomingReview,
    });
  }

  let releasedDependabot: number[] = [];
  if (normalized.releaseDependabot && !killSwitch) {
    releasedDependabot = await releaseDeferredDependabotAfterAgent(token, c.env, nowMs);
  }

  return c.json({
    ok: true,
    issue: normalized.issueNumber,
    status: res.plan?.desiredStatus ?? null,
    reason: dependentUnblockFailed
      ? "dependent-unblock-deferred-to-cron"
      : (res.plan?.reason ?? "not-found"),
    effects: res.completedCount,
    ...(unblocked.length > 0 ? { unblocked } : {}),
    ...(dependentUnblockFailed ? { dependentUnblockDeferred: true } : {}),
    ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
  });
});

app.notFound((c) => c.json({ ok: false, error: "not found" }, 404));
