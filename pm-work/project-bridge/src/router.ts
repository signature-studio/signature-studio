import { Hono } from "hono";
import { BRIDGE_CONFIG, BRIDGE_VERSION, FSM_THRESHOLDS, resolveDispatchMode } from "./config.ts";
import { syncClosedClientErrorToKv } from "./client-error.ts";
import { isKillSwitchEnabled, markKillSwitchResumePending } from "./cron.ts";
import {
  processDependabotWebhook,
  releaseDeferredAgentPrsAfterDependabot,
  releaseDeferredDependabotAfterAgent,
} from "./dependabot.ts";
import {
  executeEffects,
  fetchCommitCheckRuns,
  fetchOpenBlockedBy,
  fetchPullReviews,
  hasOcPmApproval,
  inspectCommitChecks,
  mintInstallationToken,
  resolveProjectContentNode,
} from "./github.ts";
import { hasGitHubEffects, type ApplyEventResult, type SeedIssueInput } from "./issue-do.ts";
import type { Env, TransitionEvent } from "./types.ts";
import {
  normalizeWebhook,
  parseStructuredReport,
  verifyHmacSha256,
  type WebhookPayload,
} from "./webhooks.ts";

export const getBridgeDoStub = (env: Env): DurableObjectStub | null => {
  const ns = env.BRIDGE_STATE_DO;
  if (!ns) return null;
  return ns.get(ns.idFromName(BRIDGE_CONFIG.doSingletonName));
};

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

const executeWithOutbox = async (
  doStub: DurableObjectStub,
  getToken: () => Promise<string>,
  env: Env,
  result: ApplyEventResult,
): Promise<void> => {
  if (!hasGitHubEffects(result.effects)) return;
  try {
    const token = await getToken();
    await executeEffects(token, env, result.effects);
    if (result.outboxId) {
      await doStub.fetch("https://do/outbox/ack", {
        method: "POST",
        body: JSON.stringify({ outboxId: result.outboxId }),
      });
    }
  } catch (err) {
    if (result.outboxId) {
      await doStub
        .fetch("https://do/outbox/fail", {
          method: "POST",
          body: JSON.stringify({ outboxId: result.outboxId }),
        })
        .catch(() => {
          /* preserve original error if fail-schedule itself fails */
        });
    }
    throw err;
  }
};

