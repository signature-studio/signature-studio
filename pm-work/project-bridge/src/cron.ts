import { BRIDGE_CONFIG, CRON_LIMITS } from "./config.ts";
import {
  isSameRepoDependabotPr,
  processDependabotWebhook,
  type DependabotPullSummary,
} from "./dependabot.ts";
import {
  executeEffects,
  ghRest,
  mintInstallationToken,
  SubrequestBudgetError,
  type SubrequestBudget,
} from "./github.ts";
import { githubEffectsOnly, type ApplyEventResult, type OutboxEntry } from "./issue-do.ts";
import type { Env, KillSwitchResumeState, TransitionEffect } from "./types.ts";

/** Strictly read-only check of KILL_SWITCH_KV (zero writes allowed). Fail-closed unless explicitly "off". */
export const isKillSwitchEnabled = async (env: Pick<Env, "KILL_SWITCH_KV">): Promise<boolean> => {
  if (!env.KILL_SWITCH_KV) return true;
  try {
    const raw = await env.KILL_SWITCH_KV.get(BRIDGE_CONFIG.killSwitchKey);
    if (raw === null || raw === undefined) return true;
    return raw.trim().toLowerCase() !== "off";
  } catch {
    return true;
  }
};

export const readKillSwitchResumeState = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
): Promise<KillSwitchResumeState | null> => {
  if (!env.BRIDGE_STATE_KV) return null;
  try {
    const raw = await env.BRIDGE_STATE_KV.get(BRIDGE_CONFIG.killSwitchResumeStateKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<KillSwitchResumeState>;
    if (
      (parsed.lastSeen === "on" || parsed.lastSeen === "off") &&
      typeof parsed.resumePending === "boolean" &&
      typeof parsed.updatedAt === "string"
    ) {
      return {
        lastSeen: parsed.lastSeen,
        resumePending: parsed.resumePending,
        resumeTicks:
          typeof parsed.resumeTicks === "number" && parsed.resumeTicks >= 0
            ? parsed.resumeTicks
            : 0,
        ...(typeof parsed.unprocessedCount === "number"
          ? { unprocessedCount: parsed.unprocessedCount }
          : {}),
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    /* ignore corrupt state */
  }
  return null;
};

export const writeKillSwitchResumeState = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  state: KillSwitchResumeState,
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) return false;
  try {
    await env.BRIDGE_STATE_KV.put(BRIDGE_CONFIG.killSwitchResumeStateKey, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
};

export const markKillSwitchResumePending = async (
  env: Pick<Env, "BRIDGE_STATE_KV">,
  nowMs = Date.now(),
): Promise<boolean> => {
  const cur = await readKillSwitchResumeState(env);
  if (cur?.lastSeen === "on" && cur.resumePending && cur.resumeTicks === 0) return false;
  return writeKillSwitchResumeState(env, {
    lastSeen: "on",
    resumePending: true,
    resumeTicks: 0,
    updatedAt: new Date(nowMs).toISOString(),
  });
};

export interface CronResult {
  scheduled: true;
  cron: string;
  killSwitch: boolean;
  skipped?: boolean;
  resume?: {
    launched: number[];
    rechecked?: number[];
    remaining: number;
    resumeTicks: number;
    resumePending: boolean;
    maxResumeTicksReached?: boolean;
  };
  steadySweep?: {
    launched: number[];
    rechecked?: number[];
    remaining: number;
  };
  staleRecovery?: { recovered: number[] };
  outboxFlushed?: number;
  dependabotSweep?: { dispatched: number[]; disarmed: number[] };
  subrequestsUsed?: number;
  budgetExhausted?: boolean;
}

const SCHEDULED_RESERVE_SUBREQUESTS = 10;
export const STEADY_READY_SWEEP_MIN_AGE_MS = 5 * 60_000;

/**
 * Positive-allowlist scheduled() handler (HRN-19, L-115, L-119, L-130).
 * Enforces MAX_SCHEDULED_SUBREQUESTS = 40 (with reserve for ack/fail/KV writes).
 * When agent_kill_switch === "off", executes ONLY:
 *   1. Bounded kill-switch resume drain (max 10 ticks: Ready launches + deferred InReview rechecks)
 *      or, on steady-state ticks, a bounded Ready-start sweep for unblocked Ready issues aged >5m.
 *   2. Recovery of Running leases expired >180m (max 8/tick, incrementing substantiveFailures).
 *   3. Flushing due durable outbox entries already committed by webhook/cron transitions (atomic claim).
 *   4. Bounded rescue sweep for open same-repo dependabot/* -> main non-draft PRs with auto_merge == null.
 * Never scans GitHub comments and never relaunches Halted or Backlog issues.
 */
export const handleScheduled = async (
  controller: { cron?: string; scheduledTime?: number },
  env: Env,
  doStub: DurableObjectStub | null,
  options?: {
    nowMs?: number;
    maxSubrequests?: number;
    runEffects?: (
      effects: readonly TransitionEffect[],
      meta?: {
        startIndex?: number;
        budget?: SubrequestBudget;
        onEffectDone?: (completedCount: number) => Promise<void> | void;
      },
    ) => Promise<void>;
  },
): Promise<CronResult> => {
  const nowMs = options?.nowMs ?? Date.now();
  const cron = controller.cron ?? "";
  const totalLimit = options?.maxSubrequests ?? CRON_LIMITS.maxScheduledSubrequests;
  const workLimit = Math.max(1, totalLimit - SCHEDULED_RESERVE_SUBREQUESTS);
  const budget: SubrequestBudget = { used: 0, limit: workLimit };
  let budgetExhausted = false;

  const hasWorkBudget = (needed = 1): boolean => {
    if (budget.used + needed > budget.limit) {
      budgetExhausted = true;
      return false;
    }
    return true;
  };

  budget.used++; // KILL_SWITCH_KV read
  if (await isKillSwitchEnabled(env)) {
    await markKillSwitchResumePending(env, nowMs);
    return { scheduled: true, cron, killSwitch: true, skipped: true, subrequestsUsed: budget.used };
  }
  if (!doStub) {
    return {
      scheduled: true,
      cron,
      killSwitch: false,
      skipped: true,
      subrequestsUsed: budget.used,
    };
  }

  let cachedToken: string | null = null;
  const ensureToken = async (): Promise<string> => {
    if (!cachedToken) {
      if (!hasWorkBudget(1)) throw new SubrequestBudgetError(budget.used + 1, budget.limit);
      cachedToken = await mintInstallationToken(env, nowMs, budget);
    }
    return cachedToken;
  };
  const dispatchEffects = async (
    rawEffects: readonly TransitionEffect[],
    outboxId?: string | null,
    startIndex = 0,
  ): Promise<boolean> => {
    const effects = githubEffectsOnly(rawEffects);
    if (effects.length === 0 || startIndex >= effects.length) {
      if (outboxId) {
        budget.used++;
        await doStub
          .fetch("https://do/outbox/ack", {
            method: "POST",
            body: JSON.stringify({ outboxId }),
          })
          .catch(() => {});
      }
      return true;
    }
    if (!hasWorkBudget(1)) {
      if (outboxId) {
        budget.used++;
        await doStub
          .fetch("https://do/outbox/fail", {
            method: "POST",
            body: JSON.stringify({
              outboxId,
              now: nowMs,
              completedCount: startIndex,
              deferWithoutPenalty: true,
            }),
          })
          .catch(() => {});
      }
      return false;
    }
    let completedCount = startIndex;
    const onEffectDone = async (done: number): Promise<void> => {
      completedCount = done;
      if (outboxId) {
        budget.used++;
        await doStub
          .fetch("https://do/outbox/progress", {
            method: "POST",
            body: JSON.stringify({ outboxId, completedCount: done, now: nowMs }),
          })
          .catch(() => {});
      }
    };
    try {
      if (options?.runEffects) {
        await options.runEffects(effects.slice(startIndex), {
          startIndex,
          budget,
          onEffectDone,
        });
      } else {
        const token = await ensureToken();
        await executeEffects(token, env, effects, {
          startIndex,
          budget,
          onEffectDone,
          onQueuedPrDetected: async (issueNumber, queued) => {
            budget.used++;
            const eqRes = await doStub.fetch("https://do/event", {
              method: "POST",
              body: JSON.stringify({
                issueNumber,
                event: {
                  type: "pr.enqueued",
                  prNumber: queued.prNumber,
                  headSha: queued.headSha,
                },
                now: nowMs,
              }),
            });
            if (!eqRes.ok) {
              throw new Error(
                `DO pr.enqueued reconciliation failed for #${issueNumber} (${eqRes.status})`,
              );
            }
            const eqBody = (await eqRes.json()) as ApplyEventResult;
            if (githubEffectsOnly(eqBody.effects).length > 0 && hasWorkBudget(3)) {
              await dispatchEffects(eqBody.effects, eqBody.outboxId);
            }
          },
        });
      }
      // Always ack unconditionally on full success so a dropped progress RPC never leaves a stale outbox row.
      if (outboxId) {
        budget.used++;
        await doStub
          .fetch("https://do/outbox/ack", {
            method: "POST",
            body: JSON.stringify({ outboxId }),
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      const isBudgetErr = err instanceof SubrequestBudgetError;
      if (isBudgetErr) budgetExhausted = true;
      if (outboxId) {
        budget.used++;
        await doStub
          .fetch("https://do/outbox/fail", {
            method: "POST",
            body: JSON.stringify({
              outboxId,
              now: nowMs,
              completedCount,
              deferWithoutPenalty: isBudgetErr,
            }),
          })
          .catch(() => {});
      }
      return false;
    }
  };

  let resume: CronResult["resume"];
  let steadySweep: CronResult["steadySweep"];
  budget.used++; // BRIDGE_STATE_KV read
  const resumeState = await readKillSwitchResumeState(env);
  if (resumeState?.resumePending && hasWorkBudget(2)) {
    const nextTicks = resumeState.resumeTicks + 1;
    // Cap batch size per tick; executeEffects enforces the exact 40-subrequest budget (incl. MQ lookup) and defers overflow to outbox.
    const remainingBudgetLaunches = Math.max(1, Math.floor((budget.limit - budget.used - 2) / 3));
    const drainLimit = Math.min(CRON_LIMITS.maxLaunchesPerSweep, remainingBudgetLaunches);
    budget.used++;
    const drainRes = await doStub.fetch("https://do/cron/drain-ready", {
      method: "POST",
      body: JSON.stringify({ limit: drainLimit, now: nowMs, minAgeMs: 0 }),
    });
    if (drainRes.ok) {
      const drained = (await drainRes.json()) as {
        launched: number[];
        rechecked?: number[];
        remaining: number;
        effects: TransitionEffect[];
        outboxId?: string | null;
      };
      const dispatchOk = await dispatchEffects(drained.effects, drained.outboxId);
      const hasGh = githubEffectsOnly(drained.effects).length > 0;
      const persistedOrDone = dispatchOk || !hasGh || Boolean(drained.outboxId);
      const hitCap =
        (drained.remaining > 0 || !persistedOrDone) && nextTicks >= CRON_LIMITS.maxResumeTicks;
      const cleared = (drained.remaining === 0 && persistedOrDone) || hitCap;
      budget.used++;
      await writeKillSwitchResumeState(env, {
        lastSeen: "off",
        resumePending: !cleared,
        resumeTicks: cleared ? 0 : nextTicks,
        ...(hitCap ? { unprocessedCount: drained.remaining } : {}),
        updatedAt: new Date(nowMs).toISOString(),
      });
      resume = {
        launched: drained.launched,
        ...(drained.rechecked?.length ? { rechecked: drained.rechecked } : {}),
        remaining: drained.remaining,
        resumeTicks: nextTicks,
        resumePending: !cleared,
        ...(hitCap ? { maxResumeTicksReached: true } : {}),
      };
    }
  } else if (!resumeState?.resumePending && hasWorkBudget(2)) {
    // Steady-state bounded Ready-start sweep (L-119/L-130): launches unblocked trusted Ready issues
    // (or deferred InReview rechecks) aged >5m whose trigger webhook was missed while kill switch was off.
    const remainingBudgetLaunches = Math.max(1, Math.floor((budget.limit - budget.used - 2) / 3));
    const sweepLimit = Math.min(CRON_LIMITS.maxLaunchesPerSweep, remainingBudgetLaunches);
    budget.used++;
    const sweepRes = await doStub.fetch("https://do/cron/drain-ready", {
      method: "POST",
      body: JSON.stringify({
        limit: sweepLimit,
        now: nowMs,
        minAgeMs: STEADY_READY_SWEEP_MIN_AGE_MS,
      }),
    });
    if (sweepRes.ok) {
      const swept = (await sweepRes.json()) as {
        launched: number[];
        rechecked?: number[];
        remaining: number;
        effects: TransitionEffect[];
        outboxId?: string | null;
      };
      await dispatchEffects(swept.effects, swept.outboxId);
      if (swept.launched.length > 0 || (swept.rechecked?.length ?? 0) > 0) {
        steadySweep = {
          launched: swept.launched,
          ...(swept.rechecked?.length ? { rechecked: swept.rechecked } : {}),
          remaining: swept.remaining,
        };
      }
    }
  }

  let recoveredList: number[] = [];
  if (hasWorkBudget(2)) {
    const remainingBudgetRecov = Math.max(1, Math.floor((budget.limit - budget.used - 1) / 3));
    const recovLimit = Math.min(CRON_LIMITS.maxDeadRecoveriesPerTick, remainingBudgetRecov);
    budget.used++;
    const recoverRes = await doStub.fetch("https://do/cron/recover-stale", {
      method: "POST",
      body: JSON.stringify({ limit: recovLimit, now: nowMs }),
    });
    if (recoverRes.ok) {
      const recovered = (await recoverRes.json()) as {
        recovered: number[];
        effects: TransitionEffect[];
        outboxId?: string | null;
      };
      recoveredList = recovered.recovered;
      await dispatchEffects(recovered.effects, recovered.outboxId);
    }
  }

  let outboxFlushed = 0;
  if (hasWorkBudget(2)) {
    budget.used++;
    const dueRes = await doStub.fetch("https://do/outbox/claim", {
      method: "POST",
      body: JSON.stringify({ now: nowMs, limit: CRON_LIMITS.maxDeadRecoveriesPerTick }),
    });
    if (dueRes.ok) {
      const dueBody = (await dueRes.json()) as { entries?: OutboxEntry[] };
      for (const entry of dueBody.entries ?? []) {
        if (!hasWorkBudget(1)) break;
        const ok = await dispatchEffects(entry.effects, entry.id, entry.completedCount ?? 0);
        if (ok) outboxFlushed++;
      }
    }
  }

  const canSweepDependabot =
    !options?.runEffects &&
    Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY);
  const dependabotDispatched: number[] = [];
  const dependabotDisarmed: number[] = [];
  if (canSweepDependabot && hasWorkBudget(7)) {
    try {
      const token = await ensureToken();
      const openPrs = await ghRest<DependabotPullSummary[]>(
        token,
        "GET",
        `/repos/${BRIDGE_CONFIG.repoFull}/pulls?state=open&base=main&sort=updated&direction=desc&per_page=30`,
        undefined,
        true,
        budget,
      );
      let handled = 0;
      for (const pr of Array.isArray(openPrs) ? openPrs : []) {
        if (!isSameRepoDependabotPr(pr) || pr.auto_merge) continue;
        if (handled >= CRON_LIMITS.maxDependabotSweepPerTick || !hasWorkBudget(6)) break;
        try {
          const decision = await processDependabotWebhook(
            token,
            env,
            "run",
            pr.number,
            pr.head.sha,
            doStub,
            nowMs,
            { budget },
          );
          if (decision.dispatch === "ci") {
            dependabotDispatched.push(pr.number);
            handled++;
          } else if (
            decision.reason === "disallowed-files" ||
            decision.reason === "invalid-dependabot-pr"
          ) {
            dependabotDisarmed.push(pr.number);
            handled++;
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetError) {
            budgetExhausted = true;
            break;
          }
        }
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) budgetExhausted = true;
    }
  }

  return {
    scheduled: true,
    cron,
    killSwitch: false,
    ...(resume ? { resume } : {}),
    ...(steadySweep ? { steadySweep } : {}),
    staleRecovery: { recovered: recoveredList },
    ...(outboxFlushed > 0 ? { outboxFlushed } : {}),
    ...(dependabotDispatched.length > 0 || dependabotDisarmed.length > 0
      ? { dependabotSweep: { dispatched: dependabotDispatched, disarmed: dependabotDisarmed } }
      : {}),
    subrequestsUsed: budget.used,
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
};
