import { BOT_LOGINS, BRIDGE_CONFIG, CRON_LIMITS } from "./config.ts";
import { processDependabotWebhook, type DependabotPullSummary } from "./dependabot.ts";
import {
  executeEffects,
  fetchBoardSnapshot,
  fetchLiveIssueSnapshot,
  mintInstallationToken,
  setProjectStatus,
  SubrequestBudgetError,
  type BoardSnapshot,
  type SubrequestBudget,
} from "./github.ts";
import { reconcileIssue } from "./policy.ts";
import type {
  BridgeEffect,
  Env,
  LiveIssueSnapshot,
  ReconcileResult,
  ReconcileTrigger,
} from "./types.ts";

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

export interface CronResult {
  scheduled: true;
  cron: string;
  killSwitch: boolean;
  skipped?: boolean;
  reconciled?: {
    doneSynced: number[];
    orphanPrsClosed: number[];
    workersDispatched: number[];
    reviewsDispatched: number[];
    pmDispatched: number[];
    halted: number[];
    statusSynced: number[];
  };
  dependabotSweep?: { dispatched: number[]; disarmed: number[] };
  subrequestsUsed: number;
  budgetExhausted?: boolean;
}

const SCHEDULED_RESERVE_SUBREQUESTS = 4;

const actionPriority = (effects: readonly BridgeEffect[]): number => {
  if (effects.some((e) => e.kind === "dispatch-review")) return 1;
  if (effects.some((e) => e.kind === "dispatch-worker" || e.kind === "dispatch-pm")) return 2;
  if (effects.some((e) => e.kind === "add-label" || e.kind === "close-orphan-pr")) return 3;
  return 4;
};

/**
 * Fetches live GitHub truth for a single Issue and executes the pure stateless reconciliation plan.
 */
export const reconcileLiveIssue = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  issueNumber: number,
  options: {
    trigger: ReconcileTrigger;
    killSwitch: boolean;
    nowMs?: number;
    senderTrusted?: boolean;
    dequeueReason?: string | null;
    inspectRestChecks?: boolean;
    incomingComment?: Parameters<typeof fetchLiveIssueSnapshot>[2] extends infer O
      ? O extends { incomingComment?: infer C }
        ? C
        : never
      : never;
    incomingReview?: Parameters<typeof fetchLiveIssueSnapshot>[2] extends infer O
      ? O extends { incomingReview?: infer R }
        ? R
        : never
      : never;
    budget?: SubrequestBudget;
  },
): Promise<{
  snapshot: LiveIssueSnapshot | null;
  plan: ReconcileResult | null;
  completedCount: number;
  interceptedByMq: boolean;
}> => {
  const nowMs = options.nowMs ?? Date.now();
  const snapshot = await fetchLiveIssueSnapshot(token, issueNumber, {
    budget: options.budget,
    inspectRestChecks: options.inspectRestChecks,
    incomingComment: options.incomingComment,
    incomingReview: options.incomingReview,
  });
  if (!snapshot) {
    return { snapshot: null, plan: null, completedCount: 0, interceptedByMq: false };
  }
  const plan = reconcileIssue(snapshot, {
    trigger: options.trigger,
    killSwitch: options.killSwitch,
    nowMs,
    senderTrusted: options.senderTrusted,
    dequeueReason: options.dequeueReason,
  });
  if (plan.effects.length === 0) {
    return { snapshot, plan, completedCount: 0, interceptedByMq: false };
  }
  const exec = await executeEffects(token, env, plan.effects, { budget: options.budget });
  return {
    snapshot,
    plan,
    completedCount: exec.completedCount,
    interceptedByMq: exec.interceptedByMq,
  };
};

/**
 * Pure stateless scheduled() reconciler (L-140: KILL_SWITCH_KV only, zero shadow storage).
 * Strictly obeys MAX_SCHEDULED_SUBREQUESTS = 40 per 2-minute tick:
 *   1. Reads KILL_SWITCH_KV strictly read-only (skips if enabled).
 *   2. Fetches live repository truth (open issues + open PRs + recently closed issues) in ~5 GraphQL calls.
 *   3. Enforces the owner's 4 invariants across every open trusted Task, open agent PR, closed card,
 *      orphan PR, and eligible Dependabot PR directly from live GitHub state.
 */
