import { BOT_LOGINS, BRIDGE_CONFIG, CRON_LIMITS } from "./config.ts";
import { executeClientErrorRedrive } from "./client-error.ts";
import { processDependabotWebhook, type DependabotPullSummary } from "./dependabot.ts";
import {
  executeEffects,
  fetchBlockingDependentNumbers,
  fetchBoardSnapshot,
  fetchLiveIssueSnapshot,
  mintInstallationToken,
  notifyUnblockRetryDelayed,
  SubrequestBudgetError,
  type BoardSnapshot,
  type FetchLiveIssueOptions,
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

const CLIENT_ERROR_DRAIN_RE = /^<!--\s*harness-v3:client-error-drain(?:\s+(rearm))?\s*-->/i;
const MAX_DEPENDABOT_INSPECT_PER_TICK = 10;
const MAX_CLOSED_INSPECT_PER_TICK = 4;
const MAX_ORPHAN_INSPECT_PER_TICK = 4;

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
    clientErrorRedrives?: number[];
  };
  dependabotSweep?: { dispatched: number[]; disarmed: number[] };
  truncated?: { openIssues: boolean; openPrs: boolean; closedIssues: boolean };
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
  options: FetchLiveIssueOptions & {
    trigger: ReconcileTrigger;
    killSwitch: boolean;
    nowMs?: number;
    senderTrusted?: boolean;
    dequeueReason?: string | null;
    deliveryId?: string | null;
    prNumber?: number | null;
    headSha?: string | null;
  },
): Promise<{
  snapshot: LiveIssueSnapshot | null;
  plan: ReconcileResult | null;
  completedCount: number;
  interceptedByMq: boolean;
  closedOrphanPrs: number[];
}> => {
  const nowMs = options.nowMs ?? Date.now();
  const snapshot = await fetchLiveIssueSnapshot(token, issueNumber, {
    budget: options.budget,
    inspectRestChecks: options.inspectRestChecks,
    incomingComment: options.incomingComment,
    incomingReview: options.incomingReview,
    knownClosedIssueNumber: options.knownClosedIssueNumber,
  });
  if (!snapshot) {
    return {
      snapshot: null,
      plan: null,
      completedCount: 0,
      interceptedByMq: false,
      closedOrphanPrs: [],
    };
  }
  const plan = reconcileIssue(snapshot, {
    trigger: options.trigger,
    killSwitch: options.killSwitch,
    nowMs,
    senderTrusted: options.senderTrusted,
    dequeueReason: options.dequeueReason,
    deliveryId: options.deliveryId,
    prNumber: options.prNumber,
    headSha: options.headSha,
  });
  if (plan.effects.length === 0) {
    return { snapshot, plan, completedCount: 0, interceptedByMq: false, closedOrphanPrs: [] };
  }
  const exec = await executeEffects(token, env, plan.effects, { budget: options.budget });
  return {
    snapshot,
    plan,
    completedCount: exec.completedCount,
    interceptedByMq: exec.interceptedByMq,
    closedOrphanPrs: exec.closedOrphanPrs,
  };
};

/**
 * Shared closed-issue reconciliation used by BOTH `router.ts` (`issue.closed` webhook) AND
 * `cron.ts` Step 1 (`ProjectV2.items` query `"is:closed -status:Done"`).
 * - On webhook (`closedTrigger === "issue.closed"`): reconciles dependents BEFORE marking
 *   `closedIssueNumber` Done so any transient dependent failure defers Done for cron Step 1 retry.
 * - On cron (`closedTrigger === "cron"`): executes `closedResult` (`pm replenish` + `Done`) FIRST
 *   so large dependent fan-outs or permanently failing dependents can NEVER starve Done/replenish,
 *   then best-effort reconciles dependents with tick-based rotation (Step 3 independently reconciles
 *   all remaining open unblocked dependents across ticks).
 */