const inspectAgentPrGate = async (token: string, prNumber: number, headSha: string) => {
  const [runsResp, reviewsResp] = await Promise.all([
    fetchCommitCheckRuns(token, headSha),
    fetchPullReviews(token, prNumber),
  ]);
  const pmApproved = hasOcPmApproval(reviewsResp.reviews, headSha, reviewsResp.truncated);
  const checks = inspectCommitChecks(runsResp.runs, {
    truncated: runsResp.truncated,
    pmApproved,
  });
  return { pmApproved, checks, allRequiredGreen: checks.state === "ready" };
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

  let cachedToken: string | null = null;
  const getToken = async (): Promise<string> => {
    cachedToken ??= await mintInstallationToken(c.env);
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
      doStub,
    );
    let releasedAgents: number[] = [];
    if (!killSwitch && (normalized.mode === "disarm" || normalized.mode === "dequeued")) {
      releasedAgents = await releaseDeferredAgentPrsAfterDependabot(token, c.env, doStub);
    }
    return c.json({
      ok: true,
      kind: "dependabot",
      reason: decision.reason,
      ...(releasedAgents.length > 0 ? { releasedAgents } : {}),
    });
  }

  if (normalized.kind === "project-event") {
    const token = await getToken();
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
    await executeWithOutbox(doStub, getToken, c.env, result);
    return c.json({
      ok: true,
      issue: resolved.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.kind === "check-suite-agent") {
    const token = await getToken();
    const gate = await inspectAgentPrGate(token, normalized.prNumber, normalized.headSha);
    let ev: TransitionEvent;
    if (gate.checks.state === "failing" && gate.checks.failedCheckName) {
      ev = {
        type: "ci.failed",
        headSha: normalized.headSha,
        checkName: gate.checks.failedCheckName,
        killSwitch,
      };
    } else if (gate.allRequiredGreen && gate.pmApproved) {
      ev = {
        type: "check_suite.succeeded",
        headSha: normalized.headSha,
        allRequiredGreen: true,
        pmApproved: true,
        killSwitch,
      };
    } else {
      return c.json({
        ok: true,
        ignored: `check-suite:${gate.checks.state}:pm=${gate.pmApproved}`,
      });
    }
    const result = await applyDoEvent(
      doStub,
      normalized.issueNumber,
      ev,
      `check-suite:${normalized.prNumber}:${normalized.headSha}:${ev.type}`,
    );
    await executeWithOutbox(doStub, getToken, c.env, result);
    return c.json({
      ok: true,
      issue: normalized.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.kind === "review-approved-agent") {
    const allowed = await checkCooldown(
      doStub,
      `auto-merge:${normalized.issueNumber}:${normalized.headSha}`,
      FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
    );
    if (!allowed) return c.json({ ok: true, skipped: "cooldown" });
    const token = await getToken();
    const gate = await inspectAgentPrGate(token, normalized.prNumber, normalized.headSha);
    if (!gate.allRequiredGreen) {
      return c.json({ ok: true, ignored: `review-approved:checks-${gate.checks.state}` });
    }
    const result = await applyDoEvent(
      doStub,
      normalized.issueNumber,
      {
        type: "review.approved",
        headSha: normalized.headSha,
        allRequiredGreen: true,
        killSwitch,
      },
      `review-approved:${normalized.prNumber}:${normalized.headSha}`,
    );
    await executeWithOutbox(doStub, getToken, c.env, result);
    return c.json({
      ok: true,
      issue: normalized.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.kind === "agent-pr-dequeued") {
    let releasedDependabot: number[] = [];
    if (!killSwitch) {
      releasedDependabot = await releaseDeferredDependabotAfterAgent(
        await getToken(),
        c.env,
        doStub,
      );
    }
    if (normalized.reason?.toUpperCase() === "MANUAL") {
      return c.json({
        ok: true,
        ignored: "agent-pr-dequeued:manual",
        ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
      });
    }
    const recheckCountRes = await doStub.fetch("https://do/mq-recheck/get", {
      method: "POST",
      body: JSON.stringify({ prNumber: normalized.prNumber, headSha: normalized.headSha }),
    });
    const { count: priorMqRecheckCount } = (await recheckCountRes.json()) as { count: number };
    const gate =
      !normalized.dirty && !killSwitch && priorMqRecheckCount < FSM_THRESHOLDS.maxMqRecheckPerSha
        ? await inspectAgentPrGate(await getToken(), normalized.prNumber, normalized.headSha)
        : { pmApproved: false, allRequiredGreen: false };
    const willRecheck =
      !normalized.dirty &&
      gate.allRequiredGreen &&
      gate.pmApproved &&
      priorMqRecheckCount < FSM_THRESHOLDS.maxMqRecheckPerSha;
    const cooldownAllowed = await checkCooldown(
      doStub,
      willRecheck
        ? `auto-merge:${normalized.issueNumber}:${normalized.headSha}`
        : `conflict:${normalized.issueNumber}`,
      willRecheck
        ? FSM_THRESHOLDS.autoMergeRecheckCooldownMs
        : FSM_THRESHOLDS.mergeConflictCooldownMs,
    );
    if (!cooldownAllowed) {
      return c.json({
        ok: true,
        skipped: "cooldown",
        ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
      });
    }
    const result = await applyDoEvent(doStub, normalized.issueNumber, {
      type: "pr.dequeued",
      reason: normalized.reason,
      headSha: normalized.headSha,
      dirty: normalized.dirty,
      allRequiredGreen: gate.allRequiredGreen,
      pmApproved: gate.pmApproved,
      priorMqRecheckCount,
      killSwitch,
    });
    await executeWithOutbox(doStub, getToken, c.env, result);
    if (result.effects.some((e) => e.kind === "dispatch-review")) {
      await doStub.fetch("https://do/mq-recheck/inc", {
        method: "POST",
        body: JSON.stringify({ prNumber: normalized.prNumber, headSha: normalized.headSha }),
      });
    }
    return c.json({
      ok: true,
      issue: normalized.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
      ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
    });
  }

  if (normalized.kind === "agent-pr-merged") {
    const releasedDependabot = killSwitch
      ? []
      : await releaseDeferredDependabotAfterAgent(await getToken(), c.env, doStub);
    return c.json({
      ok: true,
      kind: "agent-pr-merged",
      ...(releasedDependabot.length > 0 ? { releasedDependabot } : {}),
    });
  }

  if (normalized.cooldown) {
    const allowed = await checkCooldown(doStub, normalized.cooldown.key, normalized.cooldown.ms);
    if (!allowed) return c.json({ ok: true, skipped: "cooldown" });
  }

  if (normalized.closedClientError) {
    await syncClosedClientErrorToKv(
      await getToken(),
      c.env,
      normalized.closedClientError.fingerprint,
      normalized.closedClientError.issueNumber,
      normalized.closedClientError.stateReason,
      Date.now(),
      normalized.closedClientError.closedAt,
    );
  }

  let issueEvent = normalized.event;
  if (
    issueEvent.type === "issue.opened" ||
    issueEvent.type === "issue.typed" ||
    issueEvent.type === "issue.reopened"
  ) {
    const nativeBlockers = await fetchOpenBlockedBy(await getToken(), normalized.issueNumber);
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
  await executeWithOutbox(doStub, getToken, c.env, result);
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
  await executeWithOutbox(doStub, () => mintInstallationToken(c.env), c.env, result);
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