export const handleScheduled = async (
  controller: { cron?: string; scheduledTime?: number },
  env: Env,
  options?: {
    nowMs?: number;
    maxSubrequests?: number;
    fetchSnapshot?: (token: string, budget: SubrequestBudget) => Promise<BoardSnapshot>;
  },
): Promise<CronResult> => {
  const nowMs = options?.nowMs ?? Date.now();
  const cron = controller.cron ?? "";
  const totalLimit = options?.maxSubrequests ?? CRON_LIMITS.maxScheduledSubrequests;
  const workLimit = Math.max(1, totalLimit - SCHEDULED_RESERVE_SUBREQUESTS);
  const budget: SubrequestBudget = { used: 0, limit: workLimit };
  let budgetExhausted = false;

  const hasBudget = (needed = 1): boolean => {
    if (budget.used + needed > budget.limit) {
      budgetExhausted = true;
      return false;
    }
    return true;
  };

  budget.used++; // KILL_SWITCH_KV read
  if (await isKillSwitchEnabled(env)) {
    return { scheduled: true, cron, killSwitch: true, skipped: true, subrequestsUsed: budget.used };
  }
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_INSTALLATION_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    return {
      scheduled: true,
      cron,
      killSwitch: false,
      skipped: true,
      subrequestsUsed: budget.used,
    };
  }

  let token: string;
  try {
    token = await mintInstallationToken(env, nowMs, budget);
  } catch (err) {
    if (err instanceof SubrequestBudgetError) {
      return {
        scheduled: true,
        cron,
        killSwitch: false,
        subrequestsUsed: budget.used,
        budgetExhausted: true,
      };
    }
    throw err;
  }

  const doneSynced: number[] = [];
  const orphanPrsClosed: number[] = [];
  const workersDispatched: number[] = [];
  const reviewsDispatched: number[] = [];
  const pmDispatched: number[] = [];
  const halted: number[] = [];
  const statusSynced: number[] = [];
  const dependabotDispatched: number[] = [];
  const dependabotDisarmed: number[] = [];

  let board: BoardSnapshot;
  try {
    board = options?.fetchSnapshot
      ? await options.fetchSnapshot(token, budget)
      : await fetchBoardSnapshot(token, budget);
  } catch (err) {
    if (err instanceof SubrequestBudgetError) {
      return {
        scheduled: true,
        cron,
        killSwitch: false,
        subrequestsUsed: budget.used,
        budgetExhausted: true,
      };
    }
    throw err;
  }

  let actionsTaken = 0;

  // 1. Recently closed issues whose Project #3 Status is not yet Done.
  for (const closed of board.closedNeedsDone) {
    if (actionsTaken >= CRON_LIMITS.maxActionsPerTick || !hasBudget(1)) break;
    try {
      await setProjectStatus(token, closed.nodeId, "Done", budget, closed.projectItemId);
      doneSynced.push(closed.issueNumber);
      actionsTaken++;
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
    }
  }

  // 2. Orphan open agent/issue-* PRs whose linked issue was not in openIssues (verify live state).
  for (const orphan of board.orphanAgentPrs) {
    if (actionsTaken >= CRON_LIMITS.maxActionsPerTick || !hasBudget(4)) break;
    try {
      const res = await reconcileLiveIssue(token, env, orphan.issueNumber, {
        trigger: "cron",
        killSwitch: false,
        nowMs,
        budget,
      });
      if (res.plan?.effects.some((e) => e.kind === "close-orphan-pr")) {
        orphanPrsClosed.push(orphan.pr.prNumber);
        actionsTaken++;
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
    }
  }

  // 3. Reconcile all open trusted Tasks & open agent PRs directly against live GitHub truth.
  const candidates: Array<{
    snap: LiveIssueSnapshot;
    plan: ReconcileResult;
    priority: number;
  }> = [];
  for (const snap of board.openIssues) {
    const plan = reconcileIssue(snap, { trigger: "cron", killSwitch: false, nowMs });
    if (plan.effects.length > 0) {
      candidates.push({ snap, plan, priority: actionPriority(plan.effects) });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.snap.issueNumber - b.snap.issueNumber);

  for (const item of candidates) {
    if (actionsTaken >= CRON_LIMITS.maxActionsPerTick || !hasBudget(2)) break;
    let plan = item.plan;
    const isMutatingDispatch = plan.effects.some(
      (e) => e.kind === "dispatch-worker" || e.kind === "dispatch-pm" || e.kind === "add-label",
    );
    try {
      // Refresh full comment history before mutating dispatch/halt when batch snapshot was truncated.
      if (isMutatingDispatch && item.snap.commentsTruncated) {
        if (!hasBudget(4)) break;
        const fresh = await fetchLiveIssueSnapshot(token, item.snap.issueNumber, { budget });
        if (!fresh) continue;
        plan = reconcileIssue(fresh, { trigger: "cron", killSwitch: false, nowMs });
        if (plan.effects.length === 0) continue;
      }

      const exec = await executeEffects(token, env, plan.effects, { budget });
      if (exec.completedCount === 0) continue;
      actionsTaken++;
      if (!exec.interceptedByMq && plan.effects.some((e) => e.kind === "dispatch-worker")) {
        workersDispatched.push(item.snap.issueNumber);
      } else if (plan.effects.some((e) => e.kind === "dispatch-review")) {
        const prNum = plan.effects.find((e) => e.kind === "dispatch-review")?.prNumber;
        if (prNum) reviewsDispatched.push(prNum);
      } else if (plan.effects.some((e) => e.kind === "dispatch-pm")) {
        pmDispatched.push(item.snap.issueNumber);
      } else if (plan.haltedReason) {
        halted.push(item.snap.issueNumber);
      } else if (plan.effects.some((e) => e.kind === "set-project-status")) {
        statusSynced.push(item.snap.issueNumber);
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
    }
  }

  // 4. Bounded rescue sweep for open same-repo dependabot/* -> main PRs with auto_merge == null.
  let depHandled = 0;
  for (const pr of board.dependabotPrs) {
    if (pr.autoMergeEnabled) continue;
    if (depHandled >= CRON_LIMITS.maxDependabotSweepPerTick || !hasBudget(3)) break;
    const pullSummary: DependabotPullSummary = {
      number: pr.prNumber,
      state: "open",
      draft: pr.isDraft,
      changed_files: pr.changedFiles,
      auto_merge: pr.autoMergeEnabled ? {} : null,
      user: { login: BOT_LOGINS.dependabot },
      head: { ref: pr.headRef, sha: pr.headSha, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      base: { ref: pr.baseRef, repo: { full_name: BRIDGE_CONFIG.repoFull } },
    };
    try {
      const decision = await processDependabotWebhook(
        token,
        env,
        "run",
        pr.prNumber,
        pr.headSha,
        nowMs,
        {
          budget,
          prefetchedPull: pullSummary,
          prefetchedComments: pr.comments,
          prefetchedChecks: { runs: pr.checkRuns, truncated: pr.checkRunsTruncated },
        },
      );
      if (decision.dispatch === "ci") {
        dependabotDispatched.push(pr.prNumber);
        depHandled++;
      } else if (
        decision.reason === "disallowed-files" ||
        decision.reason === "invalid-dependabot-pr" ||
        decision.reason === "fatal-check-disarmed"
      ) {
        dependabotDisarmed.push(pr.prNumber);
        depHandled++;
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
    }
  }

  return {
    scheduled: true,
    cron,
    killSwitch: false,
    reconciled: {
      doneSynced,
      orphanPrsClosed,
      workersDispatched,
      reviewsDispatched,
      pmDispatched,
      halted,
      statusSynced,
    },
    ...(dependabotDispatched.length > 0 || dependabotDisarmed.length > 0
      ? { dependabotSweep: { dispatched: dependabotDispatched, disarmed: dependabotDisarmed } }
      : {}),
    subrequestsUsed: budget.used,
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
};
