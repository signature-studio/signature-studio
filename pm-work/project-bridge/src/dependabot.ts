import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  DEPENDABOT_ALLOWED_FILE_RE,
  FSM_THRESHOLDS,
  isNonBlockingCheckName,
  resolveDispatchMode,
} from "./config.ts";
import {
  dispatchWorkflow,
  fetchCommitCheckRuns,
  fetchPullReviews,
  ghRest,
  hasOcPmApproval,
  inspectCommitChecks,
  isCancelledMatrixPlaceholder,
  SubrequestBudgetError,
  type CheckRunSummary,
  type SubrequestBudget,
} from "./github.ts";
import type { Env, IssueRecord, PrRecord } from "./types.ts";

const MAX_PULL_FILE_PAGES = 30;
const MAX_PULL_FILES = 3000;

export interface DependabotPullSummary {
  number?: number;
  state?: string;
  draft?: boolean;
  changed_files?: number;
  auto_merge?: unknown;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  base?: { ref?: string; repo?: { full_name?: string } | null } | null;
}

export interface PullFileEntry {
  filename?: string;
  previous_filename?: string;
  status?: string;
}

export type DependabotMode = "run" | "recheck" | "dequeued" | "disarm" | "verify-failure";

const FATAL_DEPENDABOT_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "cancelled",
  "stale",
]);

const latestRunsForVerify = (runs: readonly CheckRunSummary[]): CheckRunSummary[] => {
  const byName = new Map<string, CheckRunSummary>();
  const unnamed: CheckRunSummary[] = [];
  for (const r of runs) {
    if (!r.name) {
      unnamed.push(r);
      continue;
    }
    const prev = byName.get(r.name);
    if (!prev || (r.id ?? 0) >= (prev.id ?? 0)) byName.set(r.name, r);
  }
  return [...byName.values(), ...unnamed];
};

export interface DependabotDecision {
  next: PrRecord;
  dispatch: "ci" | "recheck" | null;
  reason: string;
  skipPersist?: boolean;
}

export const isSameRepoDependabotPr = (
  pr: DependabotPullSummary,
  expectedSha?: string,
): pr is DependabotPullSummary & { number: number; head: { ref: string; sha: string } } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
  pr.user?.login === BOT_LOGINS.dependabot &&
  typeof pr.head?.ref === "string" &&
  pr.head.ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
  typeof pr.head.sha === "string" &&
  pr.head.sha.length > 0 &&
  (!expectedSha || pr.head.sha === expectedSha) &&
  pr.base?.ref === "main" &&
  pr.head.repo?.full_name === BRIDGE_CONFIG.repoFull &&
  pr.base.repo?.full_name === BRIDGE_CONFIG.repoFull;

export const isDependabotAllowedFiles = (
  files: readonly PullFileEntry[],
  options?: { truncated?: boolean; expectedCount?: number },
): boolean => {
  if (options?.truncated) return false;
  if (files.length === 0 || files.length >= MAX_PULL_FILES) return false;
  if (
    typeof options?.expectedCount === "number" &&
    Number.isInteger(options.expectedCount) &&
    files.length !== options.expectedCount
  ) {
    return false;
  }
  return files.every((f) => {
    if (typeof f.status === "string" && f.status.toLowerCase() === "removed") return false;
    if (typeof f.filename !== "string" || !DEPENDABOT_ALLOWED_FILE_RE.test(f.filename)) {
      return false;
    }
    if (
      typeof f.previous_filename === "string" &&
      f.previous_filename.length > 0 &&
      !DEPENDABOT_ALLOWED_FILE_RE.test(f.previous_filename)
    ) {
      return false;
    }
    return true;
  });
};

export const fetchAllPullFiles = async (
  token: string,
  prNumber: number,
  maxPages = MAX_PULL_FILE_PAGES,
  budget?: SubrequestBudget,
): Promise<{ files: PullFileEntry[]; truncated: boolean }> => {
  const files: PullFileEntry[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await ghRest<PullFileEntry[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      undefined,
      true,
      budget,
    );
    if (!Array.isArray(batch) || batch.length === 0) {
      return { files, truncated: false };
    }
    files.push(...batch);
    if (files.length >= MAX_PULL_FILES) {
      return { files, truncated: true };
    }
    if (batch.length < 100) {
      return { files, truncated: false };
    }
  }
  return { files, truncated: true };
};

