import { BRIDGE_CONFIG, FSM_THRESHOLDS, isNonBlockingCheckName } from "./config.ts";
import type {
  HaltedReason,
  IssueRecord,
  ModelTier,
  ProjectStatus,
  TransitionEffect,
  TransitionEvent,
  TransitionResult,
} from "./types.ts";

const uniqueSorted = (nums: readonly number[]): number[] =>
  [...new Set(nums.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);

export const normalizeFailureSignature = (summary: string): string => {
  const cleaned = summary
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\b0x[0-9a-f]+\b/g, "<hex>")
    .replace(/:\d+(?::\d+)?\b/g, ":<loc>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|mb|kb|gib|mib)\b/g, "<num>")
    .replace(/\b\d{4,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return cleaned || "unknown-failure";
};

const normalizeOrKeepHash = (signatureInput: string): string =>
  /^[0-9a-f]{16}$/i.test(signatureInput)
    ? signatureInput.toLowerCase()
    : normalizeFailureSignature(signatureInput);

const statusFx = (rec: IssueRecord, status: ProjectStatus): TransitionEffect => ({
  kind: "set-project-status",
  issueNumber: rec.issueNumber,
  status,
  nodeId: rec.nodeId,
});

export const createInitialIssueRecord = (
  issueNumber: number,
  init: {
    isTask?: boolean;
    authorTrusted?: boolean;
    blockedBy?: readonly number[];
    nodeId?: string | null;
  },
  now: number,
): IssueRecord => ({
  issueNumber,
  nodeId: init.nodeId ?? null,
  state: "Backlog",
  isTask: init.isTask ?? true,
  authorTrusted: init.authorTrusted ?? false,
  attemptCount: 0,
  substantiveFailures: 0,
  lastFailureSignature: null,
  consecutiveIdenticalFailures: 0,
  lastInfraSignature: null,
  consecutiveInfraFailures: 0,
  changesRequestedShas: [],
  decomposeRequestCount: 0,
  pmDecomposedCount: 0,
  modelTier: "primary",
  activePrNumber: null,
  activePrSha: null,
  activeRunId: null,
  leaseExpiresAt: null,
  blockedBy: uniqueSorted(init.blockedBy ?? []),
  haltedReason: null,
  updatedAt: now,
});

const resetCycleCounters = (record: IssueRecord, preserveSlowUsed = false): IssueRecord => ({
  ...record,
  substantiveFailures: 0,
  lastFailureSignature: null,
  consecutiveIdenticalFailures: 0,
  lastInfraSignature: null,
  consecutiveInfraFailures: 0,
  changesRequestedShas: [],
  decomposeRequestCount: 0,
  modelTier: preserveSlowUsed && record.modelTier === "slow_used" ? "slow_used" : "primary",
  haltedReason: null,
});

const dispatchedAttemptFor = (attemptCount: number): number => Math.min(99, attemptCount);

const isStaleWorkerAttempt = (base: IssueRecord, attempt: number | null | undefined): boolean =>
  typeof attempt === "number" &&
  attempt > 0 &&
  base.attemptCount > 0 &&
  attempt !== dispatchedAttemptFor(base.attemptCount);

const isCurrentWorkerAttempt = (base: IssueRecord, attempt: number | null | undefined): boolean =>
  typeof attempt === "number" &&
  attempt > 0 &&
  base.attemptCount > 0 &&
  attempt === dispatchedAttemptFor(base.attemptCount);

const launchWorker = (
  record: IssueRecord,
  reason: string,
  now: number,
  killSwitch: boolean,
  forceSlow = false,
): TransitionResult => {
  const wantsSlow = forceSlow || record.modelTier === "slow_pending";
  if (killSwitch) {
    const next: IssueRecord = {
      ...record,
      state: "Ready",
      modelTier: wantsSlow ? "slow_pending" : record.modelTier,
      leaseExpiresAt: null,
      updatedAt: now,
    };
    return { next, effects: [statusFx(next, "Ready")] };
  }
  const attempt = Math.min(99, record.attemptCount + 1);
  const dispatchTier: "primary" | "slow" = wantsSlow ? "slow" : "primary";
  const nextModelTier: ModelTier = wantsSlow ? "slow_used" : record.modelTier;
  const next: IssueRecord = {
    ...record,
    state: "Running",
    attemptCount: record.attemptCount + 1,
    modelTier: nextModelTier,
    leaseExpiresAt: now + FSM_THRESHOLDS.leaseMs,
    updatedAt: now,
  };
  return {
    next,
    effects: [
      statusFx(next, "In progress"),
      {
        kind: "dispatch-worker",
        issueNumber: record.issueNumber,
        attempt,
        modelTier: dispatchTier,
        reason,
        idempotencyKey: `worker:${record.issueNumber}:${next.attemptCount}`,
      },
    ],
  };
};

const haltIssue = (
  record: IssueRecord,
  reason: Exclude<HaltedReason, null>,
  detail: string,
  now: number,
): TransitionResult => {
  const next: IssueRecord = {
    ...record,
    state: "Halted",
    activePrNumber: null,
    activePrSha: null,
    leaseExpiresAt: null,
    activeRunId: null,
    haltedReason: reason,
    updatedAt: now,
  };
  const body = [
    `**Autonomous execution halted** (\`${reason}\`)`,
    `- Detail: ${detail}`,
    `- Counters: attempts=${next.attemptCount}, substantive=${next.substantiveFailures}, identical=${next.consecutiveIdenticalFailures}, infra=${next.consecutiveInfraFailures}, crShas=${next.changesRequestedShas.length}, modelTier=${next.modelTier}`,
    `- Trusted operator recovery: move Project Status to **Ready** or comment \`@oc-bridge reset\`.`,
  ].join("\n");
  return {
    next,
    effects: [
      statusFx(next, "Backlog"),
      { kind: "add-label", issueNumber: record.issueNumber, label: BRIDGE_CONFIG.needsOwnerLabel },
      {
        kind: "post-comment",
        issueNumber: record.issueNumber,
        body,
        idempotencyKey: `halt:${record.issueNumber}:${reason}:${next.attemptCount}:${next.substantiveFailures}:${next.changesRequestedShas.length}`,
      },
    ],
  };
};

const escalateOrHalt = (
  record: IssueRecord,
  reason: Exclude<HaltedReason, null>,
  detail: string,
  slowReason: string,
  now: number,
  killSwitch: boolean,
): TransitionResult =>
  record.modelTier === "primary"
    ? launchWorker(record, slowReason, now, killSwitch, true)
    : haltIssue(record, reason, detail, now);

const handleSubstantiveFailure = (
  record: IssueRecord,
  signatureInput: string,
  reasonPrefix: string,
  now: number,
  killSwitch: boolean,
  allowDecompose: boolean,
): TransitionResult => {
  const sig = normalizeOrKeepHash(signatureInput);
  const substantiveFailures = record.substantiveFailures + 1;
  const consecutiveIdenticalFailures =
    record.lastFailureSignature === sig ? record.consecutiveIdenticalFailures + 1 : 1;
  const updated: IssueRecord = {
    ...record,
    substantiveFailures,
    lastFailureSignature: sig,
    consecutiveIdenticalFailures,
    lastInfraSignature: null,
    consecutiveInfraFailures: 0,
    leaseExpiresAt: null,
    activeRunId: null,
    updatedAt: now,
  };

  if (consecutiveIdenticalFailures >= FSM_THRESHOLDS.maxIdenticalFailures) {
    return escalateOrHalt(
      updated,
      "identical_failure",
      `Repeated identical failure ${consecutiveIdenticalFailures}x (\`${sig}\`)`,
      `${reasonPrefix}-slow`,
      now,
      killSwitch,
    );
  }
  if (substantiveFailures >= FSM_THRESHOLDS.maxSubstantiveFailures) {
    return escalateOrHalt(
      updated,
      "substantive_cap",
      `Reached ${substantiveFailures} substantive failures (cap ${FSM_THRESHOLDS.maxSubstantiveFailures})`,
      `${reasonPrefix}-slow`,
      now,
      killSwitch,
    );
  }
  if (
    allowDecompose &&
    !killSwitch &&
    substantiveFailures % FSM_THRESHOLDS.decomposeCadence === 0 &&
    updated.decomposeRequestCount < FSM_THRESHOLDS.maxDecomposeRequests &&
    updated.pmDecomposedCount < FSM_THRESHOLDS.maxPmDecomposed
  ) {
    const nextDecompose = updated.decomposeRequestCount + 1;
    const next: IssueRecord = {
      ...updated,
      state: "Running",
      decomposeRequestCount: nextDecompose,
      leaseExpiresAt: now + FSM_THRESHOLDS.leaseMs,
    };
    return {
      next,
      effects: [
        ...(record.state !== "Running" ? [statusFx(next, "In progress")] : []),
        {
          kind: "dispatch-pm",
          mode: "decompose",
          triggerIssue: updated.issueNumber,
          idempotencyKey: `pm:decompose:${updated.issueNumber}:${updated.attemptCount}:${nextDecompose}`,
        },
      ],
    };
  }
  return launchWorker(updated, reasonPrefix, now, killSwitch);
};

export const transition = (
  existing: IssueRecord | null,
  issueNumber: number,
  event: TransitionEvent,
  now: number,
): TransitionResult => {
  const base = existing ?? createInitialIssueRecord(issueNumber, {}, now);

  switch (event.type) {
    case "issue.opened":
    case "issue.typed":
    case "issue.reopened": {
      if (existing) {
        if (event.type === "issue.reopened") {
          if (
            existing.state !== "Done" &&
            existing.state !== "Backlog" &&
            existing.state !== "Ready"
          ) {
            return { next: base, effects: [] };
          }
        } else if (existing.state !== "Backlog" && existing.state !== "Ready") {
          // Never relaunch Running/InReview/Done/Halted issues or force them back to Backlog
          // on late issue.opened / issue.typed events (HARNESS_V3 §2/§3).
          return { next: base, effects: [] };
        }
      }
      const blockedBy = uniqueSorted(event.blockedBy);
      const resetBase =
        event.type === "issue.reopened" && existing?.state === "Done"
          ? resetCycleCounters(base)
          : base;
      const nextBase: IssueRecord = {
        ...resetBase,
        nodeId: event.nodeId ?? base.nodeId,
        isTask: event.isTask,
        authorTrusted: event.authorTrusted,
        blockedBy,
        updatedAt: now,
      };
      if (!nextBase.isTask || !nextBase.authorTrusted)
        return { next: { ...nextBase, state: "Backlog" }, effects: [] };
      if (blockedBy.length > 0) {
        const next: IssueRecord = { ...nextBase, state: "Backlog", leaseExpiresAt: null };
        return { next, effects: [statusFx(next, "Backlog")] };
      }
      const reason =
        event.type === "issue.opened"
          ? "opened"
          : event.type === "issue.reopened"
            ? "reopened"
            : "typed";
      return launchWorker(nextBase, reason, now, event.killSwitch);
    }

    case "blocker.closed": {
      if (base.state === "Done") return { next: base, effects: [] };
      if (!event.fromNativeBlocking && !base.blockedBy.includes(event.blockerNumber)) {
        return { next: base, effects: [] };
      }
      const closedSet = new Set<number>([
        event.blockerNumber,
        ...(event.liveClosedBlockedBy ?? []),
      ]);
      const blockedBy = uniqueSorted([
        ...base.blockedBy.filter((n) => !closedSet.has(n)),
        ...(event.liveOpenBlockedBy ?? []).filter((n) => !closedSet.has(n)),
      ]);
      const updated: IssueRecord = {
        ...base,
        nodeId: event.nodeId ?? base.nodeId,
        isTask: event.isTask ?? base.isTask,
        authorTrusted: event.authorTrusted ?? base.authorTrusted,
        blockedBy,
        updatedAt: now,
      };
      // Fail-closed: never auto-launch or park Backlog/Halted tasks on blocker.closed unless live GitHub
      // positively verified that the needs-owner label is absent (event.hasNeedsOwnerLabel === false).
      if (
        blockedBy.length > 0 ||
        !updated.isTask ||
        !updated.authorTrusted ||
        updated.activePrNumber !== null ||
        event.hasNeedsOwnerLabel !== false
      ) {
        return { next: updated, effects: [] };
      }
      if (updated.state === "Backlog" && updated.haltedReason === null) {
        if (event.queuedPr) {
          const next: IssueRecord = {
            ...updated,
            state: "InReview",
            activePrNumber: event.queuedPr.prNumber,
            activePrSha: event.queuedPr.headSha,
            leaseExpiresAt: null,
            activeRunId: null,
            lastInfraSignature: null,
            consecutiveInfraFailures: 0,
            updatedAt: now,
          };
          return { next, effects: [statusFx(next, "In review")] };
        }
        return launchWorker(updated, "unblocked", now, event.killSwitch);
      }
      if (updated.state === "Halted") {
        const reset = resetCycleCounters(updated, true);
        if (event.queuedPr) {
          const next: IssueRecord = {
            ...reset,
            state: "InReview",
            activePrNumber: event.queuedPr.prNumber,
            activePrSha: event.queuedPr.headSha,
            leaseExpiresAt: null,
            activeRunId: null,
            updatedAt: now,
          };
          return { next, effects: [statusFx(next, "In review")] };
        }
        return launchWorker(reset, "unblocked-retry", now, event.killSwitch);
      }
      return { next: updated, effects: [] };
    }

    case "project.moved_to_ready":
    case "operator.reset": {
      if (
        !event.senderTrusted ||
        !base.isTask ||
        !base.authorTrusted ||
        base.blockedBy.length > 0 ||
        base.activePrNumber !== null ||
        (base.state !== "Backlog" && base.state !== "Halted")
      ) {
        return { next: base, effects: [] };
      }
      return launchWorker(
        resetCycleCounters(base),
        event.type === "operator.reset" ? "operator-reset" : "moved-to-ready",
        now,
        event.killSwitch,
      );
    }

    case "operator.sendback": {
      const hasInFlightLease =
        base.state === "Running" && base.leaseExpiresAt !== null && now < base.leaseExpiresAt;
      if (
        !event.senderTrusted ||
        (base.state !== "InReview" && base.state !== "Running") ||
        hasInFlightLease ||
        base.blockedBy.length > 0 ||
        !base.isTask ||
        !base.authorTrusted
      ) {
        return { next: base, effects: [] };
      }
      return launchWorker({ ...base, updatedAt: now }, "operator-sendback", now, event.killSwitch);
    }

    case "dispatch.launch": {
      if (
        base.state !== "Ready" ||
        event.killSwitch ||
        base.blockedBy.length > 0 ||
        !base.isTask ||
        !base.authorTrusted
      ) {
        return { next: base, effects: [] };
      }
      return launchWorker(base, "dispatch-launch", now, false);
    }

    case "worker.pr_opened": {
      if (isStaleWorkerAttempt(base, event.attempt)) {
        return { next: base, effects: [] };
      }
      const samePrInReview =
        base.state === "InReview" &&
        (base.activePrNumber === null || base.activePrNumber === event.prNumber);
      if (base.state !== "Running" && !samePrInReview) {
        return { next: base, effects: [] };
      }
      const hasAttempt = typeof event.attempt === "number" && event.attempt > 0;
      if (!hasAttempt && event.headSha) {
        if (base.changesRequestedShas.includes(event.headSha)) {
          return { next: base, effects: [] };
        }
        if (
          base.state === "Running" &&
          base.activePrNumber === event.prNumber &&
          base.activePrSha === event.headSha
        ) {
          return { next: base, effects: [] };
        }
      }
      const next: IssueRecord = {
        ...base,
        state: "InReview",
        activePrNumber: event.prNumber,
        activePrSha: event.headSha || base.activePrSha,
        lastInfraSignature: null,
        consecutiveInfraFailures: 0,
        leaseExpiresAt: null,
        updatedAt: now,
      };
      return { next, effects: [statusFx(next, "In review")] };
    }

    case "pr.enqueued": {
      if (base.state === "Done" || base.state === "Halted" || !base.isTask || !base.authorTrusted) {
        return { next: base, effects: [] };
      }
      const next: IssueRecord = {
        ...base,
        state: "InReview",
        activePrNumber: event.prNumber,
        activePrSha: event.headSha || base.activePrSha,
        leaseExpiresAt: null,
        activeRunId: null,
        lastInfraSignature: null,
        consecutiveInfraFailures: 0,
        updatedAt: now,
      };
      return {
        next,
        effects: base.state !== "InReview" ? [statusFx(next, "In review")] : [],
      };
    }

    case "worker.failed": {
      if (isStaleWorkerAttempt(base, event.attempt)) {
        return { next: base, effects: [] };
      }
      const inReviewMatchingAttempt =
        base.state === "InReview" && isCurrentWorkerAttempt(base, event.attempt);
      if (base.state !== "Running" && !inReviewMatchingAttempt) {
        return { next: base, effects: [] };
      }
      if (event.stage === "open-pr" && event.queuedPr) {
        const next: IssueRecord = {
          ...base,
          state: "InReview",
          activePrNumber: event.queuedPr.prNumber,
          activePrSha: event.queuedPr.headSha,
          leaseExpiresAt: null,
          activeRunId: null,
          lastInfraSignature: null,
          consecutiveInfraFailures: 0,
          updatedAt: now,
        };
        return {
          next,
          effects: base.state !== "InReview" ? [statusFx(next, "In review")] : [],
        };
      }
      if (event.stage === "spec") {
        const sig = normalizeOrKeepHash(event.summary);
        return haltIssue(
          {
            ...base,
            lastFailureSignature: sig,
            lastInfraSignature: null,
            consecutiveInfraFailures: 0,
            activeRunId: event.runId ?? base.activeRunId,
          },
          "spec_invalid",
          `Invalid issue task/accept spec (\`${sig}\`); fix the issue body/accept command before retrying`,
          now,
        );
      }
      if (event.stage === "infra") {
        const sig = normalizeOrKeepHash(event.summary);
        const consecutiveInfraFailures =
          base.lastInfraSignature === sig ? base.consecutiveInfraFailures + 1 : 1;
        if (consecutiveInfraFailures >= FSM_THRESHOLDS.maxIdenticalInfraFailures) {
          return haltIssue(
            {
              ...base,
              lastInfraSignature: sig,
              consecutiveInfraFailures,
              activeRunId: event.runId ?? base.activeRunId,
            },
            "infra_loop",
            `Repeated identical infra failure ${consecutiveInfraFailures}x (\`${sig}\`) without progress (cap ${FSM_THRESHOLDS.maxIdenticalInfraFailures}); likely persistent spec/setup/environment defect`,
            now,
          );
        }
        const next: IssueRecord = {
          ...base,
          state: "Ready",
          lastInfraSignature: sig,
          consecutiveInfraFailures,
          leaseExpiresAt: null,
          activeRunId: event.runId ?? base.activeRunId,
          updatedAt: now,
        };
        const effects: TransitionEffect[] = [];
        if (base.state !== "Running") {
          effects.push(statusFx(next, "Ready"));
        }
        if (!event.killSwitch) {
          effects.push({
            kind: "schedule-retry-alarm",
            issueNumber,
            runAt: now + FSM_THRESHOLDS.infraRetryBackoffMs,
            reason: "infra-backoff",
          });
        }
        return { next, effects };
      }
      return handleSubstantiveFailure(
        base,
        event.summary,
        `worker-${event.stage}`,
        now,
        event.killSwitch,
        true,
      );
    }

    case "cron.lease_expired": {
      const grace = FSM_THRESHOLDS.staleRecoveryMs - FSM_THRESHOLDS.leaseMs;
      if (
        base.state !== "Running" ||
        event.killSwitch ||
        base.leaseExpiresAt === null ||
        now <= base.leaseExpiresAt + grace
      ) {
        return { next: base, effects: [] };
      }
      const updated: IssueRecord = {
        ...base,
        substantiveFailures: base.substantiveFailures + 1,
        lastInfraSignature: null,
        consecutiveInfraFailures: 0,
        leaseExpiresAt: null,
        activeRunId: null,
        updatedAt: now,
      };
      if (updated.substantiveFailures >= FSM_THRESHOLDS.maxSubstantiveFailures) {
        return escalateOrHalt(
          updated,
          "substantive_cap",
          `Stale worker lease expired after ${updated.substantiveFailures} substantive failures`,
          "stale-lease-slow",
          now,
          false,
        );
      }
      return launchWorker(updated, "stale-lease-recovery", now, false);
    }

    case "review.changes_requested": {
      if (
        base.state !== "InReview" ||
        !event.headSha ||
        (base.activePrSha !== null && base.activePrSha !== event.headSha) ||
        base.changesRequestedShas.includes(event.headSha)
      ) {
        return { next: base, effects: [] };
      }
      const updated: IssueRecord = {
        ...base,
        changesRequestedShas: [...base.changesRequestedShas, event.headSha],
        updatedAt: now,
      };
      if (updated.changesRequestedShas.length >= FSM_THRESHOLDS.maxChangesRequestedShas) {
        return escalateOrHalt(
          updated,
          "cr_pingpong",
          `PR received CHANGES_REQUESTED on ${updated.changesRequestedShas.length} distinct SHAs`,
          "review-sendback-slow",
          now,
          event.killSwitch,
        );
      }
      return launchWorker(updated, "review-sendback", now, event.killSwitch);
    }

    case "ci.failed": {
      if (
        base.state !== "InReview" ||
        !base.activePrSha ||
        base.activePrSha !== event.headSha ||
        isNonBlockingCheckName(event.checkName)
      ) {
        return { next: base, effects: [] };
      }
      return handleSubstantiveFailure(
        base,
        `ci:${event.checkName}`,
        "ci-failure",
        now,
        event.killSwitch,
        false,
      );
    }

    case "pr.dequeued": {
      if (base.state !== "InReview") return { next: base, effects: [] };
      if (event.reason?.toUpperCase() === "MANUAL") return { next: base, effects: [] };
      const headSha = event.headSha ?? base.activePrSha;
      const priorRechecks = event.priorMqRecheckCount ?? 0;
      const eligibleForCleanRecheck =
        !event.dirty &&
        event.allRequiredGreen === true &&
        event.pmApproved === true &&
        base.activePrNumber !== null &&
        Boolean(headSha) &&
        base.activePrSha === headSha &&
        priorRechecks < FSM_THRESHOLDS.maxMqRecheckPerSha;
      if (event.killSwitch && eligibleForCleanRecheck && base.activePrNumber && headSha) {
        // Keep clean eligible InReview PR in InReview while kill switch is active and record a deferred
        // auto-merge recheck (L-119) so resume drains it without relaunching a worker.
        return {
          next: { ...base, updatedAt: now },
          effects: [
            {
              kind: "defer-review-recheck",
              issueNumber: base.issueNumber,
              prNumber: base.activePrNumber,
              headSha,
              notBefore: now,
            },
          ],
        };
      }
      if (!event.killSwitch && eligibleForCleanRecheck && base.activePrNumber && headSha) {
        if (event.suppressDispatch) {
          return {
            next: { ...base, updatedAt: now },
            effects: [
              {
                kind: "defer-review-recheck",
                issueNumber: base.issueNumber,
                prNumber: base.activePrNumber,
                headSha,
                notBefore: now + FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
              },
            ],
          };
        }
        return {
          next: { ...base, updatedAt: now },
          effects: [
            {
              kind: "dispatch-review",
              prNumber: base.activePrNumber,
              headSha,
              mode: "auto-merge-recheck",
              idempotencyKey: `review:recheck:deq:${base.activePrNumber}:${headSha}:${priorRechecks + 1}`,
            },
          ],
        };
      }
      // If conflict cooldown is active, park in Ready (same as killSwitch) so steady-state Ready sweep
      // launches it after the cooldown window instead of silently dropping the dequeue transition.
      return launchWorker(
        base,
        "merge-conflict",
        now,
        event.killSwitch || Boolean(event.suppressDispatch),
      );
    }

    case "pr.conflict": {
      if (base.state !== "InReview") return { next: base, effects: [] };
      return launchWorker(
        base,
        "merge-conflict",
        now,
        event.killSwitch || Boolean(event.suppressDispatch),
      );
    }

    case "check_suite.succeeded":
    case "review.approved": {
      const pmOk = event.type === "review.approved" || event.pmApproved;
      if (
        base.state !== "InReview" ||
        !base.activePrNumber ||
        !base.activePrSha ||
        base.activePrSha !== event.headSha ||
        !event.allRequiredGreen ||
        !pmOk
      ) {
        return { next: base, effects: [] };
      }
      if (event.killSwitch) {
        // L-119: park deferred auto-merge recheck so kill-switch resume dispatches it without losing it.
        return {
          next: { ...base, updatedAt: now },
          effects: [
            {
              kind: "defer-review-recheck",
              issueNumber: base.issueNumber,
              prNumber: base.activePrNumber,
              headSha: event.headSha,
              notBefore: now,
            },
          ],
        };
      }
      if (event.type === "review.approved" && event.suppressDispatch) {
        return {
          next: { ...base, updatedAt: now },
          effects: [
            {
              kind: "defer-review-recheck",
              issueNumber: base.issueNumber,
              prNumber: base.activePrNumber,
              headSha: event.headSha,
              notBefore: now + FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
            },
          ],
        };
      }
      return {
        next: { ...base, updatedAt: now },
        effects: [
          {
            kind: "dispatch-review",
            prNumber: base.activePrNumber,
            headSha: event.headSha,
            mode: "auto-merge-recheck",
            idempotencyKey: `review:recheck:${base.activePrNumber}:${event.headSha}`,
          },
        ],
      };
    }

    case "pr.closed_unmerged": {
      if (base.state !== "InReview") return { next: base, effects: [] };
      const cleared: IssueRecord = {
        ...base,
        activePrNumber: null,
        activePrSha: null,
        leaseExpiresAt: null,
        updatedAt: now,
      };
      if (
        event.issueOpen &&
        cleared.haltedReason === null &&
        cleared.blockedBy.length === 0 &&
        cleared.isTask &&
        cleared.authorTrusted
      ) {
        return launchWorker(cleared, "pr-closed-unmerged", now, event.killSwitch);
      }
      return {
        next: { ...cleared, state: cleared.haltedReason ? "Halted" : "Backlog" },
        effects: [],
      };
    }

    case "issue.closed": {
      const next: IssueRecord = {
        ...base,
        state: "Done",
        leaseExpiresAt: null,
        activeRunId: null,
        updatedAt: now,
      };
      const effects: TransitionEffect[] = [
        statusFx(next, "Done"),
        { kind: "unblock-dependents", closedIssue: issueNumber },
      ];
      if (
        event.stateReason === "completed" &&
        next.isTask &&
        next.authorTrusted &&
        !event.killSwitch
      ) {
        effects.push({
          kind: "dispatch-pm",
          mode: "replenish",
          triggerIssue: issueNumber,
          idempotencyKey: `pm:replenish:${issueNumber}`,
        });
      }
      return { next, effects };
    }

    case "pm.decomposed":
    case "pm.done": {
      const prereqs =
        event.type === "pm.decomposed" ? event.prereqNumbers : (event.prereqNumbers ?? []);
      if (prereqs.length > 0) {
        const next: IssueRecord = {
          ...base,
          state: "Backlog",
          blockedBy: uniqueSorted([...base.blockedBy, ...prereqs]),
          pmDecomposedCount: base.pmDecomposedCount + 1,
          activePrNumber: null,
          activePrSha: null,
          leaseExpiresAt: null,
          activeRunId: null,
          lastInfraSignature: null,
          consecutiveInfraFailures: 0,
          updatedAt: now,
        };
        return { next, effects: [statusFx(next, "Backlog")] };
      }
      if (
        base.state === "Running" &&
        base.isTask &&
        base.authorTrusted &&
        base.blockedBy.length === 0
      ) {
        return launchWorker(base, "pm-noop-retry", now, event.killSwitch);
      }
      return { next: { ...base, updatedAt: now }, effects: [] };
    }

    case "pm.failed": {
      if (base.state !== "Running") return { next: base, effects: [] };
      return launchWorker(base, "pm-failed-retry", now, event.killSwitch);
    }
  }
};
