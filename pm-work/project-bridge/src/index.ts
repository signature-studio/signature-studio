import { Hono } from "hono";
import { BOT_LOGINS, BRIDGE_CONFIG, BRIDGE_VERSION, resolveDispatchMode } from "./config.ts";
import { ClientErrorBridge, syncClosedClientErrorToKv } from "./client-error.ts";
import { handleScheduled, isKillSwitchEnabled, markKillSwitchResumePending } from "./cron.ts";
import { processDependabotWebhook } from "./dependabot.ts";
import {
  executeEffects,
  fetchOpenBlockedBy,
  ghRest,
  mintInstallationToken,
  resolveProjectContentNode,
} from "./github.ts";
import { BridgeStateDO, type ApplyEventResult, type SeedIssueInput } from "./issue-do.ts";
import type { Env, TransitionEvent } from "./types.ts";
import {
  normalizeWebhook,
  parseStructuredReport,
  verifyHmacSha256,
  type WebhookPayload,
} from "./webhooks.ts";

export { BridgeStateDO, ClientErrorBridge };

const getBridgeDoStub = (env: Env): DurableObjectStub | null => {
  const ns = env.BRIDGE_STATE_DO;
  if (!ns) return null;
  return ns.get(ns.idFromName(BRIDGE_CONFIG.doSingletonName));
};

const hasGitHubEffects = (effects: readonly { kind: string }[]): boolean =>
  effects.some((e) => e.kind !== "schedule-retry-alarm" && e.kind !== "unblock-dependents");

const applyDoEvent = async (
  doStub: DurableObjectStub,
  issueNumber: number,
  event: TransitionEvent,
  idempotencyKey?: string,
): Promise<ApplyEventResult> => {
  const res = await doStub.fetch("https://do/event", {
    method: "POST",
    body: JSON.stringify({ issueNumber, event, idempotencyKey }),
  });
  return (await res.json()) as ApplyEventResult;
};

const checkCooldown = async (
  doStub: DurableObjectStub,
  key: string,
  cooldownMs: number,
): Promise<boolean> => {
  const res = await doStub.fetch("https://do/cooldown", {
    method: "POST",
    body: JSON.stringify({ key, cooldownMs }),
  });
  const data = (await res.json()) as { allowed: boolean };
  return data.allowed;
};