export const decideDependabotAction = (
  mode: DependabotMode,
  pr: DependabotPullSummary,
  files: readonly PullFileEntry[],
  existing: PrRecord | null,
  now: number,
  expectedSha?: string,
  filesTruncated = false,
): DependabotDecision => {
  const prNumber = pr.number ?? existing?.prNumber ?? 0;
  const headSha = pr.head?.sha ?? expectedSha ?? existing?.headSha ?? "";
  const base: PrRecord = existing ?? {
    prNumber,
    headSha,
    state: "Pending",
    dispatchedSha: null,
    lastRecheckAt: null,
    updatedAt: now,
  };

  if (mode === "disarm") {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "disarmed",
    };
  }

  // Separate structural PR validation from stale-SHA race detection so a force-push / stale webhook
  // is a benign no-op instead of permanently disarming the Dependabot PR.
  if (!isSameRepoDependabotPr(pr)) {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "invalid-dependabot-pr",
    };
  }

  if (expectedSha && pr.head.sha !== expectedSha) {
    return {
      next: base,
      dispatch: null,
      reason: "stale-sha",
      skipPersist: true,
    };
  }

  if (
    !isDependabotAllowedFiles(files, {
      truncated: filesTruncated,
      expectedCount: pr.changed_files,
    })
  ) {
    return {
      next: { ...base, headSha, state: "Disarmed", updatedAt: now },
      dispatch: null,
      reason: "disallowed-files",
    };
  }

  // A previously Disarmed PR stays disarmed for the same SHA, but a new commit (new headSha)
  // that now passes structural + file-allowlist checks is re-evaluated cleanly instead of stranded.
  if (existing?.state === "Disarmed" && existing.headSha === headSha) {
    return { next: { ...base, updatedAt: now }, dispatch: null, reason: "already-disarmed" };
  }

  if (mode === "run") {
    if (base.dispatchedSha === headSha && existing?.state !== "Disarmed") {
      return { next: base, dispatch: null, reason: "already-dispatched" };
    }
    return {
      next: { ...base, headSha, state: "Running", dispatchedSha: headSha, updatedAt: now },
      dispatch: "ci",
      reason: "dispatch-ci",
    };
  }

  // mode === "recheck" | "dequeued"
  if (
    base.lastRecheckAt !== null &&
    now - base.lastRecheckAt < FSM_THRESHOLDS.autoMergeRecheckCooldownMs
  ) {
    return { next: base, dispatch: null, reason: "recheck-cooldown" };
  }
  // dependabot-ci never ran for this SHA -> run it once; otherwise only re-run the cheap auto-merge gate.
  if (base.dispatchedSha !== headSha) {
    return {
      next: {
        ...base,
        headSha,
        state: "Running",
        dispatchedSha: headSha,
        lastRecheckAt: now,
        updatedAt: now,
      },
      dispatch: "ci",
      reason: mode === "dequeued" ? "dequeued-dispatch-ci" : "recheck-dispatch-ci",
    };
  }
  return {
    next: { ...base, headSha, state: "Running", lastRecheckAt: now, updatedAt: now },
    dispatch: "recheck",
    reason: mode === "dequeued" ? "dequeued-recheck" : "recheck",
  };
};

/** Cheap gate-only re-check for a Dependabot SHA whose dependabot-ci already ran (no E2E re-run). */
export const dependabotGateRecheckPayload = (
  prNumber: number,
  headSha: string,
  reason: string,
  now: number,
) =>
  ({
    target: "review-recheck",
    pr: prNumber,
    head_sha: headSha,
    mode: "auto-merge",
    reason,
    idempotency_key: `dependabot:recheck:${prNumber}:${headSha}:${now}`,
  }) as const;

/**
 * #1378: dependabot-ci (Tier-0 + 4x E2E + Perf) runs once per new SHA. A same-SHA release/recheck only
 * re-runs the cheap auto-merge gate (review.yml mode=auto-merge), except for a bounded retry of at most
 * one dependabot-ci per SHA per `dependabotCiRetryCooldownMs` (recovers cancelled/flaky runs).
 */
const dispatchDependabotStep = async (
  token: string,
  dispatchMode: ReturnType<typeof resolveDispatchMode>,
  doStub: DurableObjectStub,
  prNumber: number,
  headSha: string,
  newSha: boolean,
  reason: string,
  now: number,
  budget?: SubrequestBudget,
): Promise<"ci" | "recheck"> => {
  const key = `dependabot:ci:${prNumber}:${headSha}`;
  if (budget) budget.used++;
  const runCi =
    newSha ||
    (await doCooldown(doStub, key, FSM_THRESHOLDS.dependabotCiRetryCooldownMs, now, "check"));
  if (!runCi) {
    await dispatchWorkflow(
      token,
      dispatchMode,
      dependabotGateRecheckPayload(prNumber, headSha, reason, now),
      budget,
    );
    return "recheck";
  }
  await dispatchWorkflow(
    token,
    dispatchMode,
    {
      target: "dependabot-ci",
      pr: prNumber,
      head_sha: headSha,
      reason: newSha ? "dependabot-run" : `${reason}-ci-retry`,
      idempotency_key: newSha ? key : `${key}:${now}`,
    },
    budget,
  );
  if (budget) budget.used++;
  await doCooldown(doStub, key, 0, now, "set");
  return "ci";
};

