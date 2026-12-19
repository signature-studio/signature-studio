import { Hono } from "hono";
import {
  BRIDGE_CONFIG,
  BRIDGE_VERSION,
  FSM_THRESHOLDS,
  isTrustedTaskAuthor,
  resolveDispatchMode,
} from "./config.ts";
import { executeClientErrorRedrive, syncClosedClientErrorToKv } from "./client-error.ts";
import { isKillSwitchEnabled, markKillSwitchResumePending } from "./cron.ts";
import {
  processDependabotWebhook,
  releaseDeferredAgentPrsAfterDependabot,
  releaseDeferredDependabotAfterAgent,
} from "./dependabot.ts";
import {
  executeEffects,
  fetchAllIssueComments,
  fetchBlockingDependents,
  fetchCommitCheckRuns,
  fetchOpenBlockedBy,
  fetchPullReviews,
  ghRest,
  hasCodeQlCheckAnnotations,
  hasOcPmApproval,
  inspectCommitChecks,
  isMissingIssueError,
  mintInstallationToken,
  resolveProjectContentNode,
} from "./github.ts";
import { githubEffectsOnly, type ApplyEventResult, type SeedIssueInput } from "./issue-do.ts";
import type { Env, LiveBlockedDependent, TransitionEvent } from "./types.ts";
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
  const ghEffects = githubEffectsOnly(result.effects);
  if (ghEffects.length === 0) return;
  let completedCount = 0;
  try {
    const token = await getToken();
    await executeEffects(token, env, ghEffects, {
      onEffectDone: async (done) => {
        completedCount = done;
        if (result.outboxId) {
          await doStub
            .fetch("https://do/outbox/progress", {
              method: "POST",
              body: JSON.stringify({ outboxId: result.outboxId, completedCount: done }),
            })
            .catch(() => {});
        }
      },
    });
    // Always ack unconditionally on full success so a dropped progress RPC never leaves a stale outbox row.
    if (result.outboxId) {
      await doStub
        .fetch("https://do/outbox/ack", {
          method: "POST",
          body: JSON.stringify({ outboxId: result.outboxId }),
        })
        .catch(() => {});
    }
  } catch (err) {
    if (result.outboxId) {
      await doStub
        .fetch("https://do/outbox/fail", {
          method: "POST",
          body: JSON.stringify({ outboxId: result.outboxId, completedCount }),
        })
        .catch(() => {
          /* preserve original error if fail-schedule itself fails */
        });
    }
    throw err;
  }
};

