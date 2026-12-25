import { BOT_LOGINS, BRIDGE_CONFIG, FSM_THRESHOLDS, isTrustedOperator } from "./config.ts";
import { hasOcPmApproval, inspectCommitChecks } from "./github.ts";
import type {
  BridgeEffect,
  HaltedReason,
  LiveComment,
  LiveIssueSnapshot,
  LiveReview,
  ProjectStatus,
  ReconcileResult,
  ReconcileTrigger,
  WorkerFailureStage,
} from "./types.ts";

const DISPATCH_LINE_RE = /^<!-- harness-v3:dispatch (\{[^\r\n]+\}) -->/;
const REPORT_LINE_RE = /^<!-- harness-v3:report (\{[^\r\n]+\}) -->/;
const RESET_LINE_RE = /^<!-- harness-v3:reset /;
const RESTACK_CONFLICT_RE = /^<!--\s*harness-v3:restack-conflict\s+pr=#([1-9]\d*)\s*-->/i;
const CODEQL_BLOCKED_RE =
  /^<!--\s*harness-v3:codeql-blocked\s+pr=#([1-9]\d*)\s+sha=([0-9a-f]{40})\s*-->/i;
const OPERATOR_RESET_RE = /(?:^|\s)@oc-bridge\s+reset(?:\s|$)/i;
const QUEUED_PR_FAILURE_SIG_RE = /\b(?:gh006|pr_queued|queued[-_\s]+for[-_\s]+merging)\b/i;