export const processDependabotWebhook = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  mode: DependabotMode,
  prNumber: number,
  headSha: string,
  doStub: DurableObjectStub,
  now = Date.now(),
  options?: { fromCheckSuite?: boolean; budget?: SubrequestBudget },
): Promise<DependabotDecision> => {
  const budget = options?.budget;
  if (budget) {
    if (budget.used + 1 > budget.limit) {
      throw new SubrequestBudgetError(budget.used + 1, budget.limit);
    }
    budget.used++;
  }
  const existingRes = await doStub.fetch(`https://do/dependabot/${prNumber}`);
  const { pr: existing } = (await existingRes.json()) as { pr: PrRecord | null };

  const fallbackRec: PrRecord = existing ?? {
    prNumber,
    headSha,
    state: "Pending",
    dispatchedSha: null,
    lastRecheckAt: null,
    updatedAt: now,
  };

  let pull: DependabotPullSummary = { number: prNumber, head: { sha: headSha } };
  let effectiveMode: Exclude<DependabotMode, "verify-failure"> =
    mode === "verify-failure" ? "disarm" : mode;
  if (mode === "verify-failure" || (mode === "disarm" && options?.fromCheckSuite)) {
    pull = await ghRest<DependabotPullSummary>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}`,
    );
    if (pull.state === "open" && pull.head?.sha && pull.head.sha !== headSha) {
      return {
        next: fallbackRec,
        dispatch: null,
        reason: "superseded-head-sha",
        skipPersist: true,
      };
    }
  }
  if (mode === "verify-failure") {
    const commitRuns = await fetchCommitCheckRuns(token, headSha);
    if (commitRuns.truncated) {
      return {
        next: fallbackRec,
        dispatch: null,
        reason: "unverified-check-runs",
        skipPersist: true,
      };
    }
    const blocking = latestRunsForVerify(commitRuns.runs).filter(
      (r) => !isNonBlockingCheckName(r.name) && !isCancelledMatrixPlaceholder(r),
    );
    if (
      blocking.some(
        (r) => r.status?.toLowerCase() !== "completed" || typeof r.conclusion !== "string",
      )
    ) {
      return {
        next: fallbackRec,
        dispatch: null,
        reason: "checks-pending",
        skipPersist: true,
      };
    }
    const hasVerifiedFatal = blocking.some((r) =>
      FATAL_DEPENDABOT_CONCLUSIONS.has((r.conclusion ?? "").toLowerCase()),
    );
    if (!hasVerifiedFatal) {
      return {
        next: fallbackRec,
        dispatch: null,
        reason: "superseded-by-newer-run",
        skipPersist: true,
      };
    }
    effectiveMode = "disarm";
  }

  // Fast-path idempotent skip for already-dispatched or already-disarmed same-SHA PRs on "run"
  // so cron sweeps and duplicate webhooks avoid redundant GitHub PR/files lookups.
  if (effectiveMode === "run" && existing) {
    if (existing.state === "Disarmed" && existing.headSha === headSha) {
      return { next: existing, dispatch: null, reason: "already-disarmed", skipPersist: true };
    }
    if (existing.dispatchedSha === headSha && existing.state !== "Disarmed") {
      return { next: existing, dispatch: null, reason: "already-dispatched", skipPersist: true };
    }
  }

  let files: PullFileEntry[] = [];
  let filesTruncated = false;
  if (effectiveMode !== "disarm") {
    pull = await ghRest<DependabotPullSummary>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}`,
      undefined,
      true,
      budget,
    );
    const paged = await fetchAllPullFiles(token, prNumber, MAX_PULL_FILE_PAGES, budget);
    files = paged.files;
    filesTruncated = paged.truncated;
  }

  const decision = decideDependabotAction(
    effectiveMode,
    pull,
    files,
    existing,
    now,
    headSha,
    filesTruncated,
  );
  if (decision.skipPersist) {
    return decision;
  }

  // Dispatch BEFORE persisting dispatchedSha / lastRecheckAt so a transient GitHub failure
  // never marks the SHA as already-dispatched and drops the CI run on redelivery.
  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);
  let result = decision;
  if (decision.dispatch) {
    const step = await dispatchDependabotStep(
      token,
      dispatchMode,
      doStub,
      prNumber,
      headSha,
      decision.dispatch === "ci",
      mode === "dequeued" ? "dequeued-recheck" : "recheck",
      now,
      budget,
    );
    if (step !== decision.dispatch) {
      result = { ...decision, dispatch: step, reason: `${decision.reason}-ci-retry` };
    }
  }

  if (budget) budget.used++;
  await doStub.fetch("https://do/dependabot", {
    method: "POST",
    body: JSON.stringify(result.next),
  });

  return result;
};