export const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) =>
  c.json({
    ok: true,
    version: BRIDGE_VERSION,
    do: "BridgeStateDO",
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
  const delivery = c.req.header("x-github-delivery") ?? "";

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

  const killSwitch = await isKillSwitchEnabled(c.env);
  if (killSwitch) await markKillSwitchResumePending(c.env);

  const normalized = normalizeWebhook(eventName, payload, killSwitch, delivery);
  if (normalized.kind === "ignore" || normalized.kind === "push-main") {
    return c.json({ ok: true, kind: normalized.kind });
  }

  const doStub = getBridgeDoStub(c.env);
  if (!doStub) return c.json({ ok: false, error: "do-binding-missing" }, 503);

  const token = await mintInstallationToken(c.env);

  if (normalized.kind === "dependabot") {
    if (killSwitch && normalized.mode !== "disarm") {
      return c.json({ ok: true, killSwitch: true, skipped: "dependabot" });
    }
    const decision = await processDependabotWebhook(
      token,
      c.env,
      normalized.mode,
      normalized.prNumber,
      normalized.headSha,
      doStub,
    );
    return c.json({ ok: true, kind: "dependabot", reason: decision.reason });
  }

  if (normalized.kind === "project-event") {
    const resolved = await resolveProjectContentNode(token, normalized.contentNodeId);
    if (!resolved) return c.json({ ok: true, ignored: "project-node-unresolved" });
    const ev: TransitionEvent =
      normalized.targetStatus === "Ready"
        ? { type: "project.moved_to_ready", senderTrusted: normalized.senderTrusted, killSwitch }
        : { type: "operator.sendback", senderTrusted: normalized.senderTrusted, killSwitch };
    const result = await applyDoEvent(
      doStub,
      resolved.issueNumber,
      ev,
      delivery ? `webhook:${delivery}` : undefined,
    );
    await executeEffects(token, c.env, result.effects);
    return c.json({
      ok: true,
      issue: resolved.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.kind === "check-suite-agent") {
    const checks = await ghRest<{
      check_runs?: Array<{ name?: string; conclusion?: string | null }>;
    }>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/commits/${normalized.headSha}/check-runs?per_page=100`,
    );
    const runs = checks.check_runs ?? [];
    const failed = runs.find(
      (r) =>
        r.conclusion === "failure" ||
        r.conclusion === "timed_out" ||
        r.conclusion === "startup_failure",
    );
    let ev: TransitionEvent;
    if (failed && failed.name) {
      ev = { type: "ci.failed", headSha: normalized.headSha, checkName: failed.name, killSwitch };
    } else if (normalized.conclusion === "success") {
      const reviews = await ghRest<
        Array<{ user?: { login?: string }; state?: string; commit_id?: string }>
      >(
        token,
        "GET",
        `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${normalized.prNumber}/reviews?per_page=100`,
      );
      const pmApproved = reviews.some(
        (r) =>
          r.user?.login === BOT_LOGINS.review &&
          r.state?.toUpperCase() === "APPROVED" &&
          r.commit_id === normalized.headSha,
      );
      ev = {
        type: "check_suite.succeeded",
        headSha: normalized.headSha,
        allRequiredGreen: true,
        pmApproved,
        killSwitch,
      };
    } else {
      return c.json({ ok: true, ignored: `check-suite:${normalized.conclusion}` });
    }
    const result = await applyDoEvent(
      doStub,
      normalized.issueNumber,
      ev,
      `check-suite:${normalized.prNumber}:${normalized.headSha}:${ev.type}`,
    );
    await executeEffects(token, c.env, result.effects);
    return c.json({
      ok: true,
      issue: normalized.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.cooldown) {
    const allowed = await checkCooldown(doStub, normalized.cooldown.key, normalized.cooldown.ms);
    if (!allowed) return c.json({ ok: true, skipped: "cooldown" });
  }

  if (normalized.closedClientError) {
    await syncClosedClientErrorToKv(
      token,
      c.env,
      normalized.closedClientError.fingerprint,
      normalized.closedClientError.issueNumber,
      normalized.closedClientError.stateReason,
    );
  }

  let issueEvent = normalized.event;
  if (issueEvent.type === "issue.opened" || issueEvent.type === "issue.typed") {
    const nativeBlockers = await fetchOpenBlockedBy(token, normalized.issueNumber);
    if (nativeBlockers.length > 0) {
      issueEvent = {
        ...issueEvent,
        blockedBy: [...new Set([...issueEvent.blockedBy, ...nativeBlockers])].sort((a, b) => a - b),
      };
    }
  }

  const result = await applyDoEvent(
    doStub,
    normalized.issueNumber,
    issueEvent,
    normalized.idempotencyKey,
  );
  await executeEffects(token, c.env, result.effects);
  return c.json({
    ok: true,
    duplicate: result.duplicate,
    issue: normalized.issueNumber,
    state: result.record.state,
    effects: result.effects.length,
    unblocked: result.unblockedIssues,
  });
});

const requireInternalAuth = async (
  secret: string | undefined,
  rawBody: string,
  sig: string | undefined,
) => {
  if (!secret)
    return { ok: false as const, status: 503 as const, error: "internal secret unconfigured" };
  if (!(await verifyHmacSha256(secret, rawBody, sig))) {
    return { ok: false as const, status: 401 as const, error: "invalid signature" };
  }
  return { ok: true as const };
};

app.post("/internal/report", async (c) => {
  const rawBody = await c.req.text();
  const auth = await requireInternalAuth(
    c.env.BRIDGE_INTERNAL_SECRET,
    rawBody,
    c.req.header("x-bridge-signature-256"),
  );
  if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);

  const doStub = getBridgeDoStub(c.env);
  if (!doStub) return c.json({ ok: false, error: "do-binding-missing" }, 503);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    return c.json({ ok: false, error: "invalid json" }, 400);
  }
  const killSwitch = await isKillSwitchEnabled(c.env);
  const parsed = parseStructuredReport(rawJson, null, killSwitch);
  if (!parsed) {
    return c.json({ ok: false, error: "invalid report payload" }, 400);
  }
  const result = await applyDoEvent(
    doStub,
    parsed.issueNumber,
    parsed.event,
    parsed.idempotencyKey,
  );
  if (hasGitHubEffects(result.effects)) {
    const token = await mintInstallationToken(c.env);
    await executeEffects(token, c.env, result.effects);
  }
  return c.json({
    ok: true,
    duplicate: result.duplicate,
    state: result.record.state,
    effects: result.effects.length,
  });
});

app.post("/internal/seed", async (c) => {
  const rawBody = await c.req.text();
  const auth = await requireInternalAuth(
    c.env.BRIDGE_INTERNAL_SECRET,
    rawBody,
    c.req.header("x-bridge-signature-256"),
  );
  if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);

  const doStub = getBridgeDoStub(c.env);
  if (!doStub) return c.json({ ok: false, error: "do-binding-missing" }, 503);

  let body: { issues?: SeedIssueInput[]; force?: boolean };
  try {
    body = JSON.parse(rawBody) as { issues?: SeedIssueInput[]; force?: boolean };
  } catch {
    return c.json({ ok: false, error: "invalid json" }, 400);
  }
  if (!Array.isArray(body.issues))
    return c.json({ ok: false, error: "issues array required" }, 400);

  const res = await doStub.fetch("https://do/seed", {
    method: "POST",
    body: JSON.stringify({ issues: body.issues, force: Boolean(body.force) }),
  });
  return c.json({ ok: true, ...((await res.json()) as Record<string, unknown>) });
});

app.notFound((c) => c.json({ ok: false, error: "not found" }, 404));

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(handleScheduled(controller, env, getBridgeDoStub(env)));
  },
};
