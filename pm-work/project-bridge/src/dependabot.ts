import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  DEPENDABOT_ALLOWED_FILE_RE,
  FSM_THRESHOLDS,
  isNonBlockingCheckName,
  parseAgentIssueNumber,
  resolveDispatchMode,
} from "./config.ts";
import {
  dispatchWorkflow,
  fetchAllIssueComments,
  fetchCommitCheckRuns,
  fetchPullReviews,
  ghRest,
  hasOcPmApproval,
  inspectCommitChecks,
  isCancelledMatrixPlaceholder,
  type SubrequestBudget,
} from "./github.ts";
import { parsePrTimeline } from "./policy.ts";
import type { CheckRunSummary, Env, LiveComment } from "./types.ts";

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
  dispatch: "ci" | "recheck" | null;
  reason: string;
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

export const hasFatalCheckRunOnSha = (
  runs: readonly CheckRunSummary[],
  truncated = false,
): { fatal: boolean; pending: boolean } => {
  if (truncated) return { fatal: false, pending: true };
  const blocking = latestRunsForVerify(runs).filter(
    (r) => !isNonBlockingCheckName(r.name) && !isCancelledMatrixPlaceholder(r),
  );
  const pending = blocking.some(
    (r) => r.status?.toLowerCase() !== "completed" || typeof r.conclusion !== "string",
  );
  const fatal = blocking.some((r) =>
    FATAL_DEPENDABOT_CONCLUSIONS.has((r.conclusion ?? "").toLowerCase()),
  );
  return { fatal, pending };
};