const doCooldown = async (
  doStub: DurableObjectStub,
  key: string,
  cooldownMs: number,
  now: number,
  mode?: "check" | "set",
): Promise<boolean> => {
  const res = await doStub.fetch("https://do/cooldown", {
    method: "POST",
    body: JSON.stringify({ key, cooldownMs, now, ...(mode ? { mode } : {}) }),
  });
  const data = (await res.json()) as { allowed?: boolean };
  return data.allowed === true;
};

/**
 * Releases InReview agent PRs that waited on mq-busy while a Dependabot PR occupied the Merge Queue.
 */
export const releaseDeferredAgentPrsAfterDependabot = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  doStub: DurableObjectStub,
  now = Date.now(),
): Promise<number[]> => {
  const res = await doStub.fetch("https://do/issues/in-review");
  if (!res.ok) return [];
  const { issues } = (await res.json()) as { issues?: IssueRecord[] };
  const released: number[] = [];
  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);

  for (const issue of issues ?? []) {
    if (!issue.activePrNumber || !issue.activePrSha) continue;
    const prNum = issue.activePrNumber;
    const sha = issue.activePrSha;
    const allowed = await doCooldown(
      doStub,
      `mq-release:agent:${prNum}:${sha}`,
      FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
      now,
    );
    if (!allowed) continue;
    try {
      const [runsResp, reviewsResp] = await Promise.all([
        fetchCommitCheckRuns(token, sha),
        fetchPullReviews(token, prNum),
      ]);
      const pmApproved = hasOcPmApproval(reviewsResp.reviews, sha, reviewsResp.truncated);
      const checkStatus = inspectCommitChecks(runsResp.runs, {
        truncated: runsResp.truncated,
        pmApproved,
      });
      if (!pmApproved || checkStatus.state !== "ready") continue;
      await dispatchWorkflow(token, dispatchMode, {
        target: "review-recheck",
        pr: prNum,
        head_sha: sha,
        mode: "auto-merge",
        reason: "dequeued-release",
        idempotency_key: `review:recheck:rel:${prNum}:${sha}:${now}`,
      });
      released.push(prNum);
    } catch {
      /* continue releasing other waiting agent PRs */
    }
  }
  return released;
};

/**
 * Releases active Dependabot PRs that waited on mq-busy while a worker PR occupied the Merge Queue.
 */
export const releaseDeferredDependabotAfterAgent = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  doStub: DurableObjectStub,
  now = Date.now(),
): Promise<number[]> => {
  const res = await doStub.fetch("https://do/dependabot/active");
  if (!res.ok) return [];
  const { prs } = (await res.json()) as { prs?: PrRecord[] };
  const released: number[] = [];
  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);

  for (const pr of prs ?? []) {
    if (!pr.headSha) continue;
    const allowed = await doCooldown(
      doStub,
      `mq-release:dependabot:${pr.prNumber}:${pr.headSha}`,
      FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
      now,
    );
    if (!allowed) continue;
    try {
      const pull = await ghRest<DependabotPullSummary>(
        token,
        "GET",
        `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${pr.prNumber}`,
      );
      const paged = await fetchAllPullFiles(token, pr.prNumber);
      if (
        !isSameRepoDependabotPr(pull, pr.headSha) ||
        !isDependabotAllowedFiles(paged.files, {
          truncated: paged.truncated,
          expectedCount: pull.changed_files,
        })
      ) {
        continue;
      }
      const newSha = pr.dispatchedSha !== pr.headSha;
      await dispatchDependabotStep(
        token,
        dispatchMode,
        doStub,
        pr.prNumber,
        pr.headSha,
        newSha,
        "dequeued-release",
        now,
      );
      if (newSha) {
        await doStub.fetch("https://do/dependabot", {
          method: "POST",
          body: JSON.stringify({
            ...pr,
            state: "Running",
            dispatchedSha: pr.headSha,
            updatedAt: now,
          } satisfies PrRecord),
        });
      }
      released.push(pr.prNumber);
    } catch {
      /* continue releasing other waiting Dependabot PRs */
    }
  }
  return released;
};