export const reconcileClosedIssueWithDependents = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  closedIssueNumber: number,
  options: {
    closedTrigger: "issue.closed" | "cron";
    killSwitch: boolean;
    nowMs: number;
    budget?: SubrequestBudget;
    /** Shared set populated BEFORE awaiting reconcileLiveIssue so Step 3 never double-dispatches on exception paths. */
    reconciledSet?: Set<number>;
    /**
     * Optional 0-subrequest predicate to skip dependents already active/halted/still-blocked
     * based on the board snapshot so large fan-outs converge within <= 2 ticks.
     */
    shouldSkipDependent?: (depNum: number) => boolean;
  },
): Promise<{
  dependentUnblockDeferred: boolean;
  unblocked: number[];
  reconciledDependents: number[];
  unblockedWorkers: number[];
  unblockedReviews: number[];
  closedResult: Awaited<ReturnType<typeof reconcileLiveIssue>> | null;
}> => {
  const { closedTrigger, killSwitch, nowMs, budget, reconciledSet, shouldSkipDependent } = options;
  reconciledSet?.add(closedIssueNumber);
  const unblocked: number[] = [];
  const reconciledDependents: number[] = [];
  const unblockedWorkers: number[] = [];
  const unblockedReviews: number[] = [];
  let dependentUnblockDeferred = false;
  let depOutageDetail: string | null = null;

  // On cron Step 1, reconcile closedIssueNumber (pm replenish + Done) first so dependent budget
  // exhaustion or permanent dependent errors cannot block Done/replenish.
  let closedResult: Awaited<ReturnType<typeof reconcileLiveIssue>> | null = null;
  if (closedTrigger === "cron") {
    closedResult = await reconcileLiveIssue(token, env, closedIssueNumber, {
      trigger: closedTrigger,
      killSwitch,
      nowMs,
      budget,
    });
  }

  try {
    if (budget && budget.used + 4 > budget.limit) {
      dependentUnblockDeferred = true;
    } else {
      const depNums = await fetchBlockingDependentNumbers(token, closedIssueNumber, budget);
      const depStartOffset =
        closedTrigger === "cron" && depNums.length > 1
          ? Math.floor(nowMs / 120_000) % depNums.length
          : 0;
      for (let i = 0; i < depNums.length; i++) {
        const depNum = depNums[(depStartOffset + i) % depNums.length]!;
        if (reconciledSet?.has(depNum) || shouldSkipDependent?.(depNum)) continue;
        if (budget && budget.used + 4 > budget.limit) {
          dependentUnblockDeferred = true;
          break;
        }
        // Record BEFORE awaiting reconcileLiveIssue so even if dispatch-worker succeeds and a later
        // effect (e.g. set-project-status) throws, Step 3 will NOT double-dispatch in the same tick.
        reconciledSet?.add(depNum);
        try {
          const depRes = await reconcileLiveIssue(token, env, depNum, {
            trigger: "blocker.closed",
            killSwitch,
            nowMs,
            budget,
            knownClosedIssueNumber: closedIssueNumber,
          });
          reconciledDependents.push(depNum);
          if (
            depRes.plan &&
            (depRes.plan.desiredStatus === "Ready" ||
              depRes.plan.desiredStatus === "In progress" ||
              depRes.plan.effects.some((e) => e.kind === "dispatch-review"))
          ) {
            unblocked.push(depNum);
          }
          if (
            depRes.completedCount > 0 &&
            !depRes.interceptedByMq &&
            depRes.plan?.effects.some((e) => e.kind === "dispatch-worker")
          ) {
            unblockedWorkers.push(depNum);
          }
          if (
            depRes.completedCount > 0 &&
            depRes.plan?.effects.some((e) => e.kind === "dispatch-review")
          ) {
            const prNum = depRes.plan.effects.find((e) => e.kind === "dispatch-review")?.prNumber;
            if (prNum) unblockedReviews.push(prNum);
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetError) {
            dependentUnblockDeferred = true;
            if (closedTrigger === "cron") break;
            throw err;
          }
          dependentUnblockDeferred = true;
          depOutageDetail ??= err instanceof Error ? err.message : String(err);
          console.error(`reconcile dependent #${depNum} failed after #${closedIssueNumber}:`, err);
        }
      }
    }
  } catch (err) {
    if (err instanceof SubrequestBudgetError) {
      if (closedTrigger === "cron") {
        dependentUnblockDeferred = true;
      } else {
        throw err;
      }
    } else {
      dependentUnblockDeferred = true;
      depOutageDetail ??= err instanceof Error ? err.message : String(err);
      console.error(`fetchBlockingDependentNumbers(#${closedIssueNumber}) failed:`, err);
    }
  }

  if (dependentUnblockDeferred && depOutageDetail && !killSwitch) {
    try {
      await notifyUnblockRetryDelayed(token, closedIssueNumber, depOutageDetail, budget);
    } catch (notifyErr) {
      if (notifyErr instanceof SubrequestBudgetError && closedTrigger !== "cron") {
        throw notifyErr;
      }
    }
  }

  if (closedTrigger === "issue.closed") {
    if (dependentUnblockDeferred) {
      return {
        dependentUnblockDeferred: true,
        unblocked,
        reconciledDependents,
        unblockedWorkers,
        unblockedReviews,
        closedResult: null,
      };
    }
    closedResult = await reconcileLiveIssue(token, env, closedIssueNumber, {
      trigger: closedTrigger,
      killSwitch,
      nowMs,
      budget,
    });
  }

  return {
    dependentUnblockDeferred,
    unblocked,
    reconciledDependents,
    unblockedWorkers,
    unblockedReviews,
    closedResult,
  };
};