export const decideDependabotAction = (
  mode: Exclude<DependabotMode, "verify-failure">,
  pr: DependabotPullSummary,
  files: readonly PullFileEntry[],
  prComments: readonly LiveComment[],
  checkRuns: readonly CheckRunSummary[],
  now: number,
  options?: {
    expectedSha?: string;
    filesTruncated?: boolean;
    checksTruncated?: boolean;
  },
): DependabotDecision => {
  if (mode === "disarm") {
    return { dispatch: null, reason: "disarmed" };
  }
  if (!isSameRepoDependabotPr(pr)) {
    return { dispatch: null, reason: "invalid-dependabot-pr" };
  }
  const headSha = pr.head.sha.toLowerCase();
  if (options?.expectedSha && headSha !== options.expectedSha.toLowerCase()) {
    return { dispatch: null, reason: "stale-sha" };
  }
  if (
    !isDependabotAllowedFiles(files, {
      truncated: options?.filesTruncated,
      expectedCount: pr.changed_files,
    })
  ) {
    return { dispatch: null, reason: "disallowed-files" };
  }

  const checkStatus = hasFatalCheckRunOnSha(checkRuns, options?.checksTruncated);
  if (checkStatus.fatal) {
    return { dispatch: null, reason: "fatal-check-disarmed" };
  }
  if (options?.checksTruncated && (mode === "recheck" || mode === "dequeued")) {
    return { dispatch: null, reason: "checks-truncated-fail-closed" };
  }

  const timeline = parsePrTimeline(prComments, headSha);
  const latestCiAt =
    timeline.dependabotCiDispatches.length > 0
      ? Math.max(...timeline.dependabotCiDispatches.map((d) => d.createdAtMs))
      : null;

  if (mode === "run") {
    if (latestCiAt !== null) {
      return { dispatch: null, reason: "already-dispatched" };
    }
    return { dispatch: "ci", reason: "dispatch-ci" };
  }

  // mode === "recheck" | "dequeued"
  if (
    timeline.lastRecheckAt !== null &&
    now - timeline.lastRecheckAt < FSM_THRESHOLDS.autoMergeRecheckCooldownMs
  ) {
    return { dispatch: null, reason: "recheck-cooldown" };
  }
  if (latestCiAt === null) {
    return {
      dispatch: "ci",
      reason: mode === "dequeued" ? "dequeued-dispatch-ci" : "recheck-dispatch-ci",
    };
  }
  if (
    timeline.dependabotCiDispatches.length < FSM_THRESHOLDS.maxDependabotCiDispatchesPerSha &&
    now - latestCiAt >= FSM_THRESHOLDS.dependabotCiRetryCooldownMs
  ) {
    return {
      dispatch: "ci",
      reason: mode === "dequeued" ? "dequeued-ci-retry" : "recheck-ci-retry",
    };
  }
  return {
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

const mapRestComments = (
  items: ReadonlyArray<{
    user?: { login?: string; type?: string } | null;
    body?: string | null;
    created_at?: string;
  }>,
): LiveComment[] =>
  items
    .filter((c) => typeof c.body === "string")
    .map((c) => ({
      authorLogin: c.user?.login ?? null,
      authorType: c.user?.type ?? null,
      body: c.body!,
      createdAtMs: c.created_at ? Date.parse(c.created_at) || 0 : 0,
    }));

/**
 * Pure stateless Dependabot PR handler (L-110/L-120/L-128/L-140: ZERO DO, ZERO KV).
 * All state (allowed files, check-runs on live headSha, prior dispatches/cooldowns) comes live from GitHub.
 */
export const processDependabotWebhook = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  mode: DependabotMode,
  prNumber: number,
  headSha: string,
  now = Date.now(),
  options?: {
    fromCheckSuite?: boolean;
    budget?: SubrequestBudget;
    prefetchedPull?: DependabotPullSummary;
    prefetchedComments?: readonly LiveComment[];
    prefetchedCommentsTruncated?: boolean;
    prefetchedChecks?: { runs: readonly CheckRunSummary[]; truncated: boolean };
  },
): Promise<DependabotDecision> => {
  const budget = options?.budget;
  if (mode === "disarm" && !options?.fromCheckSuite) {
    return { dispatch: null, reason: "disarmed" };
  }

  const pull =
    options?.prefetchedPull ??
    (await ghRest<DependabotPullSummary>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}`,
      undefined,
      true,
      budget,
    ));

  if (mode === "disarm" || mode === "verify-failure") {
    if (pull.state === "open" && pull.head?.sha && pull.head.sha !== headSha) {
      return { dispatch: null, reason: "superseded-head-sha" };
    }
    if (mode === "verify-failure") {
      const runsResp =
        options?.prefetchedChecks && !options.prefetchedChecks.truncated
          ? options.prefetchedChecks
          : await fetchCommitCheckRuns(token, headSha, 5, budget);
      const verified = hasFatalCheckRunOnSha(runsResp.runs, runsResp.truncated);
      if (runsResp.truncated) return { dispatch: null, reason: "unverified-check-runs" };
      if (verified.pending) return { dispatch: null, reason: "checks-pending" };
      if (!verified.fatal) return { dispatch: null, reason: "superseded-by-newer-run" };
    }
    return { dispatch: null, reason: "disarmed" };
  }

  if (!isSameRepoDependabotPr(pull)) {
    return { dispatch: null, reason: "invalid-dependabot-pr" };
  }
  if (pull.head.sha.toLowerCase() !== headSha.toLowerCase()) {
    return { dispatch: null, reason: "stale-sha" };
  }

  let comments: readonly LiveComment[];
  if (options?.prefetchedComments && !options.prefetchedCommentsTruncated) {
    comments = options.prefetchedComments;
  } else {
    const pagedComments = await fetchAllIssueComments(token, prNumber, 10, budget);
    if (pagedComments.truncated) {
      return { dispatch: null, reason: "comments-truncated" };
    }
    comments = mapRestComments(pagedComments.items);
  }

  // Fast-path skip on "run" when dependabot-ci was already dispatched or live checks already failed fatally.
  if (mode === "run") {
    const preTimeline = parsePrTimeline(comments, headSha);
    if (preTimeline.dependabotCiDispatches.length > 0) {
      return { dispatch: null, reason: "already-dispatched" };
    }
    if (
      options?.prefetchedChecks &&
      !options.prefetchedChecks.truncated &&
      hasFatalCheckRunOnSha(options.prefetchedChecks.runs, false).fatal
    ) {
      return { dispatch: null, reason: "fatal-check-disarmed" };
    }
  }

  const [pagedFiles, checksResp] = await Promise.all([
    fetchAllPullFiles(token, prNumber, MAX_PULL_FILE_PAGES, budget),
    options?.prefetchedChecks && !options.prefetchedChecks.truncated
      ? Promise.resolve(options.prefetchedChecks)
      : fetchCommitCheckRuns(token, headSha, 5, budget),
  ]);

  const decision = decideDependabotAction(
    mode,
    pull,
    pagedFiles.files,
    comments,
    checksResp.runs,
    now,
    {
      expectedSha: headSha,
      filesTruncated: pagedFiles.truncated,
      checksTruncated: checksResp.truncated,
    },
  );

  if (!decision.dispatch) return decision;

  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);
  if (decision.dispatch === "ci") {
    const isFirst = decision.reason === "dispatch-ci" || decision.reason.endsWith("-dispatch-ci");
    const key = `dependabot:ci:${prNumber}:${headSha.toLowerCase()}`;
    await dispatchWorkflow(
      token,
      dispatchMode,
      {
        target: "dependabot-ci",
        pr: prNumber,
        head_sha: headSha.toLowerCase(),
        reason: isFirst ? "dependabot-run" : decision.reason,
        idempotency_key: isFirst ? key : `${key}:${now}`,
      },
      budget,
    );
  } else {
    await dispatchWorkflow(
      token,
      dispatchMode,
      dependabotGateRecheckPayload(prNumber, headSha.toLowerCase(), decision.reason, now),
      budget,
    );
  }
  return decision;
};

const MAX_OPEN_PR_LIST_PAGES = 10;

const fetchAllOpenMainPrs = async (
  token: string,
  budget: SubrequestBudget,
  maxPages = MAX_OPEN_PR_LIST_PAGES,
): Promise<DependabotPullSummary[]> => {
  const seen = new Set<number>();
  const all: DependabotPullSummary[] = [];
  for (let page = 1; page <= maxPages; page++) {
    if (budget.used + 1 > budget.limit) break;
    // Preserve subrequest room for actual release inspection/dispatch once we have candidates.
    if (page > 1 && all.length > 0 && budget.used + 6 > budget.limit) break;
    const batch = await ghRest<DependabotPullSummary[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls?state=open&base=main&sort=updated&direction=desc&per_page=100&page=${page}`,
      undefined,
      true,
      budget,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const pr of batch) {
      if (typeof pr.number === "number" && !seen.has(pr.number)) {
        seen.add(pr.number);
        all.push(pr);
      }
    }
    if (batch.length < 100) break;
  }
  return all;
};