const enrichIssueClosedEvent = async (
  doStub: DurableObjectStub,
  getToken: () => Promise<string>,
  issueNumber: number,
  event: Extract<TransitionEvent, { type: "issue.closed" }>,
): Promise<Extract<TransitionEvent, { type: "issue.closed" }>> => {
  let token: string;
  let liveDependents: LiveBlockedDependent[];
  try {
    token = await getToken();
    liveDependents = await fetchBlockingDependents(token, issueNumber);
  } catch (err) {
    console.error(
      `fetchBlockingDependents(#${issueNumber}) failed; holding dependents closed:`,
      err,
    );
    return event;
  }

  // Also verify live labels + native blockers for any SQL-tracked (body-text-only) dependent not
  // returned by GitHub's native `blocking` connection so neither Backlog nor Halted tasks with
  // `needs-owner` can ever launch unverified.
  try {
    const depRes = await doStub.fetch(`https://do/dependents/${issueNumber}`);
    if (depRes.ok) {
      const { issueNumbers = [] } = (await depRes.json()) as { issueNumbers?: number[] };
      const seen = new Set(liveDependents.map((d) => d.issueNumber));
      for (const depNum of issueNumbers) {
        if (seen.has(depNum) || depNum === issueNumber) continue;
        try {
          const [liveIssue, nativeOpen] = await Promise.all([
            ghRest<{
              node_id?: string | null;
              state?: string;
              pull_request?: unknown;
              type?: { name?: string | null } | null;
              user?: { login?: string | null } | null;
              labels?: Array<{ name?: string | null } | string | null>;
            }>(token, "GET", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${depNum}`),
            fetchOpenBlockedBy(token, depNum),
          ]);
          const isOpen = !liveIssue.pull_request && liveIssue.state?.toLowerCase() === "open";
          const labels = Array.isArray(liveIssue.labels) ? liveIssue.labels : null;
          const hasNeedsOwnerLabel =
            !labels ||
            labels.some((l) => {
              const name = typeof l === "string" ? l : l?.name;
              return (
                typeof name !== "string" ||
                name.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel.toLowerCase()
              );
            });
          liveDependents.push({
            issueNumber: depNum,
            nodeId: typeof liveIssue.node_id === "string" ? liveIssue.node_id : null,
            isOpen,
            isTask: liveIssue.type?.name === "Task",
            authorTrusted: isTrustedTaskAuthor(liveIssue.user?.login ?? null),
            hasNeedsOwnerLabel,
            openBlockedBy: nativeOpen.filter((n) => n !== issueNumber),
            closedBlockedBy: [issueNumber],
            fromNativeBlocking: false,
          });
        } catch (err) {
          console.error(`verify SQL-only dependent #${depNum} failed; failing closed:`, err);
          liveDependents.push({
            issueNumber: depNum,
            nodeId: null,
            isOpen: true,
            isTask: false,
            authorTrusted: false,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [issueNumber],
            closedBlockedBy: [],
            fromNativeBlocking: false,
            failClosed: true,
          });
        }
      }
    }
  } catch (err) {
    console.error(`listDependents(#${issueNumber}) lookup failed:`, err);
  }

  return { ...event, liveDependents };
};

/**
 * L-126 residual orphan-PR guard: when a verified oc-worker[bot] agent/issue-<N> PR is opened/reopened
 * after issue #N has already closed, close the orphan PR with an idempotent comment and keep #N Done.
 */
const closeOrphanPrIfIssueClosed = async (
  token: string,
  doStub: DurableObjectStub,
  env: Env,
  issueNumber: number,
  prNumber: number,
  headRef: string,
  killSwitch: boolean,
): Promise<{ closed: boolean; stateReason?: string | null }> => {
  const liveIssue = await ghRest<{
    state?: string;
    state_reason?: string | null;
    pull_request?: unknown;
  }>(token, "GET", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}`);
  if (liveIssue.pull_request || liveIssue.state?.toLowerCase() !== "closed") {
    return { closed: false };
  }
  const marker = `${BRIDGE_CONFIG.orphanPrClosedPrefix}issue=#${issueNumber} -->`;
  if (!killSwitch) {
    const comments = await fetchAllIssueComments(token, prNumber);
    const alreadyPosted = comments.items.some(
      (c) => typeof c.body === "string" && c.body.includes(marker),
    );
    if (!alreadyPosted) {
      await ghRest(
        token,
        "POST",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues/${prNumber}/comments`,
        {
          body: `${marker}\nClosing orphan PR #${prNumber} (\`${headRef}\`): linked issue #${issueNumber} is already closed.`,
        },
        false,
      );
    }
  }
  await ghRest(token, "PATCH", `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}`, {
    state: "closed",
  });
  const closedEvent = await enrichIssueClosedEvent(doStub, async () => token, issueNumber, {
    type: "issue.closed",
    stateReason: liveIssue.state_reason ?? null,
    killSwitch,
  });
  const res = await applyDoEvent(
    doStub,
    issueNumber,
    closedEvent,
    `orphan-pr-close:${prNumber}:${issueNumber}`,
  );
  await executeWithOutbox(doStub, async () => token, env, res);
  return { closed: true, stateReason: liveIssue.state_reason ?? null };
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
  return {
    pmApproved,
    checks,
    allRequiredGreen: checks.state === "ready",
    hasCodeQlAnnotations: hasCodeQlCheckAnnotations(runsResp.runs),
  };
};

const queryCooldown = async (
  doStub: DurableObjectStub,
  key: string,
  cooldownMs: number,
): Promise<boolean> => {
  const res = await doStub.fetch("https://do/cooldown", {
    method: "POST",
    body: JSON.stringify({ key, cooldownMs, mode: "check" }),
  });
  const data = (await res.json()) as { allowed: boolean };
  return data.allowed;
};

const recordCooldown = async (doStub: DurableObjectStub, key: string): Promise<void> => {
  await doStub
    .fetch("https://do/cooldown", {
      method: "POST",
      body: JSON.stringify({ key, mode: "set" }),
    })
    .catch(() => {});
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
      Date.now(),
      { fromCheckSuite: Boolean(normalized.conclusion) },
    );
    let releasedAgents: number[] = [];
    if (
      !killSwitch &&
      (normalized.mode === "disarm" ||
        normalized.mode === "dequeued" ||
        (normalized.mode === "verify-failure" && decision.reason === "disarmed"))
    ) {
      releasedAgents = await releaseDeferredAgentPrsAfterDependabot(token, c.env, doStub);
    }
    return c.json({
      ok: true,
      kind: "dependabot",
      reason: decision.reason,
      ...(releasedAgents.length > 0 ? { releasedAgents } : {}),
    });
  }

  if (normalized.kind === "client-error-redrive") {
    const enqueueRedrive = async (delayMs?: number): Promise<boolean> => {
      const retryRes = await doStub.fetch("https://do/client-error/redrive-retry", {
        method: "POST",
        body: JSON.stringify({
          issueNumber: normalized.issueNumber,
          rearm: normalized.rearm,
          ...(delayMs !== undefined ? { delayMs } : {}),
        }),
      });
      return retryRes.ok;
    };
    if (killSwitch) {
      const queued = await enqueueRedrive(FSM_THRESHOLDS.infraRetryBackoffMs);
      if (!queued) {
        return c.json(
          { ok: false, error: "client-error-redrive-queue-failed", retryable: true },
          503,
        );
      }
      return c.json({
        ok: true,
        kind: "client-error-redrive",
        issue: normalized.issueNumber,
        killSwitch: true,
        deferred: "kill-switch",
      });
    }
    const cooldownKey = `client-error-redrive:${normalized.issueNumber}`;
    try {
      const token = await getToken();
      // Atomic check-and-set cooldown prevents concurrent duplicate webhooks from double-dispatching.
      const outcome = await executeClientErrorRedrive(
        token,
        c.env,
        normalized.issueNumber,
        normalized.rearm,
        async () => {
          const res = await doStub.fetch("https://do/cooldown", {
            method: "POST",
            body: JSON.stringify({
              key: cooldownKey,
              cooldownMs: FSM_THRESHOLDS.clientErrorRedriveCooldownMs,
              mode: "check-and-set",
            }),
          });
          const data = (await res.json()) as { allowed: boolean };
          return data.allowed;
        },
      );
      return c.json({
        ok: true,
        kind: "client-error-redrive",
        issue: normalized.issueNumber,
        ...outcome,
      });
    } catch (err) {
      console.error(
        `client-error-redrive #${normalized.issueNumber} failed; deferring to DO:`,
        err,
      );
      // GitHub does not redeliver failed webhooks; persist durable DO alarm retry instead of dropping.
      const queued = await enqueueRedrive();
      if (!queued) {
        return c.json(
          { ok: false, error: "client-error-redrive-retry-failed", retryable: true },
          503,
        );
      }
      return c.json({
        ok: true,
        kind: "client-error-redrive",
        issue: normalized.issueNumber,
        deferred: "retry",
      });
    }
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
    const idempotencyKey =
      ev.type === "check_suite.succeeded" && gate.hasCodeQlAnnotations
        ? `check-suite:${normalized.prNumber}:${normalized.headSha}:codeql-annotations`
        : `check-suite:${normalized.prNumber}:${normalized.headSha}:${ev.type}`;
    const result = await applyDoEvent(doStub, normalized.issueNumber, ev, idempotencyKey);
    await executeWithOutbox(doStub, getToken, c.env, result);
    return c.json({
      ok: true,
      issue: normalized.issueNumber,
      state: result.record.state,
      effects: result.effects.length,
    });
  }

  if (normalized.kind === "review-approved-agent") {
    const token = await getToken();
    const gate = await inspectAgentPrGate(token, normalized.prNumber, normalized.headSha);
    if (!gate.allRequiredGreen) {
      return c.json({ ok: true, ignored: `review-approved:checks-${gate.checks.state}` });
    }
    // Distinct cooldown key (separate from agent-pr-dequeued) checked read-only before apply,
    // and recorded ONLY after applyDoEvent succeeds with a dispatch-review effect.
    const cooldownKey = `review-approved:${normalized.issueNumber}:${normalized.headSha}`;
    const suppressDispatch =
      !killSwitch &&
      !(await queryCooldown(doStub, cooldownKey, FSM_THRESHOLDS.autoMergeRecheckCooldownMs));
    const result = await applyDoEvent(
      doStub,
      normalized.issueNumber,
      {
        type: "review.approved",
        headSha: normalized.headSha,
        allRequiredGreen: true,
        suppressDispatch,
        killSwitch,
      },
      `review-approved:${normalized.prNumber}:${normalized.headSha}`,
    );
    if (result.effects.some((e) => e.kind === "dispatch-review")) {
      await recordCooldown(doStub, cooldownKey);
    }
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
      !normalized.dirty && priorMqRecheckCount < FSM_THRESHOLDS.maxMqRecheckPerSha
        ? await inspectAgentPrGate(await getToken(), normalized.prNumber, normalized.headSha)
        : { pmApproved: false, allRequiredGreen: false };
    const willRecheck =
      !normalized.dirty &&
      gate.allRequiredGreen &&
      gate.pmApproved &&
      priorMqRecheckCount < FSM_THRESHOLDS.maxMqRecheckPerSha;
    const recheckKey = `dequeued-recheck:${normalized.issueNumber}:${normalized.headSha}`;
    const conflictKey = `conflict:${normalized.issueNumber}`;
    const cooldownAllowed = killSwitch
      ? true
      : await queryCooldown(
          doStub,
          willRecheck ? recheckKey : conflictKey,
          willRecheck
            ? FSM_THRESHOLDS.autoMergeRecheckCooldownMs
            : FSM_THRESHOLDS.mergeConflictCooldownMs,
        );
    // Always deliver pr.dequeued to the FSM; cooldown suppresses immediate dispatch only.
    const result = await applyDoEvent(
      doStub,
      normalized.issueNumber,
      {
        type: "pr.dequeued",
        reason: normalized.reason,
        headSha: normalized.headSha,
        dirty: normalized.dirty,
        allRequiredGreen: gate.allRequiredGreen,
        pmApproved: gate.pmApproved,
        priorMqRecheckCount,
        suppressDispatch: !cooldownAllowed,
        killSwitch,
      },
      normalized.idempotencyKey,
    );
    if (result.effects.some((e) => e.kind === "dispatch-review")) {
      await recordCooldown(doStub, recheckKey);
      // Increment BEFORE executeWithOutbox so transient GitHub errors (outbox-retried) never bypass MAX_MQ_RECHECK_PER_SHA.
      await doStub.fetch("https://do/mq-recheck/inc", {
        method: "POST",
        body: JSON.stringify({ prNumber: normalized.prNumber, headSha: normalized.headSha }),
      });
    } else if (result.effects.some((e) => e.kind === "dispatch-worker")) {
      await recordCooldown(doStub, conflictKey);
    }
    await executeWithOutbox(doStub, getToken, c.env, result);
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

  if (normalized.orphanPrCheck) {
    const orphan = await closeOrphanPrIfIssueClosed(
      await getToken(),
      doStub,
      c.env,
      normalized.issueNumber,
      normalized.orphanPrCheck.prNumber,
      normalized.orphanPrCheck.headRef,
      killSwitch,
    );
    if (orphan.closed) {
      return c.json({
        ok: true,
        orphanPrClosed: normalized.orphanPrCheck.prNumber,
        issue: normalized.issueNumber,
        state: "Done",
      });
    }
  }

  let clientErrorSyncDeferred = false;
  if (normalized.closedClientError) {
    const syncRes = await syncClosedClientErrorToKv(
      await getToken(),
      c.env,
      normalized.closedClientError.fingerprint,
      normalized.closedClientError.issueNumber,
      normalized.closedClientError.stateReason,
      Date.now(),
      normalized.closedClientError.closedAt,
    );
    if (!syncRes.ok) {
      // GitHub does not automatically redeliver 503 webhooks; enqueue durable DO alarm retry instead.
      const retryRes = await doStub.fetch("https://do/client-error/retry", {
        method: "POST",
        body: JSON.stringify({
          fingerprint: normalized.closedClientError.fingerprint,
          issueNumber: normalized.closedClientError.issueNumber,
          stateReason: normalized.closedClientError.stateReason,
          closedAt: normalized.closedClientError.closedAt,
        }),
      });
      if (!retryRes.ok) {
        return c.json(
          {
            ok: false,
            error: "client-error-kv-sync-failed",
            reason: syncRes.reason,
            retryable: true,
          },
          503,
        );
      }
      clientErrorSyncDeferred = true;
    }
  }

  let issueEvent = normalized.event;
  if (normalized.cooldown && issueEvent.type === "pr.conflict") {
    const allowed = killSwitch
      ? true
      : await queryCooldown(doStub, normalized.cooldown.key, normalized.cooldown.ms);
    if (!allowed) {
      issueEvent = { ...issueEvent, suppressDispatch: true };
    }
  }
  if (issueEvent.type === "pr.closed_unmerged") {
    let issueOpen = false;
    try {
      const liveIssue = await ghRest<{ state?: string; pull_request?: unknown }>(
        await getToken(),
        "GET",
        `/repos/${BRIDGE_CONFIG.repoFull}/issues/${normalized.issueNumber}`,
      );
      issueOpen = !liveIssue.pull_request && liveIssue.state?.toLowerCase() === "open";
    } catch (err) {
      if (!isMissingIssueError(err)) throw err;
    }
    issueEvent = { ...issueEvent, issueOpen };
  }
  if (issueEvent.type === "issue.closed") {
    issueEvent = await enrichIssueClosedEvent(doStub, getToken, normalized.issueNumber, issueEvent);
  }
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
  if (normalized.cooldown && result.effects.some((e) => e.kind === "dispatch-worker")) {
    await recordCooldown(doStub, normalized.cooldown.key);
  }
  await executeWithOutbox(doStub, getToken, c.env, result);
  return c.json({
    ok: true,
    duplicate: result.duplicate,
    issue: normalized.issueNumber,
    state: result.record.state,
    effects: result.effects.length,
    unblocked: result.unblockedIssues,
    ...(clientErrorSyncDeferred ? { clientErrorSyncDeferred: true } : {}),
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

  let body: { issues?: SeedIssueInput[] };
  try {
    body = JSON.parse(rawBody) as { issues?: SeedIssueInput[] };
  } catch {
    return c.json({ ok: false, error: "invalid json" }, 400);
  }
  if (!Array.isArray(body.issues))
    return c.json({ ok: false, error: "issues array required" }, 400);

  // Strictly insert-only operator reconciliation (never overwrites existing FSM state or counters).
  const res = await doStub.fetch("https://do/seed", {
    method: "POST",
    body: JSON.stringify({ issues: body.issues }),
  });
  const seedPayload = (await res.json()) as Record<string, unknown>;
  if (!res.ok) return c.json({ ok: false, ...seedPayload }, 400);
  return c.json({ ok: true, ...seedPayload });
});

app.notFound((c) => c.json({ ok: false, error: "not found" }, 404));