const findPendingClientErrorDrain = (
  snap: LiveIssueSnapshot,
): { pending: boolean; rearm: boolean } => {
  if (!snap.isClientErrorTriage || snap.hasNeedsOwnerLabel) {
    return { pending: false, rearm: false };
  }
  // Even when snap.commentsTruncated is true (>15 comments on the triage issue), the board
  // snapshot holds the newest 15 comments: any client-error PM dispatch posted after a visible
  // drain marker is also visible within this window, and Step 5 calls executeClientErrorRedrive
  // which fetches the full comment thread via REST before deciding to dispatch or escalate.
  let latestDrainAt = 0;
  let latestDrainRearm = false;
  let latestPmDispatchAt = 0;
  for (const c of snap.comments) {
    if (c.authorLogin === BOT_LOGINS.worker) {
      const m = CLIENT_ERROR_DRAIN_RE.exec(c.body.trimStart());
      if (m && c.createdAtMs >= latestDrainAt) {
        latestDrainAt = c.createdAtMs;
        latestDrainRearm = Boolean(m[1]);
      }
    } else if (
      c.authorLogin === BOT_LOGINS.bridge &&
      c.body.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
      c.body.includes('"mode":"client-error"') &&
      c.createdAtMs >= latestPmDispatchAt
    ) {
      latestPmDispatchAt = c.createdAtMs;
    }
  }
  return latestDrainAt > latestPmDispatchAt
    ? { pending: true, rearm: latestDrainRearm }
    : { pending: false, rearm: false };
};