/**
 * Statelessly releases waiting open agent PRs (approved + green + auto_merge == null) after
 * a Dependabot PR leaves the Merge Queue, paginating across open PRs within budget.
 */
export const releaseDeferredAgentPrsAfterDependabot = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  now = Date.now(),
  maxRelease = 5,
  budget: SubrequestBudget = { used: 0, limit: 35 },
): Promise<number[]> => {
  if (budget.used + 1 > budget.limit) return [];
  let openPrs: DependabotPullSummary[];
  try {
    openPrs = await fetchAllOpenMainPrs(token, budget);
  } catch (err) {
    console.error("releaseDeferredAgentPrsAfterDependabot list failed:", err);
    return [];
  }
  const released: number[] = [];
  const dispatchMode = resolveDispatchMode(env.DISPATCH_MODE);

  for (const pr of openPrs) {
    if (released.length >= maxRelease || budget.used + 4 > budget.limit) break;
    if (
      typeof pr.number !== "number" ||
      pr.draft === true ||
      pr.auto_merge ||
      pr.user?.login !== BOT_LOGINS.worker ||
      pr.head?.repo?.full_name !== BRIDGE_CONFIG.repoFull ||
      pr.base?.repo?.full_name !== BRIDGE_CONFIG.repoFull ||
      !parseAgentIssueNumber(pr.head?.ref) ||
      !pr.head?.sha
    ) {
      continue;
    }
    const prNum = pr.number;
    const sha = pr.head.sha.toLowerCase();
    try {
      const [runsResp, reviewsResp, commentsResp] = await Promise.all([
        fetchCommitCheckRuns(token, sha, 3, budget),
        fetchPullReviews(token, prNum, 3, budget),
        fetchAllIssueComments(token, prNum, 5, budget),
      ]);
      if (commentsResp.truncated) continue;
      const timeline = parsePrTimeline(mapRestComments(commentsResp.items), sha);
      if (
        timeline.lastAutoMergeAt !== null &&
        now - timeline.lastAutoMergeAt < FSM_THRESHOLDS.autoMergeRecheckCooldownMs
      ) {
        continue;
      }
      const pmApproved = hasOcPmApproval(reviewsResp.reviews, sha, reviewsResp.truncated);
      const checkStatus = inspectCommitChecks(runsResp.runs, {
        truncated: runsResp.truncated,
        pmApproved,
      });
      if (!pmApproved || checkStatus.state !== "ready") continue;
      if (budget.used + 1 > budget.limit) break;
      await dispatchWorkflow(
        token,
        dispatchMode,
        {
          target: "review-recheck",
          pr: prNum,
          head_sha: sha,
          mode: "auto-merge",
          reason: "dequeued-release",
          idempotency_key: `review:recheck:rel:${prNum}:${sha}:${now}`,
        },
        budget,
      );
      released.push(prNum);
    } catch (err) {
      console.error(`releaseDeferredAgentPrsAfterDependabot(#${prNum}) failed:`, err);
    }
  }
  return released;
};

/**
 * Statelessly releases waiting open Dependabot PRs after an agent PR leaves/merges in the Merge Queue.
 * Fetches each single PR (not the list item) so changed_files integrity is strictly preserved.
 */
export const releaseDeferredDependabotAfterAgent = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  now = Date.now(),
  maxRelease = 3,
  budget: SubrequestBudget = { used: 0, limit: 35 },
): Promise<number[]> => {
  if (budget.used + 1 > budget.limit) return [];
  let openPrs: DependabotPullSummary[];
  try {
    openPrs = await fetchAllOpenMainPrs(token, budget);
  } catch (err) {
    console.error("releaseDeferredDependabotAfterAgent list failed:", err);
    return [];
  }
  const released: number[] = [];
  for (const pr of openPrs) {
    if (released.length >= maxRelease || budget.used + 5 > budget.limit) break;
    if (!isSameRepoDependabotPr(pr) || pr.auto_merge) continue;
    try {
      const decision = await processDependabotWebhook(
        token,
        env,
        "dequeued",
        pr.number,
        pr.head.sha,
        now,
        { budget },
      );
      if (decision.dispatch) released.push(pr.number);
    } catch (err) {
      console.error(`releaseDeferredDependabotAfterAgent(#${pr.number}) failed:`, err);
    }
  }
  return released;
};