const WORKER_FAILURE_STAGES = new Set<string>([
  "infra",
  "spec",
  "agent",
  "judge",
  "diff-review",
  "open-pr",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

export type DeferredPrFixReason =
  | "operator-sendback"
  | "worker-failed"
  | "merge-conflict"
  | "unblocked";

const DEFERRED_PR_FIX_RE = /^<!--\s*harness-v3:deferred-pr-fix\s+(\{[^\n\r]*\})\s*-->/;

const parseDeferredPrFixMarker = (body: string): DeferredPrFixReason | null => {
  const m = DEFERRED_PR_FIX_RE.exec(body.trimStart());
  if (!m?.[1]) return null;
  try {
    const raw = JSON.parse(m[1]) as unknown;
    if (!isRecord(raw) || typeof raw.reason !== "string") return null;
    if (
      raw.reason === "operator-sendback" ||
      raw.reason === "worker-failed" ||
      raw.reason === "merge-conflict" ||
      raw.reason === "unblocked"
    ) {
      return raw.reason;
    }
    return null;
  } catch {
    return null;
  }
};

export interface DispatchMarker {
  target: "worker" | "pm" | "review-recheck" | "dependabot-ci";
  issue?: number;
  pr?: number;
  attempt?: number;
  model_tier?: "primary" | "slow";
  mode?: string;
  head_sha?: string;
  reason?: string;
  idempotency_key?: string;
}

export const parseDispatchMarker = (body: string): DispatchMarker | null => {
  const m = DISPATCH_LINE_RE.exec(body.trimStart());
  if (!m?.[1]) return null;
  try {
    const raw = JSON.parse(m[1]) as unknown;
    if (!isRecord(raw) || typeof raw.target !== "string") return null;
    if (
      raw.target !== "worker" &&
      raw.target !== "pm" &&
      raw.target !== "review-recheck" &&
      raw.target !== "dependabot-ci"
    ) {
      return null;
    }
    return {
      target: raw.target,
      ...(typeof raw.issue === "number" ? { issue: raw.issue } : {}),
      ...(typeof raw.pr === "number" ? { pr: raw.pr } : {}),
      ...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
      ...(raw.model_tier === "primary" || raw.model_tier === "slow"
        ? { model_tier: raw.model_tier }
        : {}),
      ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
      ...(typeof raw.head_sha === "string" ? { head_sha: raw.head_sha.toLowerCase() } : {}),
      ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
      ...(typeof raw.idempotency_key === "string" ? { idempotency_key: raw.idempotency_key } : {}),
    };
  } catch {
    return null;
  }
};

export interface ReportMarker {
  event: "worker.pr_opened" | "worker.failed" | "pm.done" | "pm.failed";
  issue?: number;
  attempt?: number;
  idempotency_key?: string;
  pr?: number;
  head_sha?: string;
  stage?: WorkerFailureStage;
  signature?: string;
  prereqs?: number[];
}

export const parseReportMarker = (body: string): ReportMarker | null => {
  const m = REPORT_LINE_RE.exec(body.trimStart());
  if (!m?.[1]) return null;
  try {
    const raw = JSON.parse(m[1]) as unknown;
    if (!isRecord(raw) || typeof raw.event !== "string") return null;
    if (
      raw.event !== "worker.pr_opened" &&
      raw.event !== "worker.failed" &&
      raw.event !== "pm.done" &&
      raw.event !== "pm.failed"
    ) {
      return null;
    }
    const stage =
      typeof raw.stage === "string" && WORKER_FAILURE_STAGES.has(raw.stage)
        ? (raw.stage as WorkerFailureStage)
        : undefined;
    const prereqs = Array.isArray(raw.prereqs)
      ? raw.prereqs.filter(
          (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0,
        )
      : undefined;
    return {
      event: raw.event,
      ...(typeof raw.issue === "number" ? { issue: raw.issue } : {}),
      ...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
      ...(typeof raw.idempotency_key === "string" ? { idempotency_key: raw.idempotency_key } : {}),
      ...(typeof raw.pr === "number" ? { pr: raw.pr } : {}),
      ...(typeof raw.head_sha === "string" ? { head_sha: raw.head_sha.toLowerCase() } : {}),
      ...(stage ? { stage } : {}),
      ...(typeof raw.signature === "string" ? { signature: raw.signature } : {}),
      ...(prereqs ? { prereqs } : {}),
    };
  } catch {
    return null;
  }
};

export interface IssueTimeline {
  maxAttempt: number;
  slowUsed: boolean;
  substantiveFailures: number;
  lastFailureSignature: string | null;
  consecutiveIdenticalFailures: number;
  lastInfraSignature: string | null;
  consecutiveInfraFailures: number;
  lastInfraFailureAt: number | null;
  lastSpecFailure: { signature: string; at: number } | null;
  decomposeRequestCount: number;
  pmDecomposedCount: number;
  lastWorkerReportEvent: "pr_opened" | "failed" | null;
  lastPmDecomposeReportEvent: "pm.done" | "pm.failed" | null;
  lastReportWasSubstantiveFailure: boolean;
  decomposedSinceLastFailure: boolean;
  pmDecomposedAfterLastWorkerDispatch: boolean;
  changesRequestedShas: string[];
  lastWorkerDispatch: {
    attempt: number;
    modelTier: "primary" | "slow";
    reason: string;
    idempotencyKey: string;
    createdAtMs: number;
    completed: boolean;
  } | null;
  lastPmDecomposeDispatch: {
    idempotencyKey: string;
    createdAtMs: number;
    completed: boolean;
  } | null;
  activeRun: {
    target: "worker" | "pm";
    idempotencyKey: string;
    createdAtMs: number;
  } | null;
  staleWorkerDispatch: boolean;
  stalePmDecomposeDispatch: boolean;
  lastConflictDispatchAt: number | null;
  restackConflictAfterLastDispatch: boolean;
  codeqlBlockedPrNumber: number | null;
  codeqlBlockedSha: string | null;
  codeqlBlockedAt: number | null;
  hasReplenishDispatch: boolean;
  hasHaltComment: boolean;
  pendingDeferredPrFixReason: DeferredPrFixReason | null;
  lastResetAt: number;
  workerDispatchesByReason: Map<string, number>;
}

export const parseIssueTimeline = (
  comments: readonly LiveComment[],
  reviews: readonly LiveReview[],
  nowMs: number,
  options?: { queuedPrNumber?: number | null },
): IssueTimeline => {
  const ordered = [...comments].sort((a, b) => a.createdAtMs - b.createdAtMs);
  let maxAttempt = 0;
  let slowUsed = false;
  let substantiveFailures = 0;
  let lastFailureSignature: string | null = null;
  let consecutiveIdenticalFailures = 0;
  let lastInfraSignature: string | null = null;
  let consecutiveInfraFailures = 0;
  let lastInfraFailureAt: number | null = null;
  let lastSpecFailure: { signature: string; at: number } | null = null;
  let decomposeRequestCount = 0;
  let pmDecomposedCount = 0;
  let lastWorkerReportEvent: "pr_opened" | "failed" | null = null;
  let lastPmDecomposeReportEvent: "pm.done" | "pm.failed" | null = null;
  let lastReportWasSubstantiveFailure = false;
  let decomposedSinceLastFailure = false;
  let pmDecomposedAfterLastWorkerDispatch = false;
  let lastWorkerDispatch: IssueTimeline["lastWorkerDispatch"] = null;
  let lastPmDecomposeDispatch: IssueTimeline["lastPmDecomposeDispatch"] = null;
  let lastConflictDispatchAt: number | null = null;
  let restackConflictAt: number | null = null;
  let codeqlBlockedPrNumber: number | null = null;
  let codeqlBlockedSha: string | null = null;
  let codeqlBlockedAt: number | null = null;
  let hasReplenishDispatch = false;
  let hasHaltComment = false;
  let pendingDeferredPrFixReason: DeferredPrFixReason | null = null;
  let lastResetAt = 0;
  const workerDispatchesByReason = new Map<string, number>();

  const isRunInFlightAt = (ts: number): boolean =>
    (lastWorkerDispatch !== null &&
      !lastWorkerDispatch.completed &&
      ts - lastWorkerDispatch.createdAtMs <= FSM_THRESHOLDS.staleRecoveryMs) ||
    (lastPmDecomposeDispatch !== null &&
      !lastPmDecomposeDispatch.completed &&
      ts - lastPmDecomposeDispatch.createdAtMs < FSM_THRESHOLDS.pmActiveWindowMs);

  const resetCycle = (preserveSlowUsed: boolean, ts: number) => {
    substantiveFailures = 0;
    lastFailureSignature = null;
    consecutiveIdenticalFailures = 0;
    lastInfraSignature = null;
    consecutiveInfraFailures = 0;
    lastInfraFailureAt = null;
    lastSpecFailure = null;
    decomposeRequestCount = 0;
    lastWorkerReportEvent = null;
    lastPmDecomposeReportEvent = null;
    lastReportWasSubstantiveFailure = false;
    decomposedSinceLastFailure = false;
    pmDecomposedAfterLastWorkerDispatch = false;
    hasHaltComment = false;
    pendingDeferredPrFixReason = null;
    workerDispatchesByReason.clear();
    if (!isRunInFlightAt(ts)) {
      if (lastWorkerDispatch) lastWorkerDispatch.completed = true;
      if (lastPmDecomposeDispatch) lastPmDecomposeDispatch.completed = true;
    }
    // Always advance the CR cutoff so prior-cycle CHANGES_REQUESTED reviews do not carry over
    // into a fresh unblock/decompose/reset cycle (while preserveSlowUsed keeps slowUsed=true per L-113).
    lastResetAt = ts;
    if (!preserveSlowUsed) {
      slowUsed = false;
    }
  };

  for (const c of ordered) {
    const login = c.authorLogin;
    const trimmed = c.body.trimStart();

    if (isTrustedOperator(login) && OPERATOR_RESET_RE.test(trimmed)) {
      // Never clear an active non-stale (<= 180m) in-flight run via `@oc-bridge reset`
      // (only Backlog/Halted or stale >180m runs remain resettable).
      if (!isRunInFlightAt(c.createdAtMs)) {
        resetCycle(false, c.createdAtMs);
      }
      continue;
    }

    if (login === BOT_LOGINS.bridge) {
      if (RESET_LINE_RE.test(trimmed)) {
        if (!isRunInFlightAt(c.createdAtMs)) {
          resetCycle(false, c.createdAtMs);
        }
        continue;
      }
      if (trimmed.startsWith(BRIDGE_CONFIG.haltMarkerPrefix)) {
        hasHaltComment = true;
        pendingDeferredPrFixReason = null;
        pmDecomposedAfterLastWorkerDispatch = false;
        if (lastWorkerDispatch) lastWorkerDispatch.completed = true;
        if (lastPmDecomposeDispatch) lastPmDecomposeDispatch.completed = true;
        continue;
      }
      const deferredReason = parseDeferredPrFixMarker(trimmed);
      if (deferredReason) {
        pendingDeferredPrFixReason = deferredReason;
        continue;
      }
      const d = parseDispatchMarker(trimmed);
      if (!d) continue;
      if (d.target === "worker") {
        // Concurrent webhook + cron race can occasionally post the exact same idempotency_key twice;
        // deduplicate here so it never counts as a superseded ghost failure or inflates reason caps.
        if (
          d.idempotency_key &&
          lastWorkerDispatch &&
          !lastWorkerDispatch.completed &&
          d.idempotency_key === lastWorkerDispatch.idempotencyKey
        ) {
          continue;
        }
        pendingDeferredPrFixReason = null;
        pmDecomposedAfterLastWorkerDispatch = false;
        const attempt = d.attempt ?? maxAttempt + 1;
        if (attempt > maxAttempt) maxAttempt = attempt;
        const tier = d.model_tier ?? "primary";
        if (tier === "slow") slowUsed = true;
        const reason = d.reason ?? "";
        if (reason === "reopened") {
          // Reopened from Done starts a clean full cycle (including primary modelTier).
          resetCycle(false, c.createdAtMs);
        } else if (reason === "unblocked") {
          // #1453 / L-113: blocker.closed auto-resumed a blocked/former-Halted task -> start a
          // fresh failure cycle & CR cutoff while strictly preserving slowUsed = true.
          resetCycle(true, c.createdAtMs);
        }
        if (reason) {
          workerDispatchesByReason.set(reason, (workerDispatchesByReason.get(reason) ?? 0) + 1);
        }
        if (reason.startsWith("merge-conflict")) {
          lastConflictDispatchAt = c.createdAtMs;
        }
        if (lastPmDecomposeDispatch && !lastPmDecomposeDispatch.completed) {
          lastPmDecomposeDispatch.completed = true;
        }
        if (lastWorkerDispatch && !lastWorkerDispatch.completed) {
          lastWorkerDispatch.completed = true;
          // ADR-002 / L-130: a superseded unmatched worker dispatch (ghost run that timed out
          // >180m without posting a report before the next attempt launched) counts as 1 substantive
          // failure and resets any prior consecutive infra failure streak.
          substantiveFailures++;
          consecutiveInfraFailures = 0;
          lastInfraSignature = null;
          lastInfraFailureAt = null;
        }
        lastWorkerDispatch = {
          attempt,
          modelTier: tier,
          reason,
          idempotencyKey: d.idempotency_key ?? `worker:${d.issue ?? 0}:${attempt}`,
          createdAtMs: c.createdAtMs,
          completed: false,
        };
        lastWorkerReportEvent = null;
        lastPmDecomposeReportEvent = null;
        lastReportWasSubstantiveFailure = false;
        continue;
      }
      if (d.target === "pm") {
        if (d.mode === "replenish") {
          hasReplenishDispatch = true;
        } else if (d.mode === "decompose") {
          pendingDeferredPrFixReason = null;
          lastPmDecomposeReportEvent = null;
          decomposeRequestCount++;
          decomposedSinceLastFailure = true;
          lastPmDecomposeDispatch = {
            idempotencyKey: d.idempotency_key ?? `pm:decompose:${c.createdAtMs}`,
            createdAtMs: c.createdAtMs,
            completed: false,
          };
        }
      }
      continue;
    }

    if (login === BOT_LOGINS.worker) {
      if (RESTACK_CONFLICT_RE.test(trimmed)) {
        restackConflictAt = c.createdAtMs;
        continue;
      }
      const cq = CODEQL_BLOCKED_RE.exec(trimmed);
      if (cq?.[1] && cq[2]) {
        const prNum = Number.parseInt(cq[1], 10);
        codeqlBlockedPrNumber = Number.isInteger(prNum) && prNum > 0 ? prNum : null;
        codeqlBlockedSha = cq[2].toLowerCase();
        codeqlBlockedAt = c.createdAtMs;
        continue;
      }
      const r = parseReportMarker(trimmed);
      if (!r) continue;
      if (r.event === "worker.pr_opened" || r.event === "worker.failed") {
        // Bug B (#2381/#2387): ignore stale reports from an older worker attempt so they never
        // complete/rewind a newer active attempt or pollute current failure counters.
        if (
          lastWorkerDispatch &&
          typeof r.attempt === "number" &&
          r.attempt > 0 &&
          r.attempt < lastWorkerDispatch.attempt
        ) {
          continue;
        }
        if (
          lastWorkerDispatch &&
          (!r.idempotency_key ||
            r.idempotency_key === lastWorkerDispatch.idempotencyKey ||
            c.createdAtMs >= lastWorkerDispatch.createdAtMs)
        ) {
          lastWorkerDispatch.completed = true;
        }
      }
      if (r.event === "pm.done" || r.event === "pm.failed") {
        if (lastPmDecomposeDispatch && c.createdAtMs >= lastPmDecomposeDispatch.createdAtMs) {
          lastPmDecomposeDispatch.completed = true;
          if (r.event === "pm.failed") {
            lastPmDecomposeReportEvent = "pm.failed";
          } else if ((r.prereqs?.length ?? 0) === 0) {
            lastPmDecomposeReportEvent = "pm.done";
          }
        }
      }
      if (r.event === "worker.pr_opened") {
        lastWorkerReportEvent = "pr_opened";
        lastPmDecomposeReportEvent = null;
        pmDecomposedAfterLastWorkerDispatch = false;
        consecutiveIdenticalFailures = 0;
        lastFailureSignature = null;
        consecutiveInfraFailures = 0;
        lastInfraSignature = null;
        lastInfraFailureAt = null;
        lastReportWasSubstantiveFailure = false;
      } else if (r.event === "worker.failed") {
        // GH006 / Merge Queue race: a stage="open-pr" push failure against a PR already queued in
        // Merge Queue is NOT a substantive worker failure (leaves failure counters & decompose
        // cadence completely untouched, matching base state-machine.ts).
        const isQueuedOpenPrFailure =
          r.stage === "open-pr" &&
          ((options?.queuedPrNumber != null &&
            (r.pr === undefined || r.pr === options.queuedPrNumber)) ||
            QUEUED_PR_FAILURE_SIG_RE.test(r.signature ?? ""));
        if (isQueuedOpenPrFailure) {
          consecutiveInfraFailures = 0;
          lastInfraSignature = null;
          lastInfraFailureAt = null;
          lastReportWasSubstantiveFailure = false;
          continue;
        }
        lastWorkerReportEvent = "failed";
        const sig = normalizeOrKeepHash(r.signature ?? "unknown-failure");
        if (r.stage === "spec") {
          lastSpecFailure = { signature: sig, at: c.createdAtMs };
          lastReportWasSubstantiveFailure = false;
        } else if (r.stage === "infra") {
          consecutiveInfraFailures = lastInfraSignature === sig ? consecutiveInfraFailures + 1 : 1;
          lastInfraSignature = sig;
          lastInfraFailureAt = c.createdAtMs;
          lastReportWasSubstantiveFailure = false;
        } else {
          substantiveFailures++;
          consecutiveIdenticalFailures =
            lastFailureSignature === sig ? consecutiveIdenticalFailures + 1 : 1;
          lastFailureSignature = sig;
          consecutiveInfraFailures = 0;
          lastInfraSignature = null;
          lastInfraFailureAt = null;
          lastReportWasSubstantiveFailure = true;
          decomposedSinceLastFailure = false;
        }
      } else if (r.event === "pm.done" && (r.prereqs?.length ?? 0) > 0) {
        pmDecomposedCount++;
        resetCycle(true, c.createdAtMs);
        pmDecomposedAfterLastWorkerDispatch = true;
      }
    }
  }

  const crShaSet = new Set<string>();
  // Include Bridge review-sendback dispatch markers (persists per-issue cr_pingpong across PR replacement & cron ticks).
  for (const reasonKey of workerDispatchesByReason.keys()) {
    const m = /^review-sendback(?:-slow)?:([0-9a-f]{12,40})$/i.exec(reasonKey);
    if (m?.[1]) crShaSet.add(m[1].toLowerCase());
  }
  for (const rev of reviews) {
    if (rev.authorLogin !== BOT_LOGINS.review) continue;
    if (rev.state.toUpperCase() !== "CHANGES_REQUESTED") continue;
    if (lastResetAt > 0 && rev.submittedAtMs < lastResetAt) continue;
    if (rev.commitOid) crShaSet.add(rev.commitOid.toLowerCase());
  }

  let activeRun: IssueTimeline["activeRun"] = null;
  let staleWorkerDispatch = false;
  let stalePmDecomposeDispatch = false;
  if (lastPmDecomposeDispatch && !lastPmDecomposeDispatch.completed) {
    if (nowMs - lastPmDecomposeDispatch.createdAtMs < FSM_THRESHOLDS.pmActiveWindowMs) {
      activeRun = {
        target: "pm",
        idempotencyKey: lastPmDecomposeDispatch.idempotencyKey,
        createdAtMs: lastPmDecomposeDispatch.createdAtMs,
      };
    } else if (
      !lastWorkerDispatch ||
      lastPmDecomposeDispatch.createdAtMs >= lastWorkerDispatch.createdAtMs
    ) {
      stalePmDecomposeDispatch = true;
    }
  }
  if (!activeRun && lastWorkerDispatch && !lastWorkerDispatch.completed) {
    // ADR-002 / L-130 strict >180m boundary: at exactly staleRecoveryMs the run is still active.
    if (nowMs - lastWorkerDispatch.createdAtMs <= FSM_THRESHOLDS.staleRecoveryMs) {
      activeRun = {
        target: "worker",
        idempotencyKey: lastWorkerDispatch.idempotencyKey,
        createdAtMs: lastWorkerDispatch.createdAtMs,
      };
    } else {
      staleWorkerDispatch = true;
      // Stale (>180m) lease expiry transitions to a substantive timeout failure and resets any
      // prior consecutive infra failure streak (matching ADR-002 / ADR-006).
      consecutiveInfraFailures = 0;
      lastInfraSignature = null;
      lastInfraFailureAt = null;
    }
  }

  const restackConflictAfterLastDispatch =
    restackConflictAt !== null &&
    (!lastWorkerDispatch || restackConflictAt > lastWorkerDispatch.createdAtMs);

  return {
    maxAttempt,
    slowUsed,
    substantiveFailures,
    lastFailureSignature,
    consecutiveIdenticalFailures,
    lastInfraSignature,
    consecutiveInfraFailures,
    lastInfraFailureAt,
    lastSpecFailure,
    decomposeRequestCount,
    pmDecomposedCount,
    lastWorkerReportEvent,
    lastPmDecomposeReportEvent,
    lastReportWasSubstantiveFailure,
    decomposedSinceLastFailure,
    pmDecomposedAfterLastWorkerDispatch,
    changesRequestedShas: [...crShaSet],
    lastWorkerDispatch,
    lastPmDecomposeDispatch,
    activeRun,
    staleWorkerDispatch,
    stalePmDecomposeDispatch,
    lastConflictDispatchAt,
    restackConflictAfterLastDispatch,
    codeqlBlockedPrNumber,
    codeqlBlockedSha,
    codeqlBlockedAt,
    hasReplenishDispatch,
    hasHaltComment,
    pendingDeferredPrFixReason,
    lastResetAt,
    workerDispatchesByReason,
  };
};

export interface PrTimeline {
  autoMergeDispatches: Array<{ reason: string; idempotencyKey: string; createdAtMs: number }>;
  dequeuedRecheckCount: number;
  hasUpdatedRecheck: boolean;
  hasCodeQlRecheck: boolean;
  lastAutoMergeAt: number | null;
  reviewEnsureCount: number;
  lastReviewEnsureAt: number | null;
  dependabotCiDispatches: Array<{ reason: string; createdAtMs: number }>;
  lastRecheckAt: number | null;
  seenDeliveryIds: Set<string>;
}

const DELIVERY_SUFFIX_RE = /:d-([A-Za-z0-9._-]{1,40})$/;

const sanitizeDeliveryId = (raw?: string | null): string | null => {
  if (!raw) return null;
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
  return clean.length > 0 ? clean : null;
};

export const parsePrTimeline = (comments: readonly LiveComment[], headSha: string): PrTimeline => {
  const targetSha = headSha.toLowerCase();
  const autoMergeDispatches: PrTimeline["autoMergeDispatches"] = [];
  const dependabotCiDispatches: PrTimeline["dependabotCiDispatches"] = [];
  const seenDeliveryIds = new Set<string>();
  let dequeuedRecheckCount = 0;
  let hasUpdatedRecheck = false;
  let hasCodeQlRecheck = false;
  let lastAutoMergeAt: number | null = null;
  let reviewEnsureCount = 0;
  let lastReviewEnsureAt: number | null = null;
  let lastRecheckAt: number | null = null;

  for (const c of comments) {
    if (c.authorLogin !== BOT_LOGINS.bridge) continue;
    const d = parseDispatchMarker(c.body);
    if (!d) continue;
    const delMatch = d.idempotency_key ? DELIVERY_SUFFIX_RE.exec(d.idempotency_key) : null;
    if (delMatch?.[1]) seenDeliveryIds.add(delMatch[1]);
    if (d.head_sha?.toLowerCase() !== targetSha) continue;
    if (d.target === "review-recheck") {
      if (lastRecheckAt === null || c.createdAtMs > lastRecheckAt) lastRecheckAt = c.createdAtMs;
      if (d.mode === "auto-merge") {
        const reason = d.reason ?? "";
        autoMergeDispatches.push({
          reason,
          idempotencyKey: d.idempotency_key ?? "",
          createdAtMs: c.createdAtMs,
        });
        if (lastAutoMergeAt === null || c.createdAtMs > lastAutoMergeAt) {
          lastAutoMergeAt = c.createdAtMs;
        }
        if (reason === "dequeued-recheck" || d.idempotency_key?.includes(":deq:")) {
          dequeuedRecheckCount++;
        }
        if (reason === "updated-recheck" || d.idempotency_key?.includes(":upd:")) {
          hasUpdatedRecheck = true;
        }
        if (reason === "codeql-annotations" || d.idempotency_key?.includes(":codeql:")) {
          hasCodeQlRecheck = true;
        }
      } else if (d.mode === "review") {
        reviewEnsureCount++;
        if (lastReviewEnsureAt === null || c.createdAtMs > lastReviewEnsureAt) {
          lastReviewEnsureAt = c.createdAtMs;
        }
      }
    } else if (d.target === "dependabot-ci") {
      dependabotCiDispatches.push({ reason: d.reason ?? "", createdAtMs: c.createdAtMs });
    }
  }

  return {
    autoMergeDispatches,
    dequeuedRecheckCount,
    hasUpdatedRecheck,
    hasCodeQlRecheck,
    lastAutoMergeAt,
    reviewEnsureCount,
    lastReviewEnsureAt,
    dependabotCiDispatches,
    lastRecheckAt,
    seenDeliveryIds,
  };
};

const statusFxIfNeeded = (snap: LiveIssueSnapshot, status: ProjectStatus): BridgeEffect[] =>
  snap.projectStatus === status
    ? []
    : [
        {
          kind: "set-project-status",
          issueNumber: snap.issueNumber,
          status,
          nodeId: snap.nodeId,
          projectItemId: snap.projectItemId,
        },
      ];

const nextAttemptInfo = (
  issueNumber: number,
  maxAttempt: number,
  nowMs: number,
): { attempt: number; idempotencyKey: string } => {
  const nextRaw = maxAttempt + 1;
  const attempt = Math.min(99, nextRaw);
  const idempotencyKey =
    nextRaw <= 99
      ? `worker:${issueNumber}:${nextRaw}`
      : `worker:${issueNumber}:99:${Math.floor(nowMs / 1000)}`;
  return { attempt, idempotencyKey };
};

const makeHaltResult = (
  snap: LiveIssueSnapshot,
  timeline: IssueTimeline,
  haltedReason: HaltedReason,
  detail: string,
): ReconcileResult => {
  const effects: BridgeEffect[] = [];
  if (!snap.hasNeedsOwnerLabel) {
    effects.push({
      kind: "add-label",
      issueNumber: snap.issueNumber,
      label: BRIDGE_CONFIG.needsOwnerLabel,
    });
  }
  const marker = `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: haltedReason, attempt: timeline.maxAttempt })} -->`;
  const alreadyPosted = snap.comments.some(
    (c) => c.authorLogin === BOT_LOGINS.bridge && c.body.startsWith(marker),
  );
  if (!alreadyPosted) {
    const body = [
      marker,
      `**Autonomous execution halted** (\`${haltedReason}\`)`,
      `- Detail: ${detail}`,
      `- Counters: attempts=${timeline.maxAttempt}, substantive=${timeline.substantiveFailures}, identical=${timeline.consecutiveIdenticalFailures}, infra=${timeline.consecutiveInfraFailures}, crShas=${timeline.changesRequestedShas.length}, slowUsed=${timeline.slowUsed}`,
      haltedReason === "cr_pingpong" || snap.openPr
        ? `- Trusted operator recovery: close the open PR (or fix and remove \`needs-owner\`) and move Project Status to **Ready** or comment \`@oc-bridge reset\`.`
        : `- Trusted operator recovery: move Project Status to **Ready** or comment \`@oc-bridge reset\`.`,
    ].join("\n");
    effects.push({
      kind: "post-comment",
      issueNumber: snap.issueNumber,
      body,
      idempotencyKey: `halt:${snap.issueNumber}:${haltedReason}:${timeline.maxAttempt}`,
    });
  }
  effects.push(...statusFxIfNeeded(snap, "Backlog"));
  return { desiredStatus: "Backlog", effects, reason: `halted:${haltedReason}`, haltedReason };
};

const launchOrReady = (
  snap: LiveIssueSnapshot,
  timeline: IssueTimeline,
  modelTier: "primary" | "slow",
  reason: string,
  killSwitch: boolean,
  nowMs: number,
  prefixEffects: BridgeEffect[] = [],
): ReconcileResult => {
  if (killSwitch) {
    return {
      desiredStatus: "Ready",
      effects: [...prefixEffects, ...statusFxIfNeeded(snap, "Ready")],
      reason: `kill-switch-ready:${reason}`,
    };
  }
  const { attempt, idempotencyKey } = nextAttemptInfo(snap.issueNumber, timeline.maxAttempt, nowMs);
  // Dispatch BEFORE updating Project Status so a failed status update never causes a duplicate run
  // and a failed dispatch leaves Project Status ready for the next cron tick.
  return {
    desiredStatus: "In progress",
    effects: [
      ...prefixEffects,
      {
        kind: "dispatch-worker",
        issueNumber: snap.issueNumber,
        attempt,
        modelTier,
        reason,
        idempotencyKey,
      },
      ...statusFxIfNeeded(snap, "In progress"),
    ],
    reason: `dispatch-worker:${reason}`,
  };
};

export interface ReconcileOptions {
  trigger: ReconcileTrigger;
  killSwitch: boolean;
  nowMs: number;
  senderTrusted?: boolean;
  dequeueReason?: string | null;
  /** Optional PR number / head SHA carried by PR-scoped webhook triggers (e.g. codeql.blocked). */
  prNumber?: number | null;
  headSha?: string | null;
  /** Optional GitHub X-GitHub-Delivery ID for stateless webhook redelivery dedup (ZERO DO). */
  deliveryId?: string | null;
  /**
   * Internal cron pre-scan flag: allow evaluating a truncated batch snapshot purely to decide
   * whether to fetch the full comment ledger via fetchLiveIssueSnapshot before acting.
   * All mutating/final decisions MUST run with probeTruncated=false (default, fail-closed).
   */
  probeTruncated?: boolean;
}

const isLatestOcPmChangesRequested = (
  reviews: readonly LiveReview[],
  headSha: string,
  truncated = false,
): boolean => {
  if (truncated || !headSha) return false;
  const target = headSha.toLowerCase();
  let latest: LiveReview | null = null;
  for (const r of reviews) {
    if (r.authorLogin !== BOT_LOGINS.review) continue;
    const st = r.state.toUpperCase();
    if (st !== "APPROVED" && st !== "CHANGES_REQUESTED") continue;
    if (!latest || r.submittedAtMs >= latest.submittedAtMs) latest = r;
  }
  return (
    latest?.state.toUpperCase() === "CHANGES_REQUESTED" &&
    latest.commitOid?.toLowerCase() === target
  );
};

/**
 * Pure stateless live-GitHub truth reconciler (L-140: ZERO DO, ZERO shadow state).
 * Enforces the owner's invariant on both webhooks and 2m cron ticks:
 *   1. Closed -> Done (+ close orphan PR; replenish on completed trusted Task).
 *   2. Open trusted Task + openBlockers > 0 (not in Merge Queue) -> Backlog (never Ready / never dispatch worker or halt).
 *   3. Open trusted Task + openBlockers == 0 + no open PR -> Ready -> fire worker -> In progress.
 *   4. Open agent/issue-* PR (unblocked) -> In review (+ ensure review/auto-merge), or In progress + fix worker
 *      on conflict / CHANGES_REQUESTED / failing required checks / unblock (never touching MQ PRs).
 */
export const reconcileIssue = (
  snap: LiveIssueSnapshot,
  options: ReconcileOptions,
): ReconcileResult => {
  const { trigger, killSwitch, nowMs } = options;
  const pr = snap.openPr;
  const allReviews = snap.historicalPrReviews?.length
    ? [...snap.historicalPrReviews, ...(pr?.reviews ?? [])]
    : (pr?.reviews ?? []);
  const timeline = parseIssueTimeline(snap.comments, allReviews, nowMs, {
    queuedPrNumber: pr?.inMergeQueue ? pr.prNumber : null,
  });

  // 1. Closed issue -> Done (+ L-126 orphan PR cleanup + replenish on completed Task).
  if (snap.state === "CLOSED") {
    const effects: BridgeEffect[] = [];
    if (pr) {
      effects.push({
        kind: "close-orphan-pr",
        issueNumber: snap.issueNumber,
        prNumber: pr.prNumber,
        headRef: pr.headRef,
        ...(killSwitch ? { suppressComment: true } : {}),
      });
    }
    const isReplenishableTask =
      snap.stateReason?.toLowerCase() === "completed" && snap.isTask && snap.authorTrusted;
    // Emit pm replenish BEFORE set-project-status("Done") regardless of trigger, existing Done
    // status, or comment truncation whenever a completed trusted Task has no observed replenish
    // marker. Deterministic idempotency key `pm:replenish:<issue>` (deduped by executeEffects's
    // backward-paginated GraphQL lookup and dispatch.yml's full-history dedup) guarantees replenish
    // runs once and is never permanently suppressed on long-lived >1000-comment Tasks. While
    // killSwitch is ON, defer BOTH replenish and Done (parking Done/unset cards in "In review")
    // so cron Step 1 picks them up after resume.
    const needsReplenish = isReplenishableTask && !timeline.hasReplenishDispatch;
    if (needsReplenish && !killSwitch) {
      effects.push({
        kind: "dispatch-pm",
        mode: "replenish",
        triggerIssue: snap.issueNumber,
        idempotencyKey: `pm:replenish:${snap.issueNumber}`,
      });
    }
    const deferDoneForKillSwitchReplenish = killSwitch && needsReplenish;
    if (deferDoneForKillSwitchReplenish) {
      const parkedStatus: ProjectStatus =
        snap.projectStatus && snap.projectStatus !== "Done" ? snap.projectStatus : "In review";
      if (snap.projectItemId !== null || snap.isTask) {
        effects.push(...statusFxIfNeeded(snap, parkedStatus));
      }
      return {
        desiredStatus: parkedStatus,
        effects,
        reason: pr ? "closed-orphan-pr" : "closed-replenish-deferred-kill-switch",
      };
    }
    if (snap.projectItemId !== null || snap.isTask) {
      effects.push(...statusFxIfNeeded(snap, "Done"));
    }
    return {
      desiredStatus: "Done",
      effects,
      reason: pr ? "closed-orphan-pr" : "closed-done",
    };
  }

  // Non-Task or untrusted author: never touch or dispatch (L-111).
  if (!snap.isTask || !snap.authorTrusted) {
    return { desiredStatus: null, effects: [], reason: "not-trusted-task" };
  }

  // Fail closed whenever the issue or PR comment ledger is truncated, or open PR pagination
  // truncated without proving this issue has no open PR (unless cron is probing for refresh).
  if ((snap.commentsTruncated || pr?.commentsTruncated) && !options.probeTruncated) {
    return {
      desiredStatus: snap.projectStatus,
      effects: [],
      reason: "comments-truncated-fail-closed",
    };
  }
  if (snap.openPrUnknown && !pr && !options.probeTruncated) {
    return {
      desiredStatus: snap.projectStatus,
      effects: [],
      reason: "open-pr-unknown-fail-closed",
    };
  }

  // Operator reset path (@oc-bridge reset or Project moved to Ready by trusted operator).
  const isOperatorReset =
    (trigger === "operator.reset" || trigger === "project.moved_to_ready") &&
    options.senderTrusted === true;

  // 2. Open agent/issue-* PR exists.
  if (pr && pr.isDraft) {
    // Hold open draft agent PRs in place without dispatching a duplicate worker onto the same branch.
    return {
      desiredStatus: snap.projectStatus,
      effects: [],
      reason: "draft-pr-held",
    };
  }
  if (pr && !pr.isDraft) {
    // Halted issues (needs-owner) stay strictly untouched in Backlog even on pr.enqueued.
    if (snap.hasNeedsOwnerLabel) {
      return {
        desiredStatus: "Backlog",
        effects: statusFxIfNeeded(snap, "Backlog"),
        reason: "halted-needs-owner",
      };
    }
    // Never touch or dispatch worker while PR is inside GitHub Merge Queue.
    if (pr.inMergeQueue) {
      return {
        desiredStatus: "In review",
        effects: statusFxIfNeeded(snap, "In review"),
        reason: "pr-in-merge-queue",
      };
    }

    // Match docs/HARNESS_V3.md §2 (`no PR` guard): operator.reset & project.moved_to_ready
    // ALWAYS no-op while an open PR exists. Use operator.sendback for active open PRs, or close
    // the PR before resetting a halted issue.
    if (isOperatorReset) {
      return {
        desiredStatus: snap.projectStatus,
        effects: [],
        reason: "open-pr-reset-ignored",
      };
    }

    const prTimeline = parsePrTimeline(pr.comments, pr.headSha);
    const cleanDeliveryId = sanitizeDeliveryId(options.deliveryId);
    if (cleanDeliveryId && prTimeline.seenDeliveryIds.has(cleanDeliveryId)) {
      return {
        desiredStatus: snap.projectStatus,
        effects: [],
        reason: "duplicate-delivery",
      };
    }
    // Bug B (#2381/#2387): while a newer worker attempt is actively in-flight, keep the issue in
    // "In progress" with 0 effects even if an older open PR exists (never rewind to "In review").
    if (timeline.activeRun) {
      return {
        desiredStatus: "In progress",
        effects: statusFxIfNeeded(snap, "In progress"),
        reason: "active-run-in-flight",
      };
    }
    // Blocked parent with an open PR (e.g., decomposed or linked blockedBy after opening PR):
    // park in Backlog with ZERO worker/PM/auto-merge dispatches and ZERO halt escalation
    // until all open blockers close.
    if (snap.openBlockedBy.length > 0) {
      return {
        desiredStatus: "Backlog",
        effects: statusFxIfNeeded(snap, "Backlog"),
        reason: "blocked-with-open-pr",
      };
    }
    const reviewsForGate = pr.reviews.map((r, i) => ({
      id: r.id ?? (r.submittedAtMs > 0 ? r.submittedAtMs : i + 1),
      state: r.state,
      commit_id: r.commitOid,
      user: r.authorLogin ? { login: r.authorLogin, type: "Bot" } : null,
    }));
    const pmApproved = hasOcPmApproval(reviewsForGate, pr.headSha, pr.reviewsTruncated);
    const isChangesRequested = isLatestOcPmChangesRequested(
      pr.reviews,
      pr.headSha,
      pr.reviewsTruncated,
    );
    const checks = inspectCommitChecks(pr.checkRuns, {
      truncated: pr.checkRunsTruncated,
      pmApproved,
    });
    const isReviewInfraFailure =
      !pmApproved &&
      !isChangesRequested &&
      checks.state === "failing" &&
      checks.failedCheckName === BRIDGE_CONFIG.llmReviewCheckName;
    const codeqlReasonKey = `codeql-blocked:${pr.headSha.slice(0, 12)}`;
    const codeqlAlreadyDispatchedForSha = timeline.workerDispatchesByReason.has(codeqlReasonKey);
    // CodeQL is a required blocking security signal, never suppressed as a non-blocking check,
    // and strictly gated to the live PR number + live headSha so stale comments never bounce a newer head.
    const liveShaLower = pr.headSha.toLowerCase();
    const codeqlTriggerMatchesLivePr =
      trigger === "codeql.blocked" &&
      options.prNumber === pr.prNumber &&
      typeof options.headSha === "string" &&
      options.headSha.toLowerCase() === liveShaLower;
    const codeqlTimelineMatchesLivePr =
      timeline.codeqlBlockedSha === liveShaLower &&
      (timeline.codeqlBlockedPrNumber === null || timeline.codeqlBlockedPrNumber === pr.prNumber) &&
      timeline.codeqlBlockedAt !== null &&
      (!timeline.lastWorkerDispatch ||
        timeline.codeqlBlockedAt > timeline.lastWorkerDispatch.createdAtMs);
    const codeqlBlocked =
      !codeqlAlreadyDispatchedForSha &&
      (codeqlTriggerMatchesLivePr ||
        (trigger !== "codeql.blocked" && codeqlTimelineMatchesLivePr) ||
        (trigger === "codeql.blocked" &&
          options.prNumber == null &&
          options.headSha == null &&
          codeqlTimelineMatchesLivePr));
    const isCiFailing = (checks.state === "failing" && !isReviewInfraFailure) || codeqlBlocked;
    const isConflicting =
      pr.mergeable === "CONFLICTING" ||
      trigger === "pr.conflict" ||
      timeline.restackConflictAfterLastDispatch;
    const isManualDequeue =
      trigger === "pr.dequeued" && options.dequeueReason?.toUpperCase() === "MANUAL";
    const eligibleCleanDequeueRecheck =
      trigger === "pr.dequeued" &&
      !isManualDequeue &&
      !isConflicting &&
      pmApproved &&
      checks.state === "ready" &&
      prTimeline.dequeuedRecheckCount < FSM_THRESHOLDS.maxMqRecheckPerSha;
    const isDequeuedNeedsFix =
      trigger === "pr.dequeued" && !isManualDequeue && !eligibleCleanDequeueRecheck;
    const isOperatorSendback = trigger === "operator.sendback" && options.senderTrusted === true;
    // L-119 stateless kill-switch preservation: trigger-only PR fix requests arriving while
    // killSwitch=true persist a dedicated `<!-- harness-v3:deferred-pr-fix ... -->` marker comment
    // (+ Project Status "Ready") in the stateless GitHub ledger. Cron reads ONLY this explicit
    // marker (NEVER bare Project Status === "Ready") so an ignored operator Ready move on an open
    // PR dispatches strictly 0 workers on subsequent cron ticks!
    const deferredPrFix =
      trigger === "cron" && !timeline.activeRun && !isManualDequeue
        ? timeline.pendingDeferredPrFixReason
        : null;
    // Bug B defense-in-depth: a matching-attempt worker.failed while an open PR already exists
    // MUST move back to In progress and run halt / decompose / retry rules instead of idling in In review,
    // while stale worker.failed webhooks from older attempts (after worker.pr_opened) stay ignored!
    // Also retry a trailing stage=infra failure on cron once infraRetryBackoffMs elapses.
    const isTrailingInfraFailureOnPr =
      trigger === "cron" &&
      !timeline.activeRun &&
      timeline.lastWorkerReportEvent === "failed" &&
      timeline.lastInfraFailureAt !== null &&
      (!timeline.lastWorkerDispatch ||
        timeline.lastInfraFailureAt >= timeline.lastWorkerDispatch.createdAtMs);
    const isWorkerFailedOnPr =
      !timeline.activeRun &&
      ((trigger === "worker.failed" && timeline.lastWorkerReportEvent === "failed") ||
        isTrailingInfraFailureOnPr ||
        deferredPrFix === "worker-failed");
    // PR-backed decomposition completion: when pm:decompose ends with pm.done (no prereqs) or
    // pm.failed, relaunch the worker (pm-noop-retry / pm-failed-retry) instead of stalling In review.
    const isPmDecomposeRetryOnPr =
      !timeline.activeRun &&
      Boolean(timeline.lastPmDecomposeDispatch?.completed) &&
      ((trigger === "pm.done" && timeline.lastPmDecomposeReportEvent === "pm.done") ||
        (trigger === "pm.failed" && timeline.lastPmDecomposeReportEvent === "pm.failed") ||
        (trigger === "cron" &&
          timeline.lastPmDecomposeReportEvent !== null &&
          (!timeline.lastWorkerDispatch ||
            timeline.lastPmDecomposeDispatch!.createdAtMs >=
              timeline.lastWorkerDispatch.createdAtMs)));
    const isDeferredSendbackOnPr = deferredPrFix === "operator-sendback";
    const isDeferredDequeueFixOnPr = deferredPrFix === "merge-conflict";
    // ADR-002 / L-130: recover PR-backed runs whose worker dispatch (>180m) or pm:decompose
    // dispatch (>=30m) expired without posting a report, even when CI/CR/conflict are clean.
    const isStaleWorkerOnPr =
      !timeline.activeRun && !isManualDequeue && timeline.staleWorkerDispatch;
    const isStalePmDecomposeOnPr =
      !timeline.activeRun && !isManualDequeue && timeline.stalePmDecomposeDispatch;

    const needsWorkerFix =
      isConflicting ||
      isChangesRequested ||
      isCiFailing ||
      isDequeuedNeedsFix ||
      isDeferredDequeueFixOnPr ||
      isOperatorSendback ||
      isDeferredSendbackOnPr ||
      isWorkerFailedOnPr ||
      isPmDecomposeRetryOnPr ||
      isStaleWorkerOnPr ||
      isStalePmDecomposeOnPr;

    // Auto-resume an unblocked parent WITH an open PR the instant its last blocker closes
    // (or on cron after a parked Backlog parent's blocker is cleared), starting a fresh primary
    // cycle while preserving slowUsed (L-113) — unless the PR is already approved + green/auto-merge
    // with no fix needed (falls through to auto-merge/In review) or already cleanly pushed
    // worker.pr_opened for this unblock.
    const isPrReadyToMerge =
      pmApproved && !needsWorkerFix && (checks.state === "ready" || pr.autoMergeEnabled);
    const isDeferredUnblockOnPr = deferredPrFix === "unblocked";
    const recentlyUnblockedPrOpened =
      trigger === "blocker.closed" &&
      snap.projectStatus === "In review" &&
      !needsWorkerFix &&
      timeline.lastWorkerDispatch?.reason === "unblocked" &&
      timeline.lastWorkerReportEvent === "pr_opened" &&
      !timeline.pmDecomposedAfterLastWorkerDispatch;
    const isUnblockedOnPr =
      !timeline.activeRun &&
      !isPrReadyToMerge &&
      !recentlyUnblockedPrOpened &&
      (trigger === "blocker.closed" ||
        isDeferredUnblockOnPr ||
        (trigger === "cron" &&
          snap.projectStatus === "Backlog" &&
          !timeline.hasHaltComment &&
          (timeline.pmDecomposedAfterLastWorkerDispatch ||
            timeline.lastWorkerReportEvent === "failed")));

    if (isUnblockedOnPr) {
      if (killSwitch) {
        const effects: BridgeEffect[] = [...statusFxIfNeeded(snap, "Ready")];
        if (timeline.pendingDeferredPrFixReason !== "unblocked") {
          effects.push({
            kind: "post-comment",
            issueNumber: snap.issueNumber,
            body: `${BRIDGE_CONFIG.deferredPrFixMarkerPrefix}${JSON.stringify({ reason: "unblocked" })} -->\nDeferred PR fix (\`unblocked\`) while kill-switch is enabled; cron will resume automatically once disabled.`,
            idempotencyKey: `deferred-pr-fix:${snap.issueNumber}:unblocked:${timeline.maxAttempt}`,
          });
        }
        return {
          desiredStatus: "Ready",
          effects,
          reason: "unblocked-kill-switch",
        };
      }
      return launchOrReady(snap, timeline, "primary", "unblocked", false, nowMs);
    }

    if (needsWorkerFix) {
      if (timeline.activeRun) {
        return {
          desiredStatus: "In progress",
          effects: statusFxIfNeeded(snap, "In progress"),
          reason: "pr-fix-active-run",
        };
      }
      if (killSwitch) {
        // Persist trigger-only requests (operator.sendback / worker.failed / pm decompose retry / pr.dequeued needing fix)
        // via an idempotent bridge marker comment + Project Status "Ready" so they survive any
        // intervening killSwitch=true checks and resume on the first cron tick after kill-switch OFF.
        const deferredReason: DeferredPrFixReason | null =
          isOperatorSendback || isDeferredSendbackOnPr
            ? "operator-sendback"
            : isWorkerFailedOnPr || isPmDecomposeRetryOnPr
              ? "worker-failed"
              : isDequeuedNeedsFix || isDeferredDequeueFixOnPr
                ? "merge-conflict"
                : null;
        if (deferredReason) {
          const effects: BridgeEffect[] = [...statusFxIfNeeded(snap, "Ready")];
          if (timeline.pendingDeferredPrFixReason !== deferredReason) {
            effects.push({
              kind: "post-comment",
              issueNumber: snap.issueNumber,
              body: `${BRIDGE_CONFIG.deferredPrFixMarkerPrefix}${JSON.stringify({ reason: deferredReason })} -->\nDeferred PR fix (\`${deferredReason}\`) while kill-switch is enabled; cron will resume automatically once disabled.`,
              idempotencyKey: `deferred-pr-fix:${snap.issueNumber}:${deferredReason}:${timeline.maxAttempt}`,
            });
          }
          return {
            desiredStatus: "Ready",
            effects,
            reason:
              deferredReason === "operator-sendback"
                ? "operator-sendback-kill-switch"
                : deferredReason === "worker-failed"
                  ? "worker-failed-kill-switch"
                  : "dequeued-fix-kill-switch",
          };
        }
        return {
          desiredStatus: "In review",
          effects: statusFxIfNeeded(snap, "In review"),
          reason: "pr-fix-kill-switch",
        };
      }

      if (timeline.lastSpecFailure) {
        return makeHaltResult(
          snap,
          timeline,
          "spec_invalid",
          `Invalid issue task/accept spec (\`${timeline.lastSpecFailure.signature}\`); fix before retrying`,
        );
      }
      if (timeline.consecutiveInfraFailures >= FSM_THRESHOLDS.maxIdenticalInfraFailures) {
        return makeHaltResult(
          snap,
          timeline,
          "infra_loop",
          `Repeated identical infra failure ${timeline.consecutiveInfraFailures}x (\`${timeline.lastInfraSignature ?? "infra"}\`)`,
        );
      }
      if (
        timeline.lastInfraFailureAt !== null &&
        nowMs - timeline.lastInfraFailureAt < FSM_THRESHOLDS.infraRetryBackoffMs
      ) {
        return {
          desiredStatus: "Ready",
          effects: statusFxIfNeeded(snap, "Ready"),
          reason: "infra-backoff",
        };
      }

      const conflictOnly =
        (isConflicting || isDequeuedNeedsFix || isDeferredDequeueFixOnPr) &&
        !isChangesRequested &&
        !isCiFailing &&
        !isOperatorSendback &&
        !isDeferredSendbackOnPr &&
        !isWorkerFailedOnPr &&
        !isPmDecomposeRetryOnPr &&
        !isStaleWorkerOnPr &&
        !isStalePmDecomposeOnPr;
      if (
        conflictOnly &&
        timeline.lastConflictDispatchAt !== null &&
        nowMs - timeline.lastConflictDispatchAt < FSM_THRESHOLDS.mergeConflictCooldownMs
      ) {
        return {
          desiredStatus: "In review",
          effects: statusFxIfNeeded(snap, "In review"),
          reason: "conflict-cooldown",
        };
      }

      if (
        isChangesRequested &&
        timeline.changesRequestedShas.length >= FSM_THRESHOLDS.maxChangesRequestedShas
      ) {
        if (!timeline.slowUsed) {
          return launchOrReady(
            snap,
            timeline,
            "slow",
            `review-sendback-slow:${pr.headSha.toLowerCase()}`,
            false,
            nowMs,
          );
        }
        return makeHaltResult(
          snap,
          timeline,
          "cr_pingpong",
          `PR #${pr.prNumber} received CHANGES_REQUESTED on ${timeline.changesRequestedShas.length} distinct SHAs`,
        );
      }

      const ciReasonKey = `ci-failure:${pr.headSha.slice(0, 12)}`;
      const ciSameShaAttempts = isCiFailing
        ? (timeline.workerDispatchesByReason.get(ciReasonKey) ?? 0)
        : 0;
      const effectiveIdentical = Math.max(timeline.consecutiveIdenticalFailures, ciSameShaAttempts);
      const effectiveSubstantive =
        timeline.substantiveFailures + (timeline.staleWorkerDispatch ? 1 : 0);
      if (effectiveIdentical >= FSM_THRESHOLDS.maxIdenticalFailures) {
        if (!timeline.slowUsed) {
          return launchOrReady(snap, timeline, "slow", "ci-failure-slow", false, nowMs);
        }
        return makeHaltResult(
          snap,
          timeline,
          "identical_failure",
          `Repeated identical failure ${effectiveIdentical}x (\`${timeline.lastFailureSignature ?? ciReasonKey}\`)`,
        );
      }
      if (effectiveSubstantive >= FSM_THRESHOLDS.maxSubstantiveFailures) {
        if (!timeline.slowUsed) {
          return launchOrReady(
            snap,
            timeline,
            "slow",
            timeline.staleWorkerDispatch ? "stale-lease-slow" : "substantive-slow",
            false,
            nowMs,
          );
        }
        return makeHaltResult(
          snap,
          timeline,
          "substantive_cap",
          `Reached ${effectiveSubstantive} substantive failures (cap ${FSM_THRESHOLDS.maxSubstantiveFailures})`,
        );
      }

      if (
        isWorkerFailedOnPr &&
        effectiveSubstantive > 0 &&
        effectiveSubstantive % FSM_THRESHOLDS.decomposeCadence === 0 &&
        timeline.lastReportWasSubstantiveFailure &&
        !timeline.decomposedSinceLastFailure &&
        timeline.decomposeRequestCount < FSM_THRESHOLDS.maxDecomposeRequests &&
        timeline.pmDecomposedCount < FSM_THRESHOLDS.maxPmDecomposed
      ) {
        const nextDecompose = timeline.decomposeRequestCount + 1;
        return {
          desiredStatus: "In progress",
          effects: [
            {
              kind: "dispatch-pm",
              mode: "decompose",
              triggerIssue: snap.issueNumber,
              idempotencyKey: `pm:decompose:${snap.issueNumber}:${timeline.maxAttempt}:${nextDecompose}`,
            },
            ...statusFxIfNeeded(snap, "In progress"),
          ],
          reason: "dispatch-pm-decompose",
        };
      }

      const fixReason =
        isOperatorSendback || isDeferredSendbackOnPr
          ? "operator-sendback"
          : isPmDecomposeRetryOnPr
            ? timeline.lastPmDecomposeReportEvent === "pm.failed"
              ? "pm-failed-retry"
              : "pm-noop-retry"
            : isChangesRequested
              ? `review-sendback:${pr.headSha.toLowerCase()}`
              : isConflicting || isDequeuedNeedsFix || isDeferredDequeueFixOnPr
                ? "merge-conflict"
                : codeqlBlocked
                  ? codeqlReasonKey
                  : isCiFailing
                    ? `ci-failure:${pr.headSha.slice(0, 12)}`
                    : isStaleWorkerOnPr
                      ? "stale-recovery"
                      : isStalePmDecomposeOnPr
                        ? "pm-stale-retry"
                        : "retry";
      return launchOrReady(snap, timeline, "primary", fixReason, false, nowMs);
    }

    // PR is approved + all required checks green + auto-merge not enabled -> dispatch auto-merge recheck.
    if (pmApproved && checks.state === "ready" && !pr.autoMergeEnabled) {
      const effects = statusFxIfNeeded(snap, "In review");
      if (killSwitch || isManualDequeue) {
        return {
          desiredStatus: "In review",
          effects,
          reason: isManualDequeue ? "manual-dequeue" : "ready-for-merge-kill-switch",
        };
      }
      // Clean MQ dequeue re-check is capped strictly at maxMqRecheckPerSha=1 per SHA and must NOT
      // be swallowed by an earlier review.approved auto-merge cooldown. Embed deliveryId (if present)
      // in idempotencyKey so exact webhook redelivery returns duplicate-delivery (0 effects).
      const inCooldown =
        prTimeline.lastAutoMergeAt !== null &&
        nowMs - prTimeline.lastAutoMergeAt < FSM_THRESHOLDS.autoMergeRecheckCooldownMs;
      if (eligibleCleanDequeueRecheck) {
        const deliverySuffix = cleanDeliveryId ? `:d-${cleanDeliveryId}` : "";
        effects.push({
          kind: "dispatch-review",
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          mode: "auto-merge",
          reason: "dequeued-recheck",
          idempotencyKey: `review:recheck:deq:${pr.prNumber}:${pr.headSha}:${prTimeline.dequeuedRecheckCount + 1}${deliverySuffix}`,
        });
        return { desiredStatus: "In review", effects, reason: "dispatch-auto-merge-dequeued" };
      }
      if (!inCooldown) {
        if (prTimeline.autoMergeDispatches.length === 0) {
          effects.push({
            kind: "dispatch-review",
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            mode: "auto-merge",
            idempotencyKey: `review:recheck:${pr.prNumber}:${pr.headSha}`,
          });
          return { desiredStatus: "In review", effects, reason: "dispatch-auto-merge" };
        }
        if (pr.hasCodeQlAnnotations && !prTimeline.hasCodeQlRecheck) {
          effects.push({
            kind: "dispatch-review",
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            mode: "auto-merge",
            reason: "codeql-annotations",
            idempotencyKey: `review:recheck:codeql:${pr.prNumber}:${pr.headSha}`,
          });
          return { desiredStatus: "In review", effects, reason: "dispatch-auto-merge-codeql" };
        }
        // Cron PR-update recheck: when an approved green PR without auto-merge was updated AFTER
        // the last auto-merge dispatch (`pr.updatedAtMs > prTimeline.lastAutoMergeAt`), dispatch a
        // single `updated-recheck` without waiting autoMergeRetryAfterMs or consuming the real
        // `pr.dequeued` per-SHA `dequeuedRecheckCount` budget (`maxMqRecheckPerSha = 1`).
        if (
          trigger === "cron" &&
          prTimeline.lastAutoMergeAt !== null &&
          pr.updatedAtMs !== null &&
          pr.updatedAtMs > prTimeline.lastAutoMergeAt &&
          !prTimeline.hasUpdatedRecheck
        ) {
          effects.push({
            kind: "dispatch-review",
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            mode: "auto-merge",
            reason: "updated-recheck",
            idempotencyKey: `review:recheck:upd:${pr.prNumber}:${pr.headSha}`,
          });
          return { desiredStatus: "In review", effects, reason: "dispatch-auto-merge-updated" };
        }
        if (
          prTimeline.lastAutoMergeAt !== null &&
          nowMs - prTimeline.lastAutoMergeAt >= FSM_THRESHOLDS.autoMergeRetryAfterMs &&
          prTimeline.autoMergeDispatches.length < FSM_THRESHOLDS.maxAutoMergeRechecksPerSha
        ) {
          effects.push({
            kind: "dispatch-review",
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            mode: "auto-merge",
            reason: "auto-merge-retry",
            idempotencyKey: `review:recheck:retry:${pr.prNumber}:${pr.headSha}:${prTimeline.autoMergeDispatches.length + 1}`,
          });
          return { desiredStatus: "In review", effects, reason: "dispatch-auto-merge-retry" };
        }
      }
      return { desiredStatus: "In review", effects, reason: "in-review-auto-merge-pending" };
    }

    // Open PR waiting on CI / review / auto-merge -> In review (+ ensure review.yml runs if missing/crashed).
    const effects = statusFxIfNeeded(snap, "In review");
    if (!killSwitch && !pmApproved && !isChangesRequested && !pr.autoMergeEnabled) {
      const hasReviewCheck = pr.checkRuns.some((r) => r.name === BRIDGE_CONFIG.llmReviewCheckName);
      const missingReviewAfterGrace =
        !hasReviewCheck &&
        !pr.checkRunsTruncated &&
        pr.updatedAtMs !== null &&
        nowMs - pr.updatedAtMs >= FSM_THRESHOLDS.reviewEnsureGraceMs;
      const canEnsure =
        (isReviewInfraFailure || missingReviewAfterGrace) &&
        prTimeline.reviewEnsureCount < FSM_THRESHOLDS.maxReviewEnsurePerSha &&
        (prTimeline.lastReviewEnsureAt === null ||
          nowMs - prTimeline.lastReviewEnsureAt >= FSM_THRESHOLDS.autoMergeRecheckCooldownMs);
      if (canEnsure) {
        const ensureReason = isReviewInfraFailure ? "review-infra-retry" : "ensure-review";
        effects.push({
          kind: "dispatch-review",
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          mode: "review",
          reason: ensureReason,
          idempotencyKey: `review:ensure:${pr.prNumber}:${pr.headSha}:${prTimeline.reviewEnsureCount + 1}`,
        });
        return { desiredStatus: "In review", effects, reason: `dispatch-${ensureReason}` };
      }
    }
    return { desiredStatus: "In review", effects, reason: "in-review" };
  }

  // 3. Open trusted Task with NO open PR: open blockers -> ALWAYS Backlog (never fake Ready!).
  // If reopened from Done while blocked, still emit the reset marker so the subsequent unblock
  // starts a fresh execution cycle (clearing prior slowUsed / substantive / CR history).
  if (snap.openBlockedBy.length > 0) {
    const effects: BridgeEffect[] = [];
    if (trigger === "issue.reopened") {
      effects.push({
        kind: "post-comment",
        issueNumber: snap.issueNumber,
        body: `${BRIDGE_CONFIG.resetMarkerPrefix}reason="reopened" -->\nReset execution cycle on issue reopen.`,
        idempotencyKey: `reset:${snap.issueNumber}:reopened:${nowMs}`,
      });
    }
    effects.push(...statusFxIfNeeded(snap, "Backlog"));
    return {
      desiredStatus: "Backlog",
      effects,
      reason: trigger === "issue.reopened" ? "reopened-blocked" : "blocked",
    };
  }

  // 4. Operator reset (@oc-bridge reset or Project moved to Ready by trusted operator).
  if (isOperatorReset) {
    // Reject reset while a non-stale (<= 180m) worker or active PM run is still in flight so
    // attempt N+1 is never launched concurrently onto agent/issue-N (stale >180m stays resettable).
    if (timeline.activeRun) {
      return {
        desiredStatus: snap.projectStatus,
        effects: [],
        reason: "operator-reset-active-run-in-flight",
      };
    }
    const prefixEffects: BridgeEffect[] = [];
    if (snap.hasNeedsOwnerLabel) {
      prefixEffects.push({
        kind: "remove-label",
        issueNumber: snap.issueNumber,
        label: BRIDGE_CONFIG.needsOwnerLabel,
      });
    }
    if (trigger === "project.moved_to_ready") {
      prefixEffects.push({
        kind: "post-comment",
        issueNumber: snap.issueNumber,
        body: `${BRIDGE_CONFIG.resetMarkerPrefix}reason="moved-to-ready" -->\nReset execution cycle on operator Project move to Ready.`,
        idempotencyKey: `reset:${snap.issueNumber}:${nowMs}`,
      });
    }
    return launchOrReady(
      snap,
      timeline,
      "primary",
      trigger === "operator.reset" ? "operator-reset" : "moved-to-ready",
      killSwitch,
      nowMs,
      prefixEffects,
    );
  }

  // 5. needs-owner label holds the issue in Backlog (cron never restarts Halted tasks).
  if (snap.hasNeedsOwnerLabel) {
    return {
      desiredStatus: "Backlog",
      effects: statusFxIfNeeded(snap, "Backlog"),
      reason: "halted-needs-owner",
    };
  }

  // 6. Active run in flight -> keep In progress, zero duplicate launches.
  if (timeline.activeRun) {
    return {
      desiredStatus: "In progress",
      effects: statusFxIfNeeded(snap, "In progress"),
      reason: "active-run-in-flight",
    };
  }

  // Stale-run (>180m) operator.sendback without an open PR relaunches attempt N+1
  // (docs/HARNESS_V3.md §2: In progress sendback is allowed strictly after lease expiry).
  if (
    trigger === "operator.sendback" &&
    options.senderTrusted === true &&
    timeline.staleWorkerDispatch
  ) {
    return launchOrReady(snap, timeline, "primary", "operator-sendback", killSwitch, nowMs);
  }

  // Reject/no-op worker.pr_opened, pr.enqueued, pr.dequeued, and non-stale operator.sendback
  // when no live open agent PR exists (prevents bogus launches from Ready/Backlog when no PR is active).
  if (
    trigger === "worker.pr_opened" ||
    trigger === "operator.sendback" ||
    trigger === "pr.enqueued" ||
    trigger === "pr.dequeued"
  ) {
    return {
      desiredStatus: snap.projectStatus,
      effects: [],
      reason:
        trigger === "operator.sendback"
          ? "sendback-without-open-pr"
          : trigger === "pr.enqueued"
            ? "pr-enqueued-without-live-pr"
            : trigger === "pr.dequeued"
              ? "pr-dequeued-without-live-pr"
              : "pr-opened-without-live-pr",
    };
  }

  // Issue reopened from Done -> start a fresh execution cycle on primary
  // (resets prior substantive/identical/CR/decompose/slow counters cleanly).
  if (trigger === "issue.reopened") {
    const reopenPrefix: BridgeEffect[] = [
      {
        kind: "post-comment",
        issueNumber: snap.issueNumber,
        body: `${BRIDGE_CONFIG.resetMarkerPrefix}reason="reopened" -->\nReset execution cycle on issue reopen.`,
        idempotencyKey: `reset:${snap.issueNumber}:reopened:${nowMs}`,
      },
    ];
    return launchOrReady(snap, timeline, "primary", "reopened", killSwitch, nowMs, reopenPrefix);
  }

  // Unblocked issue (last blocker just closed): auto-resume directly on primary (starting a fresh
  // failure cycle & CR cutoff while strictly preserving slowUsed in comment history per L-113).
  if (trigger === "blocker.closed") {
    return launchOrReady(snap, timeline, "primary", "unblocked", killSwitch, nowMs);
  }

  // 7. Unblocked, no PR, no needs-owner, no active run -> enforce halt/escalation/decompose or launch!
  if (timeline.lastSpecFailure) {
    return makeHaltResult(
      snap,
      timeline,
      "spec_invalid",
      `Invalid issue task/accept spec (\`${timeline.lastSpecFailure.signature}\`); fix the issue body/accept command before retrying`,
    );
  }
  if (timeline.consecutiveInfraFailures >= FSM_THRESHOLDS.maxIdenticalInfraFailures) {
    return makeHaltResult(
      snap,
      timeline,
      "infra_loop",
      `Repeated identical infra failure ${timeline.consecutiveInfraFailures}x (\`${timeline.lastInfraSignature ?? "infra"}\`) without progress (cap ${FSM_THRESHOLDS.maxIdenticalInfraFailures})`,
    );
  }
  if (
    timeline.lastInfraFailureAt !== null &&
    nowMs - timeline.lastInfraFailureAt < FSM_THRESHOLDS.infraRetryBackoffMs
  ) {
    return {
      desiredStatus: "Ready",
      effects: statusFxIfNeeded(snap, "Ready"),
      reason: "infra-backoff",
    };
  }

  const effectiveSubstantive =
    timeline.substantiveFailures + (timeline.staleWorkerDispatch ? 1 : 0);

  if (timeline.consecutiveIdenticalFailures >= FSM_THRESHOLDS.maxIdenticalFailures) {
    if (!timeline.slowUsed) {
      return launchOrReady(snap, timeline, "slow", "worker-slow", killSwitch, nowMs);
    }
    return makeHaltResult(
      snap,
      timeline,
      "identical_failure",
      `Repeated identical failure ${timeline.consecutiveIdenticalFailures}x (\`${timeline.lastFailureSignature ?? "unknown"}\`)`,
    );
  }

  if (effectiveSubstantive >= FSM_THRESHOLDS.maxSubstantiveFailures) {
    if (!timeline.slowUsed) {
      return launchOrReady(
        snap,
        timeline,
        "slow",
        timeline.staleWorkerDispatch ? "stale-lease-slow" : "worker-slow",
        killSwitch,
        nowMs,
      );
    }
    return makeHaltResult(
      snap,
      timeline,
      "substantive_cap",
      `Reached ${effectiveSubstantive} substantive failures (cap ${FSM_THRESHOLDS.maxSubstantiveFailures})`,
    );
  }

  if (
    !killSwitch &&
    effectiveSubstantive > 0 &&
    effectiveSubstantive % FSM_THRESHOLDS.decomposeCadence === 0 &&
    timeline.lastReportWasSubstantiveFailure &&
    timeline.decomposeRequestCount < FSM_THRESHOLDS.maxDecomposeRequests &&
    timeline.pmDecomposedCount < FSM_THRESHOLDS.maxPmDecomposed &&
    !timeline.decomposedSinceLastFailure
  ) {
    const nextDecompose = timeline.decomposeRequestCount + 1;
    return {
      desiredStatus: "In progress",
      effects: [
        {
          kind: "dispatch-pm",
          mode: "decompose",
          triggerIssue: snap.issueNumber,
          idempotencyKey: `pm:decompose:${snap.issueNumber}:${timeline.maxAttempt}:${nextDecompose}`,
        },
        ...statusFxIfNeeded(snap, "In progress"),
      ],
      reason: "dispatch-pm-decompose",
    };
  }

  const launchReason =
    trigger === "issue.opened"
      ? "opened"
      : trigger === "issue.typed"
        ? "typed"
        : trigger === "pr.closed_unmerged"
          ? "pr-closed-unmerged"
          : timeline.staleWorkerDispatch
            ? "stale-recovery"
            : timeline.lastInfraFailureAt !== null
              ? "infra-retry"
              : timeline.maxAttempt === 0
                ? "ready-launch"
                : "retry";

  return launchOrReady(snap, timeline, "primary", launchReason, killSwitch, nowMs);
};