/**
 * Pure stateless scheduled() reconciler (L-140: KILL_SWITCH_KV only, zero shadow storage).
 * Strictly obeys MAX_SCHEDULED_SUBREQUESTS = 40 per 2-minute tick:
 *   1. Reads KILL_SWITCH_KV strictly read-only (skips if enabled).
 *   2. Fetches live repository truth (open issues + open PRs + recently closed issues) in ~5 GraphQL calls.
 *   3. Enforces the owner's 4 invariants across closed cards (Done + pm replenish), orphan PRs (fail-closed
 *      when open issues truncated), open trusted Tasks & agent PRs (refetching full ledger on truncation),
 *      eligible Dependabot PRs (counting only real dispatches toward cap), and pending client-error drains.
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
  const clientErrorRedrives: number[] = [];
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

  // 1. Closed issues whose Project #3 Status != Done -> unblock dependents first via shared
  // reconcileClosedIssueWithDependents (dispatch-pm replenish BEFORE Done; rotates starting offset
  // when > MAX_CLOSED_INSPECT_PER_TICK so permanently failing cards never starve later items).
  // Track every issue reconciled in Step 1 so Step 3 never double-dispatches from the older snapshot.
  const step1Reconciled = new Set<number>();
  const openIssueByNum = new Map<number, LiveIssueSnapshot>();
  for (const snap of board.openIssues) {
    openIssueByNum.set(snap.issueNumber, snap);
  }
  const closedStartOffset =
    board.closedNeedsDone.length > MAX_CLOSED_INSPECT_PER_TICK
      ? Math.floor(nowMs / 120_000) % board.closedNeedsDone.length
      : 0;
  let closedInspected = 0;
  for (let i = 0; i < board.closedNeedsDone.length; i++) {
    const closed = board.closedNeedsDone[(closedStartOffset + i) % board.closedNeedsDone.length]!;
    if (
      actionsTaken >= CRON_LIMITS.maxActionsPerTick ||
      closedInspected >= MAX_CLOSED_INSPECT_PER_TICK ||
      !hasBudget(5)
    ) {
      break;
    }
    closedInspected++;
    try {
      const stepRes = await reconcileClosedIssueWithDependents(token, env, closed.issueNumber, {
        closedTrigger: "cron",
        killSwitch: false,
        nowMs,
        budget,
        reconciledSet: step1Reconciled,
        shouldSkipDependent: (depNum) => {
          const openSnap = openIssueByNum.get(depNum);
          if (!openSnap) return false;
          // Skip dependents already halted, still blocked by another open issue, holding a draft
          // or Merge Queue PR, or already active without an open PR at 0 cost
          // (fetchBlockingDependentNumbers already filters strictly to OPEN trusted Tasks).
          if (openSnap.hasNeedsOwnerLabel) return true;
          if (openSnap.openBlockedBy.some((b) => b !== closed.issueNumber)) return true;
          if (openSnap.openPr) {
            return openSnap.openPr.isDraft || openSnap.openPr.inMergeQueue;
          }
          if (openSnap.openPrUnknown) return false;
          return openSnap.projectStatus === "In progress" || openSnap.projectStatus === "In review";
        },
      });
      for (const depNum of stepRes.unblockedWorkers) {
        workersDispatched.push(depNum);
        actionsTaken++;
      }
      for (const prNum of stepRes.unblockedReviews) {
        reviewsDispatched.push(prNum);
        actionsTaken++;
      }
      const res = stepRes.closedResult;
      if (res && res.completedCount > 0) {
        if (res.plan?.effects.some((e) => e.kind === "set-project-status" && e.status === "Done")) {
          doneSynced.push(closed.issueNumber);
        }
        if (res.plan?.effects.some((e) => e.kind === "dispatch-pm")) {
          pmDispatched.push(closed.issueNumber);
        }
        actionsTaken++;
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
      console.error(`cron step 1 closedNeedsDone(#${closed.issueNumber}) failed:`, err);
    }
  }

  // 2. Orphan open agent/issue-* PRs (strictly skipped when openIssuesTruncated=true to fail closed).
  // Executes ONLY close-orphan-pr (never Done or pm replenish!) so Step 2 can NEVER write Done
  // ahead of Step 1's dependent-unblock ordering — even when board.closedIssuesTruncated=true!
  // Rotates starting offset so transient no-op orphans never starve later orphan PRs.
  if (!board.openIssuesTruncated && board.orphanAgentPrs.length > 0) {
    const orphanStartOffset =
      board.orphanAgentPrs.length > MAX_ORPHAN_INSPECT_PER_TICK
        ? Math.floor(nowMs / 120_000) % board.orphanAgentPrs.length
        : 0;
    let orphanInspected = 0;
    for (let i = 0; i < board.orphanAgentPrs.length; i++) {
      const orphan = board.orphanAgentPrs[(orphanStartOffset + i) % board.orphanAgentPrs.length]!;
      if (step1Reconciled.has(orphan.issueNumber)) continue;
      if (
        actionsTaken >= CRON_LIMITS.maxActionsPerTick ||
        orphanInspected >= MAX_ORPHAN_INSPECT_PER_TICK ||
        !hasBudget(4)
      ) {
        break;
      }
      orphanInspected++;
      try {
        const exec = await executeEffects(
          token,
          env,
          [
            {
              kind: "close-orphan-pr",
              issueNumber: orphan.issueNumber,
              prNumber: orphan.pr.prNumber,
              headRef: orphan.pr.headRef,
            },
          ],
          { budget },
        );
        if (exec.closedOrphanPrs.includes(orphan.pr.prNumber)) {
          orphanPrsClosed.push(orphan.pr.prNumber);
          actionsTaken++;
        }
      } catch (err) {
        if (err instanceof SubrequestBudgetError) {
          budgetExhausted = true;
          break;
        }
        console.error(`cron step 2 orphanAgentPr(#${orphan.pr.prNumber}) failed:`, err);
      }
    }
  }

  // 3. Reconcile all open trusted Tasks & open agent PRs directly against live GitHub truth
  // (excluding any issue already reconciled live in Step 1 to prevent same-tick double dispatch).
  const candidates: Array<{
    snap: LiveIssueSnapshot;
    plan: ReconcileResult;
    priority: number;
  }> = [];
  for (const snap of board.openIssues) {
    if (step1Reconciled.has(snap.issueNumber)) continue;
    const plan = reconcileIssue(snap, {
      trigger: "cron",
      killSwitch: false,
      nowMs,
      probeTruncated: true,
    });
    const prNeedsTruncatedRefresh = Boolean(
      snap.isTask &&
      snap.authorTrusted &&
      !snap.hasNeedsOwnerLabel &&
      snap.openBlockedBy.length === 0 &&
      snap.openPr &&
      !snap.openPr.isDraft &&
      !snap.openPr.inMergeQueue &&
      (snap.openPr.checkRunsTruncated || snap.openPr.reviewsTruncated),
    );
    if (plan.effects.length > 0 || prNeedsTruncatedRefresh) {
      candidates.push({
        snap,
        plan,
        priority: plan.effects.length > 0 ? actionPriority(plan.effects) : 2,
      });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.snap.issueNumber - b.snap.issueNumber);

  // Group by priority so high-priority PR auto-merge/review dispatches always run ahead of Ready
  // launches, while rotating starting offset WITHIN each priority bucket AND capping per-bucket
  // failures (2/tick) so permanently failing items can NEVER starve healthy items in the same or
  // lower priority buckets!
  const MAX_ERRORS_PER_PRIORITY_BUCKET = 2;
  const bucketsByPriority = new Map<number, typeof candidates>();
  for (const c of candidates) {
    const bucket = bucketsByPriority.get(c.priority);
    if (bucket) bucket.push(c);
    else bucketsByPriority.set(c.priority, [c]);
  }
  const tickIndex = Math.floor(nowMs / 120_000);

  let deadRecoveries = 0;
  for (const bucket of bucketsByPriority.values()) {
    if (actionsTaken >= CRON_LIMITS.maxActionsPerTick || !hasBudget(2)) break;
    const bucketOffset = bucket.length > 1 ? tickIndex % bucket.length : 0;
    let bucketErrors = 0;
    for (let i = 0; i < bucket.length; i++) {
      const item = bucket[(bucketOffset + i) % bucket.length]!;
      if (
        actionsTaken >= CRON_LIMITS.maxActionsPerTick ||
        bucketErrors >= MAX_ERRORS_PER_PRIORITY_BUCKET ||
        !hasBudget(2)
      ) {
        break;
      }
      let plan = item.plan;
      const isStaleRecovery = plan.effects.some(
        (e) =>
          e.kind === "dispatch-worker" &&
          (e.reason === "stale-recovery" ||
            e.reason === "stale-lease-slow" ||
            e.reason === "pm-stale-retry"),
      );
      if (isStaleRecovery && deadRecoveries >= CRON_LIMITS.maxDeadRecoveriesPerTick) {
        continue;
      }
      const isMutating = plan.effects.some(
        (e) =>
          e.kind === "dispatch-worker" ||
          e.kind === "dispatch-pm" ||
          e.kind === "dispatch-review" ||
          e.kind === "add-label" ||
          e.kind === "post-comment",
      );
      // Fail-closed refresh whenever comment history or checkRuns were truncated (on any mutating plan)
      // OR openPrsTruncated left openPr unknown (prevents flipping status or launching when an open PR exists).
      const needsFullRefresh =
        (isMutating &&
          (Boolean(item.snap.commentsTruncated) || Boolean(item.snap.openPr?.commentsTruncated))) ||
        Boolean(item.snap.openPr?.checkRunsTruncated) ||
        Boolean(item.snap.openPr?.reviewsTruncated) ||
        Boolean(item.snap.openPrUnknown) ||
        (board.openPrsTruncated && item.snap.openPr === null);
      try {
        if (needsFullRefresh) {
          if (!hasBudget(4)) break;
          const fresh = await fetchLiveIssueSnapshot(token, item.snap.issueNumber, {
            budget,
            inspectRestChecks: Boolean(item.snap.openPr?.checkRunsTruncated),
          });
          if (
            !fresh ||
            fresh.commentsTruncated ||
            fresh.openPr?.commentsTruncated ||
            fresh.openPr?.checkRunsTruncated ||
            fresh.openPr?.reviewsTruncated ||
            fresh.openPrUnknown
          ) {
            bucketErrors++;
            continue;
          }
          plan = reconcileIssue(fresh, { trigger: "cron", killSwitch: false, nowMs });
          if (plan.effects.length === 0) continue;
        }

        const exec = await executeEffects(token, env, plan.effects, { budget });
        if (exec.completedCount === 0) continue;
        actionsTaken++;
        if (!exec.interceptedByMq && plan.effects.some((e) => e.kind === "dispatch-worker")) {
          workersDispatched.push(item.snap.issueNumber);
          if (
            plan.effects.some(
              (e) =>
                e.kind === "dispatch-worker" &&
                (e.reason === "stale-recovery" ||
                  e.reason === "stale-lease-slow" ||
                  e.reason === "pm-stale-retry"),
            )
          ) {
            deadRecoveries++;
          }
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
        bucketErrors++;
        console.error(`cron step 3 reconcile(#${item.snap.issueNumber}) failed:`, err);
      }
    }
  }

  // 4. Bounded rescue sweep for open same-repo dependabot/* -> main PRs with auto_merge == null.
  // Skip drafts and auto-merge-enabled PRs upfront, count only API-fetching inspections toward
  // MAX_DEPENDABOT_INSPECT_PER_TICK (so in-memory already-dispatched / fatal-check fast-paths cost 0),
  // and rotate starting offset when > MAX_DEPENDABOT_INSPECT_PER_TICK candidates exist so disallowed
  // PRs ahead in the list can never permanently starve later eligible PRs.
  const eligibleDepPrs = board.dependabotPrs.filter((pr) => !pr.isDraft && !pr.autoMergeEnabled);
  const depStartOffset =
    eligibleDepPrs.length > MAX_DEPENDABOT_INSPECT_PER_TICK
      ? Math.floor(nowMs / 120_000) % eligibleDepPrs.length
      : 0;
  let depDispatchedCount = 0;
  let depApiInspectCount = 0;
  for (let i = 0; i < eligibleDepPrs.length; i++) {
    const pr = eligibleDepPrs[(depStartOffset + i) % eligibleDepPrs.length]!;
    if (
      depDispatchedCount >= CRON_LIMITS.maxDependabotSweepPerTick ||
      depApiInspectCount >= MAX_DEPENDABOT_INSPECT_PER_TICK ||
      !hasBudget(3)
    ) {
      break;
    }
    const subBefore = budget.used;
    const pullSummary: DependabotPullSummary = {
      number: pr.prNumber,
      state: "open",
      draft: pr.isDraft,
      changed_files: pr.changedFiles,
      auto_merge: null,
      user: { login: pr.authorLogin },
      head: { ref: pr.headRef, sha: pr.headSha, repo: { full_name: pr.headRepoFullName } },
      base: { ref: pr.baseRef, repo: { full_name: pr.baseRepoFullName } },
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
          prefetchedCommentsTruncated: pr.commentsTruncated,
          prefetchedChecks: { runs: pr.checkRuns, truncated: pr.checkRunsTruncated },
        },
      );
      if (budget.used > subBefore) depApiInspectCount++;
      if (decision.dispatch === "ci") {
        dependabotDispatched.push(pr.prNumber);
        depDispatchedCount++;
      } else if (
        decision.reason === "disallowed-files" ||
        decision.reason === "invalid-dependabot-pr" ||
        decision.reason === "fatal-check-disarmed"
      ) {
        dependabotDisarmed.push(pr.prNumber);
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
      console.error(`cron step 4 dependabot(#${pr.prNumber}) failed:`, err);
    }
  }

  // 5. Stateless recovery of pending client-error-drain requests missed during kill-switch ON or transient webhook errors.
  for (const snap of board.openIssues) {
    if (clientErrorRedrives.length >= 2) break;
    const drain = findPendingClientErrorDrain(snap);
    if (!drain.pending) continue;
    if (!hasBudget(4)) break;
    try {
      const outcome = await executeClientErrorRedrive(
        token,
        env,
        snap.issueNumber,
        drain.rearm,
        nowMs,
        budget,
      );
      if (outcome.action === "dispatched" || outcome.action === "exhausted") {
        clientErrorRedrives.push(snap.issueNumber);
      }
    } catch (err) {
      if (err instanceof SubrequestBudgetError) {
        budgetExhausted = true;
        break;
      }
      console.error(`cron step 5 clientErrorRedrive(#${snap.issueNumber}) failed:`, err);
    }
  }

  const hasTruncation =
    board.openIssuesTruncated || board.openPrsTruncated || board.closedIssuesTruncated;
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
      ...(clientErrorRedrives.length > 0 ? { clientErrorRedrives } : {}),
    },
    ...(dependabotDispatched.length > 0 || dependabotDisarmed.length > 0
      ? { dependabotSweep: { dispatched: dependabotDispatched, disarmed: dependabotDisarmed } }
      : {}),
    ...(hasTruncation
      ? {
          truncated: {
            openIssues: board.openIssuesTruncated,
            openPrs: board.openPrsTruncated,
            closedIssues: board.closedIssuesTruncated,
          },
        }
      : {}),
    subrequestsUsed: budget.used,
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
};
