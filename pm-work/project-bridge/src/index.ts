import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";

type StatusName = "Backlog" | "Ready" | "In progress" | "In review" | "Done";

type Scalar = string | number | boolean | null | undefined;

type MatchPredicate =
  | Scalar
  | readonly Scalar[]
  | { startsWith: string }
  | { startsWithAny: readonly string[] }
  | { not: Scalar };

type ActionSpec =
  | {
      kind: "trigger-agent";
      body: string;
      requireReadyTask?: boolean;
      requireEligibleTask?: boolean;
    }
  | {
      kind: "set-status";
      status: StatusName;
      onlyIfLatestStart?: boolean;
      preserveBlockedBacklog?: boolean;
      readyOnKillSwitchFailure?: boolean;
    }
  | { kind: "flush-pending-llm-sendback"; body: string }
  | { kind: "sendback-if-in-review"; body: string; allowInProgress?: boolean }
  | { kind: "auto-retry-failed"; body: string }
  | { kind: "unblock-ready"; body: string }
  | { kind: "sweep-unblocked"; body: string }
  | { kind: "autostart-opened-issue"; body: string }
  | { kind: "trigger-dependabot"; mode: "run" | "recheck" | "dequeued" | "disarm" }
  | { kind: "recheck-agent-auto-merge" }
  | { kind: "recover-merge-conflict"; body: string }
  | { kind: "requeue-unmerged-pr-issue" }
  | { kind: "recover-ci-failure" }
  | { kind: "close-orphan-pr-if-issue-closed" };

type Rule = {
  name: string;
  event: string;
  action?: string | readonly string[];
  match: Record<string, MatchPredicate>;
  run: readonly ActionSpec[];
};

type ReadOnlyKv = {
  get: (key: string) => Promise<string | null>;
};

type Bindings = {
  GITHUB_APP_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  KILL_SWITCH_KV?: ReadOnlyKv;
  BRIDGE_STATE_KV?: KVNamespace;
};

type KillSwitchResumeState = {
  lastSeen: "on" | "off";
  resumePending: boolean;
  resumeTicks?: number;
  unprocessedCount?: number;
  updatedAt: string;
};

type Payload = Record<string, unknown>;

export const BRIDGE_CONFIG = {
  owner: "signature-studio",
  repo: "signature-studio",
  botLogin: "oc-bridge-for-signature-studio[bot]",
  workerBotLogin: "oc-worker-for-signature-studio[bot]",
  reviewBotLogin: "oc-pm-for-signature-studio[bot]",
  trustedOperatorLogins: ["pycabbage"],
  killSwitchKey: "agent_kill_switch",
  killSwitchResumeStateKey: "kill_switch_resume_v1",
  leaseWindowMs: 130 * 60 * 1000,
  deadWorkerStaleWindowMs: 180 * 60 * 1000,
  mergeConflictCooldownMs: 5 * 60 * 1000,
  prReviewRerunCooldownMs: 120 * 1000,
  autoMergeRecheckCooldownMs: 120 * 1000,
  maxLaunchesPerSweep: 20,
  maxDeadWorkerRecoveriesPerTick: 8,
  agentBranchPrefix: "agent/issue-",
  needsOwnerLabel: "needs-owner",
  projectId: "PVT_kwDOFElKxM4Bsk_I",
  statusFieldId: "PVTSSF_lADOFElKxM4Bsk_Izhqygbw",
  statusOptions: {
    Backlog: "f75ad846",
    Ready: "61e4505c",
    "In progress": "47fc9ee4",
    "In review": "df73e18b",
    Done: "98236657",
  } satisfies Record<StatusName, string>,
  runMarker: "<!-- project-bridge:run -->",
  deadWorkerRecoveryMarker: "<!-- project-bridge:run:dead-worker-recovery -->",
  sendbackMarker: "<!-- project-bridge:run:sendback -->",
  llmSendbackMarker: "<!-- project-bridge:run:llm-sendback -->",
  retryMarker: "<!-- project-bridge:run:retry -->",
  mergeConflictMarker: "<!-- project-bridge:run:merge-conflict -->",
  unblockedRetryMarker: "<!-- project-bridge:run:unblocked-retry -->",
  ciFailurePrefix: "<!-- project-bridge:run:ci-failure ",
  requeueMarker: "<!-- project-bridge:requeue-unmerged-pr -->",
  startedMarker: "<!-- harness-v2:status:in-progress -->",
  attemptPrefix: "<!-- harness-v2:attempt:",
  attemptPrOpenedPrefix: "<!-- harness-v2:attempt:pr-opened",
  attemptFailedPrefix: "<!-- harness-v2:attempt:failed",
  pmDecomposedPrefix: "<!-- harness-v2:pm-decomposed",
  restackConflictPrefix: "<!-- harness-v2:restack-conflict ",
  llmReviewMarker: "<!-- harness-v2:llm-review:changes-requested -->",
  circuitBreakerPrefix: "<!-- harness-v2:circuit-breaker ",
  resetCircuitBreakerMarker: "<!-- harness-v2:reset-circuit-breaker -->",
  llmReviewCheckNames: ["LLM Code Review", "Submit LLM Review Verdict", "resolve"],
  nonBlockingCheckPrefixes: ["Deploy PR Worker Preview", "Auto-Merge Gate"],
  autoMergeRecheckPrefix: "<!-- project-bridge:auto-merge:recheck ",
  prReviewRerunPrefix: "<!-- project-bridge:pr-review:rerun ",
  dependabotLogin: "dependabot[bot]",
  dependabotBranchPrefix: "dependabot/",
  dependabotRunPrefix: "<!-- project-bridge:dependabot:run ",
  dependabotRecheckPrefix: "<!-- project-bridge:dependabot:recheck ",
  clientErrorKvPrefix: "client_error_fp_v1:",
  clientErrorWindowPrefix: "client_error_window_v1:",
  clientErrorMarkerPrefix: "<!-- project-bridge:client-error ",
  clientErrorTriageMarker: "<!-- harness-v2:client-error-triage -->",
  clientErrorStatsStart: "<!-- project-bridge:client-error-stats:start -->",
  clientErrorStatsEnd: "<!-- project-bridge:client-error-stats:end -->",
  clientErrorMergedPrefix: "<!-- project-bridge:client-error-merged ",
  clientErrorDuplicatePrefix: "<!-- project-bridge:client-error-duplicate ",
} as const;

const REPO_FULL = `${BRIDGE_CONFIG.owner}/${BRIDGE_CONFIG.repo}`;
const MAX_GRAPHQL_PAGES = 20;
const MAX_REST_PAGES = 10;
export const MAX_MQ_RECHECK_PER_SHA = 1;
const MQ_RECHECK_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const READ_CONCURRENCY = 5;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const CI_FAILURE_COMMENT_RE = /^<!-- project-bridge:run:ci-failure sha=([0-9a-f]{40}) -->$/i;
const PR_REVIEW_RERUN_COMMENT_RE =
  /^<!-- project-bridge:pr-review:rerun pr=#([1-9]\d*) sha=([0-9a-f]{40}) -->$/i;
const AUTO_MERGE_RECHECK_COMMENT_RE =
  /^<!-- project-bridge:auto-merge:recheck pr=#([1-9]\d*) sha=([0-9a-f]{40})(?: source=(dequeued))? -->$/i;
const DEPENDABOT_ALLOWED_FILE_RE =
  /^(?:app\/package(?:-lock)?\.json|lift\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/)*Cargo\.(?:toml|lock))$/;
const CHECK_TIER0 = "Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)";
const CHECK_LLM_REVIEW = "LLM Code Review";
const CHECK_BUILD_ENGINE = "Build Engine & Bundle (Zero-emsdk Cached)";
const ENGINE_E2E_CHECKS = [
  "Tier-1 E2E (smoke-dpr1)",
  "Tier-1 E2E (smoke-dpr2)",
  "Tier-1 E2E (regression-dpr1)",
  "Tier-1 E2E (regression-dpr2)",
  "Tier-1 Perf Gate (L-105)",
] as const;
const APP_E2E_CHECKS = [
  "Tier-1 E2E (smoke-dpr1, Reusing Cached WASM)",
  "Tier-1 E2E (smoke-dpr2, Reusing Cached WASM)",
  "Tier-1 E2E (regression-dpr1, Reusing Cached WASM)",
  "Tier-1 E2E (regression-dpr2, Reusing Cached WASM)",
  "Tier-1 Perf Gate (L-105, Cached WASM)",
] as const;
const INSTALLER_TOOL_FILE_RE = /^tools\/installer-[^/]+\.mjs$/;
const HARNESS_ENGINE_SCRIPT_RE = /^tools\/harness-v2\/(?:run-engine-|extract-).*\.sh$/;
const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const isMatrixPlaceholderCheckName = (name: unknown): boolean => {
  if (typeof name !== "string") return false;
  let pos = 0;
  for (;;) {
    const start = name.indexOf("${{", pos);
    if (start < 0) return false;
    const end = name.indexOf("}}", start + 3);
    if (end < 0) return false;
    const expr = name.slice(start + 3, end).trim();
    if (expr.startsWith("matrix.") && expr.length > 7) return true;
    pos = end + 2;
  }
};
const PM_DECOMPOSED_RE = new RegExp(`^${BRIDGE_CONFIG.pmDecomposedPrefix} prereq=#([1-9]\\d*) -->`);
const RESTACK_CONFLICT_RE = /^<!-- harness-v2:restack-conflict pr=#([1-9]\d*) -->/;
const PULL_HEAD_REF_RE = /^refs\/pull\/([1-9]\d*)\/(?:head|merge)$/;
const LLM_REVIEW_PR_SHA_RE = /PR #(\d+) \(([0-9a-f]{7,40})\)/i;
const LLM_REVIEW_CHANGES_REQUESTED_PREFIX = "<!-- harness-v2:llm-review:changes-requested";
const ATTEMPT_STAGE_TOKEN_RE = /\bstage=([a-z0-9-]+)\b/i;
const ATTEMPT_TIER_SLOW_RE = /\btier[= ]slow\b/i;
const CIRCUIT_BREAKER_MARKER_RE =
  /^<!--\s*harness-v2:circuit-breaker\s+reason=(identical-failure|max-failures|max-changes-requested)\s+count=([1-9]\d*)\s*-->/i;
const PIPELINE_BLOCKED_PREFIX_RE = /^Pipeline blocked(?:\s*\([^)]{0,400}\))?\.?/i;
const MOVED_IN_REVIEW_BOILERPLATE_RE =
  /Moved to In review;\s*change Status to In progress or comment on this issue to send back\.?/gi;
const RUN_URL_BOILERPLATE_RE = /\bRun:\s*https?:[^\s)]+/gi;
const URL_TOKEN_RE = /\bhttps?:[^\s)]+/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?\b/g;
const CLOCK_TS_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const RUN_ID_RE = /\b(?:runs?|jobs?)[#:/ ]+\d+\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const SHA40_TOKEN_RE = /\b[0-9a-f]{40}\b/gi;
const HEX_TOKEN_RE = /\b[0-9a-f]{7,40}\b/gi;
const DURATION_TOKEN_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi;
const FILE_LINE_COL_RE = /:(\d+)(?::(\d+))?\b/g;
const NOT_OK_NUM_RE = /\bnot ok \d+\b/gi;
const TRUNC_DIAG_LINE_RE = /^\.\.\.\s*\(earlier output truncated\)$/i;
const DIFF_REVIEW_PASS_LINE_RE = /^##\s*Harness V2 Independent Diff Review:\s*PASS\b/i;
const PRIMARY_DIAG_LINE_RE =
  /^(?:engine stop:|judge:|run:|\[err\]|##\[error\]|[×✖]\s|error(?:\[E\d+\])?:|FAIL\b|FAILED\b|BLOCKED\b|not ok\b|AssertionError|FATAL:|panicked at|SyntaxError:|TypeError:|ReferenceError:|RangeError:|ENOENT:|ECONNREFUSED)|\b(?:fatal\s+error:|error(?:\[E\d+\])?:\s+(?!null\b|none\b|false\b|0\b)|error TS\d+|FAIL|FAILED|BLOCKED|VIOLATION|AssertionError|timed out|not ok \d+|did not reach|Format issues found|Found [1-9]\d* (?:warnings?|errors?))/i;
const LLM_REVIEW_CHECK_NAME_SET = new Set<string>(
  BRIDGE_CONFIG.llmReviewCheckNames.map((name) => name.toLowerCase()),
);
const FATAL_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "cancelled",
  "stale",
]);
const isNonBlockingCheckRun = (name: unknown): boolean =>
  typeof name === "string" &&
  BRIDGE_CONFIG.nonBlockingCheckPrefixes.some((prefix) => name.startsWith(prefix));
const isAutoMergeGateCheckRun = (name: unknown): boolean =>
  typeof name === "string" && name.startsWith("Auto-Merge Gate");
const isCodeqlCheckRun = (name: unknown): boolean =>
  typeof name === "string" &&
  (name.toLowerCase() === "codeql" || name.toLowerCase().startsWith("analyze ("));
const checkRunAppSlug = (r?: CheckRunSummary): string | null => {
  const slug = r?.app?.slug ?? r?.checkSuite?.app?.slug;
  return typeof slug === "string" && slug.length > 0 ? slug.toLowerCase() : null;
};
const isLlmReviewCheckRun = (name: unknown, appSlug?: string | null): boolean =>
  typeof name === "string" &&
  LLM_REVIEW_CHECK_NAME_SET.has(name.toLowerCase()) &&
  Boolean(appSlug && appSlug.toLowerCase() === "github-actions");
const isCancelledMatrixPlaceholder = (r: CheckRunSummary): boolean =>
  typeof r.conclusion === "string" &&
  r.conclusion.toLowerCase() === "cancelled" &&
  isMatrixPlaceholderCheckName(r.name);
const isCheckRunPending = (r: CheckRunSummary): boolean =>
  typeof r.status === "string"
    ? r.status.toLowerCase() !== "completed"
    : r.conclusion === null || r.conclusion === undefined;
const MAX_SCHEDULED_SUBREQUESTS = 40;
const LAUNCH_HEADROOM_SUBREQUESTS = 4;
const RESUME_RESERVED_SUBREQUESTS = 18;
export const MAX_RESUME_TICKS = 10;
export const MAX_IDENTICAL_FAILURES = 4;
export const MAX_SUBSTANTIVE_FAILURES = 15;
export const MAX_CHANGES_REQUESTED = 12;

export const RULES: readonly Rule[] = [
  {
    name: "project-ready-start",
    event: "projects_v2_item",
    action: "edited",
    match: {
      "projects_v2_item.project_node_id": BRIDGE_CONFIG.projectId,
      "projects_v2_item.content_type": "Issue",
      "projects_v2_item.archived_at": null,
      "changes.field_value.field_node_id": BRIDGE_CONFIG.statusFieldId,
      "changes.field_value.to.id": BRIDGE_CONFIG.statusOptions.Ready,
      "changes.field_value.from.id": { not: BRIDGE_CONFIG.statusOptions.Ready },
      "sender.login": { not: BRIDGE_CONFIG.botLogin },
    },
    run: [{ kind: "trigger-agent", body: BRIDGE_CONFIG.runMarker, requireReadyTask: true }],
  },
  {
    name: "project-in-progress-sendback",
    event: "projects_v2_item",
    action: "edited",
    match: {
      "projects_v2_item.project_node_id": BRIDGE_CONFIG.projectId,
      "projects_v2_item.content_type": "Issue",
      "projects_v2_item.archived_at": null,
      "changes.field_value.field_node_id": BRIDGE_CONFIG.statusFieldId,
      "changes.field_value.to.id": BRIDGE_CONFIG.statusOptions["In progress"],
      "changes.field_value.from.id": { not: BRIDGE_CONFIG.statusOptions["In progress"] },
      "sender.login": { not: BRIDGE_CONFIG.botLogin },
    },
    run: [
      {
        kind: "trigger-agent",
        body: BRIDGE_CONFIG.sendbackMarker,
        requireEligibleTask: true,
      },
    ],
  },
  {
    name: "issue-comment-sendback",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "issue.state": "open",
      "sender.type": { not: "Bot" },
      "sender.login": BRIDGE_CONFIG.trustedOperatorLogins,
      "comment.user.type": { not: "Bot" },
      "comment.user.login": BRIDGE_CONFIG.trustedOperatorLogins,
    },
    run: [{ kind: "sendback-if-in-review", body: BRIDGE_CONFIG.sendbackMarker }],
  },
  {
    name: "llm-review-sendback",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "issue.state": "open",
      "sender.login": BRIDGE_CONFIG.reviewBotLogin,
      "comment.body": { startsWith: BRIDGE_CONFIG.llmReviewMarker },
    },
    run: [
      {
        kind: "sendback-if-in-review",
        body: BRIDGE_CONFIG.llmSendbackMarker,
        allowInProgress: true,
      },
    ],
  },
  {
    name: "agent-started-in-progress",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "sender.login": BRIDGE_CONFIG.workerBotLogin,
      "comment.body": { startsWith: BRIDGE_CONFIG.startedMarker },
    },
    run: [{ kind: "set-status", status: "In progress", onlyIfLatestStart: true }],
  },
  {
    name: "agent-finished-in-review",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "sender.login": BRIDGE_CONFIG.workerBotLogin,
      "comment.body": { startsWith: BRIDGE_CONFIG.attemptPrefix },
    },
    run: [
      {
        kind: "set-status",
        status: "In review",
        preserveBlockedBacklog: true,
        readyOnKillSwitchFailure: true,
      },
      { kind: "flush-pending-llm-sendback", body: BRIDGE_CONFIG.llmSendbackMarker },
    ],
  },
  {
    name: "agent-failed-auto-retry",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "issue.state": "open",
      "sender.login": BRIDGE_CONFIG.workerBotLogin,
      "comment.body": { startsWith: BRIDGE_CONFIG.attemptFailedPrefix },
    },
    run: [{ kind: "auto-retry-failed", body: BRIDGE_CONFIG.retryMarker }],
  },
  {
    name: "issue-closed-unblock-ready",
    event: "issues",
    action: "closed",
    match: {
      "repository.full_name": REPO_FULL,
    },
    run: [
      { kind: "set-status", status: "Done" },
      { kind: "unblock-ready", body: BRIDGE_CONFIG.runMarker },
      { kind: "sweep-unblocked", body: BRIDGE_CONFIG.runMarker },
    ],
  },
  {
    name: "dependabot-pr-open-sync",
    event: "pull_request",
    action: ["opened", "synchronize", "reopened", "ready_for_review"],
    match: {
      "pull_request.state": "open",
      "pull_request.draft": false,
      "pull_request.user.login": BRIDGE_CONFIG.dependabotLogin,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
      "pull_request.base.ref": "main",
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [{ kind: "trigger-dependabot", mode: "run" }],
  },
  {
    name: "dependabot-check-suite-recheck",
    event: "check_suite",
    action: "completed",
    match: {
      "repository.full_name": REPO_FULL,
      "check_suite.app.slug": ["github-actions", "github-advanced-security"],
      "check_suite.conclusion": "success",
      "check_suite.head_branch": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
    },
    run: [{ kind: "trigger-dependabot", mode: "recheck" }],
  },
  {
    name: "dependabot-codeql-neutral-recheck",
    event: "check_suite",
    action: "completed",
    match: {
      "repository.full_name": REPO_FULL,
      "check_suite.app.slug": "github-advanced-security",
      "check_suite.conclusion": "neutral",
      "check_suite.head_branch": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
    },
    run: [{ kind: "trigger-dependabot", mode: "recheck" }],
  },
  {
    name: "dependabot-check-suite-failure-disarm",
    event: "check_suite",
    action: "completed",
    match: {
      "repository.full_name": REPO_FULL,
      "check_suite.app.slug": ["github-actions", "github-advanced-security"],
      "check_suite.conclusion": [
        "failure",
        "timed_out",
        "action_required",
        "startup_failure",
        "cancelled",
        "stale",
      ],
      "check_suite.head_branch": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
    },
    run: [{ kind: "trigger-dependabot", mode: "disarm" }],
  },
  {
    name: "dependabot-pr-dequeued",
    event: "pull_request",
    action: "dequeued",
    match: {
      "repository.full_name": REPO_FULL,
      reason: { not: "MANUAL" },
      "pull_request.state": "open",
      "pull_request.merged": false,
      "pull_request.user.login": BRIDGE_CONFIG.dependabotLogin,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
      "pull_request.base.ref": "main",
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [{ kind: "trigger-dependabot", mode: "dequeued" }],
  },
  {
    name: "issue-opened-autostart",
    event: "issues",
    action: ["opened", "typed", "reopened"],
    match: {
      "repository.full_name": REPO_FULL,
      "issue.state": "open",
      "issue.type.name": "Task",
      "sender.type": { not: "Bot" },
      "sender.login": BRIDGE_CONFIG.trustedOperatorLogins,
      "issue.user.type": { not: "Bot" },
      "issue.user.login": BRIDGE_CONFIG.trustedOperatorLogins,
    },
    run: [{ kind: "autostart-opened-issue", body: BRIDGE_CONFIG.runMarker }],
  },
  {
    name: "agent-pr-dequeued-recovery",
    event: "pull_request",
    action: "dequeued",
    match: {
      "repository.full_name": REPO_FULL,
      reason: { not: "MANUAL" },
      "pull_request.state": "open",
      "pull_request.merged": false,
      "pull_request.user.type": "Bot",
      "pull_request.user.login": BRIDGE_CONFIG.workerBotLogin,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.agentBranchPrefix },
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [{ kind: "recover-merge-conflict", body: BRIDGE_CONFIG.mergeConflictMarker }],
  },
  {
    name: "agent-pr-closed-unmerged-recovery",
    event: "pull_request",
    action: "closed",
    match: {
      "repository.full_name": REPO_FULL,
      "pull_request.merged": false,
      "pull_request.user.type": "Bot",
      "pull_request.user.login": BRIDGE_CONFIG.workerBotLogin,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.agentBranchPrefix },
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [
      { kind: "requeue-unmerged-pr-issue" },
      { kind: "sweep-unblocked", body: BRIDGE_CONFIG.runMarker },
    ],
  },
  {
    name: "agent-ci-failure-recovery",
    event: "check_suite",
    action: "completed",
    match: {
      "repository.full_name": REPO_FULL,
      "check_suite.app.slug": ["github-actions", "github-advanced-security"],
      "check_suite.conclusion": [
        "failure",
        "timed_out",
        "action_required",
        "startup_failure",
        "cancelled",
        "stale",
      ],
      "check_suite.head_branch": {
        startsWithAny: [BRIDGE_CONFIG.agentBranchPrefix, "refs/pull/"],
      },
    },
    run: [{ kind: "recover-ci-failure" }],
  },
  {
    name: "main-push-sweep",
    event: "push",
    match: {
      "repository.full_name": REPO_FULL,
      ref: "refs/heads/main",
    },
    run: [{ kind: "sweep-unblocked", body: BRIDGE_CONFIG.runMarker }],
  },
  {
    name: "agent-codeql-automerge-recheck",
    event: "check_suite",
    action: "completed",
    match: {
      "repository.full_name": REPO_FULL,
      "check_suite.app.slug": ["github-advanced-security", "github-actions"],
      "check_suite.conclusion": "success",
      "check_suite.head_branch": {
        startsWithAny: [BRIDGE_CONFIG.agentBranchPrefix, "refs/pull/"],
      },
    },
    run: [{ kind: "recheck-agent-auto-merge" }],
  },
  {
    name: "agent-restack-conflict-recovery",
    event: "issue_comment",
    action: "created",
    match: {
      "repository.full_name": REPO_FULL,
      "issue.pull_request": undefined,
      "issue.state": "open",
      "sender.login": BRIDGE_CONFIG.workerBotLogin,
      "comment.body": { startsWith: BRIDGE_CONFIG.restackConflictPrefix },
    },
    run: [{ kind: "recover-merge-conflict", body: BRIDGE_CONFIG.mergeConflictMarker }],
  },
  {
    name: "agent-pr-opened-closed-issue-guard",
    event: "pull_request",
    action: ["opened", "reopened"],
    match: {
      "repository.full_name": REPO_FULL,
      "pull_request.state": "open",
      "pull_request.user.type": "Bot",
      "pull_request.user.login": BRIDGE_CONFIG.workerBotLogin,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.agentBranchPrefix },
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [{ kind: "close-orphan-pr-if-issue-closed" }],
  },
];

const API_BASE = "https://api.github.com";
const PKCS8_RSA_PREFIX = new Uint8Array([
  0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

const getPath = (obj: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((acc, key) => {
    if (acc !== null && typeof acc === "object") return (acc as Payload)[key];
    return undefined;
  }, obj);

const matchPredicate = (actual: unknown, expected: MatchPredicate): boolean => {
  if (Array.isArray(expected)) return expected.includes(actual);
  if (expected !== null && typeof expected === "object") {
    if ("startsWith" in expected)
      return typeof actual === "string" && actual.startsWith(expected.startsWith);
    if ("startsWithAny" in expected) {
      return (
        typeof actual === "string" &&
        expected.startsWithAny.some((prefix) => actual.startsWith(prefix))
      );
    }
    if ("not" in expected) return actual !== expected.not;
  }
  return actual === expected;
};

export const matchRules = (event: string, payload: Payload): readonly Rule[] => {
  const repoFull = getPath(payload, "repository.full_name");
  if (typeof repoFull === "string" && repoFull !== REPO_FULL) return [];
  const action = getPath(payload, "action");
  return RULES.filter((rule) => {
    if (rule.event !== event) return false;
    if (rule.action !== undefined) {
      const actions = Array.isArray(rule.action) ? rule.action : [rule.action];
      if (typeof action !== "string" || !actions.includes(action)) return false;
    }
    return Object.entries(rule.match).every(([path, pred]) =>
      matchPredicate(getPath(payload, path), pred),
    );
  });
};

export const isKillSwitchEnabled = async (
  env: Pick<Bindings, "KILL_SWITCH_KV">,
): Promise<boolean> => {
  if (!env.KILL_SWITCH_KV) {
    console.error(JSON.stringify({ kind: "kill-switch", reason: "missing-binding" }));
    return true;
  }
  try {
    const raw = await env.KILL_SWITCH_KV.get(BRIDGE_CONFIG.killSwitchKey);
    if (raw === null || raw === undefined) return false;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "off") return false;
    if (normalized !== "on") {
      console.warn(JSON.stringify({ kind: "kill-switch", reason: "unknown-value" }));
    }
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({ kind: "kill-switch", reason: "read-error", error: errorMessage(err) }),
    );
    return true;
  }
};

const parseKillSwitchResumeState = (raw: string | null): KillSwitchResumeState | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<KillSwitchResumeState>;
    if (
      (parsed.lastSeen === "on" || parsed.lastSeen === "off") &&
      typeof parsed.resumePending === "boolean" &&
      typeof parsed.updatedAt === "string"
    ) {
      const resumeTicks =
        typeof parsed.resumeTicks === "number" &&
        Number.isFinite(parsed.resumeTicks) &&
        parsed.resumeTicks >= 0
          ? Math.floor(parsed.resumeTicks)
          : undefined;
      const unprocessedCount =
        typeof parsed.unprocessedCount === "number" &&
        Number.isFinite(parsed.unprocessedCount) &&
        parsed.unprocessedCount >= 0
          ? Math.floor(parsed.unprocessedCount)
          : undefined;
      return {
        lastSeen: parsed.lastSeen,
        resumePending: parsed.resumePending,
        ...(resumeTicks !== undefined ? { resumeTicks } : {}),
        ...(unprocessedCount !== undefined ? { unprocessedCount } : {}),
        updatedAt: parsed.updatedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
};

export const readKillSwitchResumeState = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
): Promise<KillSwitchResumeState | null> => {
  if (!env.BRIDGE_STATE_KV) return null;
  try {
    const raw = await env.BRIDGE_STATE_KV.get(BRIDGE_CONFIG.killSwitchResumeStateKey);
    return parseKillSwitchResumeState(raw);
  } catch (err) {
    console.error(
      JSON.stringify({
        kind: "kill-switch-resume-state",
        op: "read",
        error: errorMessage(err),
      }),
    );
    return null;
  }
};

const writeKillSwitchResumeState = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  next: KillSwitchResumeState,
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) return false;
  try {
    await env.BRIDGE_STATE_KV.put(BRIDGE_CONFIG.killSwitchResumeStateKey, JSON.stringify(next));
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({
        kind: "kill-switch-resume-state",
        op: "write",
        error: errorMessage(err),
      }),
    );
    return false;
  }
};

const markKillSwitchResumePending = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  nowMs = Date.now(),
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) {
    console.error(JSON.stringify({ level: "error", kind: "bridge-state-kv-unbound" }));
    return false;
  }
  const current = await readKillSwitchResumeState(env);
  if (
    current?.lastSeen === "on" &&
    current.resumePending === true &&
    (current.resumeTicks ?? 0) === 0
  ) {
    return false;
  }
  return writeKillSwitchResumeState(env, {
    lastSeen: "on",
    resumePending: true,
    resumeTicks: 0,
    updatedAt: new Date(nowMs).toISOString(),
  });
};

export const parseAgentIssueNumber = (ref: unknown): number | null => {
  if (typeof ref !== "string" || !ref.startsWith(BRIDGE_CONFIG.agentBranchPrefix)) return null;
  const suffix = ref.slice(BRIDGE_CONFIG.agentBranchPrefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return null;
  return Number.parseInt(suffix, 10);
};

const derLen = (len: number): Uint8Array => {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
};

const concatBytes = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const toBase64Url = (input: Uint8Array | string): string => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
};

export const pemToPkcs8 = (pem: string): ArrayBuffer => {
  const normalized = pem.replace(/\\n/g, "\n");
  const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
  const body = normalized.replace(/-----[^-]+-----|\s+/g, "");
  const raw = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!isPkcs1) return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const octet = concatBytes(new Uint8Array([0x04]), derLen(raw.length), raw);
  const seqBody = concatBytes(PKCS8_RSA_PREFIX, octet);
  const full = concatBytes(new Uint8Array([0x30]), derLen(seqBody.length), seqBody);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
};

export const verifySignature = async (
  secret: string,
  body: string,
  header: string | undefined,
): Promise<boolean> => {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const hex = header.slice(7);
  if (hex.length !== 64 || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const sig = new Uint8Array(32);
  for (let i = 0; i < 32; i++) sig[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(body));
};

export const signAppJwt = async (
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> => {
  const header = toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = toBase64Url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`;
};

const ghHeaders = (token: string): Record<string, string> => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "User-Agent": "signature-studio-project-bridge",
  "X-GitHub-Api-Version": "2026-03-10",
});

const TRANSIENT_HTTP_STATUSES = new Set([499, 500, 502, 503, 504]);
const IDEMPOTENT_HTTP_METHODS = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE"]);
export const GH_RETRY_DELAYS_MS = [250, 750, 1500] as const;
export const WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS = [15_000, 30_000, 60_000] as const;
const POST_COMMENT_DEDUPE_SKEW_MS = 10_000;
const MERGEABLE_SETTLE_DELAY_MS = 400;
const CHECK_SUITE_SETTLE_DELAYS_MS = [1500, 3000] as const;
const TRANSIENT_GRAPHQL_ERROR_RE =
  /Something went wrong while executing your query|Internal server error|timed out|Please try again|service unavailable/i;
const TRANSIENT_JSON_SYNTAX_ERROR_RE =
  /unexpected end of json|unexpected eof|unterminated string in json|end of data while reading|expected ['",}[\]]+ (?:or ['",}[\]]+ )?after .* in json/i;
const TRANSIENT_NETWORK_ERROR_RE =
  /fetch failed|failed to fetch|networkerror|network error|network connection lost|connection reset|connection refused|econnreset|econnrefused|etimedout|eai_again|epipe|socket hang up|unexpected end of json input|unexpected eof|tls handshake|dns lookup/i;

export const bridgeRuntime = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

class GhHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

class GhGraphqlError extends Error {
  readonly transient: boolean;

  constructor(message: string, transient: boolean) {
    super(message);
    this.transient = transient;
  }
}

export class ProjectStatusUpdateError extends Error {
  readonly itemId: string;
  readonly itemCreated: boolean;
  readonly cause: unknown;

  constructor(itemId: string, itemCreated: boolean, cause: unknown) {
    super(errorMessage(cause));
    this.name = "ProjectStatusUpdateError";
    this.itemId = itemId;
    this.itemCreated = itemCreated;
    this.cause = cause;
  }
}

export const isTransientGitHubError = (err: unknown): boolean => {
  if (err instanceof ProjectStatusUpdateError) return isTransientGitHubError(err.cause);
  if (err instanceof GhHttpError) return TRANSIENT_HTTP_STATUSES.has(err.status);
  if (err instanceof GhGraphqlError) return err.transient;
  if (err instanceof SyntaxError) return TRANSIENT_JSON_SYNTAX_ERROR_RE.test(err.message);
  return err instanceof Error && TRANSIENT_NETWORK_ERROR_RE.test(err.message);
};

const isMissingIssueHttpError = (err: unknown): boolean =>
  err instanceof GhHttpError && (err.status === 404 || err.status === 410);

const TRANSIENT_ERROR_RESULTS = new WeakSet<Record<string, unknown>>();

const markTransientErrorResult = <T extends Record<string, unknown>>(entry: T): T => {
  TRANSIENT_ERROR_RESULTS.add(entry);
  return entry;
};

const isTransientErrorResult = (entry: Record<string, unknown>): boolean =>
  TRANSIENT_ERROR_RESULTS.has(entry);

const sleepMs = (ms: number): Promise<void> => bridgeRuntime.sleep(ms);

const retryDelayMs = (attempt: number): number => {
  const baseDelay =
    GH_RETRY_DELAYS_MS[attempt] ?? GH_RETRY_DELAYS_MS[GH_RETRY_DELAYS_MS.length - 1] ?? 1500;
  return baseDelay + Math.floor(Math.random() * 100);
};

const canRetryAttempt = (attempt: number, counter?: SubrequestCounter): boolean =>
  attempt < GH_RETRY_DELAYS_MS.length &&
  (counter?.limit === undefined || counter.used < counter.limit);

const hasAbsentOrPartialGraphqlData = (data: unknown, depth = 0): boolean => {
  if (data === null || data === undefined) return true;
  if (typeof data !== "object") return false;
  if (depth >= 4) return false;
  if (Array.isArray(data)) {
    return data.some((item) => item === null || item === undefined);
  }
  const values = Object.values(data as Record<string, unknown>);
  if (values.length === 0) return true;
  return values.some((v) => hasAbsentOrPartialGraphqlData(v, depth + 1));
};

const ghRest = async <T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  counter?: SubrequestCounter,
  allowRetry = IDEMPOTENT_HTTP_METHODS.has(method.toUpperCase()),
): Promise<T> => {
  const url = `${API_BASE}${path}`;
  const init: RequestInit = {
    method,
    headers: ghHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const maxRetries = allowRetry ? GH_RETRY_DELAYS_MS.length : 0;
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0 && counter) counter.used++;
    try {
      const res = await fetch(url, init);
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        if (
          allowRetry &&
          TRANSIENT_HTTP_STATUSES.has(res.status) &&
          canRetryAttempt(attempt, counter)
        ) {
          const delayMs = retryDelayMs(attempt);
          console.warn(
            JSON.stringify({
              kind: "gh-transient-retry",
              attempt: attempt + 1,
              status: res.status,
              delayMs,
              error: errText.slice(0, 200),
            }),
          );
          await sleepMs(delayMs);
          continue;
        }
        throw new GhHttpError(
          `GitHub REST ${method} ${path} failed (${res.status}): ${errText}`,
          res.status,
        );
      }
      return (await res.json()) as T;
    } catch (err) {
      lastError = err;
      const retryable =
        allowRetry &&
        !(err instanceof GhHttpError) &&
        isTransientGitHubError(err) &&
        canRetryAttempt(attempt, counter);
      if (!retryable) {
        throw err;
      }
      const delayMs = retryDelayMs(attempt);
      console.warn(
        JSON.stringify({
          kind: "gh-transient-retry",
          attempt: attempt + 1,
          delayMs,
          error: errorMessage(err).slice(0, 200),
        }),
      );
      await sleepMs(delayMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

const ghGraphql = async <T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  counter?: SubrequestCounter,
): Promise<T> => {
  const url = `${API_BASE}/graphql`;
  const init: RequestInit = {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ query, variables }),
  };
  let lastError: unknown;
  for (let attempt = 0; attempt <= GH_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0 && counter) counter.used++;
    try {
      const res = await fetch(url, init);
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        if (TRANSIENT_HTTP_STATUSES.has(res.status) && canRetryAttempt(attempt, counter)) {
          const delayMs = retryDelayMs(attempt);
          console.warn(
            JSON.stringify({
              kind: "gh-transient-retry",
              attempt: attempt + 1,
              status: res.status,
              delayMs,
              error: errText.slice(0, 200),
            }),
          );
          await sleepMs(delayMs);
          continue;
        }
        throw new GhHttpError(`GitHub GraphQL failed (${res.status}): ${errText}`, res.status);
      }
      const json = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> } | null;
      if (!json || typeof json !== "object") {
        throw new SyntaxError("Empty GitHub GraphQL JSON response");
      }
      if (Array.isArray(json.errors) && json.errors.length > 0) {
        const msg = json.errors.map((e) => String(e?.message ?? "")).join("; ");
        const transient =
          hasAbsentOrPartialGraphqlData(json.data) &&
          json.errors.every(
            (e) => typeof e?.message === "string" && TRANSIENT_GRAPHQL_ERROR_RE.test(e.message),
          );
        if (transient && canRetryAttempt(attempt, counter)) {
          const delayMs = retryDelayMs(attempt);
          console.warn(
            JSON.stringify({
              kind: "gh-transient-retry",
              attempt: attempt + 1,
              status: res.status,
              graphql: true,
              delayMs,
              error: msg.slice(0, 200),
            }),
          );
          await sleepMs(delayMs);
          continue;
        }
        throw new GhGraphqlError(msg, transient);
      }
      return json.data as T;
    } catch (err) {
      lastError = err;
      const retryable =
        !(err instanceof GhHttpError) &&
        !(err instanceof GhGraphqlError) &&
        isTransientGitHubError(err) &&
        canRetryAttempt(attempt, counter);
      if (!retryable) {
        throw err;
      }
      const delayMs = retryDelayMs(attempt);
      console.warn(
        JSON.stringify({
          kind: "gh-transient-retry",
          attempt: attempt + 1,
          graphql: true,
          delayMs,
          error: errorMessage(err).slice(0, 200),
        }),
      );
      await sleepMs(delayMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

const mintInstallationToken = async (
  env: Bindings,
  counter?: SubrequestCounter,
): Promise<string> => {
  const jwt = await signAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const data = await ghRest<{ token: string }>(
    jwt,
    "POST",
    `/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
    undefined,
    counter,
    true,
  );
  return data.token;
};

const resolveIssueTarget = async (
  token: string,
  payload: Payload,
): Promise<{ number: number; nodeId: string; open: boolean } | null> => {
  const directNum = getPath(payload, "issue.number");
  const directNode = getPath(payload, "issue.node_id");
  if (typeof directNum === "number" && typeof directNode === "string") {
    return {
      number: directNum,
      nodeId: directNode,
      open: getPath(payload, "issue.state") === "open",
    };
  }
  const contentNodeId = getPath(payload, "projects_v2_item.content_node_id");
  if (typeof contentNodeId === "string") {
    const data = await ghGraphql<{
      node: {
        number?: number;
        id?: string;
        state?: string;
        repository?: { nameWithOwner: string };
      } | null;
    }>(
      token,
      "query($id: ID!) { node(id: $id) { ... on Issue { id number state repository { nameWithOwner } } } }",
      { id: contentNodeId },
    );
    const n = data.node;
    if (!n?.id || typeof n.number !== "number" || n.repository?.nameWithOwner !== REPO_FULL)
      return null;
    return { number: n.number, nodeId: n.id, open: n.state === "OPEN" };
  }
  return null;
};

export const setProjectStatus = async (
  token: string,
  contentNodeId: string,
  status: StatusName,
  existingItemId?: string,
  counter?: SubrequestCounter,
  authoritativeOptionId?: string | null,
  knownItemIds?: Map<string, string>,
): Promise<string> => {
  const cachedItemId = knownItemIds?.get(contentNodeId);
  const resolvedExistingItemId =
    typeof existingItemId === "string" && existingItemId.length > 0
      ? existingItemId
      : typeof cachedItemId === "string" && cachedItemId.length > 0
        ? cachedItemId
        : undefined;
  const hasExistingItemId = resolvedExistingItemId !== undefined;
  const targetOptionId = BRIDGE_CONFIG.statusOptions[status];
  if (hasExistingItemId && authoritativeOptionId === targetOptionId) {
    return resolvedExistingItemId;
  }
  const itemId = hasExistingItemId
    ? resolvedExistingItemId
    : (
        await ghGraphql<{ addProjectV2ItemById: { item: { id: string } } }>(
          token,
          "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
          { project: BRIDGE_CONFIG.projectId, content: contentNodeId },
          counter,
        )
      ).addProjectV2ItemById.item.id;
  knownItemIds?.set(contentNodeId, itemId);
  try {
    await ghGraphql<unknown>(
      token,
      "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }",
      {
        project: BRIDGE_CONFIG.projectId,
        item: itemId,
        field: BRIDGE_CONFIG.statusFieldId,
        option: targetOptionId,
      },
      counter,
    );
  } catch (err) {
    throw new ProjectStatusUpdateError(itemId, !hasExistingItemId, err);
  }
  return itemId;
};

type IssueProjectItem = {
  id?: string;
  isArchived?: boolean;
  project?: { id?: string } | null;
  fieldValueByName?: { optionId?: string } | null;
};

type IssueCommentNode = {
  createdAt?: string | null;
  author?: { __typename?: string; login?: string } | null;
  body?: string | null;
};

type IssueLabelNode = {
  name?: string | null;
};

type IssueDetailsNode = {
  id?: string;
  number?: number;
  state?: string;
  updatedAt?: string | null;
  author?: { __typename?: string; login?: string } | null;
  repository?: { nameWithOwner?: string } | null;
  issueType?: { name?: string } | null;
  subIssues?: { totalCount?: number } | null;
  blocking?: { nodes?: Array<{ state?: string } | null> | null } | null;
  labels?: ForwardPage<IssueLabelNode> | null;
  blockedBy?: ForwardPage<{ state?: string }> | null;
  projectItems?: ForwardPage<IssueProjectItem> | null;
  comments?: {
    pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null } | null;
    nodes?: Array<IssueCommentNode | null> | null;
    windowVerified?: boolean;
  } | null;
};

type RunSignalStatus = "none" | "already-triggered" | "unverified-comments";

type NeedsOwnerStatus = "none" | "needs-owner" | "unverified-labels";

type PendingLlmReview = {
  prNumber: number | null;
  shaPrefix: string | null;
};

export type CircuitBreakerReason = "identical-failure" | "max-failures" | "max-changes-requested";

export type CircuitBreakerTrip = {
  reason: CircuitBreakerReason;
  count: number;
  signature?: string;
};

type CommentHydrationMode =
  | "none"
  | "tail"
  | "pm-decomposed"
  | "dead-worker"
  | "run-signal"
  | "full";

type CommentInspection = {
  verified: boolean;
  windowVerified: boolean;
  tailVerified: boolean;
  deadWorkerWindowVerified: boolean;
  pmDecomposedVerified: boolean;
  hasNullNode: boolean;
  hasInvalidTimestamp: boolean;
  earliestCommentMs: number | null;
  hasAnyRunSignal: boolean;
  hasPmDecomposed: boolean;
  leaseActive: boolean;
  latestLeaseStartMs: number | null;
  latestDeadWorkerRecoveryMs: number | null;
  inFlightLease: boolean;
  latestMergeConflictMs: number | null;
  retriedCiFailureShas: ReadonlySet<string>;
  latestPrReviewRerunMs: ReadonlyMap<string, number>;
  latestAutoMergeRecheckMs: ReadonlyMap<string, number>;
  latestDequeuedAutoMergeRecheckMs: ReadonlyMap<string, number>;
  dequeuedAutoMergeRecheckCount: ReadonlyMap<string, number>;
  llmReviewChangesRequestedShas: ReadonlySet<string>;
  pendingLlmReview: PendingLlmReview | null;
  latestWorkerLifecycleKind: "started" | "finished" | null;
  latestFinishedOutcomeKind: "failed" | "pr-opened" | null;
  latestFinishedAtMs: number | null;
  latestAttemptFailedAtMs: number | null;
  latestRetryAtMs: number | null;
  hasRetryAfterLatestFailed: boolean;
  latestBridgeRunAt: number | null;
  latestReviewSendbackAt: number | null;
  latestRequeueAtMs: number | null;
  hasUnhandledAttemptFailed: boolean;
  hasPendingRestackConflict: boolean;
  pendingRestackConflictPr: number | null;
  circuitBreakerActive: boolean;
  circuitBreakerResetPendingResume: boolean;
  latestCircuitBreakerAtMs: number | null;
  circuitBreakerReason: CircuitBreakerReason | null;
  circuitBreakerCount: number;
  substantiveFailureCount: number;
  changesRequestedCount: number;
  consecutiveFailureSignature: string | null;
  consecutiveFailureCount: number;
  slowAttemptSeen: boolean;
};

const PROJECT_ITEMS_NODE_SEL =
  'pageInfo { hasNextPage endCursor } nodes { id isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } }';
const COMMENTS_NODE_SEL =
  "pageInfo { hasPreviousPage startCursor } nodes { createdAt author { __typename login } body }";
const ISSUE_BASE_SEL = `id number state updatedAt author { __typename login } repository { nameWithOwner } issueType { name } subIssues(first: 1) { totalCount } blocking(first: 10) { nodes { state } } projectItems(first: 20) { ${PROJECT_ITEMS_NODE_SEL} }`;
const ISSUE_FIELDS_SELECTION = `${ISSUE_BASE_SEL} labels(first: 50) { pageInfo { hasNextPage endCursor } nodes { name } } blockedBy(first: 50) { pageInfo { hasNextPage endCursor } nodes { state } } comments(last: 100) { ${COMMENTS_NODE_SEL} }`;
const ISSUE_DETAILS_QUERY = `query($id: ID!) { node(id: $id) { ... on Issue { ${ISSUE_FIELDS_SELECTION} } } }`;
const ISSUE_BATCH_DETAILS_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Issue { ${ISSUE_FIELDS_SELECTION} } } }`;
const SWEEP_HYDRATE_BATCH_SIZE = 10;
const RESUME_HYDRATE_BATCH_SIZE = 15;
const ISSUE_BY_NUMBER_QUERY = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { ${ISSUE_FIELDS_SELECTION} } } }`;
const SWEEP_ISSUES_QUERY = `query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${ISSUE_BASE_SEL} } } } }`;
const SWEEP_PRS_QUERY =
  "query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { pullRequests(states: OPEN, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { number isDraft baseRefName headRefName headRefOid headRepository { nameWithOwner } autoMergeRequest { enabledAt } author { __typename login } } } } }";
const RECONCILE_PRS_QUERY =
  "query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { pullRequests(states: OPEN, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { number isDraft headRefName headRefOid baseRefName headRepository { nameWithOwner } mergeable mergeStateStatus autoMergeRequest { enabledAt } author { __typename login } reviews(last: 50) { nodes { author { __typename login } state commit { oid } submittedAt } pageInfo { hasNextPage hasPreviousPage } } commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { databaseId name status conclusion completedAt checkSuite { app { slug } } } } } } } } } } } } }";
const BLOCKED_BY_PAGE_QUERY =
  "query($id: ID!, $after: String) { node(id: $id) { ... on Issue { blockedBy(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { state } } } } }";
const PROJECT_ITEMS_PAGE_QUERY = `query($id: ID!, $after: String) { node(id: $id) { ... on Issue { projectItems(first: 20, after: $after) { ${PROJECT_ITEMS_NODE_SEL} } } } }`;
const LABELS_PAGE_QUERY =
  "query($id: ID!, $after: String) { node(id: $id) { ... on Issue { labels(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { name } } } } }";
const COMMENTS_PAGE_QUERY = `query($id: ID!, $before: String) { node(id: $id) { ... on Issue { comments(last: 100, before: $before) { ${COMMENTS_NODE_SEL} } } } }`;

const getProjectItem = (node: IssueDetailsNode): IssueProjectItem | undefined =>
  node.projectItems?.nodes?.find(
    (entry): entry is IssueProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
  );

type ProjectItemRef = {
  itemId?: string;
  authoritativeOptionId?: string | null;
};

const extractProjectItemRef = (
  issue: IssueDetailsNode | null | undefined,
  writtenStatuses?: ReadonlyMap<string, StatusName>,
  knownItemIds?: ReadonlyMap<string, string>,
): ProjectItemRef => {
  if (!issue) return {};
  const projectItem = getProjectItem(issue);
  if (projectItem?.isArchived === true) return {};
  const fromIssue =
    typeof projectItem?.id === "string" && projectItem.id.length > 0 ? projectItem.id : undefined;
  const fromKnown = issue.id ? knownItemIds?.get(issue.id) : undefined;
  const itemId =
    fromIssue ?? (typeof fromKnown === "string" && fromKnown.length > 0 ? fromKnown : undefined);
  if (!itemId) return {};
  const writtenStatus = issue.id ? writtenStatuses?.get(issue.id) : undefined;
  const authoritativeOptionId =
    writtenStatus !== undefined ? BRIDGE_CONFIG.statusOptions[writtenStatus] : null;
  return { itemId, authoritativeOptionId };
};

export const isLeafTask = (node: IssueDetailsNode): boolean =>
  node.state === "OPEN" &&
  node.repository?.nameWithOwner === REPO_FULL &&
  node.issueType?.name === "Task" &&
  node.subIssues?.totalCount === 0;

export const isIssueUnblocked = (node: IssueDetailsNode): boolean =>
  node.blockedBy?.pageInfo?.hasNextPage === false &&
  Array.isArray(node.blockedBy.nodes) &&
  node.blockedBy.nodes.every((blocker) => blocker?.state === "CLOSED");

export const inspectNeedsOwner = (node: IssueDetailsNode): NeedsOwnerStatus => {
  if (node.labels?.pageInfo?.hasNextPage !== false || !Array.isArray(node.labels.nodes)) {
    return "unverified-labels";
  }
  let hasNullNode = false;
  for (const label of node.labels.nodes) {
    if (label === null) {
      hasNullNode = true;
      continue;
    }
    if (
      typeof label.name === "string" &&
      label.name.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel
    ) {
      return "needs-owner";
    }
  }
  return hasNullNode ? "unverified-labels" : "none";
};

const stripBotSuffix = (login: string): string =>
  login.endsWith("[bot]") ? login.slice(0, -5) : login;

const BRIDGE_BOT_SHORT = stripBotSuffix(BRIDGE_CONFIG.botLogin);
const WORKER_BOT_SHORT = stripBotSuffix(BRIDGE_CONFIG.workerBotLogin);
const REVIEW_BOT_SHORT = stripBotSuffix(BRIDGE_CONFIG.reviewBotLogin);
const DEPENDABOT_SHORT = stripBotSuffix(BRIDGE_CONFIG.dependabotLogin);

export const isWorkerBotRestUser = (
  user: { login?: string; type?: string } | null | undefined,
): boolean => user?.type === "Bot" && user.login === BRIDGE_CONFIG.workerBotLogin;

export const isWorkerBotGraphqlAuthor = (
  author: { __typename?: string | null; login?: string | null } | null | undefined,
): boolean =>
  author?.__typename === "Bot" &&
  typeof author.login === "string" &&
  stripBotSuffix(author.login) === WORKER_BOT_SHORT;

export const isTrustedIssueAuthor = (node: IssueDetailsNode): boolean => {
  const author = node.author;
  if (!author || typeof author.login !== "string") return false;
  if (author.__typename === "User") {
    return (BRIDGE_CONFIG.trustedOperatorLogins as readonly string[]).includes(author.login);
  }
  return isWorkerBotGraphqlAuthor(author);
};

const extractAttemptFailedHeader = (body: string): { header: string; rest: string } | null => {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith(BRIDGE_CONFIG.attemptFailedPrefix)) return null;
  const closeIdx = trimmed.indexOf("-->");
  if (closeIdx < 0) return null;
  return {
    header: trimmed.slice(0, closeIdx),
    rest: trimmed.slice(closeIdx + 3),
  };
};

const extractAttemptFailedStage = (body: string): string | null => {
  const parsed = extractAttemptFailedHeader(body);
  if (!parsed) return null;
  const m = ATTEMPT_STAGE_TOKEN_RE.exec(parsed.header);
  return m?.[1] ? m[1].toLowerCase() : null;
};

const isSlowAttemptHeader = (body: string): boolean => {
  const trimmed = body.trimStart();
  const closeIdx = trimmed.indexOf("-->");
  const head = closeIdx >= 0 ? trimmed.slice(0, closeIdx) : trimmed.slice(0, 200);
  return ATTEMPT_TIER_SLOW_RE.test(head);
};

const extractSectionLines = (body: string, heading: string): string[] => {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inSection = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("### ")) {
      if (inSection) break;
      if (trimmed.toLowerCase() === `### ${heading}`) {
        inSection = true;
      }
      continue;
    }
    if (!inSection) continue;
    if (trimmed.startsWith("```") || trimmed.length === 0) continue;
    if (TRUNC_DIAG_LINE_RE.test(trimmed) || DIFF_REVIEW_PASS_LINE_RE.test(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
};

const normalizeDiagnosticLine = (line: string): string => {
  const normalized = line
    .replace(URL_TOKEN_RE, "<url>")
    .replace(ISO_TS_RE, "")
    .replace(CLOCK_TS_RE, "")
    .replace(RUN_ID_RE, "")
    .replace(HEX_ADDR_RE, "<hex>")
    .replace(SHA40_TOKEN_RE, "<sha>")
    .replace(HEX_TOKEN_RE, (token) => (/\d/.test(token) && /[a-f]/i.test(token) ? "<sha>" : token))
    .replace(DURATION_TOKEN_RE, "<dur>")
    .replace(FILE_LINE_COL_RE, ":<line>")
    .replace(NOT_OK_NUM_RE, "not ok <n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 200);
  return /[a-z0-9]{3,}/.test(normalized) ? normalized : "";
};

export const extractFailureSignature = (body: string): string => {
  if (typeof body !== "string" || body.trim().length === 0) return "";
  const parsedHeader = extractAttemptFailedHeader(body);
  const stage = parsedHeader
    ? (ATTEMPT_STAGE_TOKEN_RE.exec(parsedHeader.header)?.[1]?.toLowerCase() ?? null)
    : null;
  const judgeLines = extractSectionLines(body, "judge.txt");
  const diffLines = extractSectionLines(body, "diff-review.md");
  let candidates =
    stage === "diff-review"
      ? diffLines.length > 0
        ? diffLines
        : judgeLines
      : judgeLines.length > 0
        ? judgeLines
        : diffLines;
  if (candidates.length === 0) {
    const rawRest = (parsedHeader ? parsedHeader.rest : body).replace(/\r\n?/g, "\n").trimStart();
    const stripped = rawRest
      .replace(PIPELINE_BLOCKED_PREFIX_RE, "")
      .replace(MOVED_IN_REVIEW_BOILERPLATE_RE, "")
      .replace(RUN_URL_BOILERPLATE_RE, "");
    candidates = stripped
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !line.startsWith("```") &&
          !TRUNC_DIAG_LINE_RE.test(line) &&
          !DIFF_REVIEW_PASS_LINE_RE.test(line),
      );
  }
  if (candidates.length === 0) return "";
  const primary = candidates.find((line) => PRIMARY_DIAG_LINE_RE.test(line)) ?? candidates[0];
  return primary ? normalizeDiagnosticLine(primary) : "";
};

export const evaluateCircuitBreakerTrip = (
  comments: Pick<
    CommentInspection,
    | "consecutiveFailureSignature"
    | "consecutiveFailureCount"
    | "substantiveFailureCount"
    | "changesRequestedCount"
    | "slowAttemptSeen"
  >,
): CircuitBreakerTrip | null => {
  if (
    comments.consecutiveFailureSignature !== null &&
    comments.consecutiveFailureSignature.length > 0 &&
    (comments.consecutiveFailureCount > MAX_IDENTICAL_FAILURES ||
      (comments.consecutiveFailureCount >= MAX_IDENTICAL_FAILURES && comments.slowAttemptSeen))
  ) {
    return {
      reason: "identical-failure",
      count: comments.consecutiveFailureCount,
      signature: comments.consecutiveFailureSignature,
    };
  }
  if (comments.substantiveFailureCount >= MAX_SUBSTANTIVE_FAILURES) {
    return {
      reason: "max-failures",
      count: comments.substantiveFailureCount,
    };
  }
  if (comments.changesRequestedCount >= MAX_CHANGES_REQUESTED) {
    return {
      reason: "max-changes-requested",
      count: comments.changesRequestedCount,
    };
  }
  return null;
};

export const buildCircuitBreakerComment = (trip: CircuitBreakerTrip): string => {
  const marker = `${BRIDGE_CONFIG.circuitBreakerPrefix}reason=${trip.reason} count=${trip.count} -->`;
  const resetHint =
    "Moved to Backlog. An unblock (`unblocked-retry`) or a trusted operator comment on this issue resets the circuit breaker.";
  if (trip.reason === "identical-failure") {
    const safeSig = (trip.signature ?? "")
      .replace(/[<>`@\r\n[\]()]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    return `${marker} Automatic retries halted after ${trip.count} consecutive identical failures${safeSig ? ` (\`${safeSig}\`)` : ""}. ${resetHint}`;
  }
  if (trip.reason === "max-changes-requested") {
    return `${marker} Automatic retries halted after ${trip.count} LLM review CHANGES_REQUESTED cycles since the latest reset. ${resetHint}`;
  }
  return `${marker} Automatic retries halted after ${trip.count} substantive failures since the latest reset. ${resetHint}`;
};

export const inspectIssueComments = (
  node: IssueDetailsNode,
  nowMs = Date.now(),
): CommentInspection => {
  const hasPage =
    node.comments?.pageInfo?.hasPreviousPage === false && Array.isArray(node.comments.nodes);
  const nodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : [];
  let hasNullNode = false;
  let hasInvalidTimestamp = false;
  let earliestCommentMs: number | null = null;
  let hasAnyRunSignal = false;
  let hasPmDecomposed = false;
  let pmDecomposedResolved = false;
  let attemptLifecycleResolved = false;
  let leaseActive = false;
  let latestLeaseStartMs: number | null = null;
  let latestDeadWorkerRecoveryMs: number | null = null;
  let latestMergeConflictMs: number | null = null;
  let latestAttemptFailedAtMs: number | null = null;
  let latestRetryAtMs: number | null = null;
  let hasRetryAfterLatestFailed = false;
  let latestBridgeRunAt: number | null = null;
  let latestReviewSendbackAt: number | null = null;
  let latestRequeueAtMs: number | null = null;
  let hasUnhandledAttemptFailed = false;
  let hasPendingRestackConflict = false;
  let pendingRestackConflictPr: number | null = null;
  let pendingLlmReview: PendingLlmReview | null = null;
  let pendingLlmUnrelatedRun = false;
  let latestWorkerLifecycleKind: "started" | "finished" | null = null;
  let latestFinishedOutcomeKind: "failed" | "pr-opened" | null = null;
  let latestFinishedAtMs: number | null = null;
  let circuitBreakerActive = false;
  let circuitBreakerResetPendingResume = false;
  let latestCircuitBreakerAtMs: number | null = null;
  let circuitBreakerReason: CircuitBreakerReason | null = null;
  let circuitBreakerCount = 0;
  let substantiveFailureCount = 0;
  let changesRequestedCount = 0;
  let consecutiveFailureSignature: string | null = null;
  let consecutiveFailureCount = 0;
  let slowAttemptSeen = false;
  let activeMergeConflict = false;
  const seenChangesRequestedShas = new Set<string>();
  const retriedCiFailureShas = new Set<string>();
  const latestPrReviewRerunMs = new Map<string, number>();
  const latestAutoMergeRecheckMs = new Map<string, number>();
  const latestDequeuedAutoMergeRecheckMs = new Map<string, number>();
  const dequeuedAutoMergeRecheckCount = new Map<string, number>();
  const llmReviewChangesRequestedShas = new Set<string>();

  const resetCircuitBreaker = (fromTrustedHuman: boolean): void => {
    const wasActive = circuitBreakerActive;
    circuitBreakerActive = false;
    circuitBreakerResetPendingResume = fromTrustedHuman && wasActive;
    circuitBreakerReason = null;
    circuitBreakerCount = 0;
    substantiveFailureCount = 0;
    changesRequestedCount = 0;
    consecutiveFailureSignature = null;
    consecutiveFailureCount = 0;
    slowAttemptSeen = false;
    activeMergeConflict = false;
    seenChangesRequestedShas.clear();
  };

  for (const comment of nodes) {
    if (comment === null) {
      hasNullNode = true;
      continue;
    }
    const parsedMs = typeof comment.createdAt === "string" ? Date.parse(comment.createdAt) : NaN;
    if (Number.isNaN(parsedMs)) {
      hasInvalidTimestamp = true;
    } else {
      earliestCommentMs =
        earliestCommentMs === null ? parsedMs : Math.min(earliestCommentMs, parsedMs);
    }
    const author = comment.author;
    const body = comment.body;
    if (
      author?.__typename === "User" &&
      typeof author.login === "string" &&
      typeof body === "string" &&
      (BRIDGE_CONFIG.trustedOperatorLogins as readonly string[]).includes(author.login)
    ) {
      resetCircuitBreaker(true);
      continue;
    }
    if (
      author?.__typename !== "Bot" ||
      typeof author.login !== "string" ||
      typeof body !== "string"
    ) {
      continue;
    }
    const bot = stripBotSuffix(author.login);
    const trimmed = body.trim();
    const effectiveMs = Number.isNaN(parsedMs) ? nowMs : parsedMs;

    if (bot === BRIDGE_BOT_SHORT) {
      if (trimmed.startsWith(BRIDGE_CONFIG.resetCircuitBreakerMarker)) {
        resetCircuitBreaker(false);
        continue;
      }
      if (body.startsWith(BRIDGE_CONFIG.circuitBreakerPrefix)) {
        circuitBreakerActive = true;
        circuitBreakerResetPendingResume = false;
        leaseActive = false;
        hasUnhandledAttemptFailed = false;
        pendingLlmReview = null;
        pendingLlmUnrelatedRun = false;
        latestCircuitBreakerAtMs =
          latestCircuitBreakerAtMs === null
            ? effectiveMs
            : Math.max(latestCircuitBreakerAtMs, effectiveMs);
        const cbMatch = CIRCUIT_BREAKER_MARKER_RE.exec(trimmed);
        if (cbMatch?.[1] && cbMatch[2]) {
          circuitBreakerReason = cbMatch[1] as CircuitBreakerReason;
          circuitBreakerCount = Number.parseInt(cbMatch[2], 10);
        }
        continue;
      }
      if (body.startsWith(BRIDGE_CONFIG.requeueMarker)) {
        leaseActive = false;
        attemptLifecycleResolved = true;
        pendingLlmReview = null;
        latestFinishedOutcomeKind = null;
        pendingLlmUnrelatedRun = false;
        latestRequeueAtMs =
          latestRequeueAtMs === null ? effectiveMs : Math.max(latestRequeueAtMs, effectiveMs);
        hasUnhandledAttemptFailed = false;
        hasPendingRestackConflict = false;
        pendingRestackConflictPr = null;
        continue;
      }
      const rerunMatch = PR_REVIEW_RERUN_COMMENT_RE.exec(trimmed);
      if (rerunMatch?.[1] && rerunMatch[2]) {
        const key = `${rerunMatch[1]}:${rerunMatch[2].toLowerCase()}`;
        const prev = latestPrReviewRerunMs.get(key);
        latestPrReviewRerunMs.set(
          key,
          prev === undefined ? effectiveMs : Math.max(prev, effectiveMs),
        );
        continue;
      }
      const recheckMatch = AUTO_MERGE_RECHECK_COMMENT_RE.exec(trimmed);
      if (recheckMatch?.[1] && recheckMatch[2]) {
        const key = `${recheckMatch[1]}:${recheckMatch[2].toLowerCase()}`;
        const prev = latestAutoMergeRecheckMs.get(key);
        latestAutoMergeRecheckMs.set(
          key,
          prev === undefined ? effectiveMs : Math.max(prev, effectiveMs),
        );
        if (recheckMatch[3]?.toLowerCase() === "dequeued") {
          const prevDeq = latestDequeuedAutoMergeRecheckMs.get(key);
          latestDequeuedAutoMergeRecheckMs.set(
            key,
            prevDeq === undefined ? effectiveMs : Math.max(prevDeq, effectiveMs),
          );
          dequeuedAutoMergeRecheckCount.set(key, (dequeuedAutoMergeRecheckCount.get(key) ?? 0) + 1);
        }
        continue;
      }
      if (body.startsWith("<!-- project-bridge:run")) {
        hasAnyRunSignal = true;
        leaseActive = true;
        attemptLifecycleResolved = true;
        circuitBreakerResetPendingResume = false;
        latestWorkerLifecycleKind = null;
        latestFinishedOutcomeKind = null;
        hasUnhandledAttemptFailed = false;
        hasPendingRestackConflict = false;
        pendingRestackConflictPr = null;
        latestBridgeRunAt =
          latestBridgeRunAt === null ? effectiveMs : Math.max(latestBridgeRunAt, effectiveMs);
        latestLeaseStartMs =
          latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
        if (trimmed === BRIDGE_CONFIG.deadWorkerRecoveryMarker) {
          latestDeadWorkerRecoveryMs =
            latestDeadWorkerRecoveryMs === null
              ? effectiveMs
              : Math.max(latestDeadWorkerRecoveryMs, effectiveMs);
        }
        const ciMatch = CI_FAILURE_COMMENT_RE.exec(trimmed);
        const ciSha = ciMatch?.[1] ? ciMatch[1].toLowerCase() : null;
        const isReviewAddressingRun =
          trimmed === BRIDGE_CONFIG.llmSendbackMarker || trimmed === BRIDGE_CONFIG.sendbackMarker;
        if (isReviewAddressingRun) {
          pendingLlmReview = null;
          pendingLlmUnrelatedRun = false;
          latestReviewSendbackAt =
            latestReviewSendbackAt === null
              ? effectiveMs
              : Math.max(latestReviewSendbackAt, effectiveMs);
        } else if (
          ciSha !== null &&
          pendingLlmReview?.shaPrefix !== null &&
          pendingLlmReview?.shaPrefix !== undefined &&
          !ciSha.startsWith(pendingLlmReview.shaPrefix)
        ) {
          pendingLlmReview = null;
          pendingLlmUnrelatedRun = false;
        } else if (pendingLlmReview !== null) {
          pendingLlmUnrelatedRun = true;
        }
        if (
          trimmed === BRIDGE_CONFIG.sendbackMarker ||
          trimmed === BRIDGE_CONFIG.unblockedRetryMarker
        ) {
          hasPmDecomposed = false;
          pmDecomposedResolved = true;
          retriedCiFailureShas.clear();
          latestPrReviewRerunMs.clear();
          latestAutoMergeRecheckMs.clear();
          latestDequeuedAutoMergeRecheckMs.clear();
          dequeuedAutoMergeRecheckCount.clear();
          latestMergeConflictMs = null;
          hasRetryAfterLatestFailed = false;
          resetCircuitBreaker(false);
        }
        if (trimmed === BRIDGE_CONFIG.retryMarker) {
          latestRetryAtMs =
            latestRetryAtMs === null ? effectiveMs : Math.max(latestRetryAtMs, effectiveMs);
          if (latestAttemptFailedAtMs !== null) {
            hasRetryAfterLatestFailed = true;
          }
        }
        if (trimmed === BRIDGE_CONFIG.mergeConflictMarker) {
          activeMergeConflict = true;
          latestMergeConflictMs =
            latestMergeConflictMs === null
              ? effectiveMs
              : Math.max(latestMergeConflictMs, effectiveMs);
        } else {
          activeMergeConflict = false;
        }
        if (ciSha !== null) {
          retriedCiFailureShas.add(ciSha);
        }
      }
      continue;
    }

    if (bot === WORKER_BOT_SHORT) {
      if (body.startsWith("<!-- harness-v2:")) {
        hasAnyRunSignal = true;
      }
      if (body.startsWith(BRIDGE_CONFIG.startedMarker)) {
        leaseActive = true;
        attemptLifecycleResolved = true;
        circuitBreakerResetPendingResume = false;
        latestLeaseStartMs =
          latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
        if (!pendingLlmUnrelatedRun) {
          pendingLlmReview = null;
        }
        latestWorkerLifecycleKind = "started";
        latestFinishedOutcomeKind = null;
        hasUnhandledAttemptFailed = false;
        hasPendingRestackConflict = false;
        pendingRestackConflictPr = null;
      } else if (PM_DECOMPOSED_RE.test(trimmed)) {
        hasPmDecomposed = true;
        pmDecomposedResolved = true;
      } else if (body.startsWith(BRIDGE_CONFIG.attemptPrefix)) {
        leaseActive = false;
        circuitBreakerResetPendingResume = false;
        latestWorkerLifecycleKind = "finished";
        latestFinishedAtMs =
          latestFinishedAtMs === null ? effectiveMs : Math.max(latestFinishedAtMs, effectiveMs);
        if (body.startsWith(BRIDGE_CONFIG.attemptFailedPrefix)) {
          latestFinishedOutcomeKind = "failed";
          latestAttemptFailedAtMs = effectiveMs;
          hasRetryAfterLatestFailed = false;
          hasUnhandledAttemptFailed = true;
          const stage = extractAttemptFailedStage(body);
          const isInfra = stage === "infra" || stage === "open-pr";
          const isMergeConflict = activeMergeConflict || stage === "merge-conflict";
          activeMergeConflict = false;
          if (!isInfra) {
            if (isSlowAttemptHeader(body)) {
              slowAttemptSeen = true;
            }
            if (!isMergeConflict) {
              substantiveFailureCount++;
            }
            const sig = extractFailureSignature(body);
            if (sig.length > 0) {
              if (sig === consecutiveFailureSignature) {
                consecutiveFailureCount++;
              } else {
                consecutiveFailureSignature = sig;
                consecutiveFailureCount = 1;
              }
            } else {
              consecutiveFailureSignature = null;
              consecutiveFailureCount = 0;
            }
          }
        } else if (body.startsWith(BRIDGE_CONFIG.attemptPrOpenedPrefix)) {
          if (isSlowAttemptHeader(body)) {
            slowAttemptSeen = true;
          }
          latestFinishedOutcomeKind = "pr-opened";
          hasUnhandledAttemptFailed = false;
          activeMergeConflict = false;
          consecutiveFailureSignature = null;
          consecutiveFailureCount = 0;
        } else {
          latestFinishedOutcomeKind = null;
          hasUnhandledAttemptFailed = false;
          activeMergeConflict = false;
        }
      } else {
        const restackMatch = RESTACK_CONFLICT_RE.exec(trimmed);
        if (restackMatch?.[1]) {
          hasPendingRestackConflict = true;
          pendingRestackConflictPr = Number.parseInt(restackMatch[1], 10);
        }
      }
      continue;
    }

    if (bot === REVIEW_BOT_SHORT) {
      if (body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_PREFIX)) {
        const shaMatch = LLM_REVIEW_PR_SHA_RE.exec(body);
        const shaKey = shaMatch?.[2] ? shaMatch[2].toLowerCase() : null;
        if (shaKey === null) {
          changesRequestedCount++;
        } else if (!seenChangesRequestedShas.has(shaKey)) {
          seenChangesRequestedShas.add(shaKey);
          changesRequestedCount++;
        }
        activeMergeConflict = false;
        if (body.startsWith(BRIDGE_CONFIG.llmReviewMarker)) {
          if (shaKey) {
            llmReviewChangesRequestedShas.add(shaKey);
          }
          pendingLlmReview = {
            prNumber: shaMatch?.[1] ? Number.parseInt(shaMatch[1], 10) : null,
            shaPrefix: shaKey,
          };
          pendingLlmUnrelatedRun = false;
        }
      }
    }
  }

  const verified = hasPage && !hasNullNode;
  const windowVerified =
    verified ||
    (node.comments?.windowVerified === true &&
      Array.isArray(node.comments.nodes) &&
      !hasNullNode &&
      !hasInvalidTimestamp);
  const tailVerified =
    verified ||
    (Array.isArray(node.comments?.nodes) &&
      nodes.length > 0 &&
      !hasNullNode &&
      !hasInvalidTimestamp &&
      earliestCommentMs !== null &&
      nowMs - earliestCommentMs >= BRIDGE_CONFIG.leaseWindowMs);
  const deadWorkerWindowVerified =
    verified ||
    (tailVerified &&
      earliestCommentMs !== null &&
      nowMs - earliestCommentMs >= BRIDGE_CONFIG.deadWorkerStaleWindowMs);
  const pmDecomposedVerified =
    verified || (tailVerified && pmDecomposedResolved && attemptLifecycleResolved);
  const inFlightLease =
    leaseActive &&
    latestLeaseStartMs !== null &&
    nowMs - latestLeaseStartMs < BRIDGE_CONFIG.leaseWindowMs;

  return {
    verified,
    windowVerified,
    tailVerified,
    deadWorkerWindowVerified,
    pmDecomposedVerified,
    hasNullNode,
    hasInvalidTimestamp,
    earliestCommentMs,
    hasAnyRunSignal,
    hasPmDecomposed,
    leaseActive,
    latestLeaseStartMs,
    latestDeadWorkerRecoveryMs,
    inFlightLease,
    latestMergeConflictMs,
    retriedCiFailureShas,
    latestPrReviewRerunMs,
    latestAutoMergeRecheckMs,
    latestDequeuedAutoMergeRecheckMs,
    dequeuedAutoMergeRecheckCount,
    llmReviewChangesRequestedShas,
    pendingLlmReview,
    latestWorkerLifecycleKind,
    latestFinishedOutcomeKind,
    latestFinishedAtMs,
    latestAttemptFailedAtMs,
    latestRetryAtMs,
    hasRetryAfterLatestFailed,
    latestBridgeRunAt,
    latestReviewSendbackAt,
    latestRequeueAtMs,
    hasUnhandledAttemptFailed,
    hasPendingRestackConflict,
    pendingRestackConflictPr,
    circuitBreakerActive,
    circuitBreakerResetPendingResume,
    latestCircuitBreakerAtMs,
    circuitBreakerReason,
    circuitBreakerCount,
    substantiveFailureCount,
    changesRequestedCount,
    consecutiveFailureSignature,
    consecutiveFailureCount,
    slowAttemptSeen,
  };
};

const inspectIssueCommentsWithWebhookTail = (
  issue: IssueDetailsNode,
  nowMs: number,
  botLogin: string,
  commentBody: unknown,
  createdAt: unknown,
): CommentInspection => {
  if (typeof commentBody !== "string" || commentBody.trim().length === 0) {
    return inspectIssueComments(issue, nowMs);
  }
  const existing = Array.isArray(issue.comments?.nodes) ? issue.comments.nodes : [];
  const targetBot = stripBotSuffix(botLogin);
  const targetTrimmed = commentBody.trim();
  const webhookMs = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  const alreadyPresent = Number.isNaN(webhookMs)
    ? (() => {
        for (let i = existing.length - 1; i >= 0; i--) {
          const c = existing[i];
          if (c?.author?.__typename !== "Bot" || typeof c.author.login !== "string") continue;
          if (stripBotSuffix(c.author.login) !== targetBot) continue;
          return typeof c.body === "string" && c.body.trim() === targetTrimmed;
        }
        return false;
      })()
    : existing.some((c) => {
        if (c?.author?.__typename !== "Bot" || typeof c.author.login !== "string") return false;
        if (stripBotSuffix(c.author.login) !== targetBot) return false;
        if (typeof c.body !== "string" || c.body.trim() !== targetTrimmed) return false;
        const cMs = typeof c.createdAt === "string" ? Date.parse(c.createdAt) : NaN;
        return !Number.isNaN(cMs) && Math.abs(cMs - webhookMs) <= 2000;
      });
  if (alreadyPresent) return inspectIssueComments(issue, nowMs);
  const syntheticNode: IssueDetailsNode = {
    ...issue,
    comments: {
      pageInfo: issue.comments?.pageInfo,
      windowVerified: issue.comments?.windowVerified,
      nodes: [
        ...existing,
        {
          createdAt:
            typeof createdAt === "string" && !Number.isNaN(webhookMs)
              ? createdAt
              : new Date(nowMs).toISOString(),
          author: { __typename: "Bot", login: botLogin },
          body: commentBody,
        },
      ],
    },
  };
  return inspectIssueComments(syntheticNode, nowMs);
};

export const inspectRunSignal = (node: IssueDetailsNode): RunSignalStatus => {
  if (!Array.isArray(node.comments?.nodes)) {
    return "unverified-comments";
  }
  const inspected = inspectIssueComments(node);
  if (inspected.hasAnyRunSignal) return "already-triggered";
  return inspected.verified ? "none" : "unverified-comments";
};

type ForwardPage<T> = {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  nodes?: Array<T | null> | null;
};

type SubrequestCounter = { used: number; limit?: number };

const paginateForwardConnection = async <T>(
  token: string,
  issueId: string,
  conn: ForwardPage<T> | null | undefined,
  query: string,
  pick: (node: Record<string, unknown>) => ForwardPage<T> | null | undefined,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<ForwardPage<T> | null | undefined> => {
  if (conn?.pageInfo?.hasNextPage !== true || !conn.pageInfo.endCursor) return conn;
  const nodes = [...(conn.nodes ?? [])];
  let after: string | null = conn.pageInfo.endCursor;
  let hasNext = true;
  for (let page = 0; page < MAX_GRAPHQL_PAGES && hasNext && after; page++) {
    if (shouldStop?.()) break;
    if (counter) counter.used++;
    const data: { node: Record<string, unknown> | null } = await ghGraphql<{
      node: Record<string, unknown> | null;
    }>(token, query, { id: issueId, after }, counter);
    const next = data.node ? pick(data.node) : null;
    if (!next || !Array.isArray(next.nodes)) break;
    nodes.push(...next.nodes);
    hasNext = next.pageInfo?.hasNextPage === true;
    after = next.pageInfo?.endCursor ?? null;
  }
  return { pageInfo: { hasNextPage: hasNext, endCursor: after }, nodes };
};

type CommentsPageResp = { node: { comments?: IssueDetailsNode["comments"] } | null };

const needsCommentPagination = (
  comments: IssueDetailsNode["comments"],
  mode: CommentHydrationMode,
  nowMs: number,
): boolean => {
  if (mode === "none") return false;
  if (comments?.pageInfo?.hasPreviousPage !== true || !comments.pageInfo.startCursor) return false;
  const inspected = inspectIssueComments({ comments }, nowMs);
  if (inspected.hasNullNode) return false;
  if (mode === "tail") return !inspected.tailVerified;
  if (mode === "pm-decomposed") return !inspected.pmDecomposedVerified;
  if (mode === "dead-worker") {
    return !(inspected.deadWorkerWindowVerified && inspected.pmDecomposedVerified);
  }
  if (mode === "run-signal") return !inspected.hasAnyRunSignal;
  return true;
};

const hydrateIssueConnections = async (
  token: string,
  issue: IssueDetailsNode,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
  commentMode: CommentHydrationMode = "tail",
  nowMs = Date.now(),
): Promise<IssueDetailsNode> => {
  if (!issue.id) return issue;
  let blockedBy: ForwardPage<{ state?: string }> | null | undefined;
  let projectItems: ForwardPage<IssueProjectItem> | null | undefined;
  let labels: ForwardPage<IssueLabelNode> | null | undefined;
  if (shouldStop) {
    blockedBy = await paginateForwardConnection(
      token,
      issue.id,
      issue.blockedBy,
      BLOCKED_BY_PAGE_QUERY,
      (n) => n.blockedBy as ForwardPage<{ state?: string }> | null | undefined,
      counter,
      shouldStop,
    );
    projectItems = await paginateForwardConnection(
      token,
      issue.id,
      issue.projectItems,
      PROJECT_ITEMS_PAGE_QUERY,
      (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
      counter,
      shouldStop,
    );
    labels = await paginateForwardConnection(
      token,
      issue.id,
      issue.labels,
      LABELS_PAGE_QUERY,
      (n) => n.labels as ForwardPage<IssueLabelNode> | null | undefined,
      counter,
      shouldStop,
    );
  } else {
    [blockedBy, projectItems, labels] = await Promise.all([
      paginateForwardConnection(
        token,
        issue.id,
        issue.blockedBy,
        BLOCKED_BY_PAGE_QUERY,
        (n) => n.blockedBy as ForwardPage<{ state?: string }> | null | undefined,
        counter,
      ),
      paginateForwardConnection(
        token,
        issue.id,
        issue.projectItems,
        PROJECT_ITEMS_PAGE_QUERY,
        (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
        counter,
      ),
      paginateForwardConnection(
        token,
        issue.id,
        issue.labels,
        LABELS_PAGE_QUERY,
        (n) => n.labels as ForwardPage<IssueLabelNode> | null | undefined,
        counter,
      ),
    ]);
  }
  let comments = issue.comments;
  if (needsCommentPagination(comments, commentMode, nowMs)) {
    let nodes = [...(comments?.nodes ?? [])];
    let before: string | null = comments?.pageInfo?.startCursor ?? null;
    let hasPrev = true;
    let pagesFetched = 0;
    let stoppedEarly = false;
    for (let page = 0; page < MAX_GRAPHQL_PAGES && hasPrev && before; page++) {
      if (shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      if (counter) counter.used++;
      const data: CommentsPageResp = await ghGraphql<CommentsPageResp>(
        token,
        COMMENTS_PAGE_QUERY,
        {
          id: issue.id,
          before,
        },
        counter,
      );
      const conn = data.node?.comments;
      if (!conn || !Array.isArray(conn.nodes)) {
        stoppedEarly = true;
        break;
      }
      pagesFetched++;
      nodes = [...conn.nodes, ...nodes];
      hasPrev = conn.pageInfo?.hasPreviousPage === true;
      before = conn.pageInfo?.startCursor ?? null;
      comments = { pageInfo: { hasPreviousPage: hasPrev, startCursor: before }, nodes };
      if (!needsCommentPagination(comments, commentMode, nowMs)) break;
    }
    let windowVerified = false;
    if (commentMode === "full" && hasPrev && !stoppedEarly && pagesFetched === MAX_GRAPHQL_PAGES) {
      const inspectedTail = inspectIssueComments({ comments }, nowMs);
      if (!inspectedTail.hasNullNode && !inspectedTail.hasInvalidTimestamp) {
        if (
          inspectedTail.earliestCommentMs !== null &&
          nowMs - inspectedTail.earliestCommentMs >= MQ_RECHECK_LOOKBACK_MS
        ) {
          windowVerified = true;
        } else if (typeof issue.number === "number" && !shouldStop?.()) {
          const sinceIso = new Date(nowMs - MQ_RECHECK_LOOKBACK_MS).toISOString();
          const recentComments = await fetchIssueRestCommentsSince(
            token,
            issue.number,
            sinceIso,
            counter,
            shouldStop,
          );
          if (!recentComments.truncated) {
            if (recentComments.items.length > 0) {
              nodes = restCommentsToIssueNode(recentComments.items).comments?.nodes ?? [];
            }
            windowVerified = true;
          } else if (inspectedTail.tailVerified) {
            windowVerified = true;
          }
        } else if (inspectedTail.tailVerified) {
          windowVerified = true;
        }
      }
    }
    comments = {
      pageInfo: { hasPreviousPage: hasPrev, startCursor: before },
      nodes,
      ...(windowVerified ? { windowVerified: true } : {}),
    };
  }
  return { ...issue, blockedBy, projectItems, labels, comments };
};

const fetchIssueDetails = async (
  token: string,
  nodeId: string,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
  commentMode: CommentHydrationMode = "tail",
  nowMs = Date.now(),
): Promise<IssueDetailsNode | null> => {
  if (counter) counter.used++;
  const data = await ghGraphql<{ node?: IssueDetailsNode | null } | undefined>(
    token,
    ISSUE_DETAILS_QUERY,
    { id: nodeId },
    counter,
  );
  return data?.node
    ? hydrateIssueConnections(token, data.node, counter, shouldStop, commentMode, nowMs)
    : null;
};

const fetchIssueDetailsByNumber = async (
  token: string,
  issueNumber: number,
  commentMode: CommentHydrationMode = "tail",
  nowMs = Date.now(),
): Promise<IssueDetailsNode | null> => {
  const data = await ghGraphql<{
    repository: { issue: IssueDetailsNode | null } | null;
  }>(token, ISSUE_BY_NUMBER_QUERY, {
    owner: BRIDGE_CONFIG.owner,
    repo: BRIDGE_CONFIG.repo,
    number: issueNumber,
  });
  const issue = data.repository?.issue ?? null;
  return issue
    ? hydrateIssueConnections(token, issue, undefined, undefined, commentMode, nowMs)
    : null;
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const revertStatus = async (
  token: string,
  issueId: string,
  status: StatusName,
  existingItemId?: string,
  counter?: SubrequestCounter,
  authoritativeOptionId?: string | null,
  knownItemIds?: Map<string, string>,
): Promise<string | null> => {
  try {
    await setProjectStatus(
      token,
      issueId,
      status,
      existingItemId,
      counter,
      authoritativeOptionId,
      knownItemIds,
    );
    return null;
  } catch (rollbackErr) {
    return errorMessage(rollbackErr);
  }
};

const findRecentMatchingBridgeComment = async (
  token: string,
  issueNumber: number,
  body: string,
  minCreatedAtMs: number,
  counter?: SubrequestCounter,
): Promise<{ status: "found"; id?: number } | { status: "missing" } | { status: "unverified" }> => {
  if (counter?.limit !== undefined && counter.used >= counter.limit) {
    return { status: "unverified" };
  }
  if (counter) counter.used++;
  const sinceIso = new Date(minCreatedAtMs).toISOString();
  try {
    const recent = await ghRest<RestIssueComment[]>(
      token,
      "GET",
      `/repos/${REPO_FULL}/issues/${issueNumber}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`,
      undefined,
      counter,
    );
    if (!Array.isArray(recent)) return { status: "unverified" };
    const trimmedTarget = body.trim();
    for (let i = recent.length - 1; i >= 0; i--) {
      const c = recent[i];
      if (!c || !isBridgeRestComment(c)) continue;
      if (c.body.trim() !== trimmedTarget) continue;
      const createdMs = parseTimestampMs(c.created_at);
      if (createdMs !== null && createdMs >= minCreatedAtMs) {
        return { status: "found", ...(typeof c.id === "number" ? { id: c.id } : {}) };
      }
    }
    if (recent.length >= 100) return { status: "unverified" };
    return { status: "missing" };
  } catch {
    return { status: "unverified" };
  }
};

const postComment = async (
  token: string,
  issueNumber: number,
  body: string,
  counter?: SubrequestCounter,
  retryVerifySinceMs?: number,
): Promise<unknown> => {
  const minCreatedAtMs =
    retryVerifySinceMs !== undefined
      ? retryVerifySinceMs - POST_COMMENT_DEDUPE_SKEW_MS
      : Date.now() - POST_COMMENT_DEDUPE_SKEW_MS;
  const path = `/repos/${REPO_FULL}/issues/${issueNumber}/comments`;
  if (retryVerifySinceMs !== undefined) {
    const precheck = await findRecentMatchingBridgeComment(
      token,
      issueNumber,
      body,
      minCreatedAtMs,
      counter,
    );
    if (precheck.status === "found") {
      return { ...(precheck.id !== undefined ? { id: precheck.id } : {}), deduped: true };
    }
    if (precheck.status === "unverified") {
      throw new Error(`GitHub REST POST ${path} skipped: prior delivery comment state unverified`);
    }
  }
  for (let attempt = 0; attempt <= GH_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0 && counter) counter.used++;
    try {
      return await ghRest(token, "POST", path, { body }, counter, false);
    } catch (err) {
      const isTransient = isTransientGitHubError(err);
      if (!isTransient || !canRetryAttempt(attempt, counter)) {
        throw err;
      }
      const delayMs = retryDelayMs(attempt);
      console.warn(
        JSON.stringify({
          kind: "gh-comment-transient-retry",
          issue: issueNumber,
          attempt: attempt + 1,
          ...(err instanceof GhHttpError ? { status: err.status } : {}),
          delayMs,
          error: errorMessage(err).slice(0, 200),
        }),
      );
      await sleepMs(delayMs);
      const check = await findRecentMatchingBridgeComment(
        token,
        issueNumber,
        body,
        minCreatedAtMs,
        counter,
      );
      if (check.status === "found") {
        return { ...(check.id !== undefined ? { id: check.id } : {}), deduped: true };
      }
      if (check.status === "unverified") {
        throw err;
      }
      if (counter?.limit !== undefined && counter.used >= counter.limit) {
        throw err;
      }
    }
  }
  throw new Error(`GitHub REST POST ${path} failed`);
};

const launchWithStatus = async (
  token: string,
  kind: string,
  issueId: string,
  issueNumber: number,
  body: string,
  targetStatus: StatusName,
  rollbackStatus: StatusName,
  extra?: Record<string, unknown>,
  existingItemId?: string,
  counter?: SubrequestCounter,
  authoritativeOptionId?: string | null,
  writtenStatuses?: Map<string, StatusName>,
  retryVerifySinceMs?: number,
  knownItemIds?: Map<string, string>,
): Promise<Record<string, unknown>> => {
  let itemId: string;
  try {
    itemId = await setProjectStatus(
      token,
      issueId,
      targetStatus,
      existingItemId,
      counter,
      authoritativeOptionId,
      knownItemIds,
    );
  } catch (err) {
    if (err instanceof ProjectStatusUpdateError && err.itemCreated) {
      const error = errorMessage(err);
      const rollbackError = await revertStatus(
        token,
        issueId,
        rollbackStatus,
        err.itemId,
        counter,
        null,
        knownItemIds,
      );
      if (rollbackError === null) writtenStatuses?.set(issueId, rollbackStatus);
      const entry: Record<string, unknown> = {
        kind,
        issue: issueNumber,
        status: rollbackError === null ? rollbackStatus : null,
        itemId: err.itemId,
        triggered: false,
        error,
        ...(rollbackError !== null ? { rollbackError } : {}),
        ...extra,
      };
      if (isTransientGitHubError(err)) markTransientErrorResult(entry);
      console.error(JSON.stringify(entry));
      return entry;
    }
    throw err;
  }
  writtenStatuses?.set(issueId, targetStatus);
  try {
    await postComment(token, issueNumber, body, counter, retryVerifySinceMs);
    return {
      kind,
      issue: issueNumber,
      status: targetStatus,
      itemId,
      triggered: true,
      ...extra,
    };
  } catch (err) {
    const error = errorMessage(err);
    const rollbackError = await revertStatus(
      token,
      issueId,
      rollbackStatus,
      itemId,
      counter,
      BRIDGE_CONFIG.statusOptions[targetStatus],
      knownItemIds,
    );
    if (rollbackError === null) writtenStatuses?.set(issueId, rollbackStatus);
    const entry: Record<string, unknown> = {
      kind,
      issue: issueNumber,
      status: rollbackError === null ? rollbackStatus : targetStatus,
      itemId,
      triggered: false,
      error,
      ...(rollbackError !== null ? { rollbackError } : {}),
      ...extra,
    };
    if (isTransientGitHubError(err)) markTransientErrorResult(entry);
    console.error(JSON.stringify(entry));
    return entry;
  }
};

const tripCircuitBreaker = async (
  token: string,
  kind: string,
  issue: IssueDetailsNode & { id: string; number: number },
  comments: CommentInspection,
  trip: CircuitBreakerTrip | null,
  extra?: Record<string, unknown>,
  existingItemId?: string,
  counter?: SubrequestCounter,
  authoritativeOptionId?: string | null,
  writtenStatuses?: Map<string, StatusName>,
  retryVerifySinceMs?: number,
  knownItemIds?: Map<string, string>,
): Promise<Record<string, unknown>> => {
  const resolvedTrip: CircuitBreakerTrip =
    trip ??
    (comments.circuitBreakerReason !== null && comments.circuitBreakerCount > 0
      ? { reason: comments.circuitBreakerReason, count: comments.circuitBreakerCount }
      : {
          reason: "max-failures",
          count: Math.max(comments.substantiveFailureCount, MAX_SUBSTANTIVE_FAILURES),
        });
  const writtenStatus = writtenStatuses?.get(issue.id);
  const currentOptionId =
    writtenStatus !== undefined
      ? BRIDGE_CONFIG.statusOptions[writtenStatus]
      : (getProjectItem(issue)?.fieldValueByName?.optionId ?? null);
  let itemId = existingItemId;
  if (currentOptionId !== BRIDGE_CONFIG.statusOptions.Backlog) {
    itemId = await setProjectStatus(
      token,
      issue.id,
      "Backlog",
      existingItemId,
      counter,
      authoritativeOptionId,
      knownItemIds,
    );
    writtenStatuses?.set(issue.id, "Backlog");
  }
  if (comments.circuitBreakerActive) {
    return {
      kind,
      issue: issue.number,
      status: "Backlog",
      ...(itemId ? { itemId } : {}),
      triggered: false,
      circuitBreaker: true,
      deduped: true,
      reason: resolvedTrip.reason,
      count: resolvedTrip.count,
      ...extra,
    };
  }
  await postComment(
    token,
    issue.number,
    buildCircuitBreakerComment(resolvedTrip),
    counter,
    retryVerifySinceMs,
  );
  return {
    kind,
    issue: issue.number,
    status: "Backlog",
    ...(itemId ? { itemId } : {}),
    triggered: false,
    circuitBreaker: true,
    reason: resolvedTrip.reason,
    count: resolvedTrip.count,
    ...extra,
  };
};

type RecoveryCheck =
  | {
      ok: true;
      issue: IssueDetailsNode & { id: string; number: number };
      comments: CommentInspection;
    }
  | { ok: false; result: Record<string, unknown> };

const skipAct = (kind: string, extra?: Record<string, unknown>): Record<string, unknown> => ({
  kind,
  ...extra,
  skipped: true,
});

const checkRecoveryTarget = (
  kind: string,
  fallbackNumber: number,
  issue: IssueDetailsNode | null,
  nowMs: number,
  extra?: Record<string, unknown>,
  requireLeafUnblocked = true,
  requireFullCommentHistory = true,
): RecoveryCheck => {
  const skip = (issueNum: number, reason?: string): RecoveryCheck => ({
    ok: false,
    result: skipAct(kind, { issue: issueNum, ...extra, ...(reason ? { reason } : {}) }),
  });
  if (
    !issue?.id ||
    typeof issue.number !== "number" ||
    issue.state !== "OPEN" ||
    issue.repository?.nameWithOwner !== REPO_FULL ||
    issue.issueType?.name !== "Task" ||
    !isTrustedIssueAuthor(issue) ||
    (requireLeafUnblocked && (!isLeafTask(issue) || !isIssueUnblocked(issue)))
  ) {
    return skip(fallbackNumber);
  }
  const needsOwner = inspectNeedsOwner(issue);
  if (needsOwner !== "none") return skip(issue.number, needsOwner);
  if (
    issue.projectItems?.pageInfo?.hasNextPage !== false ||
    getProjectItem(issue)?.isArchived === true
  ) {
    return skip(issue.number);
  }
  const comments = inspectIssueComments(issue, nowMs);
  if (requireFullCommentHistory ? !comments.windowVerified : !comments.tailVerified) {
    return skip(issue.number, "unverified-comments");
  }
  return { ok: true, issue: issue as IssueDetailsNode & { id: string; number: number }, comments };
};

const paginateRepoConn = async <T, R>(
  token: string,
  query: string,
  pick: (data: R) => ForwardPage<T> | null | undefined,
  counter?: SubrequestCounter,
): Promise<{ nodes: T[]; truncated: boolean }> => {
  const nodes: T[] = [];
  let after: string | null = null;
  let hasNext = false;
  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    if (counter) counter.used++;
    const data: R = await ghGraphql<R>(
      token,
      query,
      {
        owner: BRIDGE_CONFIG.owner,
        repo: BRIDGE_CONFIG.repo,
        after,
      },
      counter,
    );
    const conn = pick(data);
    for (const node of conn?.nodes ?? []) {
      if (node !== null) nodes.push(node);
    }
    hasNext = conn?.pageInfo?.hasNextPage === true;
    if (!hasNext || !conn?.pageInfo?.endCursor) return { nodes, truncated: hasNext };
    after = conn.pageInfo.endCursor;
  }
  return { nodes, truncated: hasNext };
};

type SweepPrNode = {
  number?: number;
  isDraft?: boolean;
  baseRefName?: string | null;
  headRefName?: string | null;
  headRefOid?: string | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  author?: { __typename?: string | null; login?: string | null } | null;
};

type ResumePrReviewNode = {
  author?: { __typename?: string; login?: string } | null;
  state?: string | null;
  commit?: { oid?: string | null } | null;
  submittedAt?: string | null;
};

type ResumeCheckRunNode = {
  __typename?: string | null;
  databaseId?: number | null;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  completedAt?: string | null;
  checkSuite?: { app?: { slug?: string | null } | null } | null;
};

type ResumePrNode = {
  number?: number;
  isDraft?: boolean;
  headRefName?: string | null;
  headRefOid?: string | null;
  baseRefName?: string | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  reviews?: {
    pageInfo?: { hasNextPage?: boolean; hasPreviousPage?: boolean } | null;
    nodes?: Array<ResumePrReviewNode | null> | null;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: { hasNextPage?: boolean } | null;
            nodes?: Array<ResumeCheckRunNode | null> | null;
          } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
};

type NormalizedReview = {
  isReviewBot: boolean;
  state: string;
  commitOid: string | null;
  submittedAtMs: number | null;
};

type OcPmReviewVerdict = {
  state: "APPROVED" | "CHANGES_REQUESTED";
  submittedAtMs: number | null;
};

const parseTimestampMs = (raw: string | null | undefined): number | null => {
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
};

const normalizeRestReviews = (items: readonly PullReviewSummary[]): NormalizedReview[] =>
  items.map((r) => ({
    isReviewBot:
      r.user?.type === "Bot" &&
      typeof r.user.login === "string" &&
      stripBotSuffix(r.user.login) === REVIEW_BOT_SHORT,
    state: typeof r.state === "string" ? r.state.toUpperCase() : "",
    commitOid: typeof r.commit_id === "string" ? r.commit_id.toLowerCase() : null,
    submittedAtMs: parseTimestampMs(r.submitted_at),
  }));

const normalizeGraphqlReviews = (
  nodes: readonly (ResumePrReviewNode | null)[],
): NormalizedReview[] =>
  nodes
    .filter((r): r is ResumePrReviewNode => r !== null)
    .map((r) => ({
      isReviewBot:
        r.author?.__typename === "Bot" &&
        typeof r.author.login === "string" &&
        stripBotSuffix(r.author.login) === REVIEW_BOT_SHORT,
      state: typeof r.state === "string" ? r.state.toUpperCase() : "",
      commitOid: typeof r.commit?.oid === "string" ? r.commit.oid.toLowerCase() : null,
      submittedAtMs: parseTimestampMs(r.submittedAt),
    }));

const findLatestOcPmReviewOnHead = (
  reviews: readonly NormalizedReview[],
  headSha: string,
): OcPmReviewVerdict | null => {
  const lowerSha = headSha.toLowerCase();
  let best: OcPmReviewVerdict | null = null;
  for (const r of reviews) {
    if (!r.isReviewBot || r.commitOid !== lowerSha) continue;
    if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED") continue;
    if (
      best === null ||
      best.submittedAtMs === null ||
      r.submittedAtMs === null ||
      r.submittedAtMs >= best.submittedAtMs
    ) {
      best = { state: r.state, submittedAtMs: r.submittedAtMs };
    }
  }
  return best;
};

const optionIdToStatusName = (optionId: string | null | undefined): StatusName | null => {
  if (optionId === BRIDGE_CONFIG.statusOptions.Backlog) return "Backlog";
  if (optionId === BRIDGE_CONFIG.statusOptions.Ready) return "Ready";
  if (optionId === BRIDGE_CONFIG.statusOptions["In progress"]) return "In progress";
  if (optionId === BRIDGE_CONFIG.statusOptions["In review"]) return "In review";
  if (optionId === BRIDGE_CONFIG.statusOptions.Done) return "Done";
  return null;
};

const fetchAllOpenIssues = (token: string, counter?: SubrequestCounter) =>
  paginateRepoConn<
    IssueDetailsNode,
    { repository: { issues?: ForwardPage<IssueDetailsNode> | null } | null }
  >(token, SWEEP_ISSUES_QUERY, (d) => d.repository?.issues, counter);

const fetchAllOpenPrsForResume = (token: string, counter?: SubrequestCounter) =>
  paginateRepoConn<
    ResumePrNode,
    { repository: { pullRequests?: ForwardPage<ResumePrNode> | null } | null }
  >(token, RECONCILE_PRS_QUERY, (d) => d.repository?.pullRequests, counter);

const collectOpenAgentPrIssues = (
  prs: readonly Pick<SweepPrNode, "headRefName" | "headRepository" | "author">[],
): Set<number> => {
  const openPrIssues = new Set<number>();
  for (const pr of prs) {
    if (pr.headRepository?.nameWithOwner !== REPO_FULL) continue;
    if (!isWorkerBotGraphqlAuthor(pr.author)) continue;
    const issueNum = parseAgentIssueNumber(pr.headRefName);
    if (issueNum !== null) openPrIssues.add(issueNum);
  }
  return openPrIssues;
};

const collectOpenAgentPrMap = (
  prs: readonly (SweepPrNode | ResumePrNode)[],
): {
  openAnyPrIssues: Set<number>;
  openPrByIssue: Map<number, ResumePrNode & { number: number }>;
} => {
  const openAnyPrIssues = new Set<number>();
  const openPrByIssue = new Map<number, ResumePrNode & { number: number }>();
  for (const pr of prs) {
    if (pr.headRepository?.nameWithOwner !== REPO_FULL) continue;
    if (!isWorkerBotGraphqlAuthor(pr.author)) continue;
    const issueNum = parseAgentIssueNumber(pr.headRefName);
    if (issueNum !== null) {
      openAnyPrIssues.add(issueNum);
      if (pr.isDraft === false && typeof pr.number === "number") {
        const existing = openPrByIssue.get(issueNum);
        if (!existing || pr.number > existing.number) {
          openPrByIssue.set(issueNum, pr as ResumePrNode & { number: number });
        }
      }
    }
  }
  return { openAnyPrIssues, openPrByIssue };
};

const collectOpenDependabotPrs = <T extends SweepPrNode>(
  prs: readonly T[],
): Array<T & { number: number; headRefOid: string }> => {
  const out: Array<T & { number: number; headRefOid: string }> = [];
  for (const pr of prs) {
    if (
      pr.headRepository?.nameWithOwner === REPO_FULL &&
      pr.isDraft === false &&
      typeof pr.number === "number" &&
      pr.baseRefName === "main" &&
      typeof pr.headRefName === "string" &&
      pr.headRefName.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
      typeof pr.headRefOid === "string" &&
      SHA40_RE.test(pr.headRefOid) &&
      pr.author?.__typename === "Bot" &&
      typeof pr.author.login === "string" &&
      stripBotSuffix(pr.author.login) === DEPENDABOT_SHORT &&
      pr.autoMergeRequest == null
    ) {
      out.push(pr as T & { number: number; headRefOid: string });
    }
  }
  out.sort((a, b) => a.number - b.number);
  return out;
};

const dependabotRecheckMarker = (lowerSha: string, source?: "dequeued"): string =>
  source === "dequeued"
    ? `${BRIDGE_CONFIG.dependabotRecheckPrefix}${lowerSha} source=dequeued -->`
    : `${BRIDGE_CONFIG.dependabotRecheckPrefix}${lowerSha} -->`;

const isDependabotRecheckMarkerBody = (body: string, lowerSha: string): boolean => {
  const trimmed = body.trim().toLowerCase();
  return (
    trimmed === dependabotRecheckMarker(lowerSha) ||
    trimmed === dependabotRecheckMarker(lowerSha, "dequeued")
  );
};

const fetchOpenSweepPrsPage = (
  token: string,
  counter?: SubrequestCounter,
): Promise<{ nodes: SweepPrNode[]; truncated: boolean }> =>
  paginateRepoConn<
    SweepPrNode,
    { repository: { pullRequests?: ForwardPage<SweepPrNode> | null } | null }
  >(token, SWEEP_PRS_QUERY, (d) => d.repository?.pullRequests, counter);

const fetchOpenSweepPrs = async (
  token: string,
  counter?: SubrequestCounter,
): Promise<{
  openPrIssues: Set<number>;
  dependabotPrs: Array<SweepPrNode & { number: number; headRefOid: string }>;
  truncated: boolean;
}> => {
  const page = await fetchOpenSweepPrsPage(token, counter);
  return {
    openPrIssues: collectOpenAgentPrIssues(page.nodes),
    dependabotPrs: collectOpenDependabotPrs(page.nodes),
    truncated: page.truncated,
  };
};

const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  if (items.length === 0) return [];
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await fn(item, idx);
    }
  });
  await Promise.all(workers);
  return results;
};

export const sweepUnblocked = async (
  token: string,
  options?: {
    nowMs?: number;
    maxLaunchesPerSweep?: number;
    maxSubrequests?: number;
    minRemainingSubrequests?: number;
    body?: string;
    excludeIssues?: ReadonlySet<number>;
    prefetchedIssues?: { nodes: IssueDetailsNode[]; truncated: boolean };
    prefetchedPrs?: {
      openPrIssues: Set<number>;
      dependabotPrs?: readonly (SweepPrNode & { number: number; headRefOid: string })[];
      truncated: boolean;
    };
    subrequestCounter?: SubrequestCounter;
    retryVerifySinceMs?: number;
  },
): Promise<Record<string, unknown>> => {
  const nowMs = options?.nowMs ?? Date.now();
  const maxLaunchesPerSweep = options?.maxLaunchesPerSweep ?? BRIDGE_CONFIG.maxLaunchesPerSweep;
  const maxSubrequests = options?.maxSubrequests;
  const minRemainingSubrequests = options?.minRemainingSubrequests;
  const body = options?.body ?? BRIDGE_CONFIG.runMarker;
  const excluded = options?.excludeIssues;
  const counter = options?.subrequestCounter;
  const hasSubrequestReserve =
    counter !== undefined && maxSubrequests !== undefined && minRemainingSubrequests !== undefined;
  const remainingSubrequests = (): number =>
    hasSubrequestReserve ? maxSubrequests - counter.used : Number.POSITIVE_INFINITY;
  const stopForReserve = hasSubrequestReserve
    ? () => remainingSubrequests() <= minRemainingSubrequests
    : undefined;
  const [issuesResp, prsResp] = await Promise.all([
    options?.prefetchedIssues
      ? Promise.resolve(options.prefetchedIssues)
      : fetchAllOpenIssues(token, counter),
    options?.prefetchedPrs
      ? Promise.resolve(options.prefetchedPrs)
      : fetchOpenSweepPrs(token, counter),
  ]);
  if (issuesResp.truncated || prsResp.truncated) {
    return skipAct("sweep-unblocked", { reason: "truncated-snapshot" });
  }
  const rawIssues = issuesResp.nodes;
  const openPrIssues = prsResp.openPrIssues;
  const dependabotPrs = prsResp.dependabotPrs ?? [];
  const activeIssues = new Set<number>(openPrIssues);
  if (excluded) {
    for (const num of excluded) activeIssues.add(num);
  }

  let openTasks = 0;
  const leafTrusted: Array<IssueDetailsNode & { id: string; number: number }> = [];
  for (const raw of rawIssues) {
    if (
      !raw.id ||
      typeof raw.number !== "number" ||
      raw.state !== "OPEN" ||
      raw.issueType?.name !== "Task"
    ) {
      continue;
    }
    openTasks++;
    if (!isLeafTask(raw) || !isTrustedIssueAuthor(raw)) continue;
    leafTrusted.push(raw as IssueDetailsNode & { id: string; number: number });
  }

  const resolvedProjectItems = await mapWithConcurrency(
    leafTrusted,
    hasSubrequestReserve ? 1 : READ_CONCURRENCY,
    async (raw) => {
      if (raw.projectItems?.pageInfo?.hasNextPage !== true) return raw.projectItems;
      if (hasSubrequestReserve && remainingSubrequests() <= minRemainingSubrequests) {
        return raw.projectItems;
      }
      return paginateForwardConnection(
        token,
        raw.id,
        raw.projectItems,
        PROJECT_ITEMS_PAGE_QUERY,
        (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
        counter,
        stopForReserve,
      );
    },
  );

  const inProgressIssues: number[] = [];
  const expiredReadyRuns: number[] = [];
  const candidates: Array<{ id: string; number: number; status: string }> = [];
  const unsetToBacklog: Array<{ id: string; number: number; existingItemId: string }> = [];
  for (let i = 0; i < leafTrusted.length; i++) {
    const raw = leafTrusted[i];
    const projectItems = resolvedProjectItems[i];
    if (!raw || projectItems?.pageInfo?.hasNextPage !== false) continue;
    const projectItem = projectItems.nodes?.find(
      (entry): entry is IssueProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (!projectItem || projectItem.isArchived === true) continue;
    const status = projectItem.fieldValueByName?.optionId ?? null;
    if (status === BRIDGE_CONFIG.statusOptions["In progress"]) {
      activeIssues.add(raw.number);
      inProgressIssues.push(raw.number);
      continue;
    }
    if (status === null) {
      if (
        !openPrIssues.has(raw.number) &&
        !excluded?.has(raw.number) &&
        typeof projectItem.id === "string" &&
        projectItem.id.length > 0
      ) {
        unsetToBacklog.push({ id: raw.id, number: raw.number, existingItemId: projectItem.id });
      }
      continue;
    }
    const isSweepableStatus =
      status === BRIDGE_CONFIG.statusOptions.Backlog ||
      status === BRIDGE_CONFIG.statusOptions.Ready;
    if (!isSweepableStatus || openPrIssues.has(raw.number) || excluded?.has(raw.number)) {
      continue;
    }
    candidates.push({ id: raw.id, number: raw.number, status });
  }
  candidates.sort((a, b) => a.number - b.number);

  const eligible: Array<{
    id: string;
    number: number;
    status: string;
    existingItemId?: string;
  }> = [];
  const circuitBreakerTrips: Array<{
    issue: IssueDetailsNode & { id: string; number: number };
    comments: CommentInspection;
    trip: CircuitBreakerTrip | null;
    existingItemId?: string;
    authoritativeOptionId?: string | null;
  }> = [];
  const errors: Array<{ issue: number; itemId?: string; error: string; rollbackError?: string }> =
    [];

  const sweepCommentMode = (rawNode: IssueDetailsNode): CommentHydrationMode => {
    const page1 = inspectIssueComments(rawNode, nowMs);
    const page1Status = getProjectItem(rawNode)?.fieldValueByName?.optionId ?? null;
    if (
      page1.inFlightLease ||
      page1.leaseActive ||
      page1.hasPmDecomposed ||
      (page1.circuitBreakerActive && page1Status === BRIDGE_CONFIG.statusOptions.Backlog)
    ) {
      return "none";
    }
    if (!isLeafTask(rawNode) || !isTrustedIssueAuthor(rawNode)) return "none";
    if (
      Array.isArray(rawNode.blockedBy?.nodes) &&
      rawNode.blockedBy.nodes.some((b) => b?.state !== "CLOSED")
    ) {
      return "none";
    }
    if (
      Array.isArray(rawNode.labels?.nodes) &&
      rawNode.labels.nodes.some(
        (l) =>
          typeof l?.name === "string" && l.name.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel,
      )
    ) {
      return "none";
    }
    return "pm-decomposed";
  };

  const batches: Array<Array<{ id: string; number: number; status: string }>> = [];
  for (let i = 0; i < candidates.length; i += SWEEP_HYDRATE_BATCH_SIZE) {
    batches.push(candidates.slice(i, i + SWEEP_HYDRATE_BATCH_SIZE));
  }
  let hydratedPairs: Array<{
    cand: { id: string; number: number; status: string };
    issue: IssueDetailsNode;
  }>;
  if (hasSubrequestReserve) {
    hydratedPairs = [];
    let reserveExhausted = false;
    for (const batch of batches) {
      if (remainingSubrequests() <= minRemainingSubrequests) {
        reserveExhausted = true;
        break;
      }
      const candById = new Map(batch.map((c) => [c.id, c]));
      counter.used++;
      const batchData = await ghGraphql<{ nodes?: Array<IssueDetailsNode | null> | null }>(
        token,
        ISSUE_BATCH_DETAILS_QUERY,
        { ids: batch.map((c) => c.id) },
        counter,
      );
      for (const rawNode of batchData.nodes ?? []) {
        const cand = rawNode?.id ? candById.get(rawNode.id) : undefined;
        if (!rawNode || !cand) continue;
        const commentMode = sweepCommentMode(rawNode);
        const needsPagination =
          rawNode.blockedBy?.pageInfo?.hasNextPage === true ||
          rawNode.projectItems?.pageInfo?.hasNextPage === true ||
          rawNode.labels?.pageInfo?.hasNextPage === true ||
          needsCommentPagination(rawNode.comments, commentMode, nowMs);
        if (needsPagination && remainingSubrequests() <= minRemainingSubrequests) {
          reserveExhausted = true;
          break;
        }
        const hydratedIssue = await hydrateIssueConnections(
          token,
          rawNode,
          counter,
          stopForReserve,
          commentMode,
          nowMs,
        );
        if (needsPagination && remainingSubrequests() <= minRemainingSubrequests) {
          reserveExhausted = true;
          break;
        }
        hydratedPairs.push({ cand, issue: hydratedIssue });
      }
      if (reserveExhausted) break;
    }
  } else {
    const batchResults = await mapWithConcurrency(batches, READ_CONCURRENCY, async (batch) => {
      const candById = new Map(batch.map((c) => [c.id, c]));
      if (counter) counter.used++;
      const batchData = await ghGraphql<{ nodes?: Array<IssueDetailsNode | null> | null }>(
        token,
        ISSUE_BATCH_DETAILS_QUERY,
        { ids: batch.map((c) => c.id) },
        counter,
      );
      const pairs: Array<{
        rawNode: IssueDetailsNode;
        cand: { id: string; number: number; status: string };
      }> = [];
      for (const rawNode of batchData.nodes ?? []) {
        const cand = rawNode?.id ? candById.get(rawNode.id) : undefined;
        if (rawNode && cand) pairs.push({ rawNode, cand });
      }
      return pairs;
    });
    hydratedPairs = await mapWithConcurrency(
      batchResults.flat(),
      READ_CONCURRENCY,
      async ({ rawNode, cand }) => ({
        cand,
        issue: await hydrateIssueConnections(
          token,
          rawNode,
          counter,
          undefined,
          sweepCommentMode(rawNode),
          nowMs,
        ),
      }),
    );
  }

  for (const { cand, issue } of hydratedPairs) {
    if (!issue.id || typeof issue.number !== "number") continue;
    const latestItem = getProjectItem(issue);
    if (
      issue.projectItems?.pageInfo?.hasNextPage !== false ||
      !latestItem ||
      latestItem.isArchived === true ||
      (latestItem.fieldValueByName?.optionId ?? null) !== cand.status
    ) {
      continue;
    }
    const comments = inspectIssueComments(issue, nowMs);
    if (comments.inFlightLease) {
      activeIssues.add(issue.number);
      continue;
    }
    if (openPrIssues.has(issue.number) || excluded?.has(issue.number)) continue;
    if (!isLeafTask(issue) || !isTrustedIssueAuthor(issue) || !isIssueUnblocked(issue)) continue;
    if (inspectNeedsOwner(issue) !== "none") continue;
    if (!comments.pmDecomposedVerified || comments.hasPmDecomposed) continue;
    const sweepTrip = evaluateCircuitBreakerTrip(comments);
    if (comments.circuitBreakerActive || sweepTrip !== null) {
      if (!comments.circuitBreakerActive || cand.status !== BRIDGE_CONFIG.statusOptions.Backlog) {
        circuitBreakerTrips.push({
          issue: { ...issue, id: issue.id, number: issue.number },
          comments,
          trip: sweepTrip,
          ...(typeof latestItem.id === "string" && latestItem.id.length > 0
            ? { existingItemId: latestItem.id }
            : {}),
          authoritativeOptionId: latestItem.fieldValueByName?.optionId ?? null,
        });
      }
      continue;
    }
    if (comments.leaseActive) {
      expiredReadyRuns.push(issue.number);
      continue;
    }
    eligible.push({
      id: issue.id,
      number: issue.number,
      status: cand.status,
      ...(typeof latestItem.id === "string" && latestItem.id.length > 0
        ? { existingItemId: latestItem.id }
        : {}),
    });
  }

  eligible.sort((a, b) => a.number - b.number);
  circuitBreakerTrips.sort((a, b) => a.issue.number - b.issue.number);
  unsetToBacklog.sort((a, b) => a.number - b.number);
  const launchLimit = Math.max(0, maxLaunchesPerSweep);
  const selected = eligible.slice(0, launchLimit);

  type SweepOutcome = {
    promoted?: number;
    triggered?: number;
    error?: { issue: number; itemId?: string; error: string; rollbackError?: string };
    transient?: boolean;
  };
  const launchSelected = async ({
    id,
    number,
    status,
    existingItemId,
  }: {
    id: string;
    number: number;
    status: string;
    existingItemId?: string;
  }): Promise<SweepOutcome> => {
    const needsPromote = status !== BRIDGE_CONFIG.statusOptions.Ready;
    let statusMutated = false;
    let itemId = existingItemId;
    try {
      if (needsPromote) {
        if (counter) counter.used += itemId ? 1 : 2;
        itemId = await setProjectStatus(token, id, "Ready", itemId, counter);
        statusMutated = true;
      }
      const [fresh, openPr] = await Promise.all([
        fetchIssueDetails(token, id, counter, stopForReserve, "pm-decomposed", nowMs),
        hasOpenAgentPr(token, number, counter),
      ]);
      const freshItem = fresh ? getProjectItem(fresh) : undefined;
      const freshStatus = freshItem?.fieldValueByName?.optionId ?? null;
      const freshComments = fresh ? inspectIssueComments(fresh, nowMs) : null;
      const stillLaunchable =
        fresh !== null &&
        isLeafTask(fresh) &&
        isTrustedIssueAuthor(fresh) &&
        isIssueUnblocked(fresh) &&
        inspectNeedsOwner(fresh) === "none" &&
        fresh.projectItems?.pageInfo?.hasNextPage === false &&
        freshItem?.isArchived !== true &&
        freshStatus === BRIDGE_CONFIG.statusOptions.Ready &&
        freshComments !== null &&
        freshComments.pmDecomposedVerified &&
        !freshComments.hasPmDecomposed &&
        !freshComments.circuitBreakerActive &&
        evaluateCircuitBreakerTrip(freshComments) === null &&
        !freshComments.leaseActive &&
        !freshComments.inFlightLease &&
        !openPr;
      if (!stillLaunchable) {
        const freshTrip = freshComments !== null ? evaluateCircuitBreakerTrip(freshComments) : null;
        if (
          fresh !== null &&
          fresh.id &&
          typeof fresh.number === "number" &&
          freshComments !== null &&
          !freshComments.inFlightLease &&
          (freshComments.circuitBreakerActive || freshTrip !== null)
        ) {
          const statusCalls = itemId ? 1 : 2;
          if (counter) counter.used += statusCalls + (freshComments.circuitBreakerActive ? 0 : 1);
          await tripCircuitBreaker(
            token,
            "sweep-unblocked",
            { ...fresh, id: fresh.id, number: fresh.number },
            freshComments,
            freshTrip,
            undefined,
            itemId,
            counter,
            freshStatus,
          );
          return {};
        }
        if (
          statusMutated &&
          !freshComments?.inFlightLease &&
          freshStatus === BRIDGE_CONFIG.statusOptions.Ready
        ) {
          if (counter) counter.used += itemId ? 1 : 2;
          const rollbackError = await revertStatus(token, id, "Backlog", itemId, counter);
          if (rollbackError !== null) {
            return {
              error: {
                issue: number,
                ...(itemId ? { itemId } : {}),
                error: "post-write-recheck-failed",
                rollbackError,
              },
            };
          }
        }
        return {};
      }
      if (counter) counter.used++;
      await postComment(token, number, body, counter, options?.retryVerifySinceMs);
      return {
        ...(needsPromote ? { promoted: number } : {}),
        triggered: number,
      };
    } catch (err) {
      if (err instanceof ProjectStatusUpdateError) {
        itemId = err.itemId;
        if (err.itemCreated) statusMutated = true;
      }
      const entry: { issue: number; itemId?: string; error: string; rollbackError?: string } = {
        issue: number,
        ...(itemId ? { itemId } : {}),
        error: errorMessage(err),
      };
      if (statusMutated) {
        if (counter) counter.used += itemId ? 1 : 2;
        const rollbackError = await revertStatus(token, id, "Backlog", itemId, counter);
        if (rollbackError !== null) entry.rollbackError = rollbackError;
      }
      console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
      return { error: entry, transient: isTransientGitHubError(err) };
    }
  };

  let outcomes: SweepOutcome[];
  if (hasSubrequestReserve) {
    outcomes = [];
    for (const item of selected) {
      const needsPromote = item.status !== BRIDGE_CONFIG.statusOptions.Ready;
      const estimatedCost = (needsPromote ? (item.existingItemId ? 1 : 2) : 0) + 3;
      if (
        remainingSubrequests() <= minRemainingSubrequests ||
        remainingSubrequests() - estimatedCost < minRemainingSubrequests
      ) {
        break;
      }
      outcomes.push(await launchSelected(item));
    }
  } else {
    outcomes = await mapWithConcurrency(selected, READ_CONCURRENCY, launchSelected);
  }

  const promoted: number[] = [];
  const triggered: number[] = [];
  const repairedUnsetStatus: number[] = [];
  const circuitBreakerHalted: number[] = [];
  for (const outcome of outcomes) {
    if (outcome.promoted !== undefined) promoted.push(outcome.promoted);
    if (outcome.triggered !== undefined) triggered.push(outcome.triggered);
    if (outcome.error !== undefined) errors.push(outcome.error);
  }

  let circuitBreakerTransient = false;
  for (const entry of circuitBreakerTrips.slice(0, launchLimit)) {
    const statusCalls = entry.existingItemId ? 1 : 2;
    const commentCalls = entry.comments.circuitBreakerActive ? 0 : 1;
    const needed = statusCalls + commentCalls;
    if (
      hasSubrequestReserve &&
      (remainingSubrequests() <= minRemainingSubrequests ||
        remainingSubrequests() - needed < minRemainingSubrequests)
    ) {
      break;
    }
    try {
      if (counter) counter.used += needed;
      await tripCircuitBreaker(
        token,
        "sweep-unblocked",
        entry.issue,
        entry.comments,
        entry.trip,
        undefined,
        entry.existingItemId,
        counter,
        entry.authoritativeOptionId,
      );
      circuitBreakerHalted.push(entry.issue.number);
    } catch (err) {
      const errEntry = {
        issue: entry.issue.number,
        ...(entry.existingItemId ? { itemId: entry.existingItemId } : {}),
        error: errorMessage(err),
      };
      console.error(JSON.stringify({ kind: "sweep-unblocked", ...errEntry }));
      errors.push(errEntry);
      if (isTransientGitHubError(err)) circuitBreakerTransient = true;
    }
  }

  let unsetRepairTransient = false;
  for (const item of unsetToBacklog.slice(0, launchLimit)) {
    if (
      hasSubrequestReserve &&
      (remainingSubrequests() <= minRemainingSubrequests ||
        remainingSubrequests() - 3 < minRemainingSubrequests)
    ) {
      break;
    }
    try {
      const [fresh, openPr] = await Promise.all([
        fetchIssueDetails(token, item.id, counter, stopForReserve, "tail", nowMs),
        hasOpenAgentPr(token, item.number, counter),
      ]);
      const freshItem = fresh ? getProjectItem(fresh) : undefined;
      const freshComments = fresh ? inspectIssueComments(fresh, nowMs) : null;
      const stillUnset =
        fresh !== null &&
        isLeafTask(fresh) &&
        isTrustedIssueAuthor(fresh) &&
        fresh.projectItems?.pageInfo?.hasNextPage === false &&
        freshItem !== undefined &&
        freshItem.isArchived !== true &&
        (freshItem.fieldValueByName?.optionId ?? null) === null &&
        freshComments !== null &&
        freshComments.tailVerified &&
        !freshComments.inFlightLease &&
        !openPr;
      if (!stillUnset) continue;
      if (hasSubrequestReserve && remainingSubrequests() - 1 < minRemainingSubrequests) {
        break;
      }
      const freshItemId =
        typeof freshItem.id === "string" && freshItem.id.length > 0
          ? freshItem.id
          : item.existingItemId;
      if (counter) counter.used++;
      await setProjectStatus(token, item.id, "Backlog", freshItemId, counter);
      repairedUnsetStatus.push(item.number);
    } catch (err) {
      const entry = {
        issue: item.number,
        itemId: item.existingItemId,
        error: errorMessage(err),
      };
      console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
      errors.push(entry);
      if (isTransientGitHubError(err)) unsetRepairTransient = true;
    }
  }

  const dependabotTriggered: number[] = [];
  let dependabotTransient = false;
  for (const pr of dependabotPrs) {
    if (triggered.length + dependabotTriggered.length >= launchLimit) break;
    if (excluded?.has(pr.number)) continue;
    if (
      hasSubrequestReserve &&
      (remainingSubrequests() <= minRemainingSubrequests ||
        remainingSubrequests() - 3 < minRemainingSubrequests)
    ) {
      break;
    }
    try {
      const prComments = await fetchAllIssueRestComments(token, pr.number, counter, stopForReserve);
      if (prComments.truncated) continue;
      const lowerSha = pr.headRefOid.toLowerCase();
      const runMarker = `${BRIDGE_CONFIG.dependabotRunPrefix}${lowerSha} -->`;
      const hasRunForHead = prComments.items.some(
        (c) => isBridgeRestComment(c) && c.body.trim().toLowerCase() === runMarker,
      );
      if (hasRunForHead) continue;
      if (hasSubrequestReserve && remainingSubrequests() - 2 < minRemainingSubrequests) break;
      const allowStatus = await checkDependabotAllowlistedFiles(
        token,
        pr.number,
        counter,
        stopForReserve,
      );
      if (allowStatus !== "allowed") continue;
      if (hasSubrequestReserve && remainingSubrequests() - 1 < minRemainingSubrequests) break;
      if (counter) counter.used++;
      await postComment(token, pr.number, runMarker, counter, options?.retryVerifySinceMs);
      dependabotTriggered.push(pr.number);
    } catch (err) {
      const entry = { issue: pr.number, error: errorMessage(err) };
      console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
      errors.push(entry);
      if (isTransientGitHubError(err)) dependabotTransient = true;
    }
  }

  inProgressIssues.sort((a, b) => a - b);
  expiredReadyRuns.sort((a, b) => a - b);
  repairedUnsetStatus.sort((a, b) => a - b);
  circuitBreakerHalted.sort((a, b) => a - b);
  const out: Record<string, unknown> = {
    kind: "sweep-unblocked",
    openTasks,
    activeCount: activeIssues.size,
    maxLaunchesPerSweep,
    eligibleCount: eligible.length,
    promoted,
    triggered,
    ...(dependabotTriggered.length > 0 ? { dependabotTriggered } : {}),
    ...(inProgressIssues.length > 0 ? { inProgressIssues } : {}),
    ...(expiredReadyRuns.length > 0 ? { expiredReadyRuns } : {}),
    ...(repairedUnsetStatus.length > 0 ? { repairedUnsetStatus } : {}),
    ...(circuitBreakerHalted.length > 0 ? { circuitBreakerHalted } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
  if (
    dependabotTransient ||
    unsetRepairTransient ||
    circuitBreakerTransient ||
    outcomes.some((outcome) => outcome.transient === true)
  ) {
    markTransientErrorResult(out);
  }
  return out;
};

type ResumeEvaluation =
  | { kind: "none" }
  | { kind: "skip" }
  | {
      kind: "deferred";
      issue: number;
      reason:
        | "merge-conflict-cooldown"
        | "pr-review-rerun-cooldown"
        | "auto-merge-recheck-cooldown";
    }
  | { kind: "budget-exhausted" }
  | { kind: "transient-error"; issue: number; error: string }
  | {
      kind: "circuit-breaker";
      issue: IssueDetailsNode & { id: string; number: number };
      comments: CommentInspection;
      trip: CircuitBreakerTrip | null;
      existingItemId?: string;
      authoritativeOptionId?: string | null;
    }
  | {
      kind: "launch";
      issueId: string;
      issueNumber: number;
      existingItemId?: string;
      previousStatus: StatusName;
      targetStatus: StatusName | null;
      body: string;
      reason: string;
      prNumber?: number;
      sha?: string;
    };

const extractGraphqlCheckRuns = (
  rollupContexts:
    | {
        pageInfo?: { hasNextPage?: boolean } | null;
        nodes?: Array<ResumeCheckRunNode | null> | null;
      }
    | null
    | undefined,
): CheckRunSummary[] => {
  const runs: CheckRunSummary[] = [];
  for (const ctx of rollupContexts?.nodes ?? []) {
    if (!ctx || ctx.__typename !== "CheckRun") continue;
    runs.push({
      ...(typeof ctx.databaseId === "number" ? { id: ctx.databaseId } : {}),
      ...(typeof ctx.name === "string" ? { name: ctx.name } : {}),
      status: typeof ctx.status === "string" ? ctx.status.toLowerCase() : null,
      conclusion: typeof ctx.conclusion === "string" ? ctx.conclusion.toLowerCase() : null,
      completedAt: ctx.completedAt ?? null,
      ...(ctx.checkSuite?.app?.slug
        ? { checkSuite: { app: { slug: ctx.checkSuite.app.slug } } }
        : {}),
    });
  }
  return runs;
};

const evaluateOpenAgentPrRecovery = async (
  token: string,
  issue: IssueDetailsNode & { id: string; number: number },
  latestStatus: StatusName,
  existingItemId: string | undefined,
  comments: CommentInspection,
  openPr: ResumePrNode & { number: number },
  nowMs: number,
  options: {
    mode: "resume" | "dead-worker";
    counter?: SubrequestCounter;
    budgetRemaining?: () => number;
  },
): Promise<ResumeEvaluation> => {
  const { mode, counter, budgetRemaining } = options;
  if (!isWorkerBotGraphqlAuthor(openPr.author)) return { kind: "skip" };
  const prNumber = openPr.number;
  const origHeadSha = typeof openPr.headRefOid === "string" ? openPr.headRefOid.toLowerCase() : "";
  let headSha = origHeadSha;
  let baseRefName = openPr.baseRefName ?? null;
  let autoMergeArmed = openPr.autoMergeRequest != null;
  let isConflicting = openPr.mergeable === "CONFLICTING" || openPr.mergeStateStatus === "DIRTY";
  let mergeableStillUnknown = false;
  const stopForBudget = budgetRemaining
    ? () => budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS
    : undefined;
  if (!isConflicting && (openPr.mergeable === "UNKNOWN" || openPr.mergeable == null)) {
    if (stopForBudget?.()) return { kind: "budget-exhausted" };
    if (counter) counter.used++;
    const restPr = await ghRest<PullSummary>(
      token,
      "GET",
      `/repos/${REPO_FULL}/pulls/${prNumber}`,
      undefined,
      counter,
    );
    if (!isOpenWorkerPullForIssue(restPr, issue.number)) {
      return { kind: "skip" };
    }
    if (typeof restPr.head?.sha === "string" && SHA40_RE.test(restPr.head.sha)) {
      headSha = restPr.head.sha.toLowerCase();
    }
    if (typeof restPr.base?.ref === "string") {
      baseRefName = restPr.base.ref;
    }
    if (restPr.auto_merge !== undefined) {
      autoMergeArmed = restPr.auto_merge != null;
    }
    isConflicting =
      restPr.mergeable === false ||
      restPr.mergeable_state === "dirty" ||
      (restPr.mergeable === null && comments.hasPendingRestackConflict);
    if (!isConflicting && restPr.mergeable === null) {
      mergeableStillUnknown = true;
    }
  }
  if (!SHA40_RE.test(headSha)) return { kind: "skip" };

  if (isConflicting) {
    if (
      comments.latestMergeConflictMs !== null &&
      nowMs - comments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
    ) {
      return { kind: "deferred", issue: issue.number, reason: "merge-conflict-cooldown" };
    }
    return {
      kind: "launch",
      issueId: issue.id,
      issueNumber: issue.number,
      existingItemId,
      previousStatus: latestStatus,
      targetStatus: mode === "resume" ? "In progress" : "In review",
      body: BRIDGE_CONFIG.mergeConflictMarker,
      reason: "merge-conflict",
      prNumber,
    };
  }

  let latestOcPmReviewOnHead: OcPmReviewVerdict | null;
  if (
    openPr.reviews?.pageInfo?.hasNextPage === true ||
    openPr.reviews?.pageInfo?.hasPreviousPage === true ||
    !Array.isArray(openPr.reviews?.nodes) ||
    headSha !== origHeadSha
  ) {
    if (stopForBudget?.()) return { kind: "budget-exhausted" };
    const restReviews = await fetchAllPullReviews(token, prNumber, counter, stopForBudget);
    if (restReviews.truncated) {
      if (stopForBudget?.()) return { kind: "budget-exhausted" };
      return { kind: "transient-error", issue: issue.number, error: "truncated-reviews" };
    }
    latestOcPmReviewOnHead = findLatestOcPmReviewOnHead(
      normalizeRestReviews(restReviews.items),
      headSha,
    );
  } else {
    latestOcPmReviewOnHead = findLatestOcPmReviewOnHead(
      normalizeGraphqlReviews(openPr.reviews.nodes),
      headSha,
    );
  }

  const pendingLlmMatchesHead =
    comments.pendingLlmReview !== null &&
    latestOcPmReviewOnHead?.state !== "APPROVED" &&
    (comments.pendingLlmReview.prNumber === null ||
      comments.pendingLlmReview.prNumber === prNumber) &&
    (comments.pendingLlmReview.shaPrefix === null ||
      headSha.startsWith(comments.pendingLlmReview.shaPrefix));
  const reviewChangesUnhandled =
    latestOcPmReviewOnHead?.state === "CHANGES_REQUESTED" &&
    (mode === "dead-worker" ||
      comments.latestReviewSendbackAt === null ||
      (latestOcPmReviewOnHead.submittedAtMs !== null &&
        latestOcPmReviewOnHead.submittedAtMs > comments.latestReviewSendbackAt));
  if (pendingLlmMatchesHead || reviewChangesUnhandled) {
    return {
      kind: "launch",
      issueId: issue.id,
      issueNumber: issue.number,
      existingItemId,
      previousStatus: latestStatus,
      targetStatus: mode === "resume" ? "In progress" : "In review",
      body: BRIDGE_CONFIG.llmSendbackMarker,
      reason: "llm-sendback",
      prNumber,
      sha: headSha,
    };
  }

  const retryEvaluation = (): ResumeEvaluation => ({
    kind: "launch",
    issueId: issue.id,
    issueNumber: issue.number,
    existingItemId,
    previousStatus: latestStatus,
    targetStatus: mode === "resume" ? "In progress" : "In review",
    body: BRIDGE_CONFIG.retryMarker,
    reason: "retry",
    prNumber,
  });

  if (mode === "resume" && comments.hasUnhandledAttemptFailed) {
    return retryEvaluation();
  }

  const rollupContexts = openPr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const gqlCheckRuns = extractGraphqlCheckRuns(rollupContexts);
  let commitRuns: CheckRunSummary[] = gqlCheckRuns;
  if (
    headSha !== origHeadSha ||
    !rollupContexts ||
    rollupContexts.pageInfo?.hasNextPage === true ||
    gqlCheckRuns.length === 0
  ) {
    if (stopForBudget?.()) return { kind: "budget-exhausted" };
    const restRuns = await fetchCommitCheckRuns(token, headSha, counter, stopForBudget);
    if (restRuns.truncated) {
      if (stopForBudget?.()) return { kind: "budget-exhausted" };
      return { kind: "transient-error", issue: issue.number, error: "truncated-check-runs" };
    }
    commitRuns = restRuns.runs;
  }

  const relevant = latestCheckRuns(commitRuns).filter(
    (r) => !isNonBlockingCheckRun(r.name) && !isCancelledMatrixPlaceholder(r),
  );
  if (relevant.length === 0 || relevant.some((r) => isCheckRunPending(r))) {
    if (mode === "dead-worker" && comments.hasUnhandledAttemptFailed) {
      return retryEvaluation();
    }
    return mergeableStillUnknown
      ? { kind: "transient-error", issue: issue.number, error: "mergeable-unknown" }
      : { kind: "none" };
  }
  const failed = relevant.filter(
    (r) =>
      typeof r.conclusion === "string" && FATAL_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()),
  );
  const nonReviewFailed = failed.filter((r) => !isLlmReviewCheckRun(r.name, checkRunAppSlug(r)));
  const reviewFailed = failed.filter((r) => isLlmReviewCheckRun(r.name, checkRunAppSlug(r)));
  if (nonReviewFailed.length === 0 && reviewFailed.length > 0 && !latestOcPmReviewOnHead) {
    const lastRerunMs = comments.latestPrReviewRerunMs.get(`${prNumber}:${headSha}`);
    if (lastRerunMs !== undefined && nowMs - lastRerunMs < BRIDGE_CONFIG.prReviewRerunCooldownMs) {
      return { kind: "deferred", issue: issue.number, reason: "pr-review-rerun-cooldown" };
    }
    return {
      kind: "launch",
      issueId: issue.id,
      issueNumber: issue.number,
      existingItemId,
      previousStatus: latestStatus,
      targetStatus: mode === "resume" ? null : "In review",
      body: `${BRIDGE_CONFIG.prReviewRerunPrefix}pr=#${prNumber} sha=${headSha} -->`,
      reason: "pr-review-rerun",
      prNumber,
      sha: headSha,
    };
  }
  if (nonReviewFailed.length > 0) {
    if (!comments.retriedCiFailureShas.has(headSha)) {
      return {
        kind: "launch",
        issueId: issue.id,
        issueNumber: issue.number,
        existingItemId,
        previousStatus: latestStatus,
        targetStatus: mode === "resume" ? "In progress" : "In review",
        body: `${BRIDGE_CONFIG.ciFailurePrefix}sha=${headSha} -->`,
        reason: "ci-failure",
        prNumber,
        sha: headSha,
      };
    }
    if (mode === "dead-worker") {
      return {
        kind: "launch",
        issueId: issue.id,
        issueNumber: issue.number,
        existingItemId,
        previousStatus: latestStatus,
        targetStatus: "In review",
        body: BRIDGE_CONFIG.retryMarker,
        reason: "ci-failure-retry",
        prNumber,
        sha: headSha,
      };
    }
  }
  if (
    latestOcPmReviewOnHead?.state === "APPROVED" &&
    inspectCommitChecksForRecheck(commitRuns, { ocPmApprovedOnHead: true }) === "ready" &&
    baseRefName === "main" &&
    !autoMergeArmed
  ) {
    const lastRecheckMs = comments.latestAutoMergeRecheckMs.get(`${prNumber}:${headSha}`);
    if (
      lastRecheckMs !== undefined &&
      nowMs - lastRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
    ) {
      return { kind: "deferred", issue: issue.number, reason: "auto-merge-recheck-cooldown" };
    }
    if (stopForBudget?.()) return { kind: "budget-exhausted" };
    const prScope = await fetchVerifiedPullScope(
      token,
      prNumber,
      undefined,
      counter,
      stopForBudget,
    );
    if (prScope === null) {
      if (stopForBudget?.()) return { kind: "budget-exhausted" };
      return { kind: "transient-error", issue: issue.number, error: "truncated-pr-files" };
    }
    if (
      inspectCommitChecksForRecheck(commitRuns, {
        ocPmApprovedOnHead: true,
        scope: prScope,
      }) === "ready"
    ) {
      return {
        kind: "launch",
        issueId: issue.id,
        issueNumber: issue.number,
        existingItemId,
        previousStatus: latestStatus,
        targetStatus: mode === "resume" ? null : "In review",
        body: `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${prNumber} sha=${headSha} -->`,
        reason: "auto-merge-recheck",
        prNumber,
        sha: headSha,
      };
    }
  }
  if (mode === "dead-worker" && comments.hasUnhandledAttemptFailed) {
    return retryEvaluation();
  }
  if (mergeableStillUnknown) {
    return { kind: "transient-error", issue: issue.number, error: "mergeable-unknown" };
  }
  return { kind: "none" };
};

const evaluateResumeCandidate = async (
  token: string,
  issue: IssueDetailsNode,
  knownProject: { status: StatusName; existingItemId?: string },
  openPr: (ResumePrNode & { number: number }) | undefined,
  hasAnyOpenPr: boolean,
  nowMs: number,
  counter?: SubrequestCounter,
  budgetRemaining?: () => number,
): Promise<Exclude<ResumeEvaluation, { kind: "skip" }>> => {
  if (!issue.id || typeof issue.number !== "number") return { kind: "none" };
  if (!isLeafTask(issue) || !isTrustedIssueAuthor(issue) || !isIssueUnblocked(issue)) {
    return { kind: "none" };
  }
  if (inspectNeedsOwner(issue) !== "none") return { kind: "none" };
  const projectItem = getProjectItem(issue);
  if (projectItem?.isArchived === true) return { kind: "none" };
  const latestStatus = projectItem
    ? optionIdToStatusName(projectItem.fieldValueByName?.optionId)
    : knownProject.status;
  if (latestStatus !== "In review" && latestStatus !== "Backlog" && latestStatus !== "Ready") {
    return { kind: "none" };
  }
  const comments = inspectIssueComments(issue, nowMs);
  if (!comments.windowVerified || comments.inFlightLease) return { kind: "none" };
  const existingItemId = projectItem?.id ?? knownProject.existingItemId;
  const resumeTrip = evaluateCircuitBreakerTrip(comments);
  if (comments.circuitBreakerActive || resumeTrip !== null) {
    if (comments.circuitBreakerActive && latestStatus === "Backlog") {
      return { kind: "none" };
    }
    return {
      kind: "circuit-breaker",
      issue: { ...issue, id: issue.id, number: issue.number },
      comments,
      trip: resumeTrip,
      ...(existingItemId ? { existingItemId } : {}),
      authoritativeOptionId: projectItem?.fieldValueByName?.optionId ?? null,
    };
  }

  if (openPr !== undefined) {
    const prEval = await evaluateOpenAgentPrRecovery(
      token,
      issue as IssueDetailsNode & { id: string; number: number },
      latestStatus,
      existingItemId,
      comments,
      openPr,
      nowMs,
      { mode: "resume", counter, budgetRemaining },
    );
    return prEval.kind === "skip" ? { kind: "none" } : prEval;
  }

  if (hasAnyOpenPr) return { kind: "none" };
  if (!comments.pmDecomposedVerified) return { kind: "none" };

  if (comments.hasPmDecomposed) {
    return {
      kind: "launch",
      issueId: issue.id,
      issueNumber: issue.number,
      existingItemId,
      previousStatus: latestStatus,
      targetStatus: latestStatus === "Ready" ? null : "Ready",
      body: BRIDGE_CONFIG.unblockedRetryMarker,
      reason: "unblocked-retry",
    };
  }
  if (comments.hasUnhandledAttemptFailed || latestStatus === "In review") {
    return {
      kind: "launch",
      issueId: issue.id,
      issueNumber: issue.number,
      existingItemId,
      previousStatus: latestStatus,
      targetStatus: "In progress",
      body: BRIDGE_CONFIG.retryMarker,
      reason: "retry",
    };
  }
  return { kind: "none" };
};

export const reconcileKillSwitchResume = async (
  token: string,
  nowMs = Date.now(),
  options?: {
    maxLaunches?: number;
    maxSubrequests?: number;
    subrequestCounter?: SubrequestCounter;
    excludeIssues?: ReadonlySet<number>;
    prefetchedIssues?: { nodes: IssueDetailsNode[]; truncated: boolean };
    prefetchedPrs?: { nodes: ResumePrNode[]; truncated: boolean };
  },
): Promise<Record<string, unknown>> => {
  const launchLimit = Math.max(0, options?.maxLaunches ?? BRIDGE_CONFIG.maxLaunchesPerSweep);
  const maxSubrequests = options?.maxSubrequests ?? MAX_SCHEDULED_SUBREQUESTS;
  const counter: SubrequestCounter = options?.subrequestCounter ?? {
    used: 0,
    limit: maxSubrequests,
  };
  if (counter.limit === undefined) counter.limit = maxSubrequests;
  const budgetRemaining = (): number => maxSubrequests - counter.used;
  const excluded = options?.excludeIssues;
  const [issuesResp, prsResp] = await Promise.all([
    options?.prefetchedIssues
      ? Promise.resolve(options.prefetchedIssues)
      : fetchAllOpenIssues(token, counter),
    options?.prefetchedPrs
      ? Promise.resolve(options.prefetchedPrs)
      : fetchAllOpenPrsForResume(token, counter),
  ]);
  if (issuesResp.truncated || prsResp.truncated) {
    return {
      kind: "kill-switch-resume",
      skipped: true,
      reason: "truncated-snapshot",
      completed: false,
      remainingResumable: 1,
      subrequestsUsed: counter.used,
    };
  }

  const { openAnyPrIssues, openPrByIssue } = collectOpenAgentPrMap(prsResp.nodes);
  const dependabotPrs = collectOpenDependabotPrs(prsResp.nodes).filter(
    (pr) => !excluded?.has(pr.number),
  );
  const dependabotReservedSubrequests =
    dependabotPrs.length > 0
      ? Math.min(
          Math.max(LAUNCH_HEADROOM_SUBREQUESTS + 2, dependabotPrs.length * 4),
          Math.floor(maxSubrequests / 3),
        )
      : 0;
  const issueBudgetRemaining = (): number =>
    Math.max(0, budgetRemaining() - dependabotReservedSubrequests);

  const leafTrusted: Array<IssueDetailsNode & { id: string; number: number }> = [];
  for (const raw of issuesResp.nodes) {
    if (!raw.id || typeof raw.number !== "number") continue;
    if (excluded?.has(raw.number)) continue;
    if (!isLeafTask(raw) || !isTrustedIssueAuthor(raw)) continue;
    leafTrusted.push(raw as IssueDetailsNode & { id: string; number: number });
  }

  const errors: Array<{ issue: number; error: string; rollbackError?: string }> = [];
  const deferredIssues: Array<{ issue: number; reason: string }> = [];
  let remainingResumable = 0;
  let issueBudgetExhausted = false;
  let budgetExhausted = false;
  const resolvedProjectItems: Array<ForwardPage<IssueProjectItem> | null | undefined> = [];
  for (const raw of leafTrusted) {
    if (raw.projectItems?.pageInfo?.hasNextPage !== true) {
      resolvedProjectItems.push(raw.projectItems);
      continue;
    }
    const hasProject3 = raw.projectItems.nodes?.some(
      (item) => item?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (hasProject3) {
      resolvedProjectItems.push(raw.projectItems);
      continue;
    }
    if (issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1) {
      remainingResumable++;
      issueBudgetExhausted = true;
      resolvedProjectItems.push({
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: raw.projectItems.nodes ?? [],
      });
      continue;
    }
    try {
      resolvedProjectItems.push(
        await paginateForwardConnection(
          token,
          raw.id,
          raw.projectItems,
          PROJECT_ITEMS_PAGE_QUERY,
          (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
          counter,
          () => issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1,
        ),
      );
    } catch (err) {
      const entry = { issue: raw.number, error: errorMessage(err) };
      console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
      errors.push(entry);
      remainingResumable++;
      resolvedProjectItems.push({
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: raw.projectItems.nodes ?? [],
      });
    }
  }

  const candidates: Array<{
    id: string;
    number: number;
    status: StatusName;
    existingItemId?: string;
  }> = [];
  for (let i = 0; i < leafTrusted.length; i++) {
    const raw = leafTrusted[i];
    const projectItems = resolvedProjectItems[i];
    if (!raw) continue;
    const projectItem = projectItems?.nodes?.find(
      (entry): entry is IssueProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (!projectItem) {
      if (projectItems?.pageInfo?.hasNextPage === true) {
        if (issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1) {
          issueBudgetExhausted = true;
          remainingResumable++;
        } else {
          const entry = { issue: raw.number, error: "truncated-project-items" };
          console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
          errors.push(entry);
          remainingResumable++;
        }
      }
      continue;
    }
    if (projectItem.isArchived === true) continue;
    const status = optionIdToStatusName(projectItem.fieldValueByName?.optionId);
    if (status !== "In review" && status !== "Backlog" && status !== "Ready") continue;
    candidates.push({
      id: raw.id,
      number: raw.number,
      status,
      ...(typeof projectItem.id === "string" && projectItem.id.length > 0
        ? { existingItemId: projectItem.id }
        : {}),
    });
  }
  candidates.sort((a, b) => a.number - b.number);

  let inspectedCount = 0;
  const triggered: number[] = [];
  const actions: Array<Record<string, unknown>> = [];

  for (let i = 0; i < candidates.length; i += RESUME_HYDRATE_BATCH_SIZE) {
    if (triggered.length >= launchLimit && remainingResumable > 0) break;
    if (issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1) {
      remainingResumable++;
      issueBudgetExhausted = true;
      break;
    }
    const batch = candidates.slice(i, i + RESUME_HYDRATE_BATCH_SIZE);
    let batchData: { nodes?: Array<IssueDetailsNode | null> | null };
    try {
      counter.used++;
      batchData = await ghGraphql<{ nodes?: Array<IssueDetailsNode | null> | null }>(
        token,
        ISSUE_BATCH_DETAILS_QUERY,
        { ids: batch.map((c) => c.id) },
        counter,
      );
    } catch (err) {
      const errText = errorMessage(err);
      for (const cand of batch) {
        const entry = { issue: cand.number, error: errText };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
      }
      continue;
    }
    const byId = new Map<string, IssueDetailsNode>();
    for (const rawNode of batchData.nodes ?? []) {
      if (rawNode?.id) byId.set(rawNode.id, rawNode);
    }
    const orderedPairs = batch
      .map((cand) => {
        const node = byId.get(cand.id);
        return node ? { cand, node } : null;
      })
      .filter(
        (pair): pair is { cand: (typeof batch)[number]; node: IssueDetailsNode } => pair !== null,
      );
    const hydratedPairs: Array<{ cand: (typeof batch)[number]; issue: IssueDetailsNode }> = [];
    for (const pair of orderedPairs) {
      const needsPagination =
        pair.node.blockedBy?.pageInfo?.hasNextPage === true ||
        pair.node.projectItems?.pageInfo?.hasNextPage === true ||
        pair.node.labels?.pageInfo?.hasNextPage === true ||
        needsCommentPagination(pair.node.comments, "full", nowMs);
      if (needsPagination && issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
        remainingResumable++;
        issueBudgetExhausted = true;
        break;
      }
      try {
        const hydratedIssue = await hydrateIssueConnections(
          token,
          pair.node,
          counter,
          () => issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS,
          "full",
          nowMs,
        );
        if (needsPagination && issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
          remainingResumable++;
          issueBudgetExhausted = true;
          break;
        }
        hydratedPairs.push({ cand: pair.cand, issue: hydratedIssue });
      } catch (err) {
        const entry = { issue: pair.cand.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
      }
    }

    for (const { cand, issue } of hydratedPairs) {
      if (typeof issue.number !== "number") continue;
      if (issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
        remainingResumable++;
        issueBudgetExhausted = true;
        break;
      }
      inspectedCount++;
      let evaluation: ResumeEvaluation;
      try {
        evaluation = await evaluateResumeCandidate(
          token,
          issue,
          { status: cand.status, existingItemId: cand.existingItemId },
          openPrByIssue.get(issue.number),
          openAnyPrIssues.has(issue.number),
          nowMs,
          counter,
          issueBudgetRemaining,
        );
      } catch (err) {
        const entry = { issue: issue.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      if (evaluation.kind === "none") continue;
      if (evaluation.kind === "budget-exhausted") {
        remainingResumable++;
        issueBudgetExhausted = true;
        break;
      }
      if (evaluation.kind === "deferred") {
        deferredIssues.push({ issue: evaluation.issue, reason: evaluation.reason });
        remainingResumable++;
        continue;
      }
      if (evaluation.kind === "transient-error") {
        const entry = { issue: evaluation.issue, error: evaluation.error };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      if (evaluation.kind === "circuit-breaker") {
        if (actions.length >= launchLimit) {
          remainingResumable++;
          break;
        }
        const statusCalls = evaluation.existingItemId ? 1 : 2;
        const commentCalls = evaluation.comments.circuitBreakerActive ? 0 : 1;
        const needed = statusCalls + commentCalls;
        if (issueBudgetRemaining() < needed) {
          remainingResumable++;
          issueBudgetExhausted = true;
          break;
        }
        counter.used += needed;
        try {
          await tripCircuitBreaker(
            token,
            "kill-switch-resume",
            evaluation.issue,
            evaluation.comments,
            evaluation.trip,
            undefined,
            evaluation.existingItemId,
            counter,
            evaluation.authoritativeOptionId,
          );
          actions.push({
            issue: evaluation.issue.number,
            status: "Backlog",
            reason: "circuit-breaker",
            ...(evaluation.trip
              ? { tripReason: evaluation.trip.reason, count: evaluation.trip.count }
              : {}),
          });
        } catch (err) {
          const entry = { issue: evaluation.issue.number, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
          errors.push(entry);
          remainingResumable++;
        }
        continue;
      }
      if (actions.length >= launchLimit) {
        remainingResumable++;
        break;
      }
      if (issueBudgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
        remainingResumable++;
        issueBudgetExhausted = true;
        break;
      }
      const meta: Record<string, unknown> = {
        reason: evaluation.reason,
        ...(evaluation.prNumber !== undefined ? { pr: evaluation.prNumber } : {}),
        ...(evaluation.sha !== undefined ? { sha: evaluation.sha } : {}),
      };
      if (evaluation.targetStatus !== null) {
        const statusCalls = evaluation.existingItemId ? 1 : 2;
        counter.used += statusCalls + 1;
        try {
          const launchRes = await launchWithStatus(
            token,
            "kill-switch-resume",
            evaluation.issueId,
            evaluation.issueNumber,
            evaluation.body,
            evaluation.targetStatus,
            evaluation.previousStatus,
            meta,
            evaluation.existingItemId,
            counter,
          );
          if (launchRes.triggered === true) {
            triggered.push(evaluation.issueNumber);
            actions.push({ issue: evaluation.issueNumber, ...meta });
          } else {
            counter.used++;
            const entry: { issue: number; error: string; rollbackError?: string } = {
              issue: evaluation.issueNumber,
              error: typeof launchRes.error === "string" ? launchRes.error : "launch-failed",
              ...(typeof launchRes.rollbackError === "string"
                ? { rollbackError: launchRes.rollbackError }
                : {}),
            };
            errors.push(entry);
            remainingResumable++;
          }
        } catch (err) {
          const entry = { issue: evaluation.issueNumber, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
          errors.push(entry);
          remainingResumable++;
        }
      } else {
        try {
          counter.used++;
          await postComment(token, evaluation.issueNumber, evaluation.body, counter);
          triggered.push(evaluation.issueNumber);
          actions.push({ issue: evaluation.issueNumber, ...meta });
        } catch (err) {
          const entry = { issue: evaluation.issueNumber, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
          errors.push(entry);
          remainingResumable++;
        }
      }
    }
    if (issueBudgetExhausted) break;
  }

  for (const pr of dependabotPrs) {
    if (triggered.length >= launchLimit) {
      remainingResumable++;
      break;
    }
    if (budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
      remainingResumable++;
      budgetExhausted = true;
      break;
    }
    inspectedCount++;
    const checkAllowlistedForResume = async (): Promise<"allowed" | "skip" | "break"> => {
      if (budgetRemaining() < 2) {
        remainingResumable++;
        budgetExhausted = true;
        return "break";
      }
      let allowStatus: "allowed" | "disallowed" | "truncated";
      try {
        allowStatus = await checkDependabotAllowlistedFiles(
          token,
          pr.number,
          counter,
          () => budgetRemaining() < 2,
        );
      } catch (err) {
        const entry = { issue: pr.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        return "skip";
      }
      if (allowStatus === "disallowed") return "skip";
      if (allowStatus === "truncated") {
        if (budgetRemaining() < 2) {
          remainingResumable++;
          budgetExhausted = true;
          return "break";
        }
        const entry = { issue: pr.number, error: "truncated-dependabot-files" };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        return "skip";
      }
      return "allowed";
    };
    let prComments: { items: RestIssueComment[]; truncated: boolean };
    try {
      prComments = await fetchAllIssueRestComments(
        token,
        pr.number,
        counter,
        () => budgetRemaining() < 2,
      );
    } catch (err) {
      const entry = { issue: pr.number, error: errorMessage(err) };
      console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
      errors.push(entry);
      remainingResumable++;
      continue;
    }
    if (prComments.truncated) {
      if (budgetRemaining() < 2) {
        remainingResumable++;
        budgetExhausted = true;
        break;
      }
      const entry = { issue: pr.number, error: "truncated-dependabot-comments" };
      console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
      errors.push(entry);
      remainingResumable++;
      continue;
    }
    const lowerSha = pr.headRefOid.toLowerCase();
    const runMarker = `${BRIDGE_CONFIG.dependabotRunPrefix}${lowerSha} -->`;
    const recheckMarker = dependabotRecheckMarker(lowerSha);
    const hasRunForHead = prComments.items.some(
      (c) => isBridgeRestComment(c) && c.body.trim().toLowerCase() === runMarker,
    );
    if (!hasRunForHead) {
      const allowOutcome = await checkAllowlistedForResume();
      if (allowOutcome === "break") break;
      if (allowOutcome === "skip") continue;
      if (budgetRemaining() < 1) {
        remainingResumable++;
        budgetExhausted = true;
        break;
      }
      try {
        counter.used++;
        await postComment(token, pr.number, runMarker, counter);
        triggered.push(pr.number);
        actions.push({ pr: pr.number, sha: lowerSha, reason: "dependabot-run" });
      } catch (err) {
        const entry = { issue: pr.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
      }
      continue;
    }
    let latestOcPmReviewOnHead: OcPmReviewVerdict | null = null;
    if (
      pr.reviews?.pageInfo?.hasNextPage === true ||
      pr.reviews?.pageInfo?.hasPreviousPage === true
    ) {
      if (budgetRemaining() < 2) {
        remainingResumable++;
        budgetExhausted = true;
        break;
      }
      let restReviews: { items: PullReviewSummary[]; truncated: boolean };
      try {
        restReviews = await fetchAllPullReviews(
          token,
          pr.number,
          counter,
          () => budgetRemaining() < 2,
        );
      } catch (err) {
        const entry = { issue: pr.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      if (restReviews.truncated) {
        if (budgetRemaining() < 2) {
          remainingResumable++;
          budgetExhausted = true;
          break;
        }
        const entry = { issue: pr.number, error: "truncated-dependabot-reviews" };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      latestOcPmReviewOnHead = findLatestOcPmReviewOnHead(
        normalizeRestReviews(restReviews.items),
        lowerSha,
      );
    } else if (Array.isArray(pr.reviews?.nodes)) {
      latestOcPmReviewOnHead = findLatestOcPmReviewOnHead(
        normalizeGraphqlReviews(pr.reviews.nodes),
        lowerSha,
      );
    }
    if (latestOcPmReviewOnHead?.state !== "APPROVED") continue;
    const rollupContexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
    let checkRuns = extractGraphqlCheckRuns(rollupContexts);
    if (
      !rollupContexts ||
      rollupContexts.pageInfo?.hasNextPage === true ||
      checkRuns.length === 0
    ) {
      if (budgetRemaining() < 2) {
        remainingResumable++;
        budgetExhausted = true;
        break;
      }
      let restRuns: { runs: CheckRunSummary[]; truncated: boolean };
      try {
        restRuns = await fetchCommitCheckRuns(
          token,
          lowerSha,
          counter,
          () => budgetRemaining() < 2,
        );
      } catch (err) {
        const entry = { issue: pr.number, error: errorMessage(err) };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      if (restRuns.truncated) {
        if (budgetRemaining() < 2) {
          remainingResumable++;
          budgetExhausted = true;
          break;
        }
        const entry = { issue: pr.number, error: "truncated-dependabot-check-runs" };
        console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
        errors.push(entry);
        remainingResumable++;
        continue;
      }
      checkRuns = restRuns.runs;
    }
    if (
      inspectCommitChecksForRecheck(checkRuns, {
        ocPmApprovedOnHead: false,
        requiredChecks: [CHECK_TIER0],
      }) !== "ready"
    ) {
      continue;
    }
    let latestRecheckMs: number | null = null;
    for (const c of prComments.items) {
      if (!isBridgeRestComment(c) || !isDependabotRecheckMarkerBody(c.body, lowerSha)) continue;
      const parsedMs = parseTimestampMs(c.created_at);
      const effectiveMs = parsedMs ?? nowMs;
      latestRecheckMs =
        latestRecheckMs === null ? effectiveMs : Math.max(latestRecheckMs, effectiveMs);
    }
    if (
      latestRecheckMs !== null &&
      nowMs - latestRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
    ) {
      deferredIssues.push({ issue: pr.number, reason: "dependabot-recheck-cooldown" });
      remainingResumable++;
      continue;
    }
    const allowOutcome = await checkAllowlistedForResume();
    if (allowOutcome === "break") break;
    if (allowOutcome === "skip") continue;
    if (budgetRemaining() < 1) {
      remainingResumable++;
      budgetExhausted = true;
      break;
    }
    try {
      counter.used++;
      await postComment(token, pr.number, recheckMarker, counter);
      triggered.push(pr.number);
      actions.push({ pr: pr.number, sha: lowerSha, reason: "dependabot-recheck" });
    } catch (err) {
      const entry = { issue: pr.number, error: errorMessage(err) };
      console.error(JSON.stringify({ kind: "kill-switch-resume", ...entry }));
      errors.push(entry);
      remainingResumable++;
    }
  }

  const anyBudgetExhausted = issueBudgetExhausted || budgetExhausted;
  return {
    kind: "kill-switch-resume",
    inspected: inspectedCount,
    maxLaunches: launchLimit,
    triggered,
    actions,
    remainingResumable,
    completed: remainingResumable === 0,
    subrequestsUsed: counter.used,
    ...(deferredIssues.length > 0 ? { deferredIssues } : {}),
    ...(anyBudgetExhausted ? { budgetExhausted: true } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
};

const countOpenBlocking = (node: IssueDetailsNode): number =>
  Array.isArray(node.blocking?.nodes)
    ? node.blocking.nodes.filter((b) => b?.state === "OPEN").length
    : 0;

const isStaleDeadWorkerComments = (comments: CommentInspection, nowMs: number): boolean =>
  (comments.leaseActive &&
    comments.latestLeaseStartMs !== null &&
    nowMs - comments.latestLeaseStartMs > BRIDGE_CONFIG.deadWorkerStaleWindowMs) ||
  (!comments.leaseActive &&
    comments.latestWorkerLifecycleKind === "finished" &&
    comments.latestFinishedOutcomeKind !== null &&
    comments.latestFinishedAtMs !== null &&
    nowMs - comments.latestFinishedAtMs > BRIDGE_CONFIG.deadWorkerStaleWindowMs);

const isStaleDeadReadyComments = (comments: CommentInspection, nowMs: number): boolean =>
  comments.leaseActive &&
  comments.latestWorkerLifecycleKind === null &&
  comments.latestLeaseStartMs !== null &&
  nowMs - comments.latestLeaseStartMs > BRIDGE_CONFIG.deadWorkerStaleWindowMs;

const canSkipDeadWorkerBeforeHydration = (
  rawNode: IssueDetailsNode,
  nowMs: number,
  openAnyPrIssues: ReadonlySet<number>,
  openPrByIssue: ReadonlyMap<number, ResumePrNode & { number: number }>,
  fallbackStatus?: "In progress" | "Ready",
): boolean => {
  if (!rawNode.id || typeof rawNode.number !== "number") return true;
  if (!isLeafTask(rawNode) || !isTrustedIssueAuthor(rawNode)) return true;
  if (
    Array.isArray(rawNode.blockedBy?.nodes) &&
    rawNode.blockedBy.nodes.some((b) => b?.state !== "CLOSED")
  ) {
    return true;
  }
  if (
    Array.isArray(rawNode.labels?.nodes) &&
    rawNode.labels.nodes.some(
      (l) => typeof l?.name === "string" && l.name.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel,
    )
  ) {
    return true;
  }
  const projectItem = getProjectItem(rawNode);
  const statusName =
    projectItem !== undefined
      ? optionIdToStatusName(projectItem.fieldValueByName?.optionId)
      : fallbackStatus;
  if (
    projectItem !== undefined &&
    (projectItem.isArchived === true || (statusName !== "In progress" && statusName !== "Ready"))
  ) {
    return true;
  }
  if (statusName === "Ready") {
    if (openAnyPrIssues.has(rawNode.number)) return true;
    const tail = inspectIssueComments(rawNode, nowMs);
    if (tail.hasNullNode || tail.hasPmDecomposed || tail.circuitBreakerActive) {
      return true;
    }
    if (
      tail.latestDeadWorkerRecoveryMs !== null &&
      nowMs - tail.latestDeadWorkerRecoveryMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
    ) {
      return true;
    }
    if (tail.latestWorkerLifecycleKind !== null) return true;
    if (
      tail.latestLeaseStartMs !== null &&
      nowMs - tail.latestLeaseStartMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
    ) {
      return true;
    }
    if (!tail.leaseActive && (tail.verified || tail.latestRequeueAtMs !== null)) {
      return true;
    }
    return false;
  }
  if (openAnyPrIssues.has(rawNode.number) && !openPrByIssue.has(rawNode.number)) {
    return true;
  }
  const tail = inspectIssueComments(rawNode, nowMs);
  if (tail.hasNullNode || tail.hasPmDecomposed || tail.circuitBreakerActive) {
    return true;
  }
  if (
    tail.latestDeadWorkerRecoveryMs !== null &&
    nowMs - tail.latestDeadWorkerRecoveryMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
  ) {
    return true;
  }
  if (
    tail.latestLeaseStartMs !== null &&
    nowMs - tail.latestLeaseStartMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
  ) {
    return true;
  }
  if (!tail.leaseActive) {
    if (tail.latestWorkerLifecycleKind === "finished" && tail.latestFinishedOutcomeKind !== null) {
      if (
        tail.latestFinishedAtMs === null ||
        nowMs - tail.latestFinishedAtMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
      ) {
        return true;
      }
    } else if (tail.latestFinishedAtMs !== null || tail.verified) {
      return true;
    }
  }
  return false;
};

export const recoverDeadInProgressWorkers = async (
  token: string,
  nowMs = Date.now(),
  options?: {
    maxRecoveries?: number;
    maxSubrequests?: number;
    subrequestCounter?: SubrequestCounter;
    excludeIssues?: ReadonlySet<number>;
    prefetchedIssues?: { nodes: IssueDetailsNode[]; truncated: boolean };
    prefetchedPrs?: { nodes: readonly (SweepPrNode | ResumePrNode)[]; truncated: boolean };
  },
): Promise<Record<string, unknown>> => {
  const recoveryLimit = Math.max(
    0,
    options?.maxRecoveries ?? BRIDGE_CONFIG.maxDeadWorkerRecoveriesPerTick,
  );
  const maxSubrequests = options?.maxSubrequests ?? MAX_SCHEDULED_SUBREQUESTS;
  const counter: SubrequestCounter = options?.subrequestCounter ?? {
    used: 0,
    limit: maxSubrequests,
  };
  if (counter.limit === undefined) counter.limit = maxSubrequests;
  const budgetRemaining = (): number => maxSubrequests - counter.used;
  const excluded = options?.excludeIssues;
  if (recoveryLimit === 0) {
    return {
      kind: "dead-worker-recovery",
      inspected: 0,
      maxRecoveries: 0,
      recovered: [],
      actions: [],
      subrequestsUsed: counter.used,
    };
  }
  const [issuesResp, prsResp] = await Promise.all([
    options?.prefetchedIssues
      ? Promise.resolve(options.prefetchedIssues)
      : fetchAllOpenIssues(token, counter),
    options?.prefetchedPrs
      ? Promise.resolve(options.prefetchedPrs)
      : fetchOpenSweepPrsPage(token, counter),
  ]);
  if (issuesResp.truncated || prsResp.truncated) {
    return skipAct("dead-worker-recovery", {
      reason: "truncated-snapshot",
      subrequestsUsed: counter.used,
    });
  }

  const { openAnyPrIssues, openPrByIssue } = collectOpenAgentPrMap(prsResp.nodes);

  const leafTrusted: Array<IssueDetailsNode & { id: string; number: number }> = [];
  for (const raw of issuesResp.nodes) {
    if (!raw.id || typeof raw.number !== "number") continue;
    if (excluded?.has(raw.number)) continue;
    if (!isLeafTask(raw) || !isTrustedIssueAuthor(raw)) continue;
    leafTrusted.push(raw as IssueDetailsNode & { id: string; number: number });
  }

  const errors: Array<{ issue: number; error: string; rollbackError?: string }> = [];
  const deferredIssues: Array<{ issue: number; reason: string }> = [];
  let budgetExhausted = false;
  const resolvedProjectItems: Array<ForwardPage<IssueProjectItem> | null | undefined> = [];
  for (const raw of leafTrusted) {
    if (raw.projectItems?.pageInfo?.hasNextPage !== true) {
      resolvedProjectItems.push(raw.projectItems);
      continue;
    }
    const hasProject3 = raw.projectItems.nodes?.some(
      (item) => item?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (hasProject3) {
      resolvedProjectItems.push(raw.projectItems);
      continue;
    }
    if (budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1) {
      budgetExhausted = true;
      resolvedProjectItems.push({
        pageInfo: { hasNextPage: true, endCursor: null },
        nodes: raw.projectItems.nodes ?? [],
      });
      continue;
    }
    try {
      resolvedProjectItems.push(
        await paginateForwardConnection(
          token,
          raw.id,
          raw.projectItems,
          PROJECT_ITEMS_PAGE_QUERY,
          (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
          counter,
          () => budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS + 1,
        ),
      );
    } catch (err) {
      const entry = { issue: raw.number, error: errorMessage(err) };
      console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
      errors.push(entry);
      resolvedProjectItems.push({
        pageInfo: { hasNextPage: true, endCursor: null },
        nodes: raw.projectItems.nodes ?? [],
      });
    }
  }

  type DeadWorkerCandidate = {
    id: string;
    number: number;
    status: "In progress" | "Ready";
    existingItemId?: string;
    openBlocking: number;
    updatedAtMs: number | null;
    isStaleUpdatedAt: boolean;
  };
  const inProgressCandidates: DeadWorkerCandidate[] = [];
  const readyCandidates: DeadWorkerCandidate[] = [];
  for (let i = 0; i < leafTrusted.length; i++) {
    const raw = leafTrusted[i];
    const projectItems = resolvedProjectItems[i];
    if (!raw || !projectItems) continue;
    const projectItem = projectItems.nodes?.find(
      (entry): entry is IssueProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (!projectItem || projectItem.isArchived === true) continue;
    const statusName = optionIdToStatusName(projectItem.fieldValueByName?.optionId);
    if (statusName !== "In progress" && statusName !== "Ready") continue;
    if (statusName === "Ready" && openAnyPrIssues.has(raw.number)) continue;
    const updatedAtMs = parseTimestampMs(raw.updatedAt);
    const candidate: DeadWorkerCandidate = {
      id: raw.id,
      number: raw.number,
      status: statusName,
      ...(typeof projectItem.id === "string" && projectItem.id.length > 0
        ? { existingItemId: projectItem.id }
        : {}),
      openBlocking: countOpenBlocking(raw),
      updatedAtMs,
      isStaleUpdatedAt:
        updatedAtMs === null || nowMs - updatedAtMs > BRIDGE_CONFIG.deadWorkerStaleWindowMs,
    };
    if (statusName === "In progress") {
      inProgressCandidates.push(candidate);
    } else {
      readyCandidates.push(candidate);
    }
  }

  if (inProgressCandidates.length === 0 && readyCandidates.length === 0) {
    return {
      kind: "dead-worker-recovery",
      inspected: 0,
      maxRecoveries: recoveryLimit,
      recovered: [],
      actions: [],
      subrequestsUsed: counter.used,
      ...(budgetExhausted ? { budgetExhausted: true } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  const compareCandidates = (a: DeadWorkerCandidate, b: DeadWorkerCandidate): number => {
    if (a.isStaleUpdatedAt !== b.isStaleUpdatedAt) return a.isStaleUpdatedAt ? -1 : 1;
    if (a.openBlocking !== b.openBlocking) return b.openBlocking - a.openBlocking;
    const aMs = a.updatedAtMs ?? 0;
    const bMs = b.updatedAtMs ?? 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.number - b.number;
  };
  inProgressCandidates.sort(compareCandidates);
  readyCandidates.sort(compareCandidates);

  let inspectedCount = 0;
  const recovered: number[] = [];
  const actions: Array<Record<string, unknown>> = [];

  for (const pass of [
    { list: inProgressCandidates, readyPass: false },
    { list: readyCandidates, readyPass: true },
  ]) {
    if (actions.length >= recoveryLimit || budgetExhausted) break;
    const minBatchHeadroom = pass.readyPass ? 2 : LAUNCH_HEADROOM_SUBREQUESTS + 1;
    for (let i = 0; i < pass.list.length; i += RESUME_HYDRATE_BATCH_SIZE) {
      if (actions.length >= recoveryLimit) break;
      if (budgetRemaining() < minBatchHeadroom) {
        budgetExhausted = true;
        break;
      }
      const batch = pass.list.slice(i, i + RESUME_HYDRATE_BATCH_SIZE);
      let batchData: { nodes?: Array<IssueDetailsNode | null> | null };
      try {
        counter.used++;
        batchData = await ghGraphql<{ nodes?: Array<IssueDetailsNode | null> | null }>(
          token,
          ISSUE_BATCH_DETAILS_QUERY,
          { ids: batch.map((c) => c.id) },
          counter,
        );
      } catch (err) {
        const errText = errorMessage(err);
        for (const cand of batch) {
          const entry = { issue: cand.number, error: errText };
          console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
          errors.push(entry);
        }
        continue;
      }

      const byId = new Map<string, IssueDetailsNode>();
      for (const rawNode of batchData.nodes ?? []) {
        if (rawNode?.id) byId.set(rawNode.id, rawNode);
      }
      const fastPairs: Array<{ cand: DeadWorkerCandidate; node: IssueDetailsNode }> = [];
      const paginatedPairs: Array<{ cand: DeadWorkerCandidate; node: IssueDetailsNode }> = [];
      for (const cand of batch) {
        const node = byId.get(cand.id);
        if (!node) continue;
        if (
          canSkipDeadWorkerBeforeHydration(node, nowMs, openAnyPrIssues, openPrByIssue, cand.status)
        ) {
          inspectedCount++;
          continue;
        }
        const needsExtraHydration =
          node.blockedBy?.pageInfo?.hasNextPage === true ||
          node.projectItems?.pageInfo?.hasNextPage === true ||
          node.labels?.pageInfo?.hasNextPage === true ||
          needsCommentPagination(node.comments, "dead-worker", nowMs);
        if (needsExtraHydration) {
          paginatedPairs.push({ cand, node });
        } else {
          fastPairs.push({ cand, node });
        }
      }

      for (const pair of [...fastPairs, ...paginatedPairs]) {
        if (actions.length >= recoveryLimit) break;
        const needsExtraHydration =
          pair.node.blockedBy?.pageInfo?.hasNextPage === true ||
          pair.node.projectItems?.pageInfo?.hasNextPage === true ||
          pair.node.labels?.pageInfo?.hasNextPage === true ||
          needsCommentPagination(pair.node.comments, "dead-worker", nowMs);
        const minPairHeadroom =
          pass.readyPass && !needsExtraHydration ? 1 : LAUNCH_HEADROOM_SUBREQUESTS;
        if (budgetRemaining() < minPairHeadroom) {
          budgetExhausted = true;
          break;
        }
        let issue: IssueDetailsNode;
        try {
          issue = needsExtraHydration
            ? await hydrateIssueConnections(
                token,
                pair.node,
                counter,
                () => budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS,
                "dead-worker",
                nowMs,
              )
            : pair.node;
        } catch (err) {
          const entry = { issue: pair.cand.number, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
          errors.push(entry);
          continue;
        }
        inspectedCount++;
        if (!issue.id || typeof issue.number !== "number") continue;
        if (!isLeafTask(issue) || !isTrustedIssueAuthor(issue) || !isIssueUnblocked(issue)) {
          continue;
        }
        if (inspectNeedsOwner(issue) !== "none") continue;
        if (issue.projectItems?.pageInfo?.hasNextPage !== false) {
          if (budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
            budgetExhausted = true;
            break;
          }
          continue;
        }
        const latestItem = getProjectItem(issue);
        if (!latestItem || latestItem.isArchived === true) {
          continue;
        }
        const latestStatus = optionIdToStatusName(latestItem.fieldValueByName?.optionId);
        if (latestStatus !== "In progress" && latestStatus !== "Ready") {
          continue;
        }
        const comments = inspectIssueComments(issue, nowMs);
        if (!comments.deadWorkerWindowVerified || !comments.pmDecomposedVerified) {
          if (needsExtraHydration && budgetRemaining() < LAUNCH_HEADROOM_SUBREQUESTS) {
            budgetExhausted = true;
            break;
          }
          continue;
        }
        if (comments.hasPmDecomposed || comments.circuitBreakerActive) {
          continue;
        }
        if (
          comments.latestDeadWorkerRecoveryMs !== null &&
          nowMs - comments.latestDeadWorkerRecoveryMs <= BRIDGE_CONFIG.deadWorkerStaleWindowMs
        ) {
          continue;
        }
        const deadTrip = evaluateCircuitBreakerTrip(comments);
        const resolvedIssue = issue as IssueDetailsNode & { id: string; number: number };
        const existingItemId =
          typeof latestItem.id === "string" && latestItem.id.length > 0
            ? latestItem.id
            : pair.cand.existingItemId;
        const materializeDeadTrip = async (): Promise<"tripped" | "budget"> => {
          const statusCalls = existingItemId ? 1 : 2;
          if (budgetRemaining() < statusCalls + 1) {
            budgetExhausted = true;
            return "budget";
          }
          counter.used += statusCalls + 1;
          try {
            await tripCircuitBreaker(
              token,
              "dead-worker-recovery",
              resolvedIssue,
              comments,
              deadTrip,
              undefined,
              existingItemId,
              counter,
              latestItem.fieldValueByName?.optionId ?? null,
            );
            actions.push({
              issue: resolvedIssue.number,
              status: "Backlog",
              reason: "circuit-breaker",
              ...(deadTrip ? { tripReason: deadTrip.reason, count: deadTrip.count } : {}),
            });
          } catch (err) {
            const entry = { issue: resolvedIssue.number, error: errorMessage(err) };
            console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
            errors.push(entry);
          }
          return "tripped";
        };
        if (latestStatus === "Ready") {
          if (openAnyPrIssues.has(issue.number)) continue;
          if (!isStaleDeadReadyComments(comments, nowMs)) continue;
          if (deadTrip !== null) {
            if ((await materializeDeadTrip()) === "budget") break;
            continue;
          }
          if (budgetRemaining() < 1) {
            budgetExhausted = true;
            break;
          }
          counter.used++;
          try {
            await postComment(token, issue.number, BRIDGE_CONFIG.deadWorkerRecoveryMarker, counter);
            recovered.push(issue.number);
            actions.push({
              issue: issue.number,
              status: "Ready",
              reason: "dead-worker-expired-ready",
            });
          } catch (err) {
            const entry = { issue: issue.number, error: errorMessage(err) };
            console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
            errors.push(entry);
          }
          continue;
        }
        if (!isStaleDeadWorkerComments(comments, nowMs)) {
          continue;
        }
        if (deadTrip !== null) {
          if ((await materializeDeadTrip()) === "budget") break;
          continue;
        }
        const openPr = openPrByIssue.get(issue.number);
        const hasAnyOpenPr = openAnyPrIssues.has(issue.number);

        if (!hasAnyOpenPr) {
          const statusCalls = existingItemId ? 1 : 2;
          if (budgetRemaining() < statusCalls + 1) {
            budgetExhausted = true;
            break;
          }
          counter.used += statusCalls + 1;
          try {
            const launchRes = await launchWithStatus(
              token,
              "dead-worker-recovery",
              issue.id,
              issue.number,
              BRIDGE_CONFIG.deadWorkerRecoveryMarker,
              "Ready",
              "In progress",
              { reason: "dead-worker-no-pr" },
              existingItemId,
              counter,
            );
            if (launchRes.triggered === true) {
              recovered.push(issue.number);
              actions.push({ issue: issue.number, status: "Ready", reason: "dead-worker-no-pr" });
            } else {
              counter.used++;
              errors.push({
                issue: issue.number,
                error: typeof launchRes.error === "string" ? launchRes.error : "launch-failed",
                ...(typeof launchRes.rollbackError === "string"
                  ? { rollbackError: launchRes.rollbackError }
                  : {}),
              });
            }
          } catch (err) {
            const entry = { issue: issue.number, error: errorMessage(err) };
            console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
            errors.push(entry);
          }
          continue;
        }

        if (!openPr) continue;

        let evaluation: ResumeEvaluation;
        try {
          evaluation = await evaluateOpenAgentPrRecovery(
            token,
            issue as IssueDetailsNode & { id: string; number: number },
            "In progress",
            existingItemId,
            comments,
            openPr,
            nowMs,
            { mode: "dead-worker", counter, budgetRemaining },
          );
        } catch (err) {
          const entry = { issue: issue.number, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
          errors.push(entry);
          continue;
        }
        if (evaluation.kind === "budget-exhausted") {
          budgetExhausted = true;
          break;
        }
        if (evaluation.kind === "skip") continue;
        if (evaluation.kind === "deferred") {
          deferredIssues.push({ issue: evaluation.issue, reason: evaluation.reason });
          continue;
        }
        if (evaluation.kind === "transient-error") {
          const entry = { issue: evaluation.issue, error: evaluation.error };
          console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
          errors.push(entry);
          continue;
        }
        if (evaluation.kind === "none") {
          const statusCalls = existingItemId ? 1 : 2;
          if (budgetRemaining() < statusCalls) {
            budgetExhausted = true;
            break;
          }
          counter.used += statusCalls;
          try {
            await setProjectStatus(token, issue.id, "In review", existingItemId, counter);
            recovered.push(issue.number);
            actions.push({
              issue: issue.number,
              status: "In review",
              pr: openPr.number,
              reason: "dead-worker-open-pr-in-review",
            });
          } catch (err) {
            const entry = { issue: issue.number, error: errorMessage(err) };
            console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
            errors.push(entry);
          }
          continue;
        }
        if (evaluation.kind !== "launch") continue;

        const statusCalls = evaluation.existingItemId ? 1 : 2;
        if (budgetRemaining() < statusCalls + 1) {
          budgetExhausted = true;
          break;
        }
        const meta: Record<string, unknown> = {
          reason: evaluation.reason,
          ...(evaluation.prNumber !== undefined ? { pr: evaluation.prNumber } : {}),
          ...(evaluation.sha !== undefined ? { sha: evaluation.sha } : {}),
        };
        counter.used += statusCalls + 1;
        try {
          const launchRes = await launchWithStatus(
            token,
            "dead-worker-recovery",
            evaluation.issueId,
            evaluation.issueNumber,
            evaluation.body,
            "In review",
            "In progress",
            meta,
            evaluation.existingItemId,
            counter,
          );
          if (launchRes.triggered === true) {
            recovered.push(evaluation.issueNumber);
            actions.push({ issue: evaluation.issueNumber, status: "In review", ...meta });
          } else {
            counter.used++;
            errors.push({
              issue: evaluation.issueNumber,
              error: typeof launchRes.error === "string" ? launchRes.error : "launch-failed",
              ...(typeof launchRes.rollbackError === "string"
                ? { rollbackError: launchRes.rollbackError }
                : {}),
            });
          }
        } catch (err) {
          const entry = { issue: evaluation.issueNumber, error: errorMessage(err) };
          console.error(JSON.stringify({ kind: "dead-worker-recovery", ...entry }));
          errors.push(entry);
        }
      }
      if (budgetExhausted) break;
    }
  }

  return {
    kind: "dead-worker-recovery",
    inspected: inspectedCount,
    maxRecoveries: recoveryLimit,
    recovered,
    actions,
    subrequestsUsed: counter.used,
    ...(deferredIssues.length > 0 ? { deferredIssues } : {}),
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
};

type PullSummary = {
  number?: number;
  state?: string;
  draft?: boolean;
  merged?: boolean;
  changed_files?: number;
  mergeable?: boolean | string | null;
  mergeable_state?: string | null;
  mergeStateStatus?: string | null;
  auto_merge?: unknown;
  user?: { login?: string; type?: string } | null;
  head?: { ref?: string; sha?: string; repo?: { id?: number; full_name?: string } };
  base?: { ref?: string; repo?: { id?: number; full_name?: string } };
};

type PullFileSummary = {
  filename?: string | null;
  previous_filename?: string | null;
  status?: string | null;
};

const pullFileNames = (f: PullFileSummary): string[] => {
  const names: string[] = [];
  if (typeof f.filename === "string" && f.filename.length > 0) names.push(f.filename);
  if (typeof f.previous_filename === "string" && f.previous_filename.length > 0) {
    names.push(f.previous_filename);
  }
  return names;
};

export const detectPrScope = (
  files: readonly PullFileSummary[],
): { engineChanged: boolean; appOrHarnessChanged: boolean } => {
  const names = files.flatMap(pullFileNames);
  const engineChanged = names.some(
    (p) =>
      p.startsWith("lift/") ||
      p.startsWith("ci/") ||
      p.startsWith("inputs/") ||
      p.startsWith("app/scripts/") ||
      p.startsWith("app/src/bundle/") ||
      INSTALLER_TOOL_FILE_RE.test(p) ||
      p.startsWith("tools/external-inputs/") ||
      p.startsWith("tools/plugin-layout/") ||
      p === ".github/workflows/engine-build.yml" ||
      p.startsWith(".github/actions/") ||
      HARNESS_ENGINE_SCRIPT_RE.test(p),
  );
  const appOrHarnessChanged = names.some(
    (p) =>
      p.startsWith("app/") ||
      p.startsWith("guard/") ||
      p.startsWith("tools/e2e/") ||
      p.startsWith("tools/ab/") ||
      p.startsWith("tools/harness-v2/") ||
      p.startsWith("tools/perf-gate/") ||
      p.startsWith("spec/") ||
      p === ".github/workflows/app-ci.yml" ||
      p.startsWith(".github/actions/"),
  );
  return { engineChanged, appOrHarnessChanged };
};

export const requiredChecksForScope = ({
  engineChanged,
  appOrHarnessChanged,
}: {
  engineChanged: boolean;
  appOrHarnessChanged: boolean;
}): readonly string[] => {
  const req: string[] = [CHECK_TIER0, CHECK_LLM_REVIEW];
  if (engineChanged) {
    req.push(CHECK_BUILD_ENGINE, ...ENGINE_E2E_CHECKS);
  } else if (appOrHarnessChanged) {
    req.push(...APP_E2E_CHECKS);
  }
  return req;
};

export const isDependabotAllowedPullFiles = (files: readonly PullFileSummary[]): boolean => {
  if (files.length === 0 || files.length >= 3000) return false;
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

type CombinedCommitStatus = {
  state?: string | null;
  total_count?: number;
};

const isPrConflicting = (
  pr: Pick<PullSummary, "mergeable" | "mergeable_state" | "mergeStateStatus">,
): boolean =>
  pr.mergeable === false ||
  (typeof pr.mergeable === "string" && pr.mergeable.toUpperCase() === "CONFLICTING") ||
  (typeof pr.mergeable_state === "string" && pr.mergeable_state.toLowerCase() === "dirty") ||
  (typeof pr.mergeStateStatus === "string" && pr.mergeStateStatus.toUpperCase() === "DIRTY");

const isPrMergeable = (
  pr: Pick<PullSummary, "mergeable" | "mergeable_state" | "mergeStateStatus">,
): boolean => {
  if (isPrConflicting(pr)) return false;
  if (pr.mergeable === true) return true;
  if (typeof pr.mergeable === "string" && pr.mergeable.toUpperCase() === "MERGEABLE") return true;
  const restState = typeof pr.mergeable_state === "string" ? pr.mergeable_state.toLowerCase() : "";
  const gqlState = typeof pr.mergeStateStatus === "string" ? pr.mergeStateStatus.toUpperCase() : "";
  return (
    restState === "clean" ||
    restState === "has_hooks" ||
    restState === "behind" ||
    restState === "blocked" ||
    restState === "unstable" ||
    gqlState === "CLEAN" ||
    gqlState === "HAS_HOOKS" ||
    gqlState === "BEHIND" ||
    gqlState === "BLOCKED" ||
    gqlState === "UNSTABLE"
  );
};

const isCommitStatusBlocking = (status: CombinedCommitStatus): boolean =>
  typeof status.total_count === "number" &&
  status.total_count > 0 &&
  typeof status.state === "string" &&
  status.state.toLowerCase() !== "success";

type CheckSuitePull = {
  number?: unknown;
  head?: { ref?: unknown; sha?: unknown; repo?: { id?: unknown } };
  base?: { ref?: unknown; repo?: { id?: unknown } };
};

type CheckRunSummary = {
  id?: number;
  name?: string;
  status?: string | null;
  conclusion?: string | null;
  completedAt?: string | null;
  app?: { slug?: string | null } | null;
  checkSuite?: { app?: { slug?: string | null } | null } | null;
};

type RestIssueComment = {
  id?: number;
  created_at?: string | null;
  user?: { login?: string; type?: string } | null;
  body?: string | null;
};

type PullReviewSummary = {
  user?: { login?: string; type?: string } | null;
  state?: string;
  commit_id?: string | null;
  submitted_at?: string | null;
};

const restCommentsToIssueNode = (items: readonly RestIssueComment[]): IssueDetailsNode => ({
  comments: {
    pageInfo: { hasPreviousPage: false, startCursor: null },
    nodes: items.map((c) => ({
      createdAt: c.created_at ?? null,
      author:
        c.user && typeof c.user.login === "string"
          ? { __typename: c.user.type === "Bot" ? "Bot" : "User", login: c.user.login }
          : null,
      body: c.body ?? null,
    })),
  },
});

const isBridgeRestComment = (c: RestIssueComment): c is RestIssueComment & { body: string } =>
  c.user?.type === "Bot" && c.user.login === BRIDGE_CONFIG.botLogin && typeof c.body === "string";

const isValidDependabotPull = (
  pr: PullSummary,
  headSha: string,
): pr is PullSummary & { number: number } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
  pr.user?.login === BRIDGE_CONFIG.dependabotLogin &&
  typeof pr.head?.ref === "string" &&
  pr.head.ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
  pr.base?.ref === "main" &&
  pr.head.sha === headSha &&
  pr.head.repo?.full_name === REPO_FULL &&
  pr.base?.repo?.full_name === REPO_FULL;

const isOpenWorkerPullForIssue = (pr: PullSummary, issueNumber: number): boolean =>
  pr.state === "open" &&
  pr.draft !== true &&
  isWorkerBotRestUser(pr.user) &&
  pr.head?.ref === `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}` &&
  pr.head?.repo?.full_name === REPO_FULL &&
  pr.base?.repo?.full_name === REPO_FULL;

const isValidAgentPull = (
  pr: PullSummary,
  expectedBranch: string,
  headSha: string,
): pr is PullSummary & { number: number } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
  isWorkerBotRestUser(pr.user) &&
  pr.head?.ref === expectedBranch &&
  pr.head.sha === headSha &&
  pr.head.repo?.full_name === REPO_FULL &&
  pr.base?.repo?.full_name === REPO_FULL;

const isValidAnyAgentPull = (
  pr: PullSummary,
  headSha: string,
): pr is PullSummary & { number: number } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
  isWorkerBotRestUser(pr.user) &&
  parseAgentIssueNumber(pr.head?.ref) !== null &&
  pr.head?.sha === headSha &&
  pr.head.repo?.full_name === REPO_FULL &&
  pr.base?.repo?.full_name === REPO_FULL;

const resolveCheckSuitePulls = async (
  token: string,
  payload: Payload,
  headSha: string,
  branchPredicate: (ref: string) => boolean,
  prValidator: (pr: PullSummary, sha: string) => pr is PullSummary & { number: number },
  requireMainBase: boolean,
  fetchFullPull = false,
): Promise<Array<PullSummary & { number: number }>> => {
  const rawPrs = getPath(payload, "check_suite.pull_requests");
  const candidateNums: number[] = [];
  if (Array.isArray(rawPrs)) {
    for (const entry of rawPrs) {
      const p = entry as CheckSuitePull;
      if (
        typeof p.number === "number" &&
        (!requireMainBase || p.base?.ref === "main") &&
        typeof p.head?.ref === "string" &&
        branchPredicate(p.head.ref) &&
        p.head.sha === headSha &&
        typeof p.head.repo?.id === "number" &&
        p.head.repo.id === p.base?.repo?.id &&
        !candidateNums.includes(p.number)
      ) {
        candidateNums.push(p.number);
      }
    }
  }
  const verified: Array<PullSummary & { number: number }> = [];
  const checkedNums = new Set<number>();
  for (const num of candidateNums) {
    checkedNums.add(num);
    const pr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${num}`);
    if (prValidator(pr, headSha)) verified.push(pr);
  }
  if (verified.length === 0) {
    const pulls = await ghRest<PullSummary[]>(
      token,
      "GET",
      `/repos/${REPO_FULL}/commits/${headSha}/pulls?per_page=20`,
    );
    for (const pr of pulls) {
      if (typeof pr.number === "number" && checkedNums.has(pr.number)) continue;
      if (!prValidator(pr, headSha)) continue;
      if (verified.some((existing) => existing.number === pr.number)) continue;
      if (fetchFullPull) {
        checkedNums.add(pr.number);
        const fullPr = await ghRest<PullSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/pulls/${pr.number}`,
        );
        if (prValidator(fullPr, headSha)) verified.push(fullPr);
      } else {
        verified.push(pr);
      }
    }
  }
  return verified;
};

const paginateRestArray = async <T>(
  token: string,
  basePath: string,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ items: T[]; truncated: boolean }> => {
  const sep = basePath.includes("?") ? "&" : "?";
  const items: T[] = [];
  for (let page = 1; page <= MAX_REST_PAGES; page++) {
    if (shouldStop?.()) return { items, truncated: true };
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    if (counter) counter.used++;
    const pageItems = await ghRest<T[]>(
      token,
      "GET",
      `${basePath}${sep}${query}`,
      undefined,
      counter,
    );
    if (!Array.isArray(pageItems)) return { items, truncated: true };
    items.push(...pageItems);
    if (pageItems.length < 100) return { items, truncated: false };
  }
  return { items, truncated: true };
};

const fetchAllBlockingDependents = (
  token: string,
  closedNumber: number,
): Promise<{
  items: Array<{ number: number; node_id: string; state: string }>;
  truncated: boolean;
}> =>
  paginateRestArray<{ number: number; node_id: string; state: string }>(
    token,
    `/repos/${REPO_FULL}/issues/${closedNumber}/dependencies/blocking`,
  );

const fetchAllIssueRestComments = (
  token: string,
  issueNumber: number,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ items: RestIssueComment[]; truncated: boolean }> =>
  paginateRestArray<RestIssueComment>(
    token,
    `/repos/${REPO_FULL}/issues/${issueNumber}/comments`,
    counter,
    shouldStop,
  );

const fetchIssueRestCommentsSince = (
  token: string,
  issueNumber: number,
  sinceIso: string,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ items: RestIssueComment[]; truncated: boolean }> =>
  paginateRestArray<RestIssueComment>(
    token,
    `/repos/${REPO_FULL}/issues/${issueNumber}/comments?since=${encodeURIComponent(sinceIso)}`,
    counter,
    shouldStop,
  );

const fetchAllPullReviews = (
  token: string,
  prNumber: number,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ items: PullReviewSummary[]; truncated: boolean }> =>
  paginateRestArray<PullReviewSummary>(
    token,
    `/repos/${REPO_FULL}/pulls/${prNumber}/reviews`,
    counter,
    shouldStop,
  );

const fetchAllPullFiles = (
  token: string,
  prNumber: number,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ items: PullFileSummary[]; truncated: boolean }> =>
  paginateRestArray<PullFileSummary>(
    token,
    `/repos/${REPO_FULL}/pulls/${prNumber}/files`,
    counter,
    shouldStop,
  );

const fetchVerifiedPullScope = async (
  token: string,
  prNumber: number,
  expectedChangedFiles?: number,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ engineChanged: boolean; appOrHarnessChanged: boolean } | null> => {
  const prFiles = await fetchAllPullFiles(token, prNumber, counter, shouldStop);
  if (
    prFiles.truncated ||
    prFiles.items.length === 0 ||
    (typeof expectedChangedFiles === "number" && prFiles.items.length !== expectedChangedFiles)
  ) {
    return null;
  }
  return detectPrScope(prFiles.items);
};

const checkDependabotAllowlistedFiles = async (
  token: string,
  prNumber: number,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
  expectedCount?: number,
): Promise<"allowed" | "disallowed" | "truncated"> => {
  const res = await fetchAllPullFiles(token, prNumber, counter, shouldStop);
  if (res.truncated) return "truncated";
  if (typeof expectedCount === "number" && res.items.length !== expectedCount) {
    return "truncated";
  }
  return isDependabotAllowedPullFiles(res.items) ? "allowed" : "disallowed";
};

const findOpenAgentPr = async (
  token: string,
  issueNumber: number,
  counter?: SubrequestCounter,
): Promise<PullSummary | null> => {
  const ref = `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}`;
  if (counter) counter.used++;
  const pulls = await ghRest<PullSummary[]>(
    token,
    "GET",
    `/repos/${REPO_FULL}/pulls?state=open&head=${encodeURIComponent(`${BRIDGE_CONFIG.owner}:${ref}`)}&per_page=10`,
    undefined,
    counter,
  );
  return Array.isArray(pulls)
    ? (pulls.find(
        (pr) =>
          pr.state === "open" &&
          isWorkerBotRestUser(pr.user) &&
          pr.head?.ref === ref &&
          pr.head?.repo?.full_name === REPO_FULL &&
          pr.base?.repo?.full_name === REPO_FULL,
      ) ?? null)
    : null;
};

const hasOpenAgentPr = async (
  token: string,
  issueNumber: number,
  counter?: SubrequestCounter,
): Promise<boolean> => (await findOpenAgentPr(token, issueNumber, counter)) !== null;

const openAgentPrNeedsRecovery = async (
  token: string,
  pr: PullSummary,
  comments: CommentInspection,
): Promise<boolean> => {
  const prHeadSha = typeof pr.head?.sha === "string" ? pr.head.sha.toLowerCase() : "";
  const pendingLlmMatchesPr =
    comments.pendingLlmReview !== null &&
    (comments.pendingLlmReview.prNumber === null ||
      typeof pr.number !== "number" ||
      comments.pendingLlmReview.prNumber === pr.number) &&
    (comments.pendingLlmReview.shaPrefix === null ||
      prHeadSha.length === 0 ||
      prHeadSha.startsWith(comments.pendingLlmReview.shaPrefix));
  if (
    pendingLlmMatchesPr ||
    comments.hasUnhandledAttemptFailed ||
    comments.hasPendingRestackConflict ||
    (comments.latestAttemptFailedAtMs !== null &&
      comments.latestAttemptFailedAtMs === comments.latestFinishedAtMs)
  ) {
    return true;
  }
  if (typeof pr.number === "number") {
    const p = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${pr.number}`);
    if (p.state !== "open" || !isWorkerBotRestUser(p.user)) return false;
    if (p.mergeable === false || p.mergeable_state === "dirty") return true;
  }
  const sha = pr.head?.sha;
  if (typeof sha === "string" && SHA40_RE.test(sha)) {
    const { runs } = await fetchCommitCheckRuns(token, sha);
    const relevant = latestCheckRuns(runs).filter(
      (r) => !isNonBlockingCheckRun(r.name) && !isCancelledMatrixPlaceholder(r),
    );
    if (relevant.some((r) => isCheckRunPending(r))) {
      return false;
    }
    if (
      relevant.some(
        (r) =>
          typeof r.conclusion === "string" &&
          FATAL_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()),
      )
    ) {
      return true;
    }
  }
  return false;
};

const latestCheckRuns = (runs: readonly CheckRunSummary[]): CheckRunSummary[] => {
  const byName = new Map<string, CheckRunSummary>();
  const unnamed: CheckRunSummary[] = [];
  for (const run of runs) {
    if (typeof run.name !== "string" || run.name.length === 0) {
      unnamed.push(run);
      continue;
    }
    const prev = byName.get(run.name);
    if (!prev) {
      byName.set(run.name, run);
      continue;
    }
    if (typeof run.id === "number" && typeof prev.id === "number") {
      if (run.id >= prev.id) byName.set(run.name, run);
      continue;
    }
    const runMs = parseTimestampMs(run.completedAt);
    const prevMs = parseTimestampMs(prev.completedAt);
    if (runMs !== null && prevMs !== null) {
      if (runMs >= prevMs) byName.set(run.name, run);
      continue;
    }
    byName.set(run.name, run);
  }
  return [...byName.values(), ...unnamed];
};

export const inspectCommitChecksForRecheck = (
  runs: readonly CheckRunSummary[],
  options?: {
    ocPmApprovedOnHead?: boolean;
    requiredChecks?: readonly string[];
    scope?: { engineChanged: boolean; appOrHarnessChanged: boolean };
  },
): "ready" | "checks-pending" | "checks-failing" => {
  const ocPmApprovedOnHead = options?.ocPmApprovedOnHead === true;
  const requiredChecks =
    options?.requiredChecks ??
    (options?.scope !== undefined ? requiredChecksForScope(options.scope) : undefined);
  const deduped = latestCheckRuns(runs);
  if (deduped.some((r) => isAutoMergeGateCheckRun(r.name) && isCheckRunPending(r))) {
    return "checks-pending";
  }
  const relevant = deduped.filter(
    (r) =>
      !isNonBlockingCheckRun(r.name) &&
      !(r.status?.toLowerCase() === "completed" && isCancelledMatrixPlaceholder(r)),
  );
  if (relevant.length === 0) return "checks-pending";
  for (const r of relevant) {
    if (r.status?.toLowerCase() !== "completed") return "checks-pending";
  }
  for (const r of relevant) {
    if (
      typeof r.conclusion !== "string" ||
      !PASSING_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase())
    ) {
      if (ocPmApprovedOnHead && isLlmReviewCheckRun(r.name, checkRunAppSlug(r))) {
        continue;
      }
      return "checks-failing";
    }
  }
  if (requiredChecks !== undefined) {
    const byName = new Map<string, CheckRunSummary>();
    for (const r of relevant) {
      if (typeof r.name === "string" && r.name.length > 0) {
        byName.set(r.name, r);
      }
    }
    for (const reqName of requiredChecks) {
      if (reqName === CHECK_LLM_REVIEW && ocPmApprovedOnHead) {
        continue;
      }
      const run = byName.get(reqName);
      if (
        !run ||
        run.status?.toLowerCase() !== "completed" ||
        run.conclusion?.toLowerCase() !== "success"
      ) {
        return "checks-pending";
      }
    }
  }
  return "ready";
};

const fetchPaginatedCheckRuns = async (
  token: string,
  basePath: string,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> => {
  const runs: CheckRunSummary[] = [];
  for (let page = 1; page <= MAX_REST_PAGES; page++) {
    if (shouldStop?.()) return { runs, truncated: true };
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    if (counter) counter.used++;
    const resp = await ghRest<{ check_runs?: CheckRunSummary[] }>(
      token,
      "GET",
      `${basePath}?${query}`,
      undefined,
      counter,
    );
    if (!Array.isArray(resp.check_runs)) return { runs, truncated: true };
    runs.push(...resp.check_runs);
    if (resp.check_runs.length < 100) return { runs, truncated: false };
  }
  return { runs, truncated: true };
};

const fetchAllCheckRuns = (
  token: string,
  checkSuiteId: number,
  counter?: SubrequestCounter,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> =>
  fetchPaginatedCheckRuns(
    token,
    `/repos/${REPO_FULL}/check-suites/${checkSuiteId}/check-runs`,
    counter,
  );

const fetchCommitCheckRuns = (
  token: string,
  headSha: string,
  counter?: SubrequestCounter,
  shouldStop?: () => boolean,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> =>
  fetchPaginatedCheckRuns(
    token,
    `/repos/${REPO_FULL}/commits/${headSha}/check-runs`,
    counter,
    shouldStop,
  );

const hasPendingBlockingCheckRun = (runs: readonly CheckRunSummary[]): boolean =>
  runs.some(
    (r) =>
      !isNonBlockingCheckRun(r.name) && !isCancelledMatrixPlaceholder(r) && isCheckRunPending(r),
  );

const fetchCheckSuiteRunsSettled = async (
  token: string,
  checkSuiteId: number,
  counter?: SubrequestCounter,
): Promise<{ runs: CheckRunSummary[]; dedupedRuns: CheckRunSummary[]; truncated: boolean }> => {
  let { runs, truncated } = await fetchAllCheckRuns(token, checkSuiteId, counter);
  let dedupedRuns = latestCheckRuns(runs);
  if (truncated || dedupedRuns.length === 0 || !hasPendingBlockingCheckRun(dedupedRuns)) {
    return { runs, dedupedRuns, truncated };
  }
  for (let attempt = 0; attempt < CHECK_SUITE_SETTLE_DELAYS_MS.length; attempt++) {
    if (counter?.limit !== undefined && counter.used >= counter.limit) break;
    const delayMs = CHECK_SUITE_SETTLE_DELAYS_MS[attempt] ?? 3000;
    console.warn(
      JSON.stringify({
        kind: "check-suite-settle-retry",
        checkSuiteId,
        attempt: attempt + 1,
        delayMs,
      }),
    );
    await sleepMs(delayMs);
    const refreshed = await fetchAllCheckRuns(token, checkSuiteId, counter);
    runs = refreshed.runs;
    truncated = refreshed.truncated;
    dedupedRuns = latestCheckRuns(runs);
    if (truncated || dedupedRuns.length === 0 || !hasPendingBlockingCheckRun(dedupedRuns)) {
      break;
    }
  }
  return { runs, dedupedRuns, truncated };
};

const isStaleFinishEvent = (
  comments: CommentInspection,
  webhookCommentMs: number,
  recentlyTriggered?: ReadonlySet<number>,
  issueNumber?: number,
): boolean =>
  (issueNumber !== undefined && recentlyTriggered?.has(issueNumber) === true) ||
  (Number.isNaN(webhookCommentMs)
    ? comments.inFlightLease
    : (comments.latestLeaseStartMs !== null && comments.latestLeaseStartMs > webhookCommentMs) ||
      (comments.latestBridgeRunAt !== null && comments.latestBridgeRunAt > webhookCommentMs) ||
      (comments.latestFinishedAtMs !== null && comments.latestFinishedAtMs > webhookCommentMs) ||
      (comments.latestRequeueAtMs !== null && comments.latestRequeueAtMs >= webhookCommentMs) ||
      (comments.latestCircuitBreakerAtMs !== null &&
        comments.latestCircuitBreakerAtMs >= webhookCommentMs) ||
      (comments.inFlightLease &&
        ((comments.latestLeaseStartMs !== null &&
          comments.latestLeaseStartMs >= webhookCommentMs) ||
          (comments.latestBridgeRunAt !== null &&
            comments.latestBridgeRunAt >= webhookCommentMs))));

const DEPENDABOT_DEQUEUE_RELEASE_QUERY =
  'query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { mergeQueue(branch: "main") { entries(first: 50) { totalCount nodes { pullRequest { number baseRefName headRefName author { __typename login } headRepository { nameWithOwner } baseRepository { nameWithOwner } } } } } pullRequests(states: OPEN, baseRefName: "main", first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { number isDraft baseRefName headRefName headRefOid mergeable author { __typename login } headRepository { nameWithOwner } baseRepository { nameWithOwner } mergeQueueEntry { id } autoMergeRequest { enabledAt } latestReviews(last: 20) { nodes { state author { __typename login } commit { oid } } } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } }';

const MAX_DEQUEUE_RELEASE_SUBREQUESTS = 36;
const DEQUEUE_RELEASE_KV_TTL_SECONDS = 60;

const buildDequeueReleaseDedupeKey = (
  direction: "dependabot-to-worker" | "worker-to-dependabot",
  dequeuedPrNumber: number,
  delivery?: string,
  dequeuedHeadSha?: string,
): string | null => {
  const cleanDelivery = typeof delivery === "string" ? delivery.trim() : "";
  if (cleanDelivery) return `dequeue_release_v1:${direction}:${dequeuedPrNumber}:${cleanDelivery}`;
  const cleanSha = typeof dequeuedHeadSha === "string" ? dequeuedHeadSha.trim().toLowerCase() : "";
  if (cleanSha) return `dequeue_release_v1:${direction}:${dequeuedPrNumber}:${cleanSha}`;
  return null;
};

type DependabotDequeueMqNode = {
  pullRequest?: {
    number?: number;
    baseRefName?: string | null;
    headRefName?: string | null;
    author?: { __typename?: string | null; login?: string | null } | null;
    headRepository?: { nameWithOwner?: string | null } | null;
    baseRepository?: { nameWithOwner?: string | null } | null;
  } | null;
};

type DependabotDequeuePrNode = {
  number?: number;
  isDraft?: boolean;
  baseRefName?: string | null;
  headRefName?: string | null;
  headRefOid?: string | null;
  mergeable?: string | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  baseRepository?: { nameWithOwner?: string | null } | null;
  mergeQueueEntry?: { id?: string | null } | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  latestReviews?: {
    nodes?: Array<{
      state?: string | null;
      author?: { __typename?: string | null; login?: string | null } | null;
      commit?: { oid?: string | null } | null;
    } | null> | null;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: { statusCheckRollup?: { state?: string | null } | null } | null;
    } | null> | null;
  } | null;
};

const dequeueCandidateEligibilityRank = (pr: DependabotDequeuePrNode): number => {
  const lowerSha = typeof pr.headRefOid === "string" ? pr.headRefOid.toLowerCase() : "";
  const rollupState = String(
    pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? "",
  ).toUpperCase();
  const revNodes = pr.latestReviews?.nodes;
  if (!Array.isArray(revNodes)) {
    if (rollupState === "FAILURE" || rollupState === "ERROR") return 3;
    return 2;
  }
  let approvedOnHead = false;
  let changesRequestedOnHead = false;
  for (const r of revNodes) {
    if (!r || String(r.commit?.oid ?? "").toLowerCase() !== lowerSha) continue;
    const state = String(r.state ?? "").toUpperCase();
    if (state === "CHANGES_REQUESTED") changesRequestedOnHead = true;
    else if (
      state === "APPROVED" &&
      r.author?.__typename === "Bot" &&
      typeof r.author.login === "string" &&
      stripBotSuffix(r.author.login) === REVIEW_BOT_SHORT
    ) {
      approvedOnHead = true;
    }
  }
  if (changesRequestedOnHead || rollupState === "FAILURE" || rollupState === "ERROR") return 3;
  if (approvedOnHead) {
    return rollupState === "SUCCESS" || rollupState === "EXPECTED" ? 0 : 1;
  }
  return 3;
};

const isGraphqlDependabotPrNode = (pr: {
  baseRefName?: string | null;
  headRefName?: string | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  baseRepository?: { nameWithOwner?: string | null } | null;
}): boolean =>
  pr.baseRefName === "main" &&
  typeof pr.headRefName === "string" &&
  pr.headRefName.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
  pr.author?.__typename === "Bot" &&
  typeof pr.author.login === "string" &&
  stripBotSuffix(pr.author.login) === DEPENDABOT_SHORT &&
  pr.headRepository?.nameWithOwner === REPO_FULL &&
  pr.baseRepository?.nameWithOwner === REPO_FULL;

type DependabotDequeueQueryData = {
  repository?: {
    mergeQueue?: {
      entries?: { totalCount?: number; nodes?: DependabotDequeueMqNode[] | null } | null;
    } | null;
    pullRequests?: ForwardPage<DependabotDequeuePrNode> | null;
  } | null;
};

const recheckDeferredAgentPrsAfterDependabotDequeue = async (
  token: string,
  dequeuedPrNumber: number,
  retryVerifySinceMs?: number,
  recentlyTriggered?: Set<number>,
  counter?: SubrequestCounter,
  env?: Pick<Bindings, "BRIDGE_STATE_KV">,
  delivery?: string,
  dequeuedHeadSha?: string,
): Promise<number[]> => {
  const budget: SubrequestCounter = counter ?? { used: 0, limit: MAX_DEQUEUE_RELEASE_SUBREQUESTS };
  const budgetLimit =
    typeof budget.limit === "number" ? budget.limit : MAX_DEQUEUE_RELEASE_SUBREQUESTS;
  const stopForBudget = (): boolean => budget.used >= budgetLimit;
  const dedupeKey = buildDequeueReleaseDedupeKey(
    "dependabot-to-worker",
    dequeuedPrNumber,
    delivery,
    dequeuedHeadSha,
  );
  if (dedupeKey && env?.BRIDGE_STATE_KV) {
    if (stopForBudget()) return [];
    budget.used++;
    try {
      const prior = await env.BRIDGE_STATE_KV.get(dedupeKey);
      if (prior !== null) return [];
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-kv-error",
          direction: "dependabot-to-worker",
          pr: dequeuedPrNumber,
          op: "get",
          error: errorMessage(err).slice(0, 200),
        }),
      );
    }
  }
  let openPrs: DependabotDequeuePrNode[] = [];
  for (let attempt = 0; attempt <= CHECK_SUITE_SETTLE_DELAYS_MS.length; attempt++) {
    openPrs = [];
    let mqEntries:
      | { totalCount?: number; nodes?: DependabotDequeueMqNode[] | null }
      | null
      | undefined;
    let cursor: string | null = null;
    try {
      for (let page = 0; page < 5; page++) {
        if (stopForBudget()) return [];
        budget.used++;
        const data: DependabotDequeueQueryData | undefined =
          await ghGraphql<DependabotDequeueQueryData>(
            token,
            DEPENDABOT_DEQUEUE_RELEASE_QUERY,
            { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, after: cursor },
            budget,
          );
        const repoNode: DependabotDequeueQueryData["repository"] = data?.repository;
        if (!repoNode) return [];
        if (page === 0) mqEntries = repoNode.mergeQueue?.entries;
        const conn: ForwardPage<DependabotDequeuePrNode> | null | undefined = repoNode.pullRequests;
        if (!conn || !Array.isArray(conn.nodes)) return [];
        for (const node of conn.nodes) {
          if (!node) return [];
          openPrs.push(node);
        }
        if (!conn.pageInfo?.hasNextPage) break;
        if (!conn.pageInfo.endCursor || page === 4) {
          console.warn(
            JSON.stringify({
              kind: "dequeue-release-skipped",
              direction: "dependabot-to-worker",
              pr: dequeuedPrNumber,
              reason: "open-prs-truncated",
            }),
          );
          return [];
        }
        cursor = conn.pageInfo.endCursor;
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-skipped",
          direction: "dependabot-to-worker",
          pr: dequeuedPrNumber,
          reason: "graphql-error",
          error: errorMessage(err).slice(0, 200),
        }),
      );
      return [];
    }
    const mqTotal = typeof mqEntries?.totalCount === "number" ? mqEntries.totalCount : Number.NaN;
    const mqNodes = mqEntries?.nodes;
    if (!Number.isInteger(mqTotal) || mqTotal < 0 || !Array.isArray(mqNodes)) return [];
    if (mqTotal > mqNodes.length) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-skipped",
          direction: "dependabot-to-worker",
          pr: dequeuedPrNumber,
          reason: "mq-truncated",
          mqTotal,
          fetched: mqNodes.length,
        }),
      );
      return [];
    }
    let onlyDequeuedBlocking = false;
    let otherDependabotBlocking = false;
    for (const entry of mqNodes) {
      if (!entry?.pullRequest) return [];
      if (isGraphqlDependabotPrNode(entry.pullRequest)) {
        if (entry.pullRequest.number === dequeuedPrNumber) onlyDequeuedBlocking = true;
        else otherDependabotBlocking = true;
      }
    }
    for (const pr of openPrs) {
      if (pr.autoMergeRequest != null && isGraphqlDependabotPrNode(pr)) {
        if (pr.number === dequeuedPrNumber) onlyDequeuedBlocking = true;
        else otherDependabotBlocking = true;
      }
    }
    if (otherDependabotBlocking) return [];
    if (onlyDequeuedBlocking) {
      if (attempt < CHECK_SUITE_SETTLE_DELAYS_MS.length) {
        await sleepMs(CHECK_SUITE_SETTLE_DELAYS_MS[attempt] ?? 3000);
        continue;
      }
      return [];
    }
    break;
  }
  const candidates: Array<{
    prNumber: number;
    issueNumber: number;
    lowerSha: string;
    rank: number;
  }> = [];
  for (const pr of openPrs) {
    if (pr.isDraft !== false) continue;
    if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) continue;
    if (pr.baseRefName !== "main") continue;
    if (
      pr.headRepository?.nameWithOwner !== REPO_FULL ||
      pr.baseRepository?.nameWithOwner !== REPO_FULL
    )
      continue;
    if (pr.mergeQueueEntry != null || pr.autoMergeRequest != null) continue;
    if (typeof pr.headRefOid !== "string" || !SHA40_RE.test(pr.headRefOid)) continue;
    const issueNumber = parseAgentIssueNumber(pr.headRefName);
    if (issueNumber === null || !isWorkerBotGraphqlAuthor(pr.author)) continue;
    candidates.push({
      prNumber: pr.number,
      issueNumber,
      lowerSha: pr.headRefOid.toLowerCase(),
      rank: dequeueCandidateEligibilityRank(pr),
    });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.prNumber - b.prNumber);
  const triggered: number[] = [];
  const kvReserve = dedupeKey && env?.BRIDGE_STATE_KV ? 1 : 0;
  for (const cand of candidates) {
    if (budget.used + 3 + kvReserve > budgetLimit) break;
    if (recentlyTriggered?.has(cand.issueNumber)) continue;
    try {
      const restReviews = await fetchAllPullReviews(token, cand.prNumber, budget, stopForBudget);
      if (restReviews.truncated) continue;
      const latestVerdict = findLatestOcPmReviewOnHead(
        normalizeRestReviews(restReviews.items),
        cand.lowerSha,
      );
      if (latestVerdict?.state !== "APPROVED") continue;
      const restRuns = await fetchCommitCheckRuns(token, cand.lowerSha, budget, stopForBudget);
      if (restRuns.truncated) continue;
      const checkState = inspectCommitChecksForRecheck(restRuns.runs, {
        ocPmApprovedOnHead: true,
        requiredChecks: [CHECK_TIER0],
      });
      if (checkState !== "ready") continue;
      if (stopForBudget()) break;
      budget.used++;
      const marker = `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${cand.prNumber} sha=${cand.lowerSha} -->`;
      await postComment(token, cand.issueNumber, marker, budget, retryVerifySinceMs);
      recentlyTriggered?.add(cand.issueNumber);
      triggered.push(cand.prNumber);
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-candidate-error",
          direction: "dependabot-to-worker",
          pr: cand.prNumber,
          issue: cand.issueNumber,
          error: errorMessage(err).slice(0, 200),
        }),
      );
      continue;
    }
  }
  if (triggered.length > 0 && dedupeKey && env?.BRIDGE_STATE_KV && !stopForBudget()) {
    budget.used++;
    try {
      await env.BRIDGE_STATE_KV.put(dedupeKey, "1", {
        expirationTtl: DEQUEUE_RELEASE_KV_TTL_SECONDS,
      });
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-kv-error",
          direction: "dependabot-to-worker",
          pr: dequeuedPrNumber,
          op: "put",
          error: errorMessage(err).slice(0, 200),
        }),
      );
    }
  }
  return triggered;
};

const recheckDeferredDependabotAfterWorkerDequeue = async (
  token: string,
  dequeuedPrNumber: number,
  retryVerifySinceMs?: number,
  recentlyTriggered?: Set<number>,
  counter?: SubrequestCounter,
  env?: Pick<Bindings, "BRIDGE_STATE_KV">,
  delivery?: string,
  dequeuedHeadSha?: string,
): Promise<number[]> => {
  const budget: SubrequestCounter = counter ?? { used: 0, limit: MAX_DEQUEUE_RELEASE_SUBREQUESTS };
  const budgetLimit =
    typeof budget.limit === "number" ? budget.limit : MAX_DEQUEUE_RELEASE_SUBREQUESTS;
  const stopForBudget = (): boolean => budget.used >= budgetLimit;
  const dedupeKey = buildDequeueReleaseDedupeKey(
    "worker-to-dependabot",
    dequeuedPrNumber,
    delivery,
    dequeuedHeadSha,
  );
  if (dedupeKey && env?.BRIDGE_STATE_KV) {
    if (stopForBudget()) return [];
    budget.used++;
    try {
      const prior = await env.BRIDGE_STATE_KV.get(dedupeKey);
      if (prior !== null) return [];
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-kv-error",
          direction: "worker-to-dependabot",
          pr: dequeuedPrNumber,
          op: "get",
          error: errorMessage(err).slice(0, 200),
        }),
      );
    }
  }
  let openPrs: DependabotDequeuePrNode[] = [];
  for (let attempt = 0; attempt <= CHECK_SUITE_SETTLE_DELAYS_MS.length; attempt++) {
    openPrs = [];
    let mqEntries:
      | { totalCount?: number; nodes?: DependabotDequeueMqNode[] | null }
      | null
      | undefined;
    let cursor: string | null = null;
    try {
      for (let page = 0; page < 5; page++) {
        if (stopForBudget()) return [];
        budget.used++;
        const data: DependabotDequeueQueryData | undefined =
          await ghGraphql<DependabotDequeueQueryData>(
            token,
            DEPENDABOT_DEQUEUE_RELEASE_QUERY,
            { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, after: cursor },
            budget,
          );
        const repoNode: DependabotDequeueQueryData["repository"] = data?.repository;
        if (!repoNode) return [];
        if (page === 0) mqEntries = repoNode.mergeQueue?.entries;
        const conn: ForwardPage<DependabotDequeuePrNode> | null | undefined = repoNode.pullRequests;
        if (!conn || !Array.isArray(conn.nodes)) return [];
        for (const node of conn.nodes) {
          if (!node) return [];
          openPrs.push(node);
        }
        if (!conn.pageInfo?.hasNextPage) break;
        if (!conn.pageInfo.endCursor || page === 4) {
          console.warn(
            JSON.stringify({
              kind: "dequeue-release-skipped",
              direction: "worker-to-dependabot",
              pr: dequeuedPrNumber,
              reason: "open-prs-truncated",
            }),
          );
          return [];
        }
        cursor = conn.pageInfo.endCursor;
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-skipped",
          direction: "worker-to-dependabot",
          pr: dequeuedPrNumber,
          reason: "graphql-error",
          error: errorMessage(err).slice(0, 200),
        }),
      );
      return [];
    }
    const mqTotal = typeof mqEntries?.totalCount === "number" ? mqEntries.totalCount : Number.NaN;
    const mqNodes = mqEntries?.nodes;
    if (!Number.isInteger(mqTotal) || mqTotal < 0 || !Array.isArray(mqNodes)) return [];
    if (mqTotal > mqNodes.length) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-skipped",
          direction: "worker-to-dependabot",
          pr: dequeuedPrNumber,
          reason: "mq-truncated",
          mqTotal,
          fetched: mqNodes.length,
        }),
      );
      return [];
    }
    let onlyDequeuedBlocking = false;
    let otherBlocking = false;
    for (const entry of mqNodes) {
      if (!entry?.pullRequest) return [];
      if (entry.pullRequest.number === dequeuedPrNumber) onlyDequeuedBlocking = true;
      else otherBlocking = true;
    }
    for (const pr of openPrs) {
      if (
        pr.autoMergeRequest != null &&
        pr.baseRefName === "main" &&
        pr.headRepository?.nameWithOwner === REPO_FULL &&
        pr.baseRepository?.nameWithOwner === REPO_FULL
      ) {
        if (pr.number === dequeuedPrNumber) onlyDequeuedBlocking = true;
        else otherBlocking = true;
      }
    }
    if (otherBlocking) return [];
    if (onlyDequeuedBlocking) {
      if (attempt < CHECK_SUITE_SETTLE_DELAYS_MS.length) {
        await sleepMs(CHECK_SUITE_SETTLE_DELAYS_MS[attempt] ?? 3000);
        continue;
      }
      return [];
    }
    break;
  }
  const candidates: Array<{ prNumber: number; lowerSha: string; rank: number }> = [];
  for (const pr of openPrs) {
    if (pr.isDraft !== false) continue;
    if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) continue;
    if (pr.mergeQueueEntry != null || pr.autoMergeRequest != null) continue;
    if (!isGraphqlDependabotPrNode(pr)) continue;
    if (String(pr.mergeable ?? "").toUpperCase() === "CONFLICTING") continue;
    if (typeof pr.headRefOid !== "string" || !SHA40_RE.test(pr.headRefOid)) continue;
    candidates.push({
      prNumber: pr.number,
      lowerSha: pr.headRefOid.toLowerCase(),
      rank: dequeueCandidateEligibilityRank(pr),
    });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.prNumber - b.prNumber);
  const triggered: number[] = [];
  const kvReserve = dedupeKey && env?.BRIDGE_STATE_KV ? 1 : 0;
  for (const cand of candidates) {
    if (triggered.length >= 1) break;
    if (budget.used + 4 + kvReserve > budgetLimit) break;
    if (recentlyTriggered?.has(cand.prNumber)) continue;
    try {
      const allowStatus = await checkDependabotAllowlistedFiles(token, cand.prNumber, budget);
      if (allowStatus !== "allowed") continue;
      const restReviews = await fetchAllPullReviews(token, cand.prNumber, budget, stopForBudget);
      if (restReviews.truncated) continue;
      const latestVerdict = findLatestOcPmReviewOnHead(
        normalizeRestReviews(restReviews.items),
        cand.lowerSha,
      );
      if (latestVerdict?.state !== "APPROVED") continue;
      const restRuns = await fetchCommitCheckRuns(token, cand.lowerSha, budget, stopForBudget);
      if (restRuns.truncated) continue;
      const checkState = inspectCommitChecksForRecheck(restRuns.runs, {
        ocPmApprovedOnHead: false,
        requiredChecks: [CHECK_TIER0],
      });
      if (checkState !== "ready") continue;
      if (stopForBudget()) break;
      budget.used++;
      await postComment(
        token,
        cand.prNumber,
        dependabotRecheckMarker(cand.lowerSha),
        budget,
        retryVerifySinceMs,
      );
      recentlyTriggered?.add(cand.prNumber);
      triggered.push(cand.prNumber);
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-candidate-error",
          direction: "worker-to-dependabot",
          pr: cand.prNumber,
          error: errorMessage(err).slice(0, 200),
        }),
      );
      continue;
    }
  }
  if (triggered.length > 0 && dedupeKey && env?.BRIDGE_STATE_KV && !stopForBudget()) {
    budget.used++;
    try {
      await env.BRIDGE_STATE_KV.put(dedupeKey, "1", {
        expirationTtl: DEQUEUE_RELEASE_KV_TTL_SECONDS,
      });
    } catch (err) {
      console.warn(
        JSON.stringify({
          kind: "dequeue-release-kv-error",
          direction: "worker-to-dependabot",
          pr: dequeuedPrNumber,
          op: "put",
          error: errorMessage(err).slice(0, 200),
        }),
      );
    }
  }
  return triggered;
};

const isPassiveAction = (spec: ActionSpec): boolean =>
  spec.kind === "set-status" ||
  spec.kind === "requeue-unmerged-pr-issue" ||
  spec.kind === "close-orphan-pr-if-issue-closed";

const runAction = async (
  token: string,
  spec: ActionSpec,
  payload: Payload,
  nowMs = Date.now(),
  recentlyTriggered?: Set<number>,
  killSwitch = false,
  counter?: SubrequestCounter,
  writtenStatuses?: Map<string, StatusName>,
  retryVerifySinceMs?: number,
  env?: Pick<Bindings, "BRIDGE_STATE_KV">,
  knownItemIds?: Map<string, string>,
  delivery?: string,
): Promise<Record<string, unknown>> => {
  if (spec.kind === "trigger-dependabot") {
    if (spec.mode === "run") {
      const prNumber = getPath(payload, "pull_request.number");
      const headSha = getPath(payload, "pull_request.head.sha");
      if (
        typeof prNumber !== "number" ||
        !Number.isInteger(prNumber) ||
        prNumber <= 0 ||
        typeof headSha !== "string" ||
        !SHA40_RE.test(headSha)
      ) {
        return skipAct(spec.kind, { mode: spec.mode });
      }
      const lowerSha = headSha.toLowerCase();
      const changedFilesRaw = getPath(payload, "pull_request.changed_files");
      const expectedFiles =
        typeof changedFilesRaw === "number" && Number.isInteger(changedFilesRaw)
          ? changedFilesRaw
          : undefined;
      const allowStatus = await checkDependabotAllowlistedFiles(
        token,
        prNumber,
        undefined,
        undefined,
        expectedFiles,
      );
      if (allowStatus !== "allowed") {
        return skipAct(spec.kind, {
          mode: spec.mode,
          issue: prNumber,
          sha: lowerSha,
          reason:
            allowStatus === "disallowed"
              ? "dependabot-disallowed-files"
              : "truncated-dependabot-files",
        });
      }
      const prComments = await fetchAllIssueRestComments(token, prNumber);
      if (prComments.truncated) {
        return skipAct(spec.kind, {
          mode: spec.mode,
          issue: prNumber,
          sha: lowerSha,
          reason: "truncated-dependabot-comments",
        });
      }
      const runMarker = `${BRIDGE_CONFIG.dependabotRunPrefix}${lowerSha} -->`;
      if (
        prComments.items.some(
          (c) => isBridgeRestComment(c) && c.body.trim().toLowerCase() === runMarker,
        )
      ) {
        return skipAct(spec.kind, {
          mode: spec.mode,
          issue: prNumber,
          sha: lowerSha,
          reason: "dependabot-run-deduped",
        });
      }
      await postComment(token, prNumber, runMarker, undefined, retryVerifySinceMs);
      return { kind: spec.kind, mode: spec.mode, issue: prNumber, sha: lowerSha };
    }
    if (spec.mode === "dequeued") {
      const prNumber = getPath(payload, "pull_request.number");
      const dequeueReasonRaw = getPath(payload, "reason");
      const dequeueReason = typeof dequeueReasonRaw === "string" ? dequeueReasonRaw : "";
      const dequeueMeta = dequeueReason ? { dequeueReason } : {};
      if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
        return skipAct(spec.kind, { mode: spec.mode, ...dequeueMeta, reason: "invalid-pr" });
      }
      const isValidDequeuedDependabotPr = (
        pr: PullSummary,
      ): pr is PullSummary & { head: { sha: string } } =>
        pr.state === "open" &&
        pr.merged !== true &&
        pr.draft === false &&
        pr.user?.login === BRIDGE_CONFIG.dependabotLogin &&
        typeof pr.head?.ref === "string" &&
        pr.head.ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
        pr.base?.ref === "main" &&
        pr.head.repo?.full_name === REPO_FULL &&
        pr.base?.repo?.full_name === REPO_FULL &&
        typeof pr.head.sha === "string" &&
        SHA40_RE.test(pr.head.sha);
      const payloadShaRaw = getPath(payload, "pull_request.head.sha");
      const payloadHeadSha =
        typeof payloadShaRaw === "string" && SHA40_RE.test(payloadShaRaw)
          ? payloadShaRaw.toLowerCase()
          : "";
      const skipDeqAndRelease = async (extra: Record<string, unknown>) => {
        const releasedWorkers = await recheckDeferredAgentPrsAfterDependabotDequeue(
          token,
          prNumber,
          retryVerifySinceMs,
          recentlyTriggered,
          counter,
          env,
          delivery,
          typeof extra.sha === "string" ? extra.sha : payloadHeadSha,
        );
        return skipAct(spec.kind, {
          mode: spec.mode,
          ...dequeueMeta,
          ...extra,
          ...(releasedWorkers.length > 0 ? { releasedWorkers } : {}),
        });
      };
      let livePr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
      if (!isValidDequeuedDependabotPr(livePr)) {
        return skipDeqAndRelease({ pr: prNumber, reason: "stale-dequeued-pr" });
      }
      if (!isPrConflicting(livePr) && !isPrMergeable(livePr)) {
        await sleepMs(MERGEABLE_SETTLE_DELAY_MS);
        livePr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
        if (!isValidDequeuedDependabotPr(livePr)) {
          return skipDeqAndRelease({ pr: prNumber, reason: "stale-dequeued-pr" });
        }
      }
      const lowerSha = livePr.head.sha.toLowerCase();
      if (isPrConflicting(livePr)) {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "dependabot-conflicting-await-rebase",
        });
      }
      if (livePr.auto_merge != null) {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "auto-merge-armed",
        });
      }
      const allowStatus = await checkDependabotAllowlistedFiles(
        token,
        prNumber,
        undefined,
        undefined,
        livePr.changed_files,
      );
      if (allowStatus !== "allowed") {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason:
            allowStatus === "disallowed"
              ? "dependabot-disallowed-files"
              : "truncated-dependabot-files",
        });
      }
      const sinceIso = new Date(
        nowMs - BRIDGE_CONFIG.autoMergeRecheckCooldownMs - 60_000,
      ).toISOString();
      const [reviews, commitRuns, commitStatus, prComments] = await Promise.all([
        fetchAllPullReviews(token, prNumber),
        fetchCommitCheckRuns(token, lowerSha),
        ghRest<CombinedCommitStatus>(
          token,
          "GET",
          `/repos/${REPO_FULL}/commits/${lowerSha}/status`,
        ),
        fetchIssueRestCommentsSince(token, prNumber, sinceIso),
      ]);
      if (reviews.truncated || commitRuns.truncated || prComments.truncated) {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "unverified-pr-state",
        });
      }
      const latestReview = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (latestReview?.state === "CHANGES_REQUESTED") {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "review-changes-requested",
        });
      }
      if (latestReview?.state !== "APPROVED") {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "review-not-approved",
        });
      }
      const checkState = inspectCommitChecksForRecheck(commitRuns.runs, {
        ocPmApprovedOnHead: false,
        requiredChecks: [CHECK_TIER0],
      });
      if (checkState === "checks-pending") {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "checks-pending",
        });
      }
      if (checkState !== "ready" || isCommitStatusBlocking(commitStatus)) {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "checks-failing",
        });
      }
      const dequeuedRecheckMarker = dependabotRecheckMarker(lowerSha, "dequeued");
      let latestDequeuedRecheckMs: number | null = null;
      for (const c of prComments.items) {
        if (!isBridgeRestComment(c) || c.body.trim().toLowerCase() !== dequeuedRecheckMarker) {
          continue;
        }
        const parsedMs = parseTimestampMs(c.created_at);
        const effectiveMs = parsedMs ?? nowMs;
        latestDequeuedRecheckMs =
          latestDequeuedRecheckMs === null
            ? effectiveMs
            : Math.max(latestDequeuedRecheckMs, effectiveMs);
      }
      if (
        latestDequeuedRecheckMs !== null &&
        nowMs - latestDequeuedRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
      ) {
        return skipDeqAndRelease({
          issue: prNumber,
          pr: prNumber,
          sha: lowerSha,
          reason: "dependabot-recheck-cooldown",
        });
      }
      await postComment(token, prNumber, dequeuedRecheckMarker, undefined, retryVerifySinceMs);
      return {
        kind: spec.kind,
        mode: spec.mode,
        issue: prNumber,
        pr: prNumber,
        sha: lowerSha,
        ...dequeueMeta,
        dependabotRecheck: true,
      };
    }
    if (spec.mode === "disarm") {
      const headSha = getPath(payload, "check_suite.head_sha");
      if (typeof headSha !== "string" || !SHA40_RE.test(headSha)) {
        return skipAct(spec.kind, { mode: spec.mode });
      }
      const lowerSha = headSha.toLowerCase();
      const verified = await resolveCheckSuitePulls(
        token,
        payload,
        headSha,
        (ref) => ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix),
        isValidDependabotPull,
        true,
        true,
      );
      if (verified.length === 0) {
        return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: "no-matching-pr" });
      }
      const armed = verified.filter((pr) => pr.auto_merge != null);
      if (armed.length === 0) {
        return skipAct(spec.kind, {
          mode: spec.mode,
          sha: lowerSha,
          reason: "auto-merge-not-armed",
        });
      }
      const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
      if (commitRuns.truncated) {
        return skipAct(spec.kind, {
          mode: spec.mode,
          sha: lowerSha,
          reason: "unverified-check-runs",
        });
      }
      const checkState = inspectCommitChecksForRecheck(commitRuns.runs, {
        ocPmApprovedOnHead: false,
        requiredChecks: [CHECK_TIER0],
      });
      if (checkState === "ready") {
        return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: "checks-ready" });
      }
      const triggered: number[] = [];
      let lastSkipReason = "auto-merge-not-armed";
      const recheckMarker = dependabotRecheckMarker(lowerSha);
      for (const pr of armed) {
        if (recentlyTriggered?.has(pr.number)) continue;
        const allowStatus = await checkDependabotAllowlistedFiles(
          token,
          pr.number,
          undefined,
          undefined,
          pr.changed_files,
        );
        if (allowStatus !== "allowed") {
          lastSkipReason =
            allowStatus === "disallowed"
              ? "dependabot-disallowed-files"
              : "truncated-dependabot-files";
          continue;
        }
        const sinceIso = new Date(
          nowMs - BRIDGE_CONFIG.autoMergeRecheckCooldownMs - 60_000,
        ).toISOString();
        const prComments = await fetchIssueRestCommentsSince(token, pr.number, sinceIso);
        if (prComments.truncated) {
          lastSkipReason = "truncated-dependabot-comments";
          continue;
        }
        let latestRecheckMs: number | null = null;
        for (const c of prComments.items) {
          if (!isBridgeRestComment(c) || !isDependabotRecheckMarkerBody(c.body, lowerSha)) continue;
          const parsedMs = parseTimestampMs(c.created_at);
          const effectiveMs = parsedMs ?? nowMs;
          latestRecheckMs =
            latestRecheckMs === null ? effectiveMs : Math.max(latestRecheckMs, effectiveMs);
        }
        if (
          latestRecheckMs !== null &&
          nowMs - latestRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
        ) {
          lastSkipReason = "dependabot-recheck-cooldown";
          continue;
        }
        await postComment(token, pr.number, recheckMarker, undefined, retryVerifySinceMs);
        recentlyTriggered?.add(pr.number);
        triggered.push(pr.number);
      }
      if (triggered.length === 0) {
        return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: lastSkipReason });
      }
      return { kind: spec.kind, mode: spec.mode, sha: lowerSha, triggered };
    }
    const headSha = getPath(payload, "check_suite.head_sha");
    if (typeof headSha !== "string" || !SHA40_RE.test(headSha)) {
      return skipAct(spec.kind, { mode: spec.mode });
    }
    const lowerSha = headSha.toLowerCase();
    const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
    if (commitRuns.truncated) {
      return skipAct(spec.kind, {
        mode: spec.mode,
        sha: lowerSha,
        reason: "unverified-check-runs",
      });
    }
    const checkState = inspectCommitChecksForRecheck(commitRuns.runs, {
      ocPmApprovedOnHead: false,
      requiredChecks: [CHECK_TIER0],
    });
    if (checkState !== "ready") {
      return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: checkState });
    }
    const verified = await resolveCheckSuitePulls(
      token,
      payload,
      headSha,
      (ref) => ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix),
      isValidDependabotPull,
      true,
      true,
    );
    if (verified.length === 0) {
      return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: "no-matching-pr" });
    }
    const triggered: number[] = [];
    let lastSkipReason = "no-matching-pr";
    const recheckMarker = dependabotRecheckMarker(lowerSha);
    for (const pr of verified) {
      if (recentlyTriggered?.has(pr.number)) continue;
      if (pr.auto_merge != null) {
        lastSkipReason = "auto-merge-armed";
        continue;
      }
      const allowStatus = await checkDependabotAllowlistedFiles(
        token,
        pr.number,
        undefined,
        undefined,
        pr.changed_files,
      );
      if (allowStatus !== "allowed") {
        lastSkipReason =
          allowStatus === "disallowed"
            ? "dependabot-disallowed-files"
            : "truncated-dependabot-files";
        continue;
      }
      const reviews = await fetchAllPullReviews(token, pr.number);
      if (reviews.truncated) {
        lastSkipReason = "unverified-reviews";
        continue;
      }
      const latestVerdict = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (latestVerdict?.state !== "APPROVED") {
        lastSkipReason = "review-not-approved";
        continue;
      }
      const sinceIso = new Date(
        nowMs - BRIDGE_CONFIG.autoMergeRecheckCooldownMs - 60_000,
      ).toISOString();
      const prComments = await fetchIssueRestCommentsSince(token, pr.number, sinceIso);
      if (prComments.truncated) {
        lastSkipReason = "truncated-dependabot-comments";
        continue;
      }
      let latestRecheckMs: number | null = null;
      for (const c of prComments.items) {
        if (!isBridgeRestComment(c) || !isDependabotRecheckMarkerBody(c.body, lowerSha)) continue;
        const parsedMs = parseTimestampMs(c.created_at);
        const effectiveMs = parsedMs ?? nowMs;
        latestRecheckMs =
          latestRecheckMs === null ? effectiveMs : Math.max(latestRecheckMs, effectiveMs);
      }
      if (
        latestRecheckMs !== null &&
        nowMs - latestRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
      ) {
        lastSkipReason = "dependabot-recheck-cooldown";
        continue;
      }
      await postComment(token, pr.number, recheckMarker, undefined, retryVerifySinceMs);
      recentlyTriggered?.add(pr.number);
      triggered.push(pr.number);
    }
    if (triggered.length === 0) {
      return skipAct(spec.kind, { mode: spec.mode, sha: lowerSha, reason: lastSkipReason });
    }
    return { kind: spec.kind, mode: spec.mode, sha: lowerSha, triggered };
  }
  if (spec.kind === "recheck-agent-auto-merge") {
    const headSha = getPath(payload, "check_suite.head_sha");
    const headBranch = getPath(payload, "check_suite.head_branch");
    if (typeof headSha !== "string" || !SHA40_RE.test(headSha) || typeof headBranch !== "string") {
      return skipAct(spec.kind);
    }
    const directIssueNumber = parseAgentIssueNumber(headBranch);
    const pullRefMatch = directIssueNumber === null ? PULL_HEAD_REF_RE.exec(headBranch) : null;
    const expectedPrNumber = pullRefMatch?.[1] ? Number.parseInt(pullRefMatch[1], 10) : null;
    if (directIssueNumber === null && expectedPrNumber === null) return skipAct(spec.kind);
    const lowerSha = headSha.toLowerCase();
    const skipRecheck = (reason: string, issueNum: number | null = directIssueNumber) =>
      skipAct(spec.kind, {
        ...(issueNum !== null ? { issue: issueNum } : {}),
        sha: lowerSha,
        reason,
      });
    const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
    if (commitRuns.truncated) return skipRecheck("unverified-check-runs");
    const initialCheckState = inspectCommitChecksForRecheck(commitRuns.runs, {
      requiredChecks: [CHECK_TIER0],
    });
    if (initialCheckState === "checks-pending") return skipRecheck("checks-pending");
    const approvedPreCheckState =
      initialCheckState === "checks-failing"
        ? inspectCommitChecksForRecheck(commitRuns.runs, {
            ocPmApprovedOnHead: true,
            requiredChecks: [CHECK_TIER0],
          })
        : initialCheckState;
    if (approvedPreCheckState !== "ready") {
      return skipRecheck(approvedPreCheckState);
    }
    const appSlug = getPath(payload, "check_suite.app.slug");
    if (appSlug === "github-actions") {
      const hasCompletedCodeql = latestCheckRuns(commitRuns.runs).some(
        (r) => isCodeqlCheckRun(r.name) && !isCheckRunPending(r),
      );
      if (!hasCompletedCodeql) return skipRecheck("codeql-pending");
    }
    const verified =
      directIssueNumber !== null
        ? await resolveCheckSuitePulls(
            token,
            payload,
            headSha,
            (ref) => ref === headBranch,
            (pr, sha): pr is PullSummary & { number: number } =>
              isValidAgentPull(pr, headBranch, sha) && pr.base?.ref === "main",
            true,
            true,
          )
        : await resolveCheckSuitePulls(
            token,
            payload,
            headSha,
            (ref) => parseAgentIssueNumber(ref) !== null,
            (pr, sha): pr is PullSummary & { number: number } =>
              pr.number === expectedPrNumber &&
              isValidAnyAgentPull(pr, sha) &&
              pr.base?.ref === "main",
            true,
            true,
          );
    if (verified.length === 0) return skipRecheck("no-matching-pr");
    const unarmed = verified.filter((pr) => pr.auto_merge == null);
    if (unarmed.length === 0) return skipRecheck("auto-merge-armed");
    const triggered: number[] = [];
    let resolvedIssueNumber = directIssueNumber;
    for (const pr of unarmed) {
      if (recentlyTriggered?.has(pr.number)) continue;
      const issueNumber = directIssueNumber ?? parseAgentIssueNumber(pr.head?.ref);
      if (issueNumber === null) continue;
      resolvedIssueNumber = issueNumber;
      const reviews = await fetchAllPullReviews(token, pr.number);
      if (reviews.truncated) return skipRecheck("unverified-reviews", issueNumber);
      const latestVerdict = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (latestVerdict?.state !== "APPROVED") {
        return skipRecheck(
          initialCheckState !== "ready" ? "checks-failing" : "review-not-approved",
          issueNumber,
        );
      }
      const prScope = await fetchVerifiedPullScope(token, pr.number, pr.changed_files, counter);
      if (prScope === null) return skipRecheck("unverified-pr-files", issueNumber);
      const scopedCheckState = inspectCommitChecksForRecheck(commitRuns.runs, {
        ocPmApprovedOnHead: true,
        scope: prScope,
      });
      if (scopedCheckState !== "ready") return skipRecheck(scopedCheckState, issueNumber);
      const sinceIso = new Date(
        nowMs - BRIDGE_CONFIG.autoMergeRecheckCooldownMs - 60_000,
      ).toISOString();
      const issueComments = await fetchIssueRestCommentsSince(token, issueNumber, sinceIso);
      if (issueComments.truncated) return skipRecheck("unverified-issue-comments", issueNumber);
      const marker = `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${pr.number} sha=${lowerSha} -->`;
      const inspected = inspectIssueComments(restCommentsToIssueNode(issueComments.items), nowMs);
      const lastRecheckMs = inspected.latestAutoMergeRecheckMs.get(`${pr.number}:${lowerSha}`);
      if (
        lastRecheckMs !== undefined &&
        nowMs - lastRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
      ) {
        continue;
      }
      await postComment(token, issueNumber, marker, undefined, retryVerifySinceMs);
      recentlyTriggered?.add(pr.number);
      triggered.push(pr.number);
    }
    if (triggered.length === 0) {
      return skipRecheck("auto-merge-recheck-cooldown", resolvedIssueNumber);
    }
    return {
      kind: spec.kind,
      ...(resolvedIssueNumber !== null ? { issue: resolvedIssueNumber } : {}),
      sha: lowerSha,
      triggered,
    };
  }
  if (spec.kind === "trigger-agent") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    if (spec.requireReadyTask || spec.requireEligibleTask) {
      const issue = await fetchIssueDetails(
        token,
        target.nodeId,
        undefined,
        undefined,
        "tail",
        nowMs,
      );
      if (
        !issue ||
        !isLeafTask(issue) ||
        !isTrustedIssueAuthor(issue) ||
        !isIssueUnblocked(issue)
      ) {
        return skipAct(spec.kind, { issue: target.number });
      }
      if (spec.requireReadyTask) {
        const needsOwner = inspectNeedsOwner(issue);
        if (needsOwner !== "none") {
          return skipAct(spec.kind, { issue: target.number, reason: needsOwner });
        }
        const comments = inspectIssueComments(issue, nowMs);
        if (!comments.tailVerified) {
          return skipAct(spec.kind, { issue: target.number, reason: "unverified-comments" });
        }
        if (comments.inFlightLease) {
          return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
        }
        const readyTrip = evaluateCircuitBreakerTrip(comments);
        if (comments.circuitBreakerActive || readyTrip !== null) {
          const readyItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
          return tripCircuitBreaker(
            token,
            spec.kind,
            {
              ...issue,
              id: issue.id ?? target.nodeId,
              number: issue.number ?? target.number,
            },
            comments,
            readyTrip,
            undefined,
            readyItemRef.itemId,
            counter,
            readyItemRef.authoritativeOptionId,
            writtenStatuses,
            retryVerifySinceMs,
            knownItemIds,
          );
        }
        if (await hasOpenAgentPr(token, target.number)) {
          return skipAct(spec.kind, { issue: target.number, reason: "open-agent-pr" });
        }
      }
    }
    await postComment(token, target.number, spec.body, undefined, retryVerifySinceMs);
    return { kind: spec.kind, issue: target.number };
  }
  if (spec.kind === "set-status") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || (!target.open && spec.status !== "Done")) {
      return { kind: spec.kind, skipped: true };
    }
    let clientErrorSynced: Record<string, unknown> | undefined;
    if (spec.status === "Done") {
      const issueBody = getPath(payload, "issue.body");
      const issueUserLogin = getPath(payload, "issue.user.login");
      const issueTypeName = getPath(payload, "issue.type.name");
      const issueStateReason = getPath(payload, "issue.state_reason");
      const closedFp =
        typeof issueBody === "string" ? extractClientErrorFingerprint(issueBody) : null;
      if (closedFp && env?.BRIDGE_STATE_KV && issueUserLogin === BRIDGE_CONFIG.botLogin) {
        clientErrorSynced = await syncClosedClientErrorToKv(
          token,
          env,
          closedFp,
          target.number,
          typeof issueBody === "string" ? issueBody : "",
          typeof issueStateReason === "string" ? issueStateReason : null,
          nowMs,
          counter,
        );
      }
      if (issueUserLogin === BRIDGE_CONFIG.botLogin && issueTypeName !== "Task") {
        if (clientErrorSynced && typeof clientErrorSynced.error === "string") {
          const errRes: Record<string, unknown> = {
            kind: spec.kind,
            issue: target.number,
            status: spec.status,
            reason: "non-task-bridge-issue",
            error: clientErrorSynced.error,
            clientErrorSynced,
          };
          if (isTransientErrorResult(clientErrorSynced)) {
            return markTransientErrorResult(errRes);
          }
          return errRes;
        }
        return skipAct(spec.kind, {
          issue: target.number,
          status: spec.status,
          reason: "non-task-bridge-issue",
          ...(clientErrorSynced ? { clientErrorSynced } : {}),
        });
      }
      const alreadyVerifiedClosed =
        clientErrorSynced !== undefined &&
        clientErrorSynced.skipped !== true &&
        typeof clientErrorSynced.error !== "string";
      if (!alreadyVerifiedClosed) {
        if (counter) counter.used++;
        const liveIssue = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${target.number}`,
          undefined,
          counter,
        );
        if (liveIssue.state !== "closed") {
          const rawClosedAt = getPath(payload, "issue.closed_at");
          const rawUpdatedAt = getPath(payload, "issue.updated_at");
          const webhookEventMs =
            parseTimestampMs(typeof rawClosedAt === "string" ? rawClosedAt : null) ??
            parseTimestampMs(typeof rawUpdatedAt === "string" ? rawUpdatedAt : null);
          const liveUpdatedMs = parseTimestampMs(liveIssue.updated_at);
          const confirmedReopen =
            liveIssue.state === "open" &&
            liveUpdatedMs !== null &&
            webhookEventMs !== null &&
            liveUpdatedMs > webhookEventMs;
          const skipRes = skipAct(spec.kind, {
            issue: target.number,
            status: spec.status,
            reason: "issue-reopened",
            ...(clientErrorSynced ? { clientErrorSynced } : {}),
          });
          return confirmedReopen ? skipRes : markTransientErrorResult(skipRes);
        }
      }
    }
    let fetchedIssue: IssueDetailsNode | null = null;
    if (spec.onlyIfLatestStart) {
      const issue = await fetchIssueDetails(
        token,
        target.nodeId,
        counter,
        undefined,
        "tail",
        nowMs,
      );
      if (!issue) return skipAct(spec.kind, { issue: target.number, status: spec.status });
      fetchedIssue = issue;
      if (issue.state !== "OPEN" && spec.status !== "Done") {
        return skipAct(spec.kind, {
          issue: target.number,
          status: spec.status,
          reason: "issue-closed",
        });
      }
      const comments = inspectIssueComments(issue, nowMs);
      const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
      const webhookCommentMs =
        typeof rawWebhookCreatedAt === "string" ? Date.parse(rawWebhookCreatedAt) : NaN;
      const isStaleStart =
        comments.latestWorkerLifecycleKind === "finished" &&
        (Number.isNaN(webhookCommentMs) ||
          (comments.latestFinishedAtMs !== null &&
            comments.latestFinishedAtMs >= webhookCommentMs));
      if (isStaleStart) {
        return skipAct(spec.kind, {
          issue: target.number,
          status: spec.status,
          reason: "stale-in-progress",
        });
      }
    }
    const commentBody = getPath(payload, "comment.body");
    const isKillSwitchFailure =
      killSwitch &&
      spec.readyOnKillSwitchFailure === true &&
      typeof commentBody === "string" &&
      commentBody.startsWith(BRIDGE_CONFIG.attemptFailedPrefix);
    let targetStatus: StatusName = spec.status;
    if (spec.preserveBlockedBacklog || isKillSwitchFailure) {
      const issue =
        fetchedIssue ??
        (await fetchIssueDetails(
          token,
          target.nodeId,
          counter,
          undefined,
          spec.status === "In review" ? "tail" : "none",
          nowMs,
        ));
      fetchedIssue = issue;
      if (issue !== null && issue.state !== "OPEN" && spec.status !== "Done") {
        return skipAct(spec.kind, {
          issue: target.number,
          status: spec.status,
          reason: "issue-closed",
        });
      }
      if (issue !== null && spec.status === "In review") {
        const comments = inspectIssueComments(issue, nowMs);
        if (comments.circuitBreakerActive) {
          return skipAct(spec.kind, {
            issue: target.number,
            status: spec.status,
            reason: "circuit-breaker",
          });
        }
        const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
        const webhookCommentMs =
          typeof rawWebhookCreatedAt === "string" ? Date.parse(rawWebhookCreatedAt) : NaN;
        if (isStaleFinishEvent(comments, webhookCommentMs, recentlyTriggered, target.number)) {
          return skipAct(spec.kind, {
            issue: target.number,
            status: spec.status,
            reason: "stale-in-review",
          });
        }
      }
      if (
        spec.preserveBlockedBacklog &&
        issue !== null &&
        issue.projectItems?.pageInfo?.hasNextPage === false &&
        getProjectItem(issue)?.fieldValueByName?.optionId === BRIDGE_CONFIG.statusOptions.Backlog &&
        !isIssueUnblocked(issue)
      ) {
        return skipAct(spec.kind, {
          issue: target.number,
          status: spec.status,
          reason: "blocked-backlog",
        });
      }
      if (issue !== null && isKillSwitchFailure && !(await hasOpenAgentPr(token, target.number))) {
        targetStatus = isIssueUnblocked(issue) ? "Ready" : "Backlog";
      }
    }
    const itemRef = extractProjectItemRef(fetchedIssue, writtenStatuses, knownItemIds);
    const itemId = await setProjectStatus(
      token,
      target.nodeId,
      targetStatus,
      itemRef.itemId,
      counter,
      itemRef.authoritativeOptionId,
      knownItemIds,
    );
    writtenStatuses?.set(target.nodeId, targetStatus);
    const doneRes: Record<string, unknown> = {
      kind: spec.kind,
      issue: target.number,
      status: targetStatus,
      itemId,
      ...(clientErrorSynced ? { clientErrorSynced } : {}),
    };
    if (clientErrorSynced && typeof clientErrorSynced.error === "string") {
      doneRes.error = clientErrorSynced.error;
      if (isTransientErrorResult(clientErrorSynced)) {
        return markTransientErrorResult(doneRes);
      }
    }
    return doneRes;
  }
  if (spec.kind === "flush-pending-llm-sendback") {
    const commentBody = getPath(payload, "comment.body");
    if (
      typeof commentBody !== "string" ||
      !commentBody.startsWith(BRIDGE_CONFIG.attemptPrOpenedPrefix)
    ) {
      return skipAct(spec.kind);
    }
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return skipAct(spec.kind);
    const checked = checkRecoveryTarget(
      spec.kind,
      target.number,
      await fetchIssueDetails(token, target.nodeId, undefined, undefined, "full", nowMs),
      nowMs,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const itemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
    const webhookCommentMs =
      typeof rawWebhookCreatedAt === "string" ? Date.parse(rawWebhookCreatedAt) : NaN;
    const hasNewerLease =
      comments.inFlightLease &&
      (Number.isNaN(webhookCommentMs) ||
        (comments.latestLeaseStartMs ?? -Infinity) > webhookCommentMs);
    if (hasNewerLease) {
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    }
    if (isStaleFinishEvent(comments, webhookCommentMs, recentlyTriggered, issue.number)) {
      return skipAct(spec.kind, { issue: issue.number, reason: "stale-in-review" });
    }
    const pending = comments.pendingLlmReview;
    const flushTrip = evaluateCircuitBreakerTrip(comments);
    if (pending) {
      if (pending.prNumber !== null && pending.shaPrefix !== null) {
        const pr = await ghRest<PullSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/pulls/${pending.prNumber}`,
        );
        const headSha = typeof pr.head?.sha === "string" ? pr.head.sha.toLowerCase() : "";
        if (!isOpenWorkerPullForIssue(pr, issue.number) || !headSha.startsWith(pending.shaPrefix)) {
          return skipAct(spec.kind, { issue: issue.number, reason: "stale-review-sha" });
        }
      } else if (!(await hasOpenAgentPr(token, issue.number))) {
        return skipAct(spec.kind, { issue: issue.number, reason: "no-open-agent-pr" });
      }
      if (comments.circuitBreakerActive || flushTrip !== null) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          comments,
          flushTrip,
          undefined,
          itemRef.itemId,
          counter,
          itemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      return launchWithStatus(
        token,
        spec.kind,
        issue.id,
        issue.number,
        spec.body,
        "In progress",
        "In review",
        undefined,
        itemRef.itemId,
        counter,
        itemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    const launchMergeConflict = (): Promise<Record<string, unknown>> => {
      if (comments.circuitBreakerActive || flushTrip !== null) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          comments,
          flushTrip,
          undefined,
          itemRef.itemId,
          counter,
          itemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      if (
        comments.latestMergeConflictMs !== null &&
        nowMs - comments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
      ) {
        return Promise.resolve(
          skipAct(spec.kind, { issue: issue.number, reason: "merge-conflict-cooldown" }),
        );
      }
      return launchWithStatus(
        token,
        spec.kind,
        issue.id,
        issue.number,
        BRIDGE_CONFIG.mergeConflictMarker,
        "In progress",
        "In review",
        undefined,
        itemRef.itemId,
        counter,
        itemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    };
    if (comments.hasPendingRestackConflict) {
      if (comments.pendingRestackConflictPr !== null) {
        const pr = await ghRest<PullSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/pulls/${comments.pendingRestackConflictPr}`,
        );
        const validRestackPr = isOpenWorkerPullForIssue(pr, issue.number);
        if (validRestackPr) {
          return launchMergeConflict();
        }
      } else if (await hasOpenAgentPr(token, issue.number)) {
        return launchMergeConflict();
      }
    }
    const openPr = await findOpenAgentPr(token, issue.number);
    if (!openPr || openPr.draft === true || typeof openPr.number !== "number") {
      return skipAct(spec.kind, { issue: issue.number, reason: "no-pending-llm-review" });
    }
    const fullPr =
      openPr.mergeable === undefined && openPr.mergeable_state === undefined
        ? await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${openPr.number}`)
        : openPr;
    if (!isOpenWorkerPullForIssue(fullPr, issue.number)) {
      return skipAct(spec.kind, { issue: issue.number, reason: "no-pending-llm-review" });
    }
    if (fullPr.mergeable === false || fullPr.mergeable_state === "dirty") {
      return launchMergeConflict();
    }
    const rawSha = fullPr.head?.sha ?? openPr.head?.sha;
    if (typeof rawSha === "string" && SHA40_RE.test(rawSha)) {
      const headSha = rawSha.toLowerCase();
      const { runs, truncated } = await fetchCommitCheckRuns(token, headSha);
      if (!truncated) {
        const relevant = latestCheckRuns(runs).filter(
          (r) => !isNonBlockingCheckRun(r.name) && !isCancelledMatrixPlaceholder(r),
        );
        if (relevant.length > 0 && !relevant.some((r) => isCheckRunPending(r))) {
          const failed = relevant.filter(
            (r) =>
              typeof r.conclusion === "string" &&
              FATAL_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()),
          );
          const nonReviewFailed = failed.filter(
            (r) => !isLlmReviewCheckRun(r.name, checkRunAppSlug(r)),
          );
          const reviewFailed = failed.filter((r) =>
            isLlmReviewCheckRun(r.name, checkRunAppSlug(r)),
          );
          if (nonReviewFailed.length === 0 && reviewFailed.length > 0) {
            const reviews = await fetchAllPullReviews(token, openPr.number);
            if (!reviews.truncated) {
              const latestReview = findLatestOcPmReviewOnHead(
                normalizeRestReviews(reviews.items),
                headSha,
              );
              if (!latestReview) {
                if (comments.circuitBreakerActive || flushTrip !== null) {
                  return tripCircuitBreaker(
                    token,
                    spec.kind,
                    issue,
                    comments,
                    flushTrip,
                    { pr: openPr.number, sha: headSha },
                    itemRef.itemId,
                    counter,
                    itemRef.authoritativeOptionId,
                    writtenStatuses,
                    retryVerifySinceMs,
                    knownItemIds,
                  );
                }
                const lastRerunMs = comments.latestPrReviewRerunMs.get(
                  `${openPr.number}:${headSha}`,
                );
                if (
                  lastRerunMs === undefined ||
                  nowMs - lastRerunMs >= BRIDGE_CONFIG.prReviewRerunCooldownMs
                ) {
                  await postComment(
                    token,
                    issue.number,
                    `${BRIDGE_CONFIG.prReviewRerunPrefix}pr=#${openPr.number} sha=${headSha} -->`,
                    undefined,
                    retryVerifySinceMs,
                  );
                  return {
                    kind: spec.kind,
                    issue: issue.number,
                    pr: openPr.number,
                    sha: headSha,
                    prReviewRerun: true,
                  };
                }
              } else if (
                latestReview.state === "CHANGES_REQUESTED" &&
                (comments.latestReviewSendbackAt === null ||
                  (latestReview.submittedAtMs !== null &&
                    latestReview.submittedAtMs > comments.latestReviewSendbackAt))
              ) {
                if (comments.circuitBreakerActive || flushTrip !== null) {
                  return tripCircuitBreaker(
                    token,
                    spec.kind,
                    issue,
                    comments,
                    flushTrip,
                    { sha: headSha },
                    itemRef.itemId,
                    counter,
                    itemRef.authoritativeOptionId,
                    writtenStatuses,
                    retryVerifySinceMs,
                    knownItemIds,
                  );
                }
                return launchWithStatus(
                  token,
                  spec.kind,
                  issue.id,
                  issue.number,
                  BRIDGE_CONFIG.llmSendbackMarker,
                  "In progress",
                  "In review",
                  { sha: headSha },
                  itemRef.itemId,
                  counter,
                  itemRef.authoritativeOptionId,
                  writtenStatuses,
                  retryVerifySinceMs,
                  knownItemIds,
                );
              }
            }
          } else if (nonReviewFailed.length > 0 && !comments.retriedCiFailureShas.has(headSha)) {
            if (comments.circuitBreakerActive || flushTrip !== null) {
              return tripCircuitBreaker(
                token,
                spec.kind,
                issue,
                comments,
                flushTrip,
                { sha: headSha },
                itemRef.itemId,
                counter,
                itemRef.authoritativeOptionId,
                writtenStatuses,
                retryVerifySinceMs,
                knownItemIds,
              );
            }
            return launchWithStatus(
              token,
              spec.kind,
              issue.id,
              issue.number,
              `${BRIDGE_CONFIG.ciFailurePrefix}sha=${headSha} -->`,
              "In progress",
              "In review",
              { sha: headSha },
              itemRef.itemId,
              counter,
              itemRef.authoritativeOptionId,
              writtenStatuses,
              retryVerifySinceMs,
              knownItemIds,
            );
          }
        }
      }
    }
    return skipAct(spec.kind, { issue: issue.number, reason: "no-pending-llm-review" });
  }
  if (spec.kind === "sendback-if-in-review") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    let previousStatus: StatusName = "In review";
    let existingItemId: string | undefined;
    const writtenStatus = writtenStatuses?.get(target.nodeId);
    const authoritativeOptionId =
      writtenStatus !== undefined ? BRIDGE_CONFIG.statusOptions[writtenStatus] : null;
    if (spec.allowInProgress === true) {
      const checked = checkRecoveryTarget(
        spec.kind,
        target.number,
        await fetchIssueDetails(token, target.nodeId, counter, undefined, "tail", nowMs),
        nowMs,
        undefined,
        true,
        false,
      );
      if (!checked.ok) return checked.result;
      const { issue, comments } = checked;
      const projectItem = getProjectItem(issue);
      existingItemId =
        typeof projectItem?.id === "string" && projectItem.id.length > 0
          ? projectItem.id
          : undefined;
      const current = projectItem?.fieldValueByName?.optionId ?? null;
      const isReadyWithPr =
        current === BRIDGE_CONFIG.statusOptions.Ready &&
        (await hasOpenAgentPr(token, target.number));
      if (
        current !== BRIDGE_CONFIG.statusOptions["In review"] &&
        current !== BRIDGE_CONFIG.statusOptions["In progress"] &&
        !isReadyWithPr
      ) {
        return skipAct(spec.kind, { issue: target.number, status: current });
      }
      previousStatus = optionIdToStatusName(current) ?? "In review";
      const commentBody = getPath(payload, "comment.body");
      const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
      const effectiveComments = inspectIssueCommentsWithWebhookTail(
        issue,
        nowMs,
        BRIDGE_CONFIG.reviewBotLogin,
        commentBody,
        rawWebhookCreatedAt,
      );
      const reviewTrip = evaluateCircuitBreakerTrip(effectiveComments);
      if (effectiveComments.circuitBreakerActive) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          effectiveComments,
          reviewTrip,
          undefined,
          existingItemId,
          counter,
          authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      if (comments.inFlightLease) {
        const sinceIso = new Date(nowMs - BRIDGE_CONFIG.leaseWindowMs - 60_000).toISOString();
        const restComments = await fetchIssueRestCommentsSince(token, target.number, sinceIso);
        const restInFlight = restComments.truncated
          ? true
          : inspectIssueComments(restCommentsToIssueNode(restComments.items), nowMs).inFlightLease;
        if (restInFlight) {
          return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
        }
      }
      const prShaMatch =
        typeof commentBody === "string" ? LLM_REVIEW_PR_SHA_RE.exec(commentBody) : null;
      if (prShaMatch?.[1] && prShaMatch[2]) {
        const pr = await ghRest<PullSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/pulls/${Number.parseInt(prShaMatch[1], 10)}`,
        );
        const headSha = typeof pr.head?.sha === "string" ? pr.head.sha.toLowerCase() : "";
        if (
          !isOpenWorkerPullForIssue(pr, target.number) ||
          !headSha.startsWith(prShaMatch[2].toLowerCase())
        ) {
          return skipAct(spec.kind, { issue: target.number, reason: "stale-review-sha" });
        }
      }
      if (reviewTrip !== null) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          effectiveComments,
          reviewTrip,
          undefined,
          existingItemId,
          counter,
          authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
    } else {
      const issue = await fetchIssueDetails(
        token,
        target.nodeId,
        counter,
        undefined,
        "tail",
        nowMs,
      );
      if (
        !issue?.id ||
        typeof issue.number !== "number" ||
        !isLeafTask(issue) ||
        !isTrustedIssueAuthor(issue) ||
        issue.projectItems?.pageInfo?.hasNextPage !== false ||
        getProjectItem(issue)?.isArchived === true
      ) {
        return skipAct(spec.kind, { issue: target.number });
      }
      const projectItem = getProjectItem(issue);
      existingItemId =
        typeof projectItem?.id === "string" && projectItem.id.length > 0
          ? projectItem.id
          : undefined;
      const current = projectItem?.fieldValueByName?.optionId ?? null;
      const comments = inspectIssueComments(issue, nowMs);
      const isCircuitBreakerBacklogReset =
        current === BRIDGE_CONFIG.statusOptions.Backlog &&
        (comments.circuitBreakerActive || comments.circuitBreakerResetPendingResume);
      if (
        current !== BRIDGE_CONFIG.statusOptions["In review"] &&
        current !== BRIDGE_CONFIG.statusOptions["In progress"] &&
        !isCircuitBreakerBacklogReset
      ) {
        return { kind: spec.kind, issue: target.number, skipped: true, status: current };
      }
      if (isCircuitBreakerBacklogReset) {
        if (comments.hasPmDecomposed) {
          return skipAct(spec.kind, { issue: target.number, reason: "pm-decomposed" });
        }
        if (!isIssueUnblocked(issue)) {
          return skipAct(spec.kind, { issue: target.number, reason: "blocked" });
        }
        const needsOwner = inspectNeedsOwner(issue);
        if (needsOwner !== "none") {
          return skipAct(spec.kind, { issue: target.number, reason: needsOwner });
        }
        if (!comments.tailVerified) {
          return skipAct(spec.kind, { issue: target.number, reason: "unverified-comments" });
        }
        if (comments.inFlightLease) {
          return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
        }
      }
      previousStatus = optionIdToStatusName(current) ?? "In review";
      if (current === BRIDGE_CONFIG.statusOptions["In progress"]) {
        if (!comments.tailVerified) {
          return skipAct(spec.kind, { issue: target.number, reason: "unverified-comments" });
        }
        if (comments.inFlightLease) {
          return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
        }
      }
    }
    return launchWithStatus(
      token,
      spec.kind,
      target.nodeId,
      target.number,
      spec.body,
      "In progress",
      previousStatus,
      undefined,
      existingItemId,
      counter,
      authoritativeOptionId,
      writtenStatuses,
      retryVerifySinceMs,
      knownItemIds,
    );
  }
  if (spec.kind === "auto-retry-failed") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
    const webhookCommentMs =
      typeof rawWebhookCreatedAt === "string" ? Date.parse(rawWebhookCreatedAt) : NaN;
    const useTailWindow = !Number.isNaN(webhookCommentMs);
    const checked = checkRecoveryTarget(
      spec.kind,
      target.number,
      await fetchIssueDetails(
        token,
        target.nodeId,
        counter,
        undefined,
        useTailWindow ? "tail" : "full",
        nowMs,
      ),
      nowMs,
      undefined,
      true,
      !useTailWindow,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const itemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    const incomingBody = getPath(payload, "comment.body");
    const incomingStage =
      typeof incomingBody === "string" ? extractAttemptFailedStage(incomingBody) : null;
    const isIncomingInfra = incomingStage === "infra" || incomingStage === "open-pr";
    const effectiveComments = inspectIssueCommentsWithWebhookTail(
      issue,
      nowMs,
      BRIDGE_CONFIG.workerBotLogin,
      incomingBody,
      rawWebhookCreatedAt,
    );
    const failTrip = evaluateCircuitBreakerTrip(effectiveComments);
    if (effectiveComments.circuitBreakerActive) {
      return tripCircuitBreaker(
        token,
        spec.kind,
        issue,
        effectiveComments,
        failTrip,
        undefined,
        itemRef.itemId,
        counter,
        itemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    const alreadyRetried = Number.isNaN(webhookCommentMs)
      ? comments.hasRetryAfterLatestFailed
      : comments.latestRetryAtMs !== null &&
        (comments.latestRetryAtMs > webhookCommentMs ||
          (comments.latestRetryAtMs === webhookCommentMs && comments.hasRetryAfterLatestFailed));
    if (alreadyRetried)
      return skipAct(spec.kind, { issue: issue.number, reason: "already-retried" });
    const hasNewerLease =
      comments.inFlightLease &&
      (Number.isNaN(webhookCommentMs) ||
        (comments.latestLeaseStartMs ?? -Infinity) > webhookCommentMs);
    if (hasNewerLease)
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    if (failTrip !== null && !(isIncomingInfra && failTrip.reason === "identical-failure")) {
      return tripCircuitBreaker(
        token,
        spec.kind,
        issue,
        effectiveComments,
        failTrip,
        undefined,
        itemRef.itemId,
        counter,
        itemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    return launchWithStatus(
      token,
      spec.kind,
      issue.id,
      issue.number,
      spec.body,
      "In progress",
      "In review",
      undefined,
      itemRef.itemId,
      counter,
      itemRef.authoritativeOptionId,
      writtenStatuses,
      retryVerifySinceMs,
      knownItemIds,
    );
  }
  if (spec.kind === "unblock-ready") {
    if (isClosedNonTaskBridgeIssuePayload(payload)) {
      return skipAct(spec.kind, { reason: "non-task-bridge-issue" });
    }
    const closedNumber = getPath(payload, "issue.number");
    if (typeof closedNumber !== "number") return { kind: spec.kind, skipped: true };
    const blocking = await fetchAllBlockingDependents(token, closedNumber);
    if (blocking.truncated) {
      console.warn(JSON.stringify({ kind: spec.kind, closed: closedNumber, truncated: true }));
    }
    const openDownstream = blocking.items.filter(
      (d) => d.state === "open" && !recentlyTriggered?.has(d.number),
    );
    type UnblockCandidate =
      | { kind: "skip" }
      | { kind: "error"; issue: number; error: string; transient: boolean }
      | {
          kind: "ready";
          id: string;
          number: number;
          existingItemId?: string;
          previousStatus: "Backlog" | "In review" | "Ready";
          isDecomposedUnblock: boolean;
        };
    const inspected = await mapWithConcurrency(
      openDownstream,
      READ_CONCURRENCY,
      async (downstream): Promise<UnblockCandidate> => {
        try {
          const issue = await fetchIssueDetails(
            token,
            downstream.node_id,
            undefined,
            undefined,
            "pm-decomposed",
            nowMs,
          );
          if (
            !issue?.id ||
            typeof issue.number !== "number" ||
            !isLeafTask(issue) ||
            !isTrustedIssueAuthor(issue) ||
            !isIssueUnblocked(issue) ||
            inspectNeedsOwner(issue) !== "none"
          ) {
            return { kind: "skip" };
          }
          const comments = inspectIssueComments(issue, nowMs);
          const isDecomposedUnblock = comments.hasPmDecomposed || comments.circuitBreakerActive;
          if (!comments.pmDecomposedVerified || comments.inFlightLease) {
            return { kind: "skip" };
          }
          if (issue.projectItems?.pageInfo?.hasNextPage !== false) return { kind: "skip" };
          const projectItem = getProjectItem(issue);
          if (!projectItem || projectItem.isArchived !== false) return { kind: "skip" };
          const currentStatus = projectItem.fieldValueByName?.optionId ?? null;
          const wasBacklog = currentStatus === BRIDGE_CONFIG.statusOptions.Backlog;
          const wasReady = currentStatus === BRIDGE_CONFIG.statusOptions.Ready;
          const wasInReview = currentStatus === BRIDGE_CONFIG.statusOptions["In review"];
          if (!wasBacklog && !wasReady && !(isDecomposedUnblock && wasInReview)) {
            return { kind: "skip" };
          }
          const openPr = await findOpenAgentPr(token, issue.number);
          if (openPr !== null) {
            if (!isDecomposedUnblock) return { kind: "skip" };
            let recoveryComments = comments;
            if (!recoveryComments.windowVerified) {
              const fullIssue = await hydrateIssueConnections(
                token,
                issue,
                undefined,
                undefined,
                "full",
                nowMs,
              );
              recoveryComments = inspectIssueComments(fullIssue, nowMs);
              if (!recoveryComments.windowVerified) return { kind: "skip" };
            }
            if (!(await openAgentPrNeedsRecovery(token, openPr, recoveryComments))) {
              return { kind: "skip" };
            }
          }
          return {
            kind: "ready",
            id: issue.id,
            number: issue.number,
            existingItemId:
              typeof projectItem.id === "string" && projectItem.id.length > 0
                ? projectItem.id
                : undefined,
            previousStatus: wasBacklog ? "Backlog" : wasInReview ? "In review" : "Ready",
            isDecomposedUnblock,
          };
        } catch (err) {
          return {
            kind: "error",
            issue: downstream.number,
            error: errorMessage(err),
            transient: isTransientGitHubError(err),
          };
        }
      },
    );
    const triggered: number[] = [];
    const promoted: number[] = [];
    const errors: Array<{ issue: number; itemId?: string; error: string; rollbackError?: string }> =
      [];
    let hasTransientError = false;
    for (const item of inspected) {
      if (item.kind === "skip") continue;
      if (item.kind === "error") {
        if (item.transient) hasTransientError = true;
        const entry = { issue: item.issue, error: item.error };
        console.error(JSON.stringify({ kind: spec.kind, closed: closedNumber, ...entry }));
        errors.push(entry);
        continue;
      }
      const needsPromote = item.previousStatus !== "Ready";
      let promotedCurrent = false;
      let promotedItemId = item.existingItemId;
      try {
        if (needsPromote) {
          const writtenStatus = writtenStatuses?.get(item.id);
          promotedItemId = await setProjectStatus(
            token,
            item.id,
            "Ready",
            item.existingItemId,
            counter,
            writtenStatus !== undefined ? BRIDGE_CONFIG.statusOptions[writtenStatus] : null,
            knownItemIds,
          );
          writtenStatuses?.set(item.id, "Ready");
          promotedCurrent = true;
        }
        await postComment(
          token,
          item.number,
          item.isDecomposedUnblock ? BRIDGE_CONFIG.unblockedRetryMarker : spec.body,
          counter,
          retryVerifySinceMs,
        );
        recentlyTriggered?.add(item.number);
        if (needsPromote) promoted.push(item.number);
        triggered.push(item.number);
      } catch (err) {
        if (err instanceof ProjectStatusUpdateError) {
          promotedItemId = err.itemId;
          if (err.itemCreated) promotedCurrent = true;
        }
        if (isTransientGitHubError(err)) hasTransientError = true;
        const entry: { issue: number; itemId?: string; error: string; rollbackError?: string } = {
          issue: item.number,
          ...(promotedItemId ? { itemId: promotedItemId } : {}),
          error: errorMessage(err),
        };
        if (promotedCurrent) {
          const rollbackError = await revertStatus(
            token,
            item.id,
            item.previousStatus,
            promotedItemId,
            counter,
            err instanceof ProjectStatusUpdateError ? null : BRIDGE_CONFIG.statusOptions.Ready,
            knownItemIds,
          );
          if (rollbackError === null) writtenStatuses?.set(item.id, item.previousStatus);
          if (rollbackError !== null) entry.rollbackError = rollbackError;
        }
        console.error(JSON.stringify({ kind: spec.kind, closed: closedNumber, ...entry }));
        errors.push(entry);
      }
    }
    const unblockOut: Record<string, unknown> = {
      kind: spec.kind,
      closed: closedNumber,
      triggered,
      promoted,
      ...(blocking.truncated ? { truncated: true } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
    if (hasTransientError) markTransientErrorResult(unblockOut);
    return unblockOut;
  }
  if (spec.kind === "sweep-unblocked") {
    if (isClosedNonTaskBridgeIssuePayload(payload)) {
      return skipAct(spec.kind, { reason: "non-task-bridge-issue" });
    }
    return sweepUnblocked(token, {
      nowMs,
      body: spec.body,
      excludeIssues: recentlyTriggered,
      retryVerifySinceMs,
    });
  }
  if (spec.kind === "autostart-opened-issue") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const eventAction = getPath(payload, "action");
    const isReopened = eventAction === "reopened";
    const commentMode: CommentHydrationMode = isReopened ? "tail" : "run-signal";
    const issue = await fetchIssueDetails(
      token,
      target.nodeId,
      undefined,
      undefined,
      commentMode,
      nowMs,
    );
    if (!issue?.id || typeof issue.number !== "number" || !isLeafTask(issue)) {
      return { kind: spec.kind, issue: target.number, skipped: true };
    }
    const needsOwner = inspectNeedsOwner(issue);
    if (needsOwner !== "none") {
      return { kind: spec.kind, issue: issue.number, skipped: true, reason: needsOwner };
    }
    const comments = inspectIssueComments(issue, nowMs);
    if (isReopened) {
      if (!comments.tailVerified)
        return skipAct(spec.kind, { issue: issue.number, reason: "unverified-comments" });
      if (comments.inFlightLease)
        return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
      const reopenTrip = evaluateCircuitBreakerTrip(comments);
      if (comments.circuitBreakerActive || reopenTrip !== null) {
        const reopenItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
        return tripCircuitBreaker(
          token,
          spec.kind,
          { ...issue, id: issue.id, number: issue.number },
          comments,
          reopenTrip,
          undefined,
          reopenItemRef.itemId,
          counter,
          reopenItemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
    } else {
      const runSignal = inspectRunSignal(issue);
      if (runSignal !== "none")
        return skipAct(spec.kind, { issue: issue.number, reason: runSignal });
    }
    if (issue.projectItems?.pageInfo?.hasNextPage !== false) {
      return { kind: spec.kind, issue: issue.number, skipped: true };
    }
    const existingItem = getProjectItem(issue);
    if (existingItem?.isArchived === true) {
      return { kind: spec.kind, issue: issue.number, skipped: true };
    }
    const existingStatus = existingItem?.fieldValueByName?.optionId ?? null;
    if (isReopened) {
      if (
        existingStatus !== null &&
        existingStatus !== BRIDGE_CONFIG.statusOptions.Backlog &&
        existingStatus !== BRIDGE_CONFIG.statusOptions.Done
      ) {
        return skipAct(spec.kind, { issue: issue.number, status: existingStatus });
      }
      if (await hasOpenAgentPr(token, issue.number)) {
        return skipAct(spec.kind, { issue: issue.number, reason: "open-agent-pr" });
      }
    } else {
      const allowedTypedReady =
        eventAction === "typed" &&
        existingStatus === BRIDGE_CONFIG.statusOptions.Ready &&
        isIssueUnblocked(issue);
      if (
        existingStatus !== null &&
        existingStatus !== BRIDGE_CONFIG.statusOptions.Backlog &&
        !allowedTypedReady
      ) {
        return { kind: spec.kind, issue: issue.number, skipped: true, status: existingStatus };
      }
      if (allowedTypedReady) {
        try {
          await postComment(token, issue.number, spec.body, counter, retryVerifySinceMs);
          return { kind: spec.kind, issue: issue.number, status: "Ready", triggered: true };
        } catch (err) {
          const entry: Record<string, unknown> = {
            kind: spec.kind,
            issue: issue.number,
            status: "Ready",
            triggered: false,
            error: errorMessage(err),
          };
          if (isTransientGitHubError(err)) markTransientErrorResult(entry);
          console.error(JSON.stringify(entry));
          return entry;
        }
      }
    }
    const itemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    if (isIssueUnblocked(issue)) {
      return launchWithStatus(
        token,
        spec.kind,
        issue.id,
        issue.number,
        spec.body,
        "Ready",
        "Backlog",
        undefined,
        itemRef.itemId,
        counter,
        itemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    const itemId = await setProjectStatus(
      token,
      issue.id,
      "Backlog",
      itemRef.itemId,
      counter,
      itemRef.authoritativeOptionId,
      knownItemIds,
    );
    writtenStatuses?.set(issue.id, "Backlog");
    const rechecked = await fetchIssueDetails(
      token,
      issue.id,
      counter,
      undefined,
      commentMode,
      nowMs,
    );
    if (rechecked && isLeafTask(rechecked) && isIssueUnblocked(rechecked)) {
      const recheckedComments = inspectIssueComments(rechecked, nowMs);
      const recheckedReady =
        rechecked.projectItems?.pageInfo?.hasNextPage === false &&
        getProjectItem(rechecked)?.fieldValueByName?.optionId ===
          BRIDGE_CONFIG.statusOptions.Backlog &&
        inspectNeedsOwner(rechecked) === "none" &&
        (isReopened
          ? recheckedComments.tailVerified && !recheckedComments.inFlightLease
          : recheckedComments.verified && !recheckedComments.hasAnyRunSignal);
      if (recheckedReady) {
        const recheckedRef = extractProjectItemRef(rechecked, writtenStatuses, knownItemIds);
        return launchWithStatus(
          token,
          spec.kind,
          issue.id,
          issue.number,
          spec.body,
          "Ready",
          "Backlog",
          undefined,
          recheckedRef.itemId ?? itemId,
          counter,
          recheckedRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
    }
    return { kind: spec.kind, issue: issue.number, status: "Backlog", itemId, triggered: false };
  }
  if (spec.kind === "recover-merge-conflict") {
    const dequeuedIssueNumber = parseAgentIssueNumber(getPath(payload, "pull_request.head.ref"));
    if (dequeuedIssueNumber !== null) {
      const prNumber = getPath(payload, "pull_request.number");
      if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
        return skipAct(spec.kind, { issue: dequeuedIssueNumber, reason: "invalid-pr" });
      }
      if (
        !isWorkerBotRestUser(
          getPath(payload, "pull_request.user") as
            | { login?: string; type?: string }
            | null
            | undefined,
        )
      ) {
        return skipAct(spec.kind, {
          issue: dequeuedIssueNumber,
          pr: prNumber,
          reason: "untrusted-pr-author",
        });
      }
      const payloadShaRaw = getPath(payload, "pull_request.head.sha");
      const payloadHeadSha =
        typeof payloadShaRaw === "string" && SHA40_RE.test(payloadShaRaw)
          ? payloadShaRaw.toLowerCase()
          : "";
      const withDependabotRelease = async (
        resOrPromise: Record<string, unknown> | Promise<Record<string, unknown>>,
      ): Promise<Record<string, unknown>> => {
        const res = await resOrPromise;
        const releasedDependabot = await recheckDeferredDependabotAfterWorkerDequeue(
          token,
          prNumber,
          retryVerifySinceMs,
          recentlyTriggered,
          counter,
          env,
          delivery,
          typeof res.sha === "string" ? res.sha : payloadHeadSha,
        );
        return releasedDependabot.length > 0 ? { ...res, releasedDependabot } : res;
      };
      const isValidDequeuedPr = (pr: PullSummary): boolean =>
        pr.merged !== true && isOpenWorkerPullForIssue(pr, dequeuedIssueNumber);
      let livePr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
      if (!isValidDequeuedPr(livePr)) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: dequeuedIssueNumber,
            pr: prNumber,
            reason: "stale-dequeued-pr",
          }),
        );
      }
      const issueNode = await fetchIssueDetailsByNumber(token, dequeuedIssueNumber, "tail", nowMs);
      const checked = checkRecoveryTarget(
        spec.kind,
        dequeuedIssueNumber,
        issueNode,
        nowMs,
        { pr: prNumber },
        true,
        false,
      );
      if (!checked.ok) return withDependabotRelease(checked.result);
      const { issue, comments } = checked;
      if (comments.inFlightLease) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            reason: "in-flight-lease",
          }),
        );
      }
      if (!isPrConflicting(livePr) && !isPrMergeable(livePr)) {
        await sleepMs(MERGEABLE_SETTLE_DELAY_MS);
        livePr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
        if (!isValidDequeuedPr(livePr)) {
          return withDependabotRelease(
            skipAct(spec.kind, {
              issue: issue.number,
              pr: prNumber,
              reason: "stale-dequeued-pr",
            }),
          );
        }
      }
      const launchMergeConflict = async (extra: Record<string, unknown> = {}) => {
        const mergeTrip = evaluateCircuitBreakerTrip(comments);
        if (comments.circuitBreakerActive || mergeTrip !== null) {
          const mergeItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
          const tripRes = await tripCircuitBreaker(
            token,
            spec.kind,
            issue,
            comments,
            mergeTrip,
            { pr: prNumber, ...extra },
            mergeItemRef.itemId,
            counter,
            mergeItemRef.authoritativeOptionId,
            writtenStatuses,
            retryVerifySinceMs,
            knownItemIds,
          );
          return withDependabotRelease(tripRes);
        }
        if (
          comments.latestMergeConflictMs !== null &&
          nowMs - comments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
        ) {
          return withDependabotRelease(
            skipAct(spec.kind, {
              issue: issue.number,
              pr: prNumber,
              ...extra,
              reason: "merge-conflict-cooldown",
            }),
          );
        }
        const itemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
        return withDependabotRelease(
          launchWithStatus(
            token,
            spec.kind,
            issue.id,
            issue.number,
            spec.body,
            "In progress",
            "In review",
            { pr: prNumber, ...extra },
            itemRef.itemId,
            counter,
            itemRef.authoritativeOptionId,
            writtenStatuses,
            retryVerifySinceMs,
            knownItemIds,
          ),
        );
      };
      if (isPrConflicting(livePr)) {
        return launchMergeConflict();
      }
      if (livePr.auto_merge != null) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            reason: "auto-merge-armed",
          }),
        );
      }
      if (livePr.base?.ref !== "main") {
        return withDependabotRelease(
          skipAct(spec.kind, { issue: issue.number, pr: prNumber, reason: "non-main-base" }),
        );
      }
      const rawSha = livePr.head?.sha;
      if (typeof rawSha !== "string" || !SHA40_RE.test(rawSha)) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            reason: "invalid-head-sha",
          }),
        );
      }
      const lowerSha = rawSha.toLowerCase();
      const [reviews, commitRuns, commitStatus] = await Promise.all([
        fetchAllPullReviews(token, prNumber),
        fetchCommitCheckRuns(token, lowerSha),
        ghRest<CombinedCommitStatus>(
          token,
          "GET",
          `/repos/${REPO_FULL}/commits/${lowerSha}/status`,
        ),
      ]);
      if (reviews.truncated || commitRuns.truncated) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "unverified-pr-state",
          }),
        );
      }
      const latestReview = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (latestReview?.state === "CHANGES_REQUESTED") {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "review-changes-requested",
          }),
        );
      }
      if (latestReview?.state !== "APPROVED") {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "review-not-approved",
          }),
        );
      }
      const prScope = await fetchVerifiedPullScope(token, prNumber, livePr.changed_files, counter);
      if (prScope === null) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "unverified-pr-files",
          }),
        );
      }
      const checkState = inspectCommitChecksForRecheck(commitRuns.runs, {
        ocPmApprovedOnHead: true,
        scope: prScope,
      });
      if (checkState === "checks-pending") {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "checks-pending",
          }),
        );
      }
      if (checkState !== "ready" || isCommitStatusBlocking(commitStatus)) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "checks-failing",
          }),
        );
      }
      const recheckKey = `${prNumber}:${lowerSha}`;
      let priorDequeuedRecheckCount = comments.dequeuedAutoMergeRecheckCount.get(recheckKey) ?? 0;
      let lastDequeuedRecheckMs = comments.latestDequeuedAutoMergeRecheckMs.get(recheckKey);
      if (
        priorDequeuedRecheckCount < MAX_MQ_RECHECK_PER_SHA &&
        !comments.verified &&
        (comments.earliestCommentMs === null ||
          nowMs - comments.earliestCommentMs < MQ_RECHECK_LOOKBACK_MS)
      ) {
        const sinceIso = new Date(nowMs - MQ_RECHECK_LOOKBACK_MS).toISOString();
        const recentComments = await fetchIssueRestCommentsSince(token, issue.number, sinceIso);
        if (!recentComments.truncated) {
          const recentInspected = inspectIssueComments(
            restCommentsToIssueNode(recentComments.items),
            nowMs,
          );
          priorDequeuedRecheckCount = Math.max(
            priorDequeuedRecheckCount,
            recentInspected.dequeuedAutoMergeRecheckCount.get(recheckKey) ?? 0,
          );
          const recentDeqMs = recentInspected.latestDequeuedAutoMergeRecheckMs.get(recheckKey);
          if (recentDeqMs !== undefined) {
            lastDequeuedRecheckMs =
              lastDequeuedRecheckMs === undefined
                ? recentDeqMs
                : Math.max(lastDequeuedRecheckMs, recentDeqMs);
          }
        }
      }
      if (
        lastDequeuedRecheckMs !== undefined &&
        nowMs - lastDequeuedRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
      ) {
        return withDependabotRelease(
          skipAct(spec.kind, {
            issue: issue.number,
            pr: prNumber,
            sha: lowerSha,
            reason: "auto-merge-recheck-cooldown",
          }),
        );
      }
      if (priorDequeuedRecheckCount >= MAX_MQ_RECHECK_PER_SHA) {
        return launchMergeConflict({ sha: lowerSha, mqSameShaEscalation: true });
      }
      await postComment(
        token,
        issue.number,
        `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${prNumber} sha=${lowerSha} source=dequeued -->`,
        undefined,
        retryVerifySinceMs,
      );
      return {
        kind: spec.kind,
        issue: issue.number,
        pr: prNumber,
        sha: lowerSha,
        autoMergeRecheck: true,
      };
    }
    const commentBody = getPath(payload, "comment.body");
    const match =
      typeof commentBody === "string" ? RESTACK_CONFLICT_RE.exec(commentBody.trim()) : null;
    if (!match?.[1]) return skipAct(spec.kind);
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return skipAct(spec.kind);
    const issueNumber = target.number;
    const prNumber = Number.parseInt(match[1], 10);
    const pr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
    if (!isOpenWorkerPullForIssue(pr, issueNumber)) {
      return skipAct(spec.kind, { issue: issueNumber, pr: prNumber, reason: "stale-restack-pr" });
    }
    const issueNode = await fetchIssueDetails(
      token,
      target.nodeId,
      undefined,
      undefined,
      "tail",
      nowMs,
    );
    const checked = checkRecoveryTarget(
      spec.kind,
      issueNumber,
      issueNode,
      nowMs,
      undefined,
      true,
      false,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const restackTrip = evaluateCircuitBreakerTrip(comments);
    if (comments.circuitBreakerActive || restackTrip !== null) {
      const restackItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
      return tripCircuitBreaker(
        token,
        spec.kind,
        issue,
        comments,
        restackTrip,
        undefined,
        restackItemRef.itemId,
        counter,
        restackItemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    if (comments.inFlightLease)
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    if (
      comments.latestMergeConflictMs !== null &&
      nowMs - comments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
    ) {
      return skipAct(spec.kind, { issue: issue.number, reason: "merge-conflict-cooldown" });
    }
    const restackItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    return launchWithStatus(
      token,
      spec.kind,
      issue.id,
      issue.number,
      spec.body,
      "In progress",
      "In review",
      undefined,
      restackItemRef.itemId,
      counter,
      restackItemRef.authoritativeOptionId,
      writtenStatuses,
      retryVerifySinceMs,
      knownItemIds,
    );
  }
  if (spec.kind === "close-orphan-pr-if-issue-closed") {
    const issueNumber = parseAgentIssueNumber(getPath(payload, "pull_request.head.ref"));
    const prNumber = getPath(payload, "pull_request.number");
    if (
      issueNumber === null ||
      typeof prNumber !== "number" ||
      !Number.isInteger(prNumber) ||
      prNumber <= 0
    ) {
      return skipAct(spec.kind);
    }
    if (
      !isWorkerBotRestUser(
        getPath(payload, "pull_request.user") as
          | { login?: string; type?: string }
          | null
          | undefined,
      )
    ) {
      return skipAct(spec.kind, {
        issue: issueNumber,
        pr: prNumber,
        reason: "untrusted-pr-author",
      });
    }
    const issue = await fetchIssueDetailsByNumber(token, issueNumber, "none", nowMs);
    if (
      !issue?.id ||
      typeof issue.number !== "number" ||
      issue.repository?.nameWithOwner !== REPO_FULL
    ) {
      return skipAct(spec.kind, { issue: issueNumber, pr: prNumber, reason: "issue-not-found" });
    }
    if (issue.state !== "CLOSED") {
      return skipAct(spec.kind, { issue: issue.number, pr: prNumber, reason: "issue-open" });
    }
    const pr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
    if (!isWorkerBotRestUser(pr.user)) {
      return skipAct(spec.kind, {
        issue: issue.number,
        pr: prNumber,
        reason: "untrusted-pr-author",
      });
    }
    let closedPr = false;
    if (
      pr.state === "open" &&
      pr.merged !== true &&
      pr.head?.ref === `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}` &&
      pr.head?.repo?.full_name === REPO_FULL &&
      pr.base?.repo?.full_name === REPO_FULL
    ) {
      if (!killSwitch) {
        await postComment(
          token,
          prNumber,
          `Closing orphan PR #${prNumber} (\`agent/issue-${issueNumber}\`): linked issue #${issueNumber} is already closed.`,
          undefined,
          retryVerifySinceMs,
        );
      }
      await ghRest(token, "PATCH", `/repos/${REPO_FULL}/pulls/${prNumber}`, { state: "closed" });
      closedPr = true;
    }
    const projectItem = getProjectItem(issue);
    let itemId = projectItem?.id;
    let statusSkippedReason: string | undefined;
    if (projectItem && projectItem.isArchived !== true) {
      if (projectItem.fieldValueByName?.optionId !== BRIDGE_CONFIG.statusOptions.Done) {
        itemId = await setProjectStatus(
          token,
          issue.id,
          "Done",
          itemId,
          counter,
          null,
          knownItemIds,
        );
      }
    } else if (!projectItem && issue.projectItems?.pageInfo?.hasNextPage === true) {
      statusSkippedReason = "truncated-project-items";
      console.warn(
        JSON.stringify({
          kind: spec.kind,
          issue: issue.number,
          pr: prNumber,
          reason: statusSkippedReason,
        }),
      );
    } else if (!projectItem) {
      statusSkippedReason = "not-in-project";
    }
    return {
      kind: spec.kind,
      issue: issue.number,
      pr: prNumber,
      closedPr,
      ...(projectItem && projectItem.isArchived !== true ? { status: "Done" } : {}),
      ...(statusSkippedReason ? { statusSkippedReason } : {}),
      ...(typeof itemId === "string" && itemId.length > 0 ? { itemId } : {}),
    };
  }
  if (spec.kind === "requeue-unmerged-pr-issue") {
    const issueNumber = parseAgentIssueNumber(getPath(payload, "pull_request.head.ref"));
    if (issueNumber === null) return skipAct(spec.kind);
    if (
      !isWorkerBotRestUser(
        getPath(payload, "pull_request.user") as
          | { login?: string; type?: string }
          | null
          | undefined,
      )
    ) {
      return skipAct(spec.kind, { issue: issueNumber, reason: "untrusted-pr-author" });
    }
    const issueNode = await fetchIssueDetailsByNumber(token, issueNumber, "tail", nowMs);
    if (
      issueNode?.id &&
      typeof issueNode.number === "number" &&
      issueNode.state === "CLOSED" &&
      issueNode.repository?.nameWithOwner === REPO_FULL
    ) {
      const projectItem = getProjectItem(issueNode);
      if (projectItem && projectItem.isArchived !== true) {
        if (projectItem.fieldValueByName?.optionId !== BRIDGE_CONFIG.statusOptions.Done) {
          const itemId = await setProjectStatus(
            token,
            issueNode.id,
            "Done",
            projectItem.id,
            counter,
            null,
            knownItemIds,
          );
          return {
            kind: spec.kind,
            issue: issueNode.number,
            status: "Done",
            itemId,
            reason: "issue-closed",
          };
        }
        return skipAct(spec.kind, {
          issue: issueNode.number,
          status: "Done",
          reason: "issue-closed",
        });
      }
      if (!projectItem && issueNode.projectItems?.pageInfo?.hasNextPage === true) {
        console.warn(
          JSON.stringify({
            kind: spec.kind,
            issue: issueNode.number,
            reason: "truncated-project-items",
          }),
        );
      }
      return skipAct(spec.kind, { issue: issueNode.number, reason: "issue-closed" });
    }
    const checked = checkRecoveryTarget(
      spec.kind,
      issueNumber,
      issueNode,
      nowMs,
      undefined,
      false,
      false,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const requeueTrip = evaluateCircuitBreakerTrip(comments);
    if (!killSwitch && (comments.circuitBreakerActive || requeueTrip !== null)) {
      const requeueItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
      return tripCircuitBreaker(
        token,
        spec.kind,
        issue,
        comments,
        requeueTrip,
        undefined,
        requeueItemRef.itemId,
        counter,
        requeueItemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    if (comments.inFlightLease)
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    const currentStatus = getProjectItem(issue)?.fieldValueByName?.optionId ?? null;
    if (currentStatus === BRIDGE_CONFIG.statusOptions.Done) {
      return skipAct(spec.kind, { issue: issue.number, status: currentStatus });
    }
    if (
      currentStatus === BRIDGE_CONFIG.statusOptions.Backlog &&
      (killSwitch || !comments.leaseActive)
    ) {
      return skipAct(spec.kind, { issue: issue.number, reason: "already-backlog" });
    }
    const requeueItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    const itemId =
      currentStatus === BRIDGE_CONFIG.statusOptions.Backlog && requeueItemRef.itemId
        ? requeueItemRef.itemId
        : await setProjectStatus(
            token,
            issue.id,
            "Backlog",
            requeueItemRef.itemId,
            counter,
            requeueItemRef.authoritativeOptionId,
            knownItemIds,
          );
    writtenStatuses?.set(issue.id, "Backlog");
    if (!killSwitch) {
      await postComment(
        token,
        issue.number,
        BRIDGE_CONFIG.requeueMarker,
        undefined,
        retryVerifySinceMs,
      );
    }
    return { kind: spec.kind, issue: issue.number, status: "Backlog", itemId };
  }
  if (spec.kind === "recover-ci-failure") {
    const headSha = getPath(payload, "check_suite.head_sha");
    const headBranch = getPath(payload, "check_suite.head_branch");
    if (typeof headSha !== "string" || !SHA40_RE.test(headSha) || typeof headBranch !== "string") {
      return skipAct(spec.kind);
    }
    const directIssueNumber = parseAgentIssueNumber(headBranch);
    const pullRefMatch = directIssueNumber === null ? PULL_HEAD_REF_RE.exec(headBranch) : null;
    const expectedPrNumber = pullRefMatch?.[1] ? Number.parseInt(pullRefMatch[1], 10) : null;
    if (directIssueNumber === null && expectedPrNumber === null) return skipAct(spec.kind);
    const verifiedPrs =
      directIssueNumber !== null
        ? await resolveCheckSuitePulls(
            token,
            payload,
            headSha,
            (ref) => ref === headBranch,
            (pr, sha): pr is PullSummary & { number: number } =>
              isValidAgentPull(pr, headBranch, sha),
            false,
          )
        : await resolveCheckSuitePulls(
            token,
            payload,
            headSha,
            (ref) => parseAgentIssueNumber(ref) !== null,
            (pr, sha): pr is PullSummary & { number: number } =>
              pr.number === expectedPrNumber && isValidAnyAgentPull(pr, sha),
            false,
          );
    const targetPr = verifiedPrs[0];
    if (!targetPr) {
      return skipAct(spec.kind, {
        ...(directIssueNumber !== null ? { issue: directIssueNumber } : {}),
        sha: headSha,
        reason: "no-matching-pr",
      });
    }
    const issueNumber = directIssueNumber ?? parseAgentIssueNumber(targetPr.head?.ref);
    if (issueNumber === null) {
      return skipAct(spec.kind, { sha: headSha, reason: "no-matching-pr" });
    }
    const lowerSha = headSha.toLowerCase();
    const skipCi = (reason: string) =>
      skipAct(spec.kind, { issue: issueNumber, sha: headSha, reason });
    const rawSuiteConclusion = getPath(payload, "check_suite.conclusion");
    const suiteConclusion =
      typeof rawSuiteConclusion === "string" ? rawSuiteConclusion.toLowerCase() : "";
    const isCancelledOrStaleSuite = suiteConclusion === "cancelled" || suiteConclusion === "stale";
    let llmReviewOnlyFailure = false;
    let autoMergeGateOnlyFailure = false;
    const checkSuiteId = getPath(payload, "check_suite.id");
    if (typeof checkSuiteId === "number") {
      const { dedupedRuns, truncated } = await fetchCheckSuiteRunsSettled(
        token,
        checkSuiteId,
        counter,
      );
      if (isCancelledOrStaleSuite) {
        if (truncated) return skipCi("unverified-check-runs");
        if (dedupedRuns.length === 0) return skipCi("no-fatal-check-runs");
      }
      if (!truncated && dedupedRuns.length > 0) {
        const hasPendingBlocking = hasPendingBlockingCheckRun(dedupedRuns);
        const failedRuns = dedupedRuns.filter(
          (r) =>
            typeof r.conclusion === "string" &&
            FATAL_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()) &&
            !isCancelledMatrixPlaceholder(r),
        );
        const blockingFailedRuns = failedRuns.filter((r) => !isNonBlockingCheckRun(r.name));
        if (hasPendingBlocking && (isCancelledOrStaleSuite || blockingFailedRuns.length === 0)) {
          return skipCi("checks-pending");
        }
        if (failedRuns.length === 0) {
          return skipCi("no-fatal-check-runs");
        }
        if (blockingFailedRuns.length === 0) {
          if (failedRuns.some((r) => isAutoMergeGateCheckRun(r.name))) {
            autoMergeGateOnlyFailure = true;
          } else {
            return skipCi("non-blocking-or-llm-review");
          }
        } else {
          const needsCommitWideVerify =
            isCancelledOrStaleSuite ||
            blockingFailedRuns.some((r) => {
              const conc = String(r.conclusion ?? "").toLowerCase();
              return conc === "cancelled" || conc === "stale";
            });
          let verifiedBlockingFailed = blockingFailedRuns;
          if (needsCommitWideVerify) {
            const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
            if (commitRuns.truncated) return skipCi("unverified-check-runs");
            const commitDeduped = latestCheckRuns(commitRuns.runs);
            const commitBlocking = commitDeduped.filter(
              (r) => !isNonBlockingCheckRun(r.name) && !isCancelledMatrixPlaceholder(r),
            );
            if (commitBlocking.some((r) => isCheckRunPending(r))) {
              return skipCi("checks-pending");
            }
            const commitByName = new Map<string, CheckRunSummary>();
            for (const run of commitDeduped) {
              if (typeof run.name === "string" && run.name.length > 0) {
                commitByName.set(run.name, run);
              }
            }
            verifiedBlockingFailed = blockingFailedRuns.filter((r) => {
              if (typeof r.name !== "string" || r.name.length === 0) return true;
              const latest = commitByName.get(r.name);
              return (
                latest !== undefined &&
                typeof latest.conclusion === "string" &&
                FATAL_CHECK_CONCLUSIONS.has(latest.conclusion.toLowerCase())
              );
            });
            if (verifiedBlockingFailed.length === 0) {
              return skipCi("superseded-by-newer-run");
            }
          }
          if (
            verifiedBlockingFailed.every((r) => isLlmReviewCheckRun(r.name, checkRunAppSlug(r)))
          ) {
            llmReviewOnlyFailure = true;
          }
        }
      }
    } else if (isCancelledOrStaleSuite) {
      return skipCi("no-fatal-check-runs");
    }
    if (autoMergeGateOnlyFailure) {
      if (targetPr.base?.ref !== "main") return skipCi("non-blocking-or-llm-review");
      const [reviews, commitRuns] = await Promise.all([
        fetchAllPullReviews(token, targetPr.number),
        fetchCommitCheckRuns(token, lowerSha),
      ]);
      if (reviews.truncated || commitRuns.truncated) {
        return skipCi("non-blocking-or-llm-review");
      }
      const latestReview = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (
        latestReview?.state !== "APPROVED" ||
        inspectCommitChecksForRecheck(commitRuns.runs, { ocPmApprovedOnHead: true }) !== "ready"
      ) {
        return skipCi("non-blocking-or-llm-review");
      }
      const prScope = await fetchVerifiedPullScope(
        token,
        targetPr.number,
        targetPr.changed_files,
        counter,
      );
      if (prScope === null) return skipCi("unverified-pr-files");
      if (
        inspectCommitChecksForRecheck(commitRuns.runs, {
          ocPmApprovedOnHead: true,
          scope: prScope,
        }) !== "ready"
      ) {
        return skipCi("non-blocking-or-llm-review");
      }
      const fullPr =
        targetPr.auto_merge === undefined
          ? await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${targetPr.number}`)
          : targetPr;
      if (
        !isOpenWorkerPullForIssue(fullPr, issueNumber) ||
        fullPr.base?.ref !== "main" ||
        fullPr.auto_merge != null
      ) {
        return skipCi("non-blocking-or-llm-review");
      }
      const checked = checkRecoveryTarget(
        spec.kind,
        issueNumber,
        await fetchIssueDetailsByNumber(token, issueNumber, "tail", nowMs),
        nowMs,
        { sha: headSha },
        true,
        false,
      );
      if (!checked.ok) return checked.result;
      const { issue, comments } = checked;
      const recheckKey = `${targetPr.number}:${lowerSha}`;
      const lastRecheckMs = comments.latestAutoMergeRecheckMs.get(recheckKey);
      if (
        lastRecheckMs !== undefined &&
        nowMs - lastRecheckMs < BRIDGE_CONFIG.autoMergeRecheckCooldownMs
      ) {
        return skipCi("auto-merge-recheck-cooldown");
      }
      await postComment(
        token,
        issue.number,
        `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${targetPr.number} sha=${lowerSha} -->`,
        undefined,
        retryVerifySinceMs,
      );
      return {
        kind: spec.kind,
        issue: issue.number,
        pr: targetPr.number,
        sha: lowerSha,
        autoMergeRecheck: true,
      };
    }
    const checked = checkRecoveryTarget(
      spec.kind,
      issueNumber,
      await fetchIssueDetailsByNumber(token, issueNumber, "full", nowMs),
      nowMs,
      { sha: headSha },
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const ciItemRef = extractProjectItemRef(issue, writtenStatuses, knownItemIds);
    const ciTrip = evaluateCircuitBreakerTrip(comments);
    if (llmReviewOnlyFailure) {
      if ([...comments.llmReviewChangesRequestedShas].some((s) => lowerSha.startsWith(s))) {
        if (comments.pendingLlmReview === null) {
          return skipCi("llm-review-handled");
        }
        if (comments.inFlightLease) return skipCi("in-flight-lease");
        if (comments.circuitBreakerActive || ciTrip !== null) {
          return tripCircuitBreaker(
            token,
            spec.kind,
            issue,
            comments,
            ciTrip,
            { sha: lowerSha },
            ciItemRef.itemId,
            counter,
            ciItemRef.authoritativeOptionId,
            writtenStatuses,
            retryVerifySinceMs,
            knownItemIds,
          );
        }
        return launchWithStatus(
          token,
          spec.kind,
          issue.id,
          issue.number,
          BRIDGE_CONFIG.llmSendbackMarker,
          "In progress",
          "In review",
          { sha: lowerSha },
          ciItemRef.itemId,
          counter,
          ciItemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      const reviews = await fetchAllPullReviews(token, targetPr.number);
      if (reviews.truncated) return skipCi("unverified-reviews");
      const latestReview = findLatestOcPmReviewOnHead(
        normalizeRestReviews(reviews.items),
        lowerSha,
      );
      if (latestReview?.state === "CHANGES_REQUESTED") {
        const handledByLaterRun =
          comments.latestReviewSendbackAt !== null &&
          (latestReview.submittedAtMs === null ||
            comments.latestReviewSendbackAt >= latestReview.submittedAtMs);
        if (handledByLaterRun) return skipCi("llm-review-handled");
        if (comments.inFlightLease) return skipCi("in-flight-lease");
        if (comments.circuitBreakerActive || ciTrip !== null) {
          return tripCircuitBreaker(
            token,
            spec.kind,
            issue,
            comments,
            ciTrip,
            { sha: lowerSha },
            ciItemRef.itemId,
            counter,
            ciItemRef.authoritativeOptionId,
            writtenStatuses,
            retryVerifySinceMs,
            knownItemIds,
          );
        }
        return launchWithStatus(
          token,
          spec.kind,
          issue.id,
          issue.number,
          BRIDGE_CONFIG.llmSendbackMarker,
          "In progress",
          "In review",
          { sha: lowerSha },
          ciItemRef.itemId,
          counter,
          ciItemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      if (latestReview?.state === "APPROVED") {
        const lastRecheckMs = comments.latestAutoMergeRecheckMs.get(
          `${targetPr.number}:${lowerSha}`,
        );
        if (
          targetPr.base?.ref === "main" &&
          (lastRecheckMs === undefined ||
            nowMs - lastRecheckMs >= BRIDGE_CONFIG.autoMergeRecheckCooldownMs)
        ) {
          const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
          if (
            !commitRuns.truncated &&
            inspectCommitChecksForRecheck(commitRuns.runs, { ocPmApprovedOnHead: true }) === "ready"
          ) {
            const prScope = await fetchVerifiedPullScope(
              token,
              targetPr.number,
              targetPr.changed_files,
              counter,
            );
            if (
              prScope !== null &&
              inspectCommitChecksForRecheck(commitRuns.runs, {
                ocPmApprovedOnHead: true,
                scope: prScope,
              }) === "ready"
            ) {
              const fullPr =
                targetPr.auto_merge === undefined
                  ? await ghRest<PullSummary>(
                      token,
                      "GET",
                      `/repos/${REPO_FULL}/pulls/${targetPr.number}`,
                    )
                  : targetPr;
              if (
                isOpenWorkerPullForIssue(fullPr, issueNumber) &&
                fullPr.base?.ref === "main" &&
                fullPr.auto_merge == null
              ) {
                await postComment(
                  token,
                  issue.number,
                  `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${targetPr.number} sha=${lowerSha} -->`,
                  undefined,
                  retryVerifySinceMs,
                );
                return {
                  kind: spec.kind,
                  issue: issue.number,
                  pr: targetPr.number,
                  sha: lowerSha,
                  autoMergeRecheck: true,
                };
              }
            }
          }
        }
        return skipCi("llm-review-handled");
      }
      if (comments.circuitBreakerActive || ciTrip !== null) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          comments,
          ciTrip,
          { pr: targetPr.number, sha: lowerSha },
          ciItemRef.itemId,
          counter,
          ciItemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      const rerunKey = `${targetPr.number}:${lowerSha}`;
      const lastRerunMs = comments.latestPrReviewRerunMs.get(rerunKey);
      if (
        lastRerunMs !== undefined &&
        nowMs - lastRerunMs < BRIDGE_CONFIG.prReviewRerunCooldownMs
      ) {
        return skipCi("pr-review-rerun-cooldown");
      }
      const rerunMarker = `${BRIDGE_CONFIG.prReviewRerunPrefix}pr=#${targetPr.number} sha=${lowerSha} -->`;
      await postComment(token, issue.number, rerunMarker, undefined, retryVerifySinceMs);
      return {
        kind: spec.kind,
        issue: issue.number,
        pr: targetPr.number,
        sha: lowerSha,
        prReviewRerun: true,
      };
    }
    if (comments.inFlightLease) return skipCi("in-flight-lease");
    if ([...comments.llmReviewChangesRequestedShas].some((s) => lowerSha.startsWith(s))) {
      if (comments.pendingLlmReview === null) {
        return skipCi("llm-review-handled");
      }
      if (comments.circuitBreakerActive || ciTrip !== null) {
        return tripCircuitBreaker(
          token,
          spec.kind,
          issue,
          comments,
          ciTrip,
          { sha: lowerSha },
          ciItemRef.itemId,
          counter,
          ciItemRef.authoritativeOptionId,
          writtenStatuses,
          retryVerifySinceMs,
          knownItemIds,
        );
      }
      return launchWithStatus(
        token,
        spec.kind,
        issue.id,
        issue.number,
        BRIDGE_CONFIG.llmSendbackMarker,
        "In progress",
        "In review",
        { sha: lowerSha },
        ciItemRef.itemId,
        counter,
        ciItemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    if (comments.retriedCiFailureShas.has(lowerSha)) return skipCi("already-retried-sha");
    if (comments.circuitBreakerActive || ciTrip !== null) {
      return tripCircuitBreaker(
        token,
        spec.kind,
        issue,
        comments,
        ciTrip,
        { sha: lowerSha },
        ciItemRef.itemId,
        counter,
        ciItemRef.authoritativeOptionId,
        writtenStatuses,
        retryVerifySinceMs,
        knownItemIds,
      );
    }
    return launchWithStatus(
      token,
      spec.kind,
      issue.id,
      issue.number,
      `${BRIDGE_CONFIG.ciFailurePrefix}sha=${lowerSha} -->`,
      "In progress",
      "In review",
      { sha: lowerSha },
      ciItemRef.itemId,
      counter,
      ciItemRef.authoritativeOptionId,
      writtenStatuses,
      retryVerifySinceMs,
      knownItemIds,
    );
  }
  return { kind: (spec as ActionSpec).kind, skipped: true };
};

type WaitUntilContext = {
  waitUntil: (promise: Promise<unknown>) => void;
};

const getExecutionCtx = (c: { executionCtx: WaitUntilContext }): WaitUntilContext | null => {
  try {
    return c.executionCtx;
  } catch {
    return null;
  }
};

const executeWebhookSpecs = async (
  token: string,
  specs: ReadonlyArray<{ rule: Rule; spec: ActionSpec }>,
  payload: Payload,
  killSwitch: boolean,
  delivery: string,
  event: string,
  recentlyTriggered: Set<number>,
  webhookCounter: SubrequestCounter,
  retryVerifySinceMs?: number,
  env?: Pick<Bindings, "BRIDGE_STATE_KV">,
  knownItemIds?: Map<string, string>,
): Promise<{
  results: Array<{ rule: string; actions: Array<Record<string, unknown>> }>;
  retryTargets: Array<{ rule: Rule; spec: ActionSpec }>;
}> => {
  const byRule = new Map<string, Array<Record<string, unknown>>>();
  const orderedRules: string[] = [];
  const retryTargets: Array<{ rule: Rule; spec: ActionSpec }> = [];
  const writtenStatuses = new Map<string, StatusName>();
  for (const { rule, spec } of specs) {
    let actions = byRule.get(rule.name);
    if (!actions) {
      actions = [];
      byRule.set(rule.name, actions);
      orderedRules.push(rule.name);
    }
    if (killSwitch && !isPassiveAction(spec)) {
      actions.push({ kind: spec.kind, skipped: true, reason: "kill-switch" });
      continue;
    }
    try {
      const res = await runAction(
        token,
        spec,
        payload,
        Date.now(),
        recentlyTriggered,
        killSwitch,
        webhookCounter,
        writtenStatuses,
        retryVerifySinceMs,
        env,
        knownItemIds,
        delivery,
      );
      if (typeof res.issue === "number" && res.triggered === true) {
        recentlyTriggered.add(res.issue);
      }
      if (Array.isArray(res.triggered)) {
        for (const item of res.triggered) {
          if (typeof item === "number") recentlyTriggered.add(item);
        }
      }
      if ((!killSwitch || isPassiveAction(spec)) && isTransientErrorResult(res)) {
        retryTargets.push({ rule, spec });
      }
      actions.push(res);
    } catch (err) {
      const entry: Record<string, unknown> = {
        kind: spec.kind,
        error: errorMessage(err),
        ...(err instanceof ProjectStatusUpdateError ? { itemId: err.itemId } : {}),
      };
      console.error(JSON.stringify({ delivery, event, rule: rule.name, ...entry }));
      if ((!killSwitch || isPassiveAction(spec)) && isTransientGitHubError(err)) {
        retryTargets.push({ rule, spec });
      }
      actions.push(entry);
    }
  }
  return {
    results: orderedRules.map((rule) => ({ rule, actions: byRule.get(rule) ?? [] })),
    retryTargets,
  };
};

const scheduleWebhookWaitUntilRetry = (
  execCtx: WaitUntilContext,
  env: Bindings,
  delivery: string,
  event: string,
  payload: Payload,
  initialToken: string | null,
  initialTargets: ReadonlyArray<{ rule: Rule; spec: ActionSpec }>,
  recentlyTriggered: Set<number>,
  counter: SubrequestCounter,
  initialRetryVerifySinceMs: number | undefined,
  knownItemIds: Map<string, string>,
): void => {
  execCtx.waitUntil(
    (async () => {
      try {
        let pendingTargets = [...initialTargets];
        let retryToken = initialToken;
        let verifySinceMs = initialRetryVerifySinceMs;
        for (let attempt = 0; attempt < WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS.length; attempt++) {
          if (pendingTargets.length === 0) break;
          if (counter.limit !== undefined && counter.used >= counter.limit) break;
          const delayMs = WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS[attempt]!;
          await sleepMs(delayMs);
          const retryKillSwitch = await isKillSwitchEnabled(env);
          if (retryKillSwitch && pendingTargets.some(({ spec }) => !isPassiveAction(spec))) {
            await markKillSwitchResumePending(env);
          }
          const attemptTargets = retryKillSwitch
            ? pendingTargets.filter(({ spec }) => isPassiveAction(spec))
            : pendingTargets;
          if (attemptTargets.length === 0) {
            console.log(
              JSON.stringify({
                kind: "webhook-wait-until-retry",
                delivery,
                event,
                attempt: attempt + 1,
                skipped: true,
                reason: "kill-switch",
              }),
            );
            return;
          }
          if (retryToken === null) {
            try {
              counter.used++;
              retryToken = await mintInstallationToken(env, counter);
            } catch (mintErr) {
              const transient = isTransientGitHubError(mintErr);
              console.error(
                JSON.stringify({
                  kind: "webhook-wait-until-retry-error",
                  delivery,
                  event,
                  attempt: attempt + 1,
                  stage: "mint-installation-token",
                  transient,
                  error: errorMessage(mintErr),
                }),
              );
              if (!transient) return;
              continue;
            }
          }
          const attemptStartMs = Date.now();
          const retried = await executeWebhookSpecs(
            retryToken,
            attemptTargets,
            payload,
            retryKillSwitch,
            delivery,
            event,
            recentlyTriggered,
            counter,
            verifySinceMs,
            env,
            knownItemIds,
          );
          if (verifySinceMs === undefined) verifySinceMs = attemptStartMs;
          console.log(
            JSON.stringify({
              kind: "webhook-wait-until-retry",
              delivery,
              event,
              action: getPath(payload, "action"),
              attempt: attempt + 1,
              delayMs,
              ...(retryKillSwitch ? { killSwitch: true } : {}),
              results: retried.results,
            }),
          );
          pendingTargets = retried.retryTargets;
        }
        if (pendingTargets.length > 0) {
          console.error(
            JSON.stringify({
              kind: "webhook-wait-until-retry-exhausted",
              delivery,
              event,
              action: getPath(payload, "action"),
              attempts: WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS.length,
              remainingTargets: pendingTargets.map((t) => ({
                rule: t.rule.name,
                kind: t.spec.kind,
              })),
            }),
          );
        }
      } catch (retryErr) {
        console.error(
          JSON.stringify({
            kind: "webhook-wait-until-retry-error",
            delivery,
            event,
            error: errorMessage(retryErr),
          }),
        );
      }
    })(),
  );
};

export const app = new Hono<{ Bindings: Bindings }>();

app.get("/health", (c) => c.json({ ok: true, rules: RULES.length }));

app.get("/kill-switch", async (c) => {
  const enabled = await isKillSwitchEnabled(c.env);
  return c.json({ enabled }, 200, { "Cache-Control": "no-store" });
});

app.post("/webhook", async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header("x-hub-signature-256");
  const event = c.req.header("x-github-event") ?? "";
  const delivery = c.req.header("x-github-delivery") ?? "";
  if (!(await verifySignature(c.env.GITHUB_WEBHOOK_SECRET, rawBody, sig))) {
    console.warn(JSON.stringify({ delivery, event, status: "unauthorized" }));
    return c.json({ ok: false, error: "invalid signature" }, 401);
  }
  if (event === "ping") return c.json({ ok: true, pong: true });
  const payload = JSON.parse(rawBody) as Payload;
  const matched = matchRules(event, payload);
  if (matched.length === 0) {
    console.log(
      JSON.stringify({ delivery, event, action: getPath(payload, "action"), matched: 0 }),
    );
    return c.json({ ok: true, matched: [] });
  }
  const killSwitch = await isKillSwitchEnabled(c.env);
  if (killSwitch && matched.some((rule) => rule.run.some((spec) => !isPassiveAction(spec)))) {
    await markKillSwitchResumePending(c.env);
  }
  if (killSwitch && !matched.some((rule) => rule.run.some((spec) => isPassiveAction(spec)))) {
    const results = matched.map((rule) => ({
      rule: rule.name,
      actions: rule.run.map((spec) => ({
        kind: spec.kind,
        skipped: true,
        reason: "kill-switch",
      })),
    }));
    console.log(
      JSON.stringify({
        delivery,
        event,
        action: getPath(payload, "action"),
        killSwitch: true,
        results,
      }),
    );
    return c.json({ ok: true, killSwitch: true, results });
  }
  const execCtx = getExecutionCtx(c);
  const initialSpecs = matched.flatMap((rule) => rule.run.map((spec) => ({ rule, spec })));
  const runnableInitialSpecs = killSwitch
    ? initialSpecs.filter(({ spec }) => isPassiveAction(spec))
    : initialSpecs;
  const knownItemIds = new Map<string, string>();
  let token: string;
  try {
    token = await mintInstallationToken(c.env);
  } catch (err) {
    const error = errorMessage(err);
    const retryScheduled =
      runnableInitialSpecs.length > 0 && isTransientGitHubError(err) && execCtx !== null;
    console.error(
      JSON.stringify({
        delivery,
        event,
        action: getPath(payload, "action"),
        kind: "mint-installation-token",
        error,
        ...(retryScheduled
          ? { retryScheduled: true, delaysMs: [...WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS] }
          : {}),
      }),
    );
    if (retryScheduled) {
      scheduleWebhookWaitUntilRetry(
        execCtx,
        c.env,
        delivery,
        event,
        payload,
        null,
        runnableInitialSpecs,
        new Set<number>(),
        { used: 0, limit: 900 },
        undefined,
        knownItemIds,
      );
    }
    return c.json({ ok: false, error, ...(retryScheduled ? { retryScheduled: true } : {}) }, 500);
  }
  const recentlyTriggered = new Set<number>();
  const webhookCounter: SubrequestCounter = { used: 1, limit: 900 };
  const deliveryStartedAtMs = Date.now();
  const { results, retryTargets } = await executeWebhookSpecs(
    token,
    initialSpecs,
    payload,
    killSwitch,
    delivery,
    event,
    recentlyTriggered,
    webhookCounter,
    undefined,
    c.env,
    knownItemIds,
  );
  const retryScheduled = retryTargets.length > 0 && execCtx !== null;
  if (retryScheduled) {
    const retrySeedTriggered = new Set(recentlyTriggered);
    console.warn(
      JSON.stringify({
        kind: "webhook-wait-until-retry-scheduled",
        delivery,
        event,
        action: getPath(payload, "action"),
        delaysMs: [...WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS],
        targets: retryTargets.map((t) => ({ rule: t.rule.name, kind: t.spec.kind })),
      }),
    );
    scheduleWebhookWaitUntilRetry(
      execCtx,
      c.env,
      delivery,
      event,
      payload,
      token,
      retryTargets,
      retrySeedTriggered,
      webhookCounter,
      deliveryStartedAtMs,
      knownItemIds,
    );
  }
  const hasActionErrors =
    retryTargets.length > 0 ||
    results.some((r) =>
      r.actions.some(
        (a) => typeof a.error === "string" || (Array.isArray(a.errors) && a.errors.length > 0),
      ),
    );
  console.log(
    JSON.stringify({
      delivery,
      event,
      action: getPath(payload, "action"),
      ...(killSwitch ? { killSwitch: true } : {}),
      ...(retryScheduled ? { retryScheduled: true } : {}),
      results,
    }),
  );
  return c.json(
    {
      ok: !hasActionErrors,
      ...(killSwitch ? { killSwitch: true } : {}),
      ...(retryScheduled ? { retryScheduled: true } : {}),
      results,
    },
    hasActionErrors ? 500 : 200,
  );
});

export const handleScheduled = async (
  controller: { cron?: string; scheduledTime?: number },
  env: Bindings,
  options?: {
    nowMs?: number;
    maxLaunchesPerSweep?: number;
    maxSubrequests?: number;
    maxDeadWorkerRecoveriesPerTick?: number;
  },
): Promise<Record<string, unknown>> => {
  const nowMs = options?.nowMs ?? Date.now();
  if (await isKillSwitchEnabled(env)) {
    await markKillSwitchResumePending(env, nowMs);
    const skipped = {
      scheduled: true,
      cron: controller.cron ?? "",
      killSwitch: true,
      skipped: true,
    };
    console.log(JSON.stringify(skipped));
    return skipped;
  }
  if (!env.BRIDGE_STATE_KV) {
    console.error(JSON.stringify({ level: "error", kind: "bridge-state-kv-unbound" }));
  }
  const resumeState = await readKillSwitchResumeState(env);
  const maxSubrequests = options?.maxSubrequests ?? MAX_SCHEDULED_SUBREQUESTS;
  const subrequestCounter: SubrequestCounter = { used: 1, limit: maxSubrequests };
  const token = await mintInstallationToken(env, subrequestCounter);
  if (resumeState?.resumePending !== true) {
    const [issuesResp, prsPage] = await Promise.all([
      fetchAllOpenIssues(token, subrequestCounter),
      fetchOpenSweepPrsPage(token, subrequestCounter),
    ]);
    const sweep = await sweepUnblocked(token, {
      ...options,
      nowMs,
      prefetchedIssues: issuesResp,
      prefetchedPrs: {
        openPrIssues: collectOpenAgentPrIssues(prsPage.nodes),
        dependabotPrs: collectOpenDependabotPrs(prsPage.nodes),
        truncated: prsPage.truncated,
      },
      subrequestCounter,
    });
    const sweepTriggered = Array.isArray(sweep.triggered)
      ? sweep.triggered.filter((n): n is number => typeof n === "number")
      : [];
    const sweepDependabotTriggered = Array.isArray(sweep.dependabotTriggered)
      ? sweep.dependabotTriggered.filter((n): n is number => typeof n === "number")
      : [];
    let deadWorkerRecovery: Record<string, unknown>;
    try {
      deadWorkerRecovery = await recoverDeadInProgressWorkers(token, nowMs, {
        maxRecoveries: options?.maxDeadWorkerRecoveriesPerTick,
        maxSubrequests,
        subrequestCounter,
        excludeIssues: new Set([...sweepTriggered, ...sweepDependabotTriggered]),
        prefetchedIssues: issuesResp,
        prefetchedPrs: prsPage,
      });
    } catch (err) {
      const errText = errorMessage(err);
      console.error(JSON.stringify({ kind: "dead-worker-recovery", error: errText }));
      deadWorkerRecovery = {
        kind: "dead-worker-recovery",
        error: errText,
        subrequestsUsed: subrequestCounter.used,
      };
    }
    const out = { scheduled: true, cron: controller.cron ?? "", sweep, deadWorkerRecovery };
    console.log(JSON.stringify(out));
    return out;
  }
  const maxLaunches = options?.maxLaunchesPerSweep ?? BRIDGE_CONFIG.maxLaunchesPerSweep;
  const nextResumeTicks = (resumeState.resumeTicks ?? 0) + 1;
  let sweep: Record<string, unknown> = skipAct("sweep-unblocked", { reason: "snapshot-failed" });
  const finishResumeTick = async (
    resumePayload: Record<string, unknown>,
    completed: boolean,
    deadWorkerRecovery?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const reachedTickCap = !completed && nextResumeTicks >= MAX_RESUME_TICKS;
    const cleared = completed || reachedTickCap;
    const unprocessedCount =
      typeof resumePayload.remainingResumable === "number" ? resumePayload.remainingResumable : 0;
    await writeKillSwitchResumeState(env, {
      lastSeen: "off",
      resumePending: !cleared,
      resumeTicks: cleared ? 0 : nextResumeTicks,
      ...(reachedTickCap ? { unprocessedCount } : {}),
      updatedAt: new Date(nowMs).toISOString(),
    });
    const out = {
      scheduled: true,
      cron: controller.cron ?? "",
      sweep,
      resume: {
        ...resumePayload,
        resumeTicks: nextResumeTicks,
        ...(reachedTickCap ? { maxResumeTicksReached: true, unprocessedCount } : {}),
        resumePending: !cleared,
      },
      ...(deadWorkerRecovery ? { deadWorkerRecovery } : {}),
    };
    console.log(JSON.stringify(out));
    return out;
  };
  let issuesResp: { nodes: IssueDetailsNode[]; truncated: boolean };
  let prsResp: { nodes: ResumePrNode[]; truncated: boolean };
  try {
    [issuesResp, prsResp] = await Promise.all([
      fetchAllOpenIssues(token, subrequestCounter),
      fetchAllOpenPrsForResume(token, subrequestCounter),
    ]);
  } catch (err) {
    const errText = errorMessage(err);
    console.error(JSON.stringify({ kind: "kill-switch-resume", error: errText }));
    return finishResumeTick(
      {
        kind: "kill-switch-resume",
        error: errText,
        completed: false,
        remainingResumable: 1,
        subrequestsUsed: subrequestCounter.used,
      },
      false,
    );
  }
  const sweepMaxLaunches = Math.min(
    Math.floor(BRIDGE_CONFIG.maxLaunchesPerSweep / 2),
    Math.floor(maxLaunches / 2),
  );
  const reservedSubrequests = Math.min(
    RESUME_RESERVED_SUBREQUESTS,
    Math.max(LAUNCH_HEADROOM_SUBREQUESTS + 1, Math.floor(maxSubrequests / 2)),
  );
  try {
    sweep = await sweepUnblocked(token, {
      ...options,
      nowMs,
      maxLaunchesPerSweep: sweepMaxLaunches,
      maxSubrequests,
      minRemainingSubrequests: reservedSubrequests,
      prefetchedIssues: issuesResp,
      prefetchedPrs: {
        openPrIssues: collectOpenAgentPrIssues(prsResp.nodes),
        dependabotPrs: collectOpenDependabotPrs(prsResp.nodes),
        truncated: prsResp.truncated,
      },
      subrequestCounter,
    });
  } catch (err) {
    const errText = errorMessage(err);
    console.error(JSON.stringify({ kind: "sweep-unblocked", error: errText }));
    sweep = { kind: "sweep-unblocked", error: errText };
  }
  const sweepTriggered = Array.isArray(sweep.triggered)
    ? sweep.triggered.filter((n): n is number => typeof n === "number")
    : [];
  const sweepDependabotTriggered = Array.isArray(sweep.dependabotTriggered)
    ? sweep.dependabotTriggered.filter((n): n is number => typeof n === "number")
    : [];
  const remainingBudget = Math.max(
    0,
    maxLaunches - sweepTriggered.length - sweepDependabotTriggered.length,
  );
  if (remainingBudget === 0) {
    return finishResumeTick(
      {
        kind: "kill-switch-resume",
        deferred: true,
        reason: "launch-budget-exhausted",
        remainingResumable: 1,
        subrequestsUsed: subrequestCounter.used,
      },
      false,
    );
  }
  if (maxSubrequests - subrequestCounter.used < LAUNCH_HEADROOM_SUBREQUESTS + 1) {
    return finishResumeTick(
      {
        kind: "kill-switch-resume",
        deferred: true,
        reason: "subrequest-budget-exhausted",
        remainingResumable: 1,
        subrequestsUsed: subrequestCounter.used,
      },
      false,
    );
  }
  try {
    const resume = await reconcileKillSwitchResume(token, nowMs, {
      maxLaunches: remainingBudget,
      maxSubrequests,
      subrequestCounter,
      excludeIssues: new Set([...sweepTriggered, ...sweepDependabotTriggered]),
      prefetchedIssues: issuesResp,
      prefetchedPrs: prsResp,
    });
    const resumeTriggered = Array.isArray(resume.triggered)
      ? resume.triggered.filter((n): n is number => typeof n === "number")
      : [];
    let deadWorkerRecovery: Record<string, unknown> | undefined;
    if (maxSubrequests - subrequestCounter.used >= LAUNCH_HEADROOM_SUBREQUESTS + 1) {
      try {
        deadWorkerRecovery = await recoverDeadInProgressWorkers(token, nowMs, {
          maxRecoveries: options?.maxDeadWorkerRecoveriesPerTick,
          maxSubrequests,
          subrequestCounter,
          excludeIssues: new Set([
            ...sweepTriggered,
            ...sweepDependabotTriggered,
            ...resumeTriggered,
          ]),
          prefetchedIssues: issuesResp,
          prefetchedPrs: prsResp,
        });
      } catch (err) {
        const errText = errorMessage(err);
        console.error(JSON.stringify({ kind: "dead-worker-recovery", error: errText }));
        deadWorkerRecovery = {
          kind: "dead-worker-recovery",
          error: errText,
          subrequestsUsed: subrequestCounter.used,
        };
      }
    }
    return finishResumeTick(
      resume,
      resume.completed === true && resume.remainingResumable === 0,
      deadWorkerRecovery,
    );
  } catch (err) {
    const errText = errorMessage(err);
    console.error(JSON.stringify({ kind: "kill-switch-resume", error: errText }));
    return finishResumeTick(
      {
        kind: "kill-switch-resume",
        error: errText,
        completed: false,
        remainingResumable: 1,
        subrequestsUsed: subrequestCounter.used,
      },
      false,
    );
  }
};

export const CLIENT_ERROR_KINDS = [
  "feature-missing",
  "no-shared-memory",
  "load-failed",
  "boot-exception",
  "engine-error",
  "engine-trap",
  "page-error",
  "unhandled-rejection",
  "no-first-idle",
  "left-before-first-idle",
] as const;

export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export type ClientErrorEngineStop = {
  lastEngine: string | null;
  stopLine: string;
  abortKind: string | null;
  memoryBytes: number | null;
};

export type ClientErrorBundle = {
  version: string | null;
  sha: string | null;
};

export type ClientErrorBrowser = {
  name: string | null;
  version: string | null;
  os: string | null;
  arch: string | null;
  mobile: boolean | null;
};

export type ClientErrorCapabilities = {
  crossOriginIsolated: boolean | null;
  secureContext: boolean | null;
  sharedArrayBuffer: boolean | null;
  webgl2: boolean | null;
  offscreenWebgl2: boolean | null;
  opfs: boolean | null;
  jspi: boolean | null;
  wasmStreaming: boolean | null;
  wasmExceptions: boolean | null;
  worker: boolean | null;
  offscreenCanvas: boolean | null;
};

export type SanitizedClientErrorPayload = {
  v: 1;
  kind: ClientErrorKind;
  message: string;
  where: string | null;
  stage: string | null;
  stack: string[];
  engineStop: ClientErrorEngineStop | null;
  plugin: string | null;
  bundle: ClientErrorBundle | null;
  browser: ClientErrorBrowser | null;
  capabilities: ClientErrorCapabilities | null;
  pagePath: string | null;
  pageMs: number | null;
};

export type ClientErrorVerdictKind =
  | "not_planned"
  | "will_fix_at_other_issues"
  | "ready_for_fix"
  | null;

export type ClientErrorKvState = {
  fingerprint: string;
  issueNumber: number;
  issueState: "open" | "closed";
  stateReason: "completed" | "not_planned" | null;
  count: number;
  firstSeen: string;
  lastSeen: string;
  lastGitHubSyncAt: string | null;
  lastBuildVersion: string | null;
  seenBuildVersions: string[];
  verdict: ClientErrorVerdictKind;
  targetIssue: number | null;
  suppressedUntil: string | null;
  newBuildVersion: string | null;
  newBuildHits: number;
};

export type ClientErrorBridgeResult = {
  ok: boolean;
  action:
    | "invalid-payload"
    | "kill-switch"
    | "rate-limited"
    | "kv-unavailable"
    | "kv-sync-failed"
    | "dedup-search-failed"
    | "error"
    | "created"
    | "refiled-regression"
    | "updated-stats"
    | "deduped-kv"
    | "deduped-race"
    | "merged-target-updated"
    | "merged-target-throttled"
    | "suppressed-not-planned"
    | "suppressed-stale-build";
  fingerprint?: string;
  issueNumber?: number;
  closedDuplicate?: number;
  closedDuplicates?: number[];
  targetIssue?: number;
  priorIssue?: number;
  priorTargetIssue?: number;
  count?: number;
  retryable?: boolean;
  reason?: string;
  error?: string;
};

type RestIssueSummary = {
  number?: number;
  state?: string;
  state_reason?: string | null;
  title?: string;
  body?: string | null;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
  user?: { login?: string; type?: string } | null;
  type?: { name?: string | null } | null;
};

const CLIENT_ERROR_KIND_SET = new Set<string>(CLIENT_ERROR_KINDS);
const CLIENT_ERROR_KV_TTL_SECONDS = 2_592_000;
const CLIENT_ERROR_WINDOW_MS = 10 * 60 * 1000;
const CLIENT_ERROR_WINDOW_TTL_SECONDS = 900;
const CLIENT_ERROR_MAX_NEW_PER_WINDOW = 10;
const CLIENT_ERROR_OPEN_STATS_SYNC_MS = 30 * 60 * 1000;
const CLIENT_ERROR_MERGED_SYNC_MS = 60 * 60 * 1000;
const CLIENT_ERROR_NOT_PLANNED_SUPPRESS_MS = 14 * 24 * 60 * 60 * 1000;
const CLIENT_ERROR_NEW_BUILD_REFILE_HITS = 3;
const CLIENT_ERROR_MAX_SEEN_VERSIONS = 10;
const SCHEME_SEP = `:${String.fromCharCode(47, 47)}`;

const CLIENT_ERROR_MAX_RAW_PAYLOAD_BYTES = 24_576;
const CLIENT_ERROR_RAW_TEXT_CAP = 1024;
const CLIENT_ERROR_RAW_FRAME_CAP = 512;
const CLIENT_ERROR_USER_FILE_EXTS = new Set([
  "flp",
  "zip",
  "rar",
  "7z",
  "wav",
  "wave",
  "mp3",
  "ogg",
  "flac",
  "aif",
  "aiff",
  "mid",
  "midi",
  "fsc",
  "fst",
  "nfp",
  "fpc",
  "wv",
  "m4a",
  "fxp",
  "vst3",
  "als",
  "logicx",
  "cpr",
  "aup3",
]);

const CLIENT_ERROR_BOT_SLUG = BRIDGE_CONFIG.botLogin.replace(/\[bot\]$/, "");

const CLIENT_ERROR_FP_RE = /<!--\s*project-bridge:client-error\s+fingerprint=([0-9a-f]{24})\s*-->/i;
const CLIENT_ERROR_VERDICT_NOT_PLANNED_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=not-planned(?:\s+category=[a-z_]+)?\s*-->/i;
const CLIENT_ERROR_VERDICT_WILL_FIX_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=will-fix-at-other\s+target=#([1-9]\d*)\s*-->/i;
const CLIENT_ERROR_VERDICT_READY_RE =
  /^\s*<!--\s*harness-v2:client-error:verdict=ready-for-fix(?:\s+target=#([1-9]\d*))?\s*-->/i;
const CLIENT_ERROR_BRIDGE_DUPLICATE_MARKER_RE =
  /^\s*<!--\s*project-bridge:client-error-duplicate\s+target=#([1-9]\d*)\s*-->/i;
const CLIENT_ERROR_BRIDGE_DUPLICATE_TEXT_RE =
  /^\s*Duplicate of #([1-9]\d*) \(reconciled concurrent creation\)\./;
const CLIENT_ERROR_KEEP_WIN_ROOTS =
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$)/i;
const CLIENT_ERROR_WIN_USERS = /^[A-Za-z]:[\\/]Users(?:[\\/]|$)/i;
const CLIENT_ERROR_KEEP_POSIX_ROOTS = /^\/(?:proc|dev|sys)(?:\/|$)/;
const CLIENT_ERROR_KEEP_APP_STACK_ROOTS = /^\/(?:assets|app|src|worker|engine|wasm)(?:\/|$)/i;
const CLIENT_ERROR_PAGE_FORBIDDEN_ROOTS =
  /^\/(?:home|users|tmp|var|etc|private|proc|dev|sys|root|mnt|media|opt|usr)(?:\/|$)/i;
const CLIENT_ERROR_WIN_PATH_RE =
  /(?:(?:(?<![A-Za-z0-9_])[A-Za-z]:\\|\\\\[^\s\\/:]{1,64}\\)(?:[^\\/"'<>|*?;,:]{1,80}\\){0,12}|(?<![A-Za-z0-9_])[A-Za-z]:\/(?!\/)(?:[^\s\\/"'<>|*?;,:]{1,80}(?: [^\s\\/"'<>|*?;,:]{1,40}){0,3}\/){0,12})[^\s\\/"'<>|*?;,:]{0,80}/g;
const CLIENT_ERROR_PATH_EXT_RE = /\.[A-Za-z][A-Za-z0-9]{0,4}$/;
const CLIENT_ERROR_FILENAME_BOUNDARY_WORDS = new Set([
  "a",
  "an",
  "the",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "to",
  "with",
  "without",
  "while",
  "when",
  "during",
  "after",
  "before",
  "cannot",
  "could",
  "failed",
  "fail",
  "error",
  "err",
  "exception",
  "crash",
  "crashed",
  "abort",
  "aborted",
  "open",
  "opened",
  "opening",
  "load",
  "loaded",
  "loading",
  "read",
  "reading",
  "write",
  "writing",
  "save",
  "saved",
  "saving",
  "parse",
  "parsing",
  "decode",
  "decoding",
  "play",
  "playing",
  "render",
  "rendering",
  "import",
  "importing",
  "export",
  "exporting",
  "extract",
  "extracting",
  "fetch",
  "fetching",
  "download",
  "downloading",
  "find",
  "found",
  "missing",
  "invalid",
  "corrupt",
  "corrupted",
  "stat",
  "unlink",
  "rename",
  "copy",
  "move",
  "delete",
  "remove",
  "access",
  "resolve",
  "locate",
  "enoent",
  "eio",
  "eacces",
  "not",
  "is",
  "was",
  "are",
  "were",
  "no",
  "such",
  "and",
  "or",
  "but",
  "as",
  "than",
  "that",
  "this",
  "it",
  "file",
  "path",
]);
const CLIENT_ERROR_EMAIL_RE =
  /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,6}/g;
const CLIENT_ERROR_MENTION_RE = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
const CLIENT_ERROR_URL_RE = /\b[a-z][a-z0-9+.-]{0,24}:[/]{2}[^\s"'<>]{1,512}/gi;
const CLIENT_ERROR_PROTO_REL_URL_RE = /(^|[^A-Za-z0-9:/\\])[/]{2}[^\s"'<>)\]]{1,512}/g;
const CLIENT_ERROR_EXT_URL_RE =
  /\b(chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):[/]{2}[^\s"'<>)]{1,512}/gi;
const CLIENT_ERROR_HTTP_URL_RE = /\bhttps?:[/]{2}[^\s"'<>)]{1,512}/gi;
const CLIENT_ERROR_BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,512}/gi;
const CLIENT_ERROR_JWT_RE =
  /\beyJ[A-Za-z0-9_-]{8,256}\.[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,256}\b/g;
const CLIENT_ERROR_IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const CLIENT_ERROR_IPV6_RE = /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi;
const CLIENT_ERROR_ISO_TS_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const CLIENT_ERROR_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const CLIENT_ERROR_HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const CLIENT_ERROR_VITE_HASH_RE =
  /([A-Za-z0-9_]+)-(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{6,16}\.(js|mjs|ts|css|wasm)\b/g;
const CLIENT_ERROR_DOT_HASH_RE = /([A-Za-z0-9_]+)\.[0-9a-f]{6,16}\.(js|mjs|ts|css|wasm)\b/gi;
const CLIENT_ERROR_QUERY_HASH_RE = /[?#][^\s)\]]+/g;
const CLIENT_ERROR_LINE_COL_RE = /:(?:\d+)(?::\d+)?\b/g;
const CLIENT_ERROR_BIG_NUM_RE = /\b\d{4,}\b/g;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isClosedNonTaskBridgeIssuePayload = (payload: Payload): boolean =>
  getPath(payload, "action") === "closed" &&
  getPath(payload, "issue.user.login") === BRIDGE_CONFIG.botLogin &&
  getPath(payload, "issue.type.name") !== "Task";

const stripControlChars = (input: string): string => {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      out += " ";
    } else {
      out += input[i] ?? "";
    }
  }
  return out;
};

const redactClientPath = (rawPath: string, keep: boolean): string => {
  if (keep) return rawPath;
  const m = /^(.*?)([.,;:)\]]*)$/.exec(rawPath);
  const body = m?.[1] ?? rawPath;
  const tail = m?.[2] ?? "";
  const ext = /\.([A-Za-z][A-Za-z0-9]{0,4})$/.exec(body)?.[1];
  return `<path>${ext ? `.${ext}` : ""}${tail}`;
};

const neutralizeHtmlAndMarkdownFences = (text: string): string => {
  let out = text;
  for (let i = 0; i < 6; i++) {
    const next = out
      .replaceAll("<!--", "< !--")
      .replaceAll("--!>", "-- !>")
      .replaceAll("-->", "-- >")
      .replaceAll("```", "` ` `")
      .replaceAll("~~~", "~ ~ ~");
    if (next === out) break;
    out = next;
  }
  return out;
};

const escapeMarkdownPlainText = (text: string): string =>
  neutralizeHtmlAndMarkdownFences(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("!", "\\!")
    .replaceAll("`", "'");

const isPosixPathStopChar = (ch: string): boolean =>
  ch === " " ||
  ch === "\t" ||
  ch === "\n" ||
  ch === "\r" ||
  ch === '"' ||
  ch === "'" ||
  ch === "<" ||
  ch === ">" ||
  ch === "|" ||
  ch === "*" ||
  ch === "?" ||
  ch === ";" ||
  ch === "," ||
  ch === ")" ||
  ch === "]";

const isPosixPreBoundary = (prev: string): boolean => !prev || !/[\w.:\\<]/.test(prev);

const countSlashes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "/") n++;
  }
  return n;
};

const redactPosixPathsLinear = (text: string, keepAppPaths: boolean): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "/" || !isPosixPreBoundary(i > 0 ? (text[i - 1] ?? "") : "")) {
      out += text[i] ?? "";
      i++;
      continue;
    }
    const prevQuote = i > 0 && (text[i - 1] === '"' || text[i - 1] === "'") ? text[i - 1] : null;
    if (prevQuote) {
      const closeIdx = text.indexOf(prevQuote, i + 1);
      if (closeIdx > i + 1 && closeIdx - i <= 260) {
        const candidate = text.slice(i, closeIdx);
        if (countSlashes(candidate) >= 2 && !candidate.includes("<") && !candidate.includes(">")) {
          const keep =
            CLIENT_ERROR_KEEP_POSIX_ROOTS.test(candidate) ||
            (keepAppPaths && CLIENT_ERROR_KEEP_APP_STACK_ROOTS.test(candidate));
          out += redactClientPath(candidate, keep);
          i = closeIdx;
          continue;
        }
      }
    }
    let end = i + 1;
    while (end < text.length && !isPosixPathStopChar(text[end] ?? "")) end++;
    const firstWord = text.slice(i, end);
    if (countSlashes(firstWord) < 2) {
      out += text[i] ?? "";
      i++;
      continue;
    }
    let pathEnd = end;
    let cur = end;
    while (cur < text.length && text[cur] === " ") {
      const prevChar = text[pathEnd - 1] ?? "";
      if (".,;:?!)]}\"'".includes(prevChar)) break;
      let scan = cur;
      let bestExt = -1;
      for (let w = 0; w < 4 && scan < text.length && text[scan] === " "; w++) {
        const wordStart = scan + 1;
        if (wordStart >= text.length) break;
        const firstCh = text[wordStart] ?? "";
        if (firstCh === "/" || firstCh === "<" || isPosixPathStopChar(firstCh)) break;
        let wordEnd = wordStart;
        while (wordEnd < text.length && !isPosixPathStopChar(text[wordEnd] ?? "")) wordEnd++;
        const word = text.slice(wordStart, wordEnd);
        const trimmedWord = word.replace(/[.,;:?!]+$/, "");
        const alreadyHasExt = CLIENT_ERROR_PATH_EXT_RE.test(
          text.slice(i, pathEnd).replace(/[.,;:?!]+$/, ""),
        );
        if (word.includes("/") || (!alreadyHasExt && CLIENT_ERROR_PATH_EXT_RE.test(trimmedWord))) {
          bestExt = wordEnd;
          break;
        }
        if (".,;:?!)]}\"'".includes(word[word.length - 1] ?? "")) break;
        scan = wordEnd;
      }
      if (bestExt < 0) break;
      pathEnd = bestExt;
      cur = bestExt;
    }
    const matched = text.slice(i, pathEnd);
    const keep =
      CLIENT_ERROR_KEEP_POSIX_ROOTS.test(matched) ||
      (keepAppPaths && CLIENT_ERROR_KEEP_APP_STACK_ROOTS.test(matched));
    out += redactClientPath(matched, keep);
    i = pathEnd;
  }
  return out;
};

const scrubUserFilenamesLinear = (text: string): string => {
  const parts = text.split(" ");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i] ?? "";
    if (!token || token.startsWith("<path>")) {
      out.push(token);
      continue;
    }
    let leadLen = 0;
    while (leadLen < token.length && "(\"'[".includes(token[leadLen] ?? "")) leadLen++;
    let trailStart = token.length;
    while (trailStart > leadLen && ".,;:)\"'?!]".includes(token[trailStart - 1] ?? "")) {
      trailStart--;
    }
    const core = token.slice(leadLen, trailStart);
    const dotIdx = core.lastIndexOf(".");
    if (dotIdx <= 0 || dotIdx >= core.length - 1) {
      out.push(token);
      continue;
    }
    const ext = core.slice(dotIdx + 1).toLowerCase();
    if (!CLIENT_ERROR_USER_FILE_EXTS.has(ext)) {
      out.push(token);
      continue;
    }
    const stem = core.slice(0, dotIdx);
    if (stem === "<file>" || stem === "<path>" || /[:*?"<>|]/.test(stem)) {
      out.push(token);
      continue;
    }
    const extRaw = core.slice(dotIdx + 1);
    const lead = token.slice(0, leadLen);
    const trail = token.slice(trailStart);
    const closingQuote = trail.includes('"') ? '"' : trail.includes("'") ? "'" : null;
    if (closingQuote && !lead.includes(closingQuote)) {
      let quoteBack = -1;
      for (let j = out.length - 1; j >= Math.max(0, out.length - 12); j--) {
        const prev = out[j] ?? "";
        if (prev.startsWith(closingQuote)) {
          quoteBack = j;
          break;
        }
        if (prev.includes(closingQuote)) break;
      }
      if (quoteBack >= 0) {
        out.length = quoteBack;
        out.push(`${closingQuote}<file>.${extRaw}${trail}`);
        continue;
      }
    }
    if (!lead) {
      let back = 0;
      while (back < 8 && out.length > 0) {
        const prev = out[out.length - 1] ?? "";
        if (!prev) break;
        if (prev === "<path>") {
          out.pop();
          out.push(`<path>.${extRaw}${trail}`);
          back = -1;
          break;
        }
        if (prev.startsWith("<") && prev.endsWith(">")) break;
        const lastCh = prev[prev.length - 1] ?? "";
        if (",;:.!?)}\"'=<>]".includes(lastCh)) break;
        const normPrev = prev.replace(/^[(['"]+/, "").toLowerCase();
        if (!normPrev || CLIENT_ERROR_FILENAME_BOUNDARY_WORDS.has(normPrev)) break;
        out.pop();
        back++;
        if (
          prev.startsWith("(") ||
          prev.startsWith("[") ||
          prev.startsWith('"') ||
          prev.startsWith("'")
        ) {
          const openLead = prev[0] ?? "";
          out.push(`${openLead}<file>.${extRaw}${trail}`);
          back = -1;
          break;
        }
      }
      if (back === -1) continue;
    }
    out.push(`${lead}<file>.${extRaw}${trail}`);
  }
  return out.join(" ");
};

const sanitizeClientText = (raw: string, maxLen: number): string => {
  let s = stripControlChars(raw.slice(0, CLIENT_ERROR_RAW_TEXT_CAP));
  s = neutralizeHtmlAndMarkdownFences(s);
  s = s.replace(CLIENT_ERROR_BEARER_RE, "Bearer <token>");
  s = s.replace(CLIENT_ERROR_JWT_RE, "<jwt>");
  s = s.replace(CLIENT_ERROR_URL_RE, "<url>");
  s = s.replace(CLIENT_ERROR_PROTO_REL_URL_RE, "$1<url>");
  s = s.replace(CLIENT_ERROR_EMAIL_RE, "<email>");
  s = s.replace(CLIENT_ERROR_MENTION_RE, "at $1");
  s = s.replace(CLIENT_ERROR_WIN_PATH_RE, (p) =>
    redactClientPath(p, CLIENT_ERROR_KEEP_WIN_ROOTS.test(p) && !CLIENT_ERROR_WIN_USERS.test(p)),
  );
  s = redactPosixPathsLinear(s, false);
  s = s.replace(/\s+/g, " ").trim();
  s = scrubUserFilenamesLinear(s);
  s = s.replace(CLIENT_ERROR_IPV4_RE, "<ip>");
  s = s.replace(CLIENT_ERROR_IPV6_RE, "<ip>");
  s = neutralizeHtmlAndMarkdownFences(s);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
};

const sanitizeClientStackFrame = (raw: string): string => {
  let s = stripControlChars(raw.slice(0, CLIENT_ERROR_RAW_FRAME_CAP));
  s = neutralizeHtmlAndMarkdownFences(s);
  s = s.replace(CLIENT_ERROR_BEARER_RE, "Bearer <token>");
  s = s.replace(CLIENT_ERROR_JWT_RE, "<jwt>");
  s = s.replace(CLIENT_ERROR_EXT_URL_RE, (full, scheme: string) => {
    const lineColMatch = /(:(?:\d+)(?::\d+)?)$/.exec(full);
    const base = lineColMatch?.[1] ? full.slice(0, -lineColMatch[1].length) : full;
    const cleanNoQuery = base.split(/[?#]/)[0] ?? "";
    const parts = cleanNoQuery.split("/");
    const tail = parts[parts.length - 1] ?? "script.js";
    const safeTail = tail.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 80) || "script.js";
    return `${scheme.toLowerCase()}${SCHEME_SEP}<ext>/${safeTail}${lineColMatch?.[1] ?? ""}`;
  });
  s = s.replace(CLIENT_ERROR_HTTP_URL_RE, (full) => {
    const lineColMatch = /(:(?:\d+)(?::\d+)?)$/.exec(full);
    const base = lineColMatch?.[1] ? full.slice(0, -lineColMatch[1].length) : full;
    const cleanNoQuery = base.split(/[?#]/)[0] ?? "";
    const sepIdx = cleanNoQuery.indexOf(SCHEME_SEP);
    const afterHost = sepIdx >= 0 ? cleanNoQuery.slice(sepIdx + 3) : cleanNoQuery;
    const slashIdx = afterHost.indexOf("/");
    const rawPath = slashIdx >= 0 ? afterHost.slice(slashIdx) : "/";
    const segments = rawPath
      .split("/")
      .filter(Boolean)
      .slice(-3)
      .map((seg) => seg.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64))
      .filter(Boolean);
    return `${segments.length > 0 ? `/${segments.join("/")}` : "/"}${lineColMatch?.[1] ?? ""}`;
  });
  s = s.replace(CLIENT_ERROR_URL_RE, "<url>");
  s = s.replace(CLIENT_ERROR_PROTO_REL_URL_RE, "$1<url>");
  s = s.replace(CLIENT_ERROR_EMAIL_RE, "<email>");
  s = s.replace(CLIENT_ERROR_WIN_PATH_RE, (p) =>
    redactClientPath(p, CLIENT_ERROR_KEEP_WIN_ROOTS.test(p) && !CLIENT_ERROR_WIN_USERS.test(p)),
  );
  s = redactPosixPathsLinear(s, true);
  s = s.replace(/\s+/g, " ").trim();
  s = scrubUserFilenamesLinear(s);
  s = s.replace(CLIENT_ERROR_IPV4_RE, "<ip>");
  s = s.replace(CLIENT_ERROR_IPV6_RE, "<ip>");
  s = neutralizeHtmlAndMarkdownFences(s);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 220 ? `${s.slice(0, 219)}…` : s;
};

const optSanitizedString = (value: unknown, maxLen: number): string | null => {
  if (typeof value !== "string") return null;
  const cleaned = sanitizeClientText(value, maxLen);
  return cleaned.length > 0 ? cleaned : null;
};

const optSanitizedInlineCode = (value: unknown, maxLen: number): string | null => {
  const cleaned = optSanitizedString(value, maxLen);
  if (!cleaned) return null;
  const safe = cleaned.replaceAll("`", "'").replaceAll("|", "/").trim();
  return safe.length > 0 ? safe : null;
};

const optBool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

const sanitizePagePath = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const stripped =
    stripControlChars(value.slice(0, CLIENT_ERROR_RAW_FRAME_CAP)).trim().split(/[?#]/)[0] ?? "";
  if (!stripped.startsWith("/") || stripped.includes("\\")) return null;
  if (CLIENT_ERROR_PAGE_FORBIDDEN_ROOTS.test(stripped)) return null;
  const rawSegments = stripped.split("/").filter(Boolean);
  if (rawSegments.length === 0) return "/";
  const safeSegments: string[] = [];
  for (const rawSeg of rawSegments.slice(0, 4)) {
    const cleaned = rawSeg.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
    if (!cleaned || cleaned === "." || cleaned === "..") continue;
    const dotIdx = cleaned.lastIndexOf(".");
    const ext = dotIdx > 0 ? cleaned.slice(dotIdx + 1).toLowerCase() : "";
    if (ext && CLIENT_ERROR_USER_FILE_EXTS.has(ext)) {
      safeSegments.push("<file>");
    } else if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleaned) ||
      /^[0-9a-f]{16,}$/i.test(cleaned) ||
      /^\d{6,}$/.test(cleaned)
    ) {
      safeSegments.push(":id");
    } else {
      safeSegments.push(cleaned);
    }
  }
  const joined = safeSegments.length > 0 ? `/${safeSegments.join("/")}` : "/";
  const safe = neutralizeHtmlAndMarkdownFences(joined);
  return safe.length > 160 ? safe.slice(0, 160) : safe;
};

export const sanitizeClientErrorPayload = (
  raw: unknown,
): { ok: true; payload: SanitizedClientErrorPayload } | { ok: false; error: string } => {
  if (!isRecord(raw)) return { ok: false, error: "payload must be an object" };
  let serializedSize = 0;
  try {
    serializedSize = new TextEncoder().encode(JSON.stringify(raw)).byteLength;
  } catch {
    return { ok: false, error: "payload is not serializable" };
  }
  if (serializedSize > CLIENT_ERROR_MAX_RAW_PAYLOAD_BYTES) {
    return { ok: false, error: "payload exceeds maximum size" };
  }
  if (raw.v !== 1) return { ok: false, error: "payload.v must be 1" };
  if (typeof raw.kind !== "string" || !CLIENT_ERROR_KIND_SET.has(raw.kind)) {
    return { ok: false, error: "payload.kind is not allowed" };
  }
  const kind = raw.kind as ClientErrorKind;
  if (typeof raw.message !== "string") {
    return { ok: false, error: "payload.message must be a string" };
  }
  const message = sanitizeClientText(raw.message, 500);
  if (!message) return { ok: false, error: "payload.message must be non-empty" };
  const where = optSanitizedInlineCode(raw.where, 160);
  const stage = optSanitizedInlineCode(raw.stage, 40);
  const stack: string[] = [];
  if (Array.isArray(raw.stack)) {
    for (const item of raw.stack) {
      if (stack.length >= 12) break;
      if (typeof item !== "string") continue;
      const cleaned = sanitizeClientStackFrame(item);
      if (cleaned) stack.push(cleaned);
    }
  }
  let engineStop: ClientErrorEngineStop | null = null;
  if (isRecord(raw.engineStop)) {
    const stopLine = optSanitizedInlineCode(raw.engineStop.stopLine, 260);
    const lastEngine = optSanitizedInlineCode(raw.engineStop.lastEngine, 260);
    const abortKind = optSanitizedInlineCode(raw.engineStop.abortKind, 80);
    if (stopLine || lastEngine || abortKind) {
      const memRaw = raw.engineStop.memoryBytes;
      const memoryBytes =
        typeof memRaw === "number" && Number.isFinite(memRaw) && memRaw >= 0
          ? Math.floor(memRaw)
          : null;
      engineStop = {
        lastEngine,
        stopLine: stopLine ?? "",
        abortKind,
        memoryBytes,
      };
    }
  }
  const plugin = optSanitizedInlineCode(raw.plugin, 120);
  let bundle: ClientErrorBundle | null = null;
  if (isRecord(raw.bundle)) {
    const version = optSanitizedInlineCode(raw.bundle.version, 64);
    const shaRaw = typeof raw.bundle.sha === "string" ? raw.bundle.sha.slice(0, 64).trim() : "";
    const sha = /^[0-9a-f]{7,40}$/i.test(shaRaw) ? shaRaw.toLowerCase() : null;
    if (version !== null || sha !== null) bundle = { version, sha };
  }
  let browser: ClientErrorBrowser | null = null;
  if (isRecord(raw.browser)) {
    const b: ClientErrorBrowser = {
      name: optSanitizedInlineCode(raw.browser.name, 48),
      version: optSanitizedInlineCode(raw.browser.version, 32),
      os: optSanitizedInlineCode(raw.browser.os, 48),
      arch: optSanitizedInlineCode(raw.browser.arch, 32),
      mobile: optBool(raw.browser.mobile),
    };
    if (b.name || b.version || b.os || b.arch || b.mobile !== null) browser = b;
  }
  let capabilities: ClientErrorCapabilities | null = null;
  if (isRecord(raw.capabilities)) {
    const cap: ClientErrorCapabilities = {
      crossOriginIsolated: optBool(raw.capabilities.crossOriginIsolated),
      secureContext: optBool(raw.capabilities.secureContext),
      sharedArrayBuffer: optBool(raw.capabilities.sharedArrayBuffer),
      webgl2: optBool(raw.capabilities.webgl2),
      offscreenWebgl2: optBool(raw.capabilities.offscreenWebgl2),
      opfs: optBool(raw.capabilities.opfs),
      jspi: optBool(raw.capabilities.jspi),
      wasmStreaming: optBool(raw.capabilities.wasmStreaming),
      wasmExceptions: optBool(raw.capabilities.wasmExceptions),
      worker: optBool(raw.capabilities.worker),
      offscreenCanvas: optBool(raw.capabilities.offscreenCanvas),
    };
    if (Object.values(cap).some((v) => v !== null)) capabilities = cap;
  }
  const pagePath = sanitizePagePath(raw.pagePath);
  const pageMs =
    typeof raw.pageMs === "number" &&
    Number.isFinite(raw.pageMs) &&
    raw.pageMs >= 0 &&
    raw.pageMs <= 86_400_000
      ? Math.floor(raw.pageMs)
      : null;

  return {
    ok: true,
    payload: {
      v: 1,
      kind,
      message,
      where,
      stage,
      stack,
      engineStop,
      plugin,
      bundle,
      browser,
      capabilities,
      pagePath,
      pageMs,
    },
  };
};

const clientErrorCategory = (kind: ClientErrorKind): string => {
  if (kind === "engine-trap" || kind === "engine-error") return "engine";
  if (kind === "load-failed") return "asset";
  if (kind === "boot-exception" || kind === "no-first-idle" || kind === "left-before-first-idle") {
    return "boot";
  }
  if (kind === "feature-missing" || kind === "no-shared-memory") return "capability";
  return "page";
};

const normalizeFingerprintText = (text: string, stripLineCol = false): string => {
  let out = text
    .replace(CLIENT_ERROR_ISO_TS_RE, "<ts>")
    .replace(CLIENT_ERROR_UUID_RE, "<uuid>")
    .replace(CLIENT_ERROR_HEX_ADDR_RE, "0x<hex>")
    .replace(CLIENT_ERROR_QUERY_HASH_RE, "")
    .replace(CLIENT_ERROR_VITE_HASH_RE, "$1.$2")
    .replace(CLIENT_ERROR_DOT_HASH_RE, "$1.$2");
  if (stripLineCol) {
    out = out.replace(CLIENT_ERROR_LINE_COL_RE, "");
  }
  return out.replace(CLIENT_ERROR_BIG_NUM_RE, "<n>").replace(/\s+/g, " ").trim().toLowerCase();
};

const normalizeFingerprintFrame = (frame: string): string => {
  const withoutExtPrefix = frame.replace(
    /\b(chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):[/]{2}<ext>[/]/gi,
    "$1:",
  );
  const collapsedPath = withoutExtPrefix.replace(
    /(?:\/[A-Za-z0-9._-]+)+\/([A-Za-z0-9._-]+)/g,
    "$1",
  );
  return normalizeFingerprintText(collapsedPath, true);
};

export const computeClientErrorFingerprint = async (
  payload: SanitizedClientErrorPayload,
): Promise<string> => {
  const canonical = {
    v: 1,
    kind: payload.kind,
    category: clientErrorCategory(payload.kind),
    normalizedMessage: normalizeFingerprintText(payload.message),
    topFrames: payload.stack.slice(0, 3).map(normalizeFingerprintFrame),
    engineStopKey: payload.engineStop
      ? normalizeFingerprintText(
          `${payload.engineStop.abortKind ?? ""}|${payload.engineStop.stopLine}|${payload.engineStop.lastEngine ?? ""}`,
        )
      : null,
    plugin: payload.plugin ? normalizeFingerprintText(payload.plugin) : null,
  };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(canonical)),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
};

export const extractClientErrorFingerprint = (body: string): string | null => {
  const match = CLIENT_ERROR_FP_RE.exec(body.slice(0, 256));
  return match?.[1]?.toLowerCase() ?? null;
};

const normalizeSeenBuildList = (
  versions: readonly string[] | undefined,
  latestBuild: string | null,
): string[] => {
  const out: string[] = [];
  for (const raw of versions ?? []) {
    const clean = raw.trim();
    if (!clean || clean === "unknown") continue;
    const idx = out.indexOf(clean);
    if (idx >= 0) out.splice(idx, 1);
    out.push(clean);
  }
  if (latestBuild) {
    const cleanLatest = latestBuild.trim();
    if (cleanLatest && cleanLatest !== "unknown") {
      const idx = out.indexOf(cleanLatest);
      if (idx >= 0) out.splice(idx, 1);
      out.push(cleanLatest);
    }
  }
  return out.slice(-CLIENT_ERROR_MAX_SEEN_VERSIONS);
};

const renderClientErrorStatsBlock = (stats: {
  fingerprint: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  latestBuild: string | null;
  seenBuilds?: readonly string[];
}): string => {
  const seenList = normalizeSeenBuildList(stats.seenBuilds, stats.latestBuild);
  return [
    BRIDGE_CONFIG.clientErrorStatsStart,
    "| Field | Value |",
    "|---|---|",
    `| Fingerprint | \`${stats.fingerprint}\` |`,
    `| Occurrences | ${stats.count} |`,
    `| First seen | \`${stats.firstSeen}\` |`,
    `| Last seen | \`${stats.lastSeen}\` |`,
    `| Latest build | \`${stats.latestBuild ?? "unknown"}\` |`,
    `| Seen builds | \`${seenList.length > 0 ? seenList.join(", ") : "unknown"}\` |`,
    BRIDGE_CONFIG.clientErrorStatsEnd,
  ].join("\n");
};

export const updateClientErrorStatsBlock = (
  body: string,
  stats: {
    fingerprint: string;
    count: number;
    firstSeen: string;
    lastSeen: string;
    latestBuild: string | null;
    seenBuilds?: readonly string[];
  },
): string => {
  const rendered = renderClientErrorStatsBlock(stats);
  const startIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsStart);
  const endIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsEnd);
  if (startIdx >= 0 && endIdx > startIdx) {
    const afterEnd = endIdx + BRIDGE_CONFIG.clientErrorStatsEnd.length;
    return `${body.slice(0, startIdx)}${rendered}${body.slice(afterEnd)}`;
  }
  const base = body.trimEnd();
  return base ? `${base}\n\n${rendered}` : rendered;
};

const parseStatsFromIssueBody = (
  body: string,
  fallbackIso: string,
): {
  count: number;
  firstSeen: string;
  lastSeen: string;
  lastBuildVersion: string | null;
  seenBuildVersions: string[];
} => {
  const startIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsStart);
  const endIdx = body.indexOf(BRIDGE_CONFIG.clientErrorStatsEnd);
  const statsRegion =
    startIdx >= 0 && endIdx > startIdx
      ? body.slice(startIdx + BRIDGE_CONFIG.clientErrorStatsStart.length, endIdx)
      : "";
  const countMatch = /\|\s*Occurrences\s*\|\s*(\d+)\s*\|/.exec(statsRegion);
  const firstMatch = /\|\s*First seen\s*\|\s*`([^`]+)`\s*\|/.exec(statsRegion);
  const lastMatch = /\|\s*Last seen\s*\|\s*`([^`]+)`\s*\|/.exec(statsRegion);
  const buildMatch = /\|\s*Latest build\s*\|\s*`([^`]+)`\s*\|/.exec(statsRegion);
  const seenMatch = /\|\s*Seen builds\s*\|\s*`([^`]+)`\s*\|/.exec(statsRegion);
  const parsedCount = countMatch?.[1] ? Number(countMatch[1]) : 1;
  const rawBuild = buildMatch?.[1]?.trim() ?? "";
  const lastBuildVersion = rawBuild && rawBuild !== "unknown" ? rawBuild : null;
  const rawSeenTokens = seenMatch?.[1]
    ? seenMatch[1]
        .split(",")
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && s !== "unknown")
    : [];
  const seenBuildVersions = normalizeSeenBuildList(rawSeenTokens, lastBuildVersion);
  return {
    count: Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : 1,
    firstSeen: firstMatch?.[1]?.trim() || fallbackIso,
    lastSeen: lastMatch?.[1]?.trim() || fallbackIso,
    lastBuildVersion,
    seenBuildVersions,
  };
};

const isTrustedVerdictCommentAuthor = (comment: RestIssueComment): boolean => {
  const login = comment.user?.login;
  const type = comment.user?.type;
  if (typeof login !== "string") return false;
  if (type === "Bot") return login === BRIDGE_CONFIG.workerBotLogin;
  return (
    type === "User" && (BRIDGE_CONFIG.trustedOperatorLogins as readonly string[]).includes(login)
  );
};

export const parseClientErrorVerdict = (
  comments: readonly RestIssueComment[],
): { verdict: ClientErrorVerdictKind; targetIssue: number | null } => {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (!comment || !isTrustedVerdictCommentAuthor(comment)) continue;
    const body = typeof comment.body === "string" ? comment.body : "";
    const willFix = CLIENT_ERROR_VERDICT_WILL_FIX_RE.exec(body);
    if (willFix?.[1]) {
      return { verdict: "will_fix_at_other_issues", targetIssue: Number(willFix[1]) };
    }
    if (CLIENT_ERROR_VERDICT_NOT_PLANNED_RE.test(body)) {
      return { verdict: "not_planned", targetIssue: null };
    }
    const ready = CLIENT_ERROR_VERDICT_READY_RE.exec(body);
    if (ready) {
      return {
        verdict: "ready_for_fix",
        targetIssue: ready[1] ? Number(ready[1]) : null,
      };
    }
  }
  return { verdict: null, targetIssue: null };
};

const isBridgeAuthorComment = (comment: RestIssueComment): boolean =>
  comment.user?.type === "Bot" && comment.user?.login === BRIDGE_CONFIG.botLogin;

const findBridgeDuplicateTarget = (comments: readonly RestIssueComment[]): number | null => {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (!comment || !isBridgeAuthorComment(comment)) continue;
    const body = typeof comment.body === "string" ? comment.body : "";
    const markerMatch = CLIENT_ERROR_BRIDGE_DUPLICATE_MARKER_RE.exec(body);
    if (markerMatch?.[1]) return Number(markerMatch[1]);
    const textMatch = CLIENT_ERROR_BRIDGE_DUPLICATE_TEXT_RE.exec(body);
    if (textMatch?.[1]) return Number(textMatch[1]);
  }
  return null;
};

const formatBridgeDuplicateComment = (winnerNum: number): string =>
  `${BRIDGE_CONFIG.clientErrorDuplicatePrefix}target=#${winnerNum} -->\nDuplicate of #${winnerNum} (reconciled concurrent creation).`;

const clientErrorKvKey = (fingerprint: string): string =>
  `${BRIDGE_CONFIG.clientErrorKvPrefix}${fingerprint}`;

type ClientErrorKvReadResult =
  | { ok: true; state: ClientErrorKvState | null }
  | { ok: false; error: string };

const readClientErrorKvState = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  fingerprint: string,
): Promise<ClientErrorKvReadResult> => {
  if (!env.BRIDGE_STATE_KV) return { ok: false, error: "kv-binding-missing" };
  let raw: string | null;
  try {
    raw = await env.BRIDGE_STATE_KV.get(clientErrorKvKey(fingerprint));
  } catch (err) {
    const msg = errorMessage(err);
    console.warn(
      JSON.stringify({
        kind: "client-error-kv-read-failed",
        fingerprint,
        error: msg,
      }),
    );
    return { ok: false, error: msg };
  }
  if (!raw) return { ok: true, state: null };
  try {
    const parsed = JSON.parse(raw) as Partial<ClientErrorKvState>;
    if (
      parsed.fingerprint !== fingerprint ||
      typeof parsed.issueNumber !== "number" ||
      !Number.isInteger(parsed.issueNumber) ||
      parsed.issueNumber <= 0 ||
      (parsed.issueState !== "open" && parsed.issueState !== "closed")
    ) {
      return { ok: true, state: null };
    }
    const seen = Array.isArray(parsed.seenBuildVersions)
      ? parsed.seenBuildVersions.filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
    return {
      ok: true,
      state: {
        fingerprint,
        issueNumber: parsed.issueNumber,
        issueState: parsed.issueState,
        stateReason:
          parsed.stateReason === "completed" || parsed.stateReason === "not_planned"
            ? parsed.stateReason
            : null,
        count: typeof parsed.count === "number" && parsed.count > 0 ? parsed.count : 1,
        firstSeen:
          typeof parsed.firstSeen === "string" ? parsed.firstSeen : new Date().toISOString(),
        lastSeen: typeof parsed.lastSeen === "string" ? parsed.lastSeen : new Date().toISOString(),
        lastGitHubSyncAt:
          typeof parsed.lastGitHubSyncAt === "string" ? parsed.lastGitHubSyncAt : null,
        lastBuildVersion:
          typeof parsed.lastBuildVersion === "string" ? parsed.lastBuildVersion : null,
        seenBuildVersions: seen.slice(-CLIENT_ERROR_MAX_SEEN_VERSIONS),
        verdict:
          parsed.verdict === "not_planned" ||
          parsed.verdict === "will_fix_at_other_issues" ||
          parsed.verdict === "ready_for_fix"
            ? parsed.verdict
            : null,
        targetIssue:
          typeof parsed.targetIssue === "number" &&
          Number.isInteger(parsed.targetIssue) &&
          parsed.targetIssue > 0
            ? parsed.targetIssue
            : null,
        suppressedUntil: typeof parsed.suppressedUntil === "string" ? parsed.suppressedUntil : null,
        newBuildVersion: typeof parsed.newBuildVersion === "string" ? parsed.newBuildVersion : null,
        newBuildHits:
          typeof parsed.newBuildHits === "number" && parsed.newBuildHits >= 0
            ? parsed.newBuildHits
            : 0,
      },
    };
  } catch (err) {
    console.warn(
      JSON.stringify({
        kind: "client-error-kv-corrupt-json",
        fingerprint,
        error: errorMessage(err),
      }),
    );
    return { ok: true, state: null };
  }
};

const writeClientErrorKvState = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  state: ClientErrorKvState,
): Promise<boolean> => {
  if (!env.BRIDGE_STATE_KV) return false;
  try {
    await env.BRIDGE_STATE_KV.put(clientErrorKvKey(state.fingerprint), JSON.stringify(state), {
      expirationTtl: CLIENT_ERROR_KV_TTL_SECONDS,
    });
    return true;
  } catch (err) {
    console.warn(
      JSON.stringify({
        kind: "client-error-kv-write-failed",
        fingerprint: state.fingerprint,
        error: errorMessage(err),
      }),
    );
    return false;
  }
};

const appendSeenBuildVersion = (existing: readonly string[], version: string | null): string[] => {
  if (!version) return [...existing].slice(-CLIENT_ERROR_MAX_SEEN_VERSIONS);
  const filtered = existing.filter((v) => v !== version);
  filtered.push(version);
  return filtered.slice(-CLIENT_ERROR_MAX_SEEN_VERSIONS);
};

const isUnseenBuildVersion = (
  incoming: string | null,
  state: Pick<ClientErrorKvState, "seenBuildVersions">,
): boolean => {
  if (!incoming || state.seenBuildVersions.length === 0) return false;
  return !state.seenBuildVersions.includes(incoming);
};

const syncClosedClientErrorToKv = async (
  token: string,
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  fingerprint: string,
  issueNumber: number,
  issueBody: string,
  stateReasonRaw: string | null,
  nowMs: number,
  counter?: SubrequestCounter,
): Promise<Record<string, unknown>> => {
  try {
    const existingRes = await readClientErrorKvState(env, fingerprint);
    if (!existingRes.ok) {
      return markTransientErrorResult({
        fingerprint,
        error: "kv-read-failed",
        detail: existingRes.error,
        retryable: true,
      });
    }
    const existing = existingRes.state;
    if (existing && existing.issueNumber !== issueNumber) {
      return {
        fingerprint,
        skipped: true,
        reason: "stale-issue-number",
        trackedIssue: existing.issueNumber,
      };
    }
    const liveIssue = await ghRest<RestIssueSummary>(
      token,
      "GET",
      `/repos/${REPO_FULL}/issues/${issueNumber}`,
      undefined,
      counter,
    );
    if (liveIssue.state !== "closed") {
      return {
        fingerprint,
        skipped: true,
        reason: "issue-reopened",
      };
    }
    const effectiveBody = typeof liveIssue.body === "string" ? liveIssue.body : issueBody;
    const effectiveStateReason =
      typeof liveIssue.state_reason === "string" ? liveIssue.state_reason : stateReasonRaw;
    const commentsResp = await fetchAllIssueRestComments(token, issueNumber, counter);
    if (commentsResp.truncated) {
      console.warn(
        JSON.stringify({
          kind: "client-error-comments-truncated",
          fingerprint,
          issue: issueNumber,
        }),
      );
    }
    const parsedVerdict = parseClientErrorVerdict(commentsResp.items);
    const duplicateOf =
      parsedVerdict.verdict === null ? findBridgeDuplicateTarget(commentsResp.items) : null;
    if (duplicateOf !== null) {
      return {
        fingerprint,
        synced: false,
        skipped: true,
        reason: "duplicate-closure",
        duplicateOf,
      };
    }
    const stateReason =
      effectiveStateReason === "completed" || effectiveStateReason === "not_planned"
        ? effectiveStateReason
        : null;
    const verdict: ClientErrorVerdictKind =
      parsedVerdict.verdict ??
      (commentsResp.truncated
        ? (existing?.verdict ?? null)
        : stateReason === "completed"
          ? "ready_for_fix"
          : stateReason === "not_planned"
            ? "not_planned"
            : (existing?.verdict ?? null));
    const targetIssue = parsedVerdict.targetIssue ?? existing?.targetIssue ?? null;
    const nowIso = new Date(nowMs).toISOString();
    const bodyStats = parseStatsFromIssueBody(effectiveBody, nowIso);
    const lastBuildVersion = existing?.lastBuildVersion ?? bodyStats.lastBuildVersion;
    const seenBuildVersions = normalizeSeenBuildList(
      [...bodyStats.seenBuildVersions, ...(existing?.seenBuildVersions ?? [])],
      lastBuildVersion,
    );
    const tracksLinkedTarget =
      (verdict === "will_fix_at_other_issues" || verdict === "ready_for_fix") &&
      targetIssue !== null;
    const next: ClientErrorKvState = {
      fingerprint,
      issueNumber,
      issueState: "closed",
      stateReason,
      count: Math.max(existing?.count ?? 0, bodyStats.count),
      firstSeen: existing?.firstSeen ?? bodyStats.firstSeen,
      lastSeen: existing?.lastSeen ?? bodyStats.lastSeen,
      lastGitHubSyncAt: tracksLinkedTarget ? null : nowIso,
      lastBuildVersion,
      seenBuildVersions,
      verdict,
      targetIssue,
      suppressedUntil:
        verdict === "not_planned"
          ? new Date(nowMs + CLIENT_ERROR_NOT_PLANNED_SUPPRESS_MS).toISOString()
          : null,
      newBuildVersion: null,
      newBuildHits: 0,
    };
    const latestKvRes = await readClientErrorKvState(env, fingerprint);
    if (!latestKvRes.ok) {
      return markTransientErrorResult({
        fingerprint,
        error: "kv-read-failed",
        detail: latestKvRes.error,
        retryable: true,
      });
    }
    const latestKv = latestKvRes.state;
    if (latestKv && latestKv.issueNumber !== issueNumber) {
      return {
        fingerprint,
        skipped: true,
        reason: "stale-issue-number",
        trackedIssue: latestKv.issueNumber,
      };
    }
    const wrote = await writeClientErrorKvState(env, next);
    if (!wrote) {
      return markTransientErrorResult({
        fingerprint,
        error: "client-error-kv-write-failed",
        retryable: true,
      });
    }
    return {
      fingerprint,
      verdict: next.verdict,
      ...(next.targetIssue ? { targetIssue: next.targetIssue } : {}),
    };
  } catch (err) {
    if (isMissingIssueHttpError(err)) {
      return { fingerprint, skipped: true, reason: "issue-deleted" };
    }
    const reason = errorMessage(err);
    const transient = isTransientGitHubError(err);
    console.warn(
      JSON.stringify({
        kind: "client-error-close-kv-sync-failed",
        fingerprint,
        issue: issueNumber,
        error: reason,
      }),
    );
    const out: Record<string, unknown> = {
      fingerprint,
      error: reason,
      ...(transient ? { retryable: true } : {}),
    };
    return transient ? markTransientErrorResult(out) : out;
  }
};

type RestIssueSearchResponse = {
  total_count?: number;
  incomplete_results?: boolean;
  items?: RestIssueSummary[];
};

type ClientErrorSearchResult =
  | { ok: true; items: RestIssueSummary[] }
  | { ok: false; reason: string };

const searchClientErrorIssuesByFingerprint = async (
  token: string,
  fingerprint: string,
  stateFilter: "all" | "open" = "all",
): Promise<ClientErrorSearchResult> => {
  const stateTerm = stateFilter === "open" ? " is:open" : "";
  const q = `repo:${REPO_FULL} is:issue${stateTerm} author:app/${CLIENT_ERROR_BOT_SLUG} "fingerprint=${fingerprint}"`;
  const path = `/search/issues?q=${encodeURIComponent(q)}&sort=created&order=asc&per_page=100`;
  let resp: RestIssueSearchResponse;
  try {
    resp = await ghRest<RestIssueSearchResponse>(token, "GET", path);
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  }
  const rawItems = Array.isArray(resp?.items) ? resp.items : null;
  const totalCount = typeof resp?.total_count === "number" ? resp.total_count : null;
  if (
    !rawItems ||
    resp.incomplete_results === true ||
    totalCount === null ||
    totalCount > rawItems.length
  ) {
    return { ok: false, reason: "search-results-incomplete-or-truncated" };
  }
  const marker = `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fingerprint} -->`;
  const items = rawItems.filter(
    (item) =>
      !item.pull_request &&
      typeof item.number === "number" &&
      item.user?.login === BRIDGE_CONFIG.botLogin &&
      typeof item.body === "string" &&
      item.body.slice(0, 256).includes(marker),
  );
  return { ok: true, items };
};

type HydrateClientErrorResult =
  | { ok: true; state: ClientErrorKvState | null }
  | { ok: false; reason: string };

const hydrateClientErrorStateFromRest = async (
  token: string,
  fingerprint: string,
  nowMs: number,
): Promise<HydrateClientErrorResult> => {
  const search = await searchClientErrorIssuesByFingerprint(token, fingerprint, "all");
  if (!search.ok) return { ok: false, reason: search.reason };
  const matching = search.items;
  const byNumberAsc = (a: RestIssueSummary, b: RestIssueSummary): number =>
    (a.number ?? 0) - (b.number ?? 0);
  const byNumberDesc = (a: RestIssueSummary, b: RestIssueSummary): number =>
    (b.number ?? 0) - (a.number ?? 0);
  const openMatched = matching.filter((item) => item.state === "open").sort(byNumberAsc)[0];
  let matched: RestIssueSummary | undefined = openMatched;
  let verdict: ClientErrorVerdictKind = null;
  let targetIssue: number | null = null;
  let stateReason: "completed" | "not_planned" | null = null;
  if (!matched) {
    const closedCandidates = matching.filter((item) => item.state !== "open").sort(byNumberDesc);
    for (const candidate of closedCandidates) {
      if (typeof candidate.number !== "number") continue;
      const commentsResp = await fetchAllIssueRestComments(token, candidate.number);
      if (commentsResp.truncated) {
        console.warn(
          JSON.stringify({
            kind: "client-error-comments-truncated",
            fingerprint,
            issue: candidate.number,
          }),
        );
      }
      const parsed = parseClientErrorVerdict(commentsResp.items);
      if (parsed.verdict === null && findBridgeDuplicateTarget(commentsResp.items) !== null) {
        continue;
      }
      matched = candidate;
      stateReason =
        candidate.state_reason === "completed" || candidate.state_reason === "not_planned"
          ? candidate.state_reason
          : null;
      verdict =
        parsed.verdict ??
        (commentsResp.truncated
          ? null
          : stateReason === "completed"
            ? "ready_for_fix"
            : stateReason === "not_planned"
              ? "not_planned"
              : null);
      targetIssue = parsed.targetIssue;
      break;
    }
  }
  if (!matched || typeof matched.number !== "number") return { ok: true, state: null };
  const nowIso = new Date(nowMs).toISOString();
  const body = typeof matched.body === "string" ? matched.body : "";
  const stats = parseStatsFromIssueBody(body, matched.created_at ?? nowIso);
  const isOpen = matched.state === "open";
  const closedAtMs =
    typeof matched.closed_at === "string" && !Number.isNaN(Date.parse(matched.closed_at))
      ? Date.parse(matched.closed_at)
      : nowMs;
  const tracksLinkedTarget =
    !isOpen &&
    (verdict === "will_fix_at_other_issues" || verdict === "ready_for_fix") &&
    targetIssue !== null;
  return {
    ok: true,
    state: {
      fingerprint,
      issueNumber: matched.number,
      issueState: isOpen ? "open" : "closed",
      stateReason,
      count: stats.count,
      firstSeen: stats.firstSeen,
      lastSeen: stats.lastSeen,
      lastGitHubSyncAt: tracksLinkedTarget ? null : (matched.updated_at ?? nowIso),
      lastBuildVersion: stats.lastBuildVersion,
      seenBuildVersions: stats.seenBuildVersions,
      verdict,
      targetIssue,
      suppressedUntil:
        !isOpen && verdict === "not_planned"
          ? new Date(closedAtMs + CLIENT_ERROR_NOT_PLANNED_SUPPRESS_MS).toISOString()
          : null,
      newBuildVersion: null,
      newBuildHits: 0,
    },
  };
};

const formatClientErrorIssueTitle = (payload: SanitizedClientErrorPayload): string => {
  const pluginPart = payload.plugin ? ` (${payload.plugin})` : "";
  const base = `[client-error] ${payload.kind}${pluginPart}: ${payload.message}`;
  return base.length > 140 ? `${base.slice(0, 139)}…` : base;
};

const buildClientErrorIssueBody = (
  payload: SanitizedClientErrorPayload,
  fingerprint: string,
  nowIso: string,
  regressionRef?: { priorIssue: number; priorTargetIssue?: number | null },
): string => {
  const lines: string[] = [
    `${BRIDGE_CONFIG.clientErrorMarkerPrefix}fingerprint=${fingerprint} -->`,
    BRIDGE_CONFIG.clientErrorTriageMarker,
    "",
    "## Client Error Summary",
    `- Kind: \`${payload.kind}\` (category: \`${clientErrorCategory(payload.kind)}\`)`,
    `- Message: ${escapeMarkdownPlainText(payload.message)}`,
  ];
  if (payload.where) lines.push(`- Where: \`${payload.where}\``);
  if (payload.stage) lines.push(`- Stage: \`${payload.stage}\``);
  if (payload.plugin) lines.push(`- Plugin: \`${payload.plugin}\``);
  if (payload.pagePath) lines.push(`- Page path: \`${payload.pagePath}\``);
  if (payload.pageMs !== null) lines.push(`- Page elapsed: \`${payload.pageMs}ms\``);
  if (payload.bundle) {
    lines.push(
      `- Bundle: version=\`${payload.bundle.version ?? "unknown"}\` sha=\`${payload.bundle.sha ?? "unknown"}\``,
    );
  }
  if (payload.browser) {
    lines.push(
      `- Browser: ${escapeMarkdownPlainText(
        `${payload.browser.name ?? "unknown"} ${payload.browser.version ?? ""} (${payload.browser.os ?? "unknown"} ${payload.browser.arch ?? ""})`.trim(),
      )}`,
    );
  }
  if (regressionRef) {
    const targetNote = regressionRef.priorTargetIssue
      ? ` (previously tracked in #${regressionRef.priorTargetIssue})`
      : "";
    lines.push(`- Regression of: #${regressionRef.priorIssue}${targetNote}`);
  }
  if (payload.engineStop) {
    lines.push("", "### Engine Stop", `- stopLine: \`${payload.engineStop.stopLine}\``);
    if (payload.engineStop.abortKind) {
      lines.push(`- abortKind: \`${payload.engineStop.abortKind}\``);
    }
    if (payload.engineStop.lastEngine) {
      lines.push(`- lastEngine: \`${payload.engineStop.lastEngine}\``);
    }
    if (payload.engineStop.memoryBytes !== null) {
      lines.push(`- memoryBytes: \`${payload.engineStop.memoryBytes}\``);
    }
  }
  if (payload.stack.length > 0) {
    lines.push("", "### Stack Trace", "```text", ...payload.stack, "```");
  }
  lines.push(
    "",
    "## Occurrence Stats",
    renderClientErrorStatsBlock({
      fingerprint,
      count: 1,
      firstSeen: nowIso,
      lastSeen: nowIso,
      latestBuild: payload.bundle?.version ?? null,
      seenBuilds: payload.bundle?.version ? [payload.bundle.version] : [],
    }),
    "",
    "## Sanitized Error Payload",
    "```json",
    neutralizeHtmlAndMarkdownFences(JSON.stringify(payload, null, 2))
      .replaceAll("<", "\\u003c")
      .replaceAll(">", "\\u003e"),
    "```",
  );
  return lines.join("\n");
};

const checkAndIncrementNewIssueBurstCap = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  nowMs: number,
): Promise<{ allowed: true } | { allowed: false; reason: "burst-cap" | "kv-unavailable" }> => {
  if (!env.BRIDGE_STATE_KV) {
    console.warn(JSON.stringify({ kind: "client-error-window-kv-unbound" }));
    return { allowed: false, reason: "kv-unavailable" };
  }
  const bucket = Math.floor(nowMs / CLIENT_ERROR_WINDOW_MS);
  const key = `${BRIDGE_CONFIG.clientErrorWindowPrefix}${bucket}`;
  try {
    const raw = await env.BRIDGE_STATE_KV.get(key);
    const current = raw ? Number.parseInt(raw, 10) : 0;
    const safeCurrent = Number.isFinite(current) && current >= 0 ? current : 0;
    if (safeCurrent >= CLIENT_ERROR_MAX_NEW_PER_WINDOW) {
      return { allowed: false, reason: "burst-cap" };
    }
    await env.BRIDGE_STATE_KV.put(key, String(safeCurrent + 1), {
      expirationTtl: CLIENT_ERROR_WINDOW_TTL_SECONDS,
    });
    return { allowed: true };
  } catch (err) {
    console.warn(
      JSON.stringify({ kind: "client-error-window-kv-failed", error: errorMessage(err) }),
    );
    return { allowed: false, reason: "kv-unavailable" };
  }
};

const writeClientErrorKvStateWithRetry = async (
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  state: ClientErrorKvState,
): Promise<boolean> => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await sleepMs(100 * (attempt - 1));
    if (await writeClientErrorKvState(env, state)) return true;
  }
  return false;
};

const createClientErrorIssue = async (
  token: string,
  env: Pick<Bindings, "BRIDGE_STATE_KV">,
  payload: SanitizedClientErrorPayload,
  fingerprint: string,
  nowMs: number,
  regressionRef?: { priorIssue: number; priorTargetIssue?: number | null },
): Promise<ClientErrorBridgeResult> => {
  const nowIso = new Date(nowMs).toISOString();
  const version = payload.bundle?.version ?? null;
  if (regressionRef) {
    const existingRes = await hydrateClientErrorStateFromRest(token, fingerprint, nowMs);
    if (!existingRes.ok) {
      return {
        ok: false,
        action: "dedup-search-failed",
        retryable: true,
        fingerprint,
        reason: existingRes.reason,
      };
    }
    const existingLive = existingRes.state;
    if (existingLive && existingLive.issueState === "open") {
      let liveExisting: RestIssueSummary | null = null;
      try {
        liveExisting = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${existingLive.issueNumber}`,
        );
      } catch (err) {
        if (!isMissingIssueHttpError(err)) throw err;
      }
      if (liveExisting && liveExisting.state === "open") {
        const adoptedCount = existingLive.count + 1;
        const adoptedState: ClientErrorKvState = {
          ...existingLive,
          count: adoptedCount,
          lastSeen: nowIso,
          lastGitHubSyncAt: nowIso,
          lastBuildVersion: version ?? existingLive.lastBuildVersion,
          seenBuildVersions: appendSeenBuildVersion(existingLive.seenBuildVersions, version),
        };
        if (!(await writeClientErrorKvStateWithRetry(env, adoptedState))) {
          return {
            ok: false,
            action: "kv-sync-failed",
            retryable: true,
            fingerprint,
            issueNumber: existingLive.issueNumber,
            reason: "kv-put-failed",
          };
        }
        return {
          ok: true,
          action: "deduped-kv",
          fingerprint,
          issueNumber: existingLive.issueNumber,
          count: adoptedCount,
        };
      }
    }
  }
  const cap = await checkAndIncrementNewIssueBurstCap(env, nowMs);
  if (!cap.allowed) {
    return {
      ok: false,
      action: cap.reason === "kv-unavailable" ? "kv-unavailable" : "rate-limited",
      retryable: true,
      fingerprint,
      reason: cap.reason,
    };
  }
  const title = formatClientErrorIssueTitle(payload);
  const body = buildClientErrorIssueBody(payload, fingerprint, nowIso, regressionRef);
  const created = await ghRest<{ number: number }>(
    token,
    "POST",
    `/repos/${REPO_FULL}/issues`,
    { title, body },
    undefined,
    false,
  );
  const closedHigherDuplicates: number[] = [];
  const postCreateSearch = await searchClientErrorIssuesByFingerprint(token, fingerprint, "open");
  if (postCreateSearch.ok) {
    const otherOpenCandidates = postCreateSearch.items
      .filter(
        (item) =>
          item.state === "open" &&
          typeof item.number === "number" &&
          item.number !== created.number,
      )
      .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const lowerCandidates = otherOpenCandidates.filter(
      (item) => (item.number ?? 0) < created.number,
    );
    let lowerWinner: RestIssueSummary | undefined;
    for (const candidate of lowerCandidates) {
      if (typeof candidate.number !== "number") continue;
      let liveCandidate: RestIssueSummary | null = null;
      try {
        liveCandidate = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${candidate.number}`,
        );
      } catch (err) {
        if (!isMissingIssueHttpError(err)) throw err;
      }
      if (liveCandidate && liveCandidate.state === "open") {
        lowerWinner = liveCandidate;
        break;
      }
    }
    if (lowerWinner && typeof lowerWinner.number === "number") {
      await ghRest(
        token,
        "POST",
        `/repos/${REPO_FULL}/issues/${created.number}/comments`,
        {
          body: formatBridgeDuplicateComment(lowerWinner.number),
        },
        undefined,
        false,
      );
      await ghRest(token, "PATCH", `/repos/${REPO_FULL}/issues/${created.number}`, {
        state: "closed",
        state_reason: "not_planned",
      });
      const winnerStats = parseStatsFromIssueBody(
        typeof lowerWinner.body === "string" ? lowerWinner.body : "",
        lowerWinner.created_at ?? nowIso,
      );
      const winnerCount = Math.max(winnerStats.count, 1) + 1;
      const winnerState: ClientErrorKvState = {
        fingerprint,
        issueNumber: lowerWinner.number,
        issueState: "open",
        stateReason: null,
        count: winnerCount,
        firstSeen: winnerStats.firstSeen,
        lastSeen: nowIso,
        lastGitHubSyncAt: lowerWinner.updated_at ?? nowIso,
        lastBuildVersion: version ?? winnerStats.lastBuildVersion,
        seenBuildVersions: appendSeenBuildVersion(winnerStats.seenBuildVersions, version),
        verdict: null,
        targetIssue: null,
        suppressedUntil: null,
        newBuildVersion: null,
        newBuildHits: 0,
      };
      if (!(await writeClientErrorKvStateWithRetry(env, winnerState))) {
        return {
          ok: false,
          action: "kv-sync-failed",
          retryable: true,
          fingerprint,
          issueNumber: lowerWinner.number,
          closedDuplicate: created.number,
          reason: "kv-put-failed",
        };
      }
      return {
        ok: true,
        action: "deduped-race",
        fingerprint,
        issueNumber: lowerWinner.number,
        closedDuplicate: created.number,
        count: winnerCount,
      };
    }
    const higherCandidates = otherOpenCandidates.filter(
      (item) => (item.number ?? 0) > created.number,
    );
    for (const candidate of higherCandidates) {
      if (typeof candidate.number !== "number") continue;
      let liveCandidate: RestIssueSummary | null = null;
      try {
        liveCandidate = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${candidate.number}`,
        );
      } catch (err) {
        if (!isMissingIssueHttpError(err)) throw err;
      }
      if (!liveCandidate || liveCandidate.state !== "open") continue;
      await ghRest(
        token,
        "POST",
        `/repos/${REPO_FULL}/issues/${candidate.number}/comments`,
        {
          body: formatBridgeDuplicateComment(created.number),
        },
        undefined,
        false,
      );
      await ghRest(token, "PATCH", `/repos/${REPO_FULL}/issues/${candidate.number}`, {
        state: "closed",
        state_reason: "not_planned",
      });
      closedHigherDuplicates.push(candidate.number);
    }
  } else {
    console.warn(
      JSON.stringify({
        kind: "client-error-post-create-race-check-failed",
        fingerprint,
        issue: created.number,
        reason: postCreateSearch.reason,
      }),
    );
  }
  const initialCount = 1 + closedHigherDuplicates.length;
  const nextState: ClientErrorKvState = {
    fingerprint,
    issueNumber: created.number,
    issueState: "open",
    stateReason: null,
    count: initialCount,
    firstSeen: nowIso,
    lastSeen: nowIso,
    lastGitHubSyncAt: nowIso,
    lastBuildVersion: version,
    seenBuildVersions: version ? [version] : [],
    verdict: null,
    targetIssue: null,
    suppressedUntil: null,
    newBuildVersion: null,
    newBuildHits: 0,
  };
  if (!(await writeClientErrorKvStateWithRetry(env, nextState))) {
    return {
      ok: false,
      action: "kv-sync-failed",
      retryable: true,
      fingerprint,
      issueNumber: created.number,
      ...(closedHigherDuplicates.length > 0 ? { closedDuplicates: closedHigherDuplicates } : {}),
      reason: "kv-put-failed",
    };
  }
  return {
    ok: true,
    action: regressionRef ? "refiled-regression" : "created",
    fingerprint,
    issueNumber: created.number,
    count: initialCount,
    ...(closedHigherDuplicates.length > 0 ? { closedDuplicates: closedHigherDuplicates } : {}),
    ...(regressionRef ? { priorIssue: regressionRef.priorIssue } : {}),
    ...(regressionRef?.priorTargetIssue
      ? { priorTargetIssue: regressionRef.priorTargetIssue }
      : {}),
  };
};

const upsertMergedTargetOccurrenceNote = async (
  token: string,
  targetIssue: number,
  fromIssue: number,
  fingerprint: string,
  count: number,
  nowIso: string,
  latestBuild: string | null,
): Promise<void> => {
  const marker = `${BRIDGE_CONFIG.clientErrorMergedPrefix}fingerprint=${fingerprint} from=#${fromIssue} -->`;
  const noteBody = `${marker}\nBrowser error \`${fingerprint}\` (from #${fromIssue}) recurred: count=${count}, lastSeen=\`${nowIso}\`, latestBuild=\`${latestBuild ?? "unknown"}\`.`;
  const commentsResp = await fetchAllIssueRestComments(token, targetIssue);
  const existing = commentsResp.items.find(
    (c) =>
      c.user?.type === "Bot" &&
      c.user?.login === BRIDGE_CONFIG.botLogin &&
      typeof c.body === "string" &&
      c.body.includes(marker) &&
      typeof c.id === "number",
  );
  if (existing && typeof existing.id === "number") {
    await ghRest(token, "PATCH", `/repos/${REPO_FULL}/issues/comments/${existing.id}`, {
      body: noteBody,
    });
    return;
  }
  await ghRest(
    token,
    "POST",
    `/repos/${REPO_FULL}/issues/${targetIssue}/comments`,
    { body: noteBody },
    undefined,
    false,
  );
};

export const handleClientErrorReport = async (
  rawPayload: unknown,
  env: Bindings,
  options?: { nowMs?: number },
): Promise<ClientErrorBridgeResult> => {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let fingerprint: string | undefined;
  try {
    const validated = sanitizeClientErrorPayload(rawPayload);
    if (!validated.ok) {
      return { ok: false, action: "invalid-payload", error: validated.error };
    }
    const payload = validated.payload;
    fingerprint = await computeClientErrorFingerprint(payload);
    if (await isKillSwitchEnabled(env)) {
      return {
        ok: false,
        action: "kill-switch",
        retryable: true,
        fingerprint,
        reason: "kill-switch-enabled",
      };
    }

    let cachedToken: string | null = null;
    const getToken = async (): Promise<string> => {
      if (cachedToken) return cachedToken;
      cachedToken = await mintInstallationToken(env);
      return cachedToken;
    };

    const kvRead = await readClientErrorKvState(env, fingerprint);
    let state = kvRead.ok ? kvRead.state : null;
    if (!state) {
      const token = await getToken();
      const hydrated = await hydrateClientErrorStateFromRest(token, fingerprint, nowMs);
      if (!hydrated.ok) {
        return {
          ok: false,
          action: "dedup-search-failed",
          retryable: true,
          fingerprint,
          reason: hydrated.reason,
        };
      }
      state = hydrated.state;
    }
    if (!state) {
      const token = await getToken();
      return await createClientErrorIssue(token, env, payload, fingerprint, nowMs);
    }

    const incomingVersion = payload.bundle?.version ?? null;
    const lastSyncMs =
      state.lastGitHubSyncAt && !Number.isNaN(Date.parse(state.lastGitHubSyncAt))
        ? Date.parse(state.lastGitHubSyncAt)
        : null;

    if (state.issueState === "open") {
      const nextCount = state.count + 1;
      const isUnseenOnOpen = isUnseenBuildVersion(incomingVersion, state);
      const statsCooldownElapsed =
        lastSyncMs === null || nowMs - lastSyncMs >= CLIENT_ERROR_OPEN_STATS_SYNC_MS;
      if (!isUnseenOnOpen && !statsCooldownElapsed) {
        if (
          !(await writeClientErrorKvState(env, {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
          }))
        ) {
          return {
            ok: false,
            action: "kv-sync-failed",
            retryable: true,
            fingerprint,
            issueNumber: state.issueNumber,
            reason: "kv-put-failed",
          };
        }
        return {
          ok: true,
          action: "deduped-kv",
          fingerprint,
          issueNumber: state.issueNumber,
          count: nextCount,
        };
      }
      const token = await getToken();
      let liveIssue: RestIssueSummary | null = null;
      try {
        liveIssue = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${state.issueNumber}`,
        );
      } catch (err) {
        if (!isMissingIssueHttpError(err)) throw err;
      }
      if (!liveIssue) {
        const rehydratedRes = await hydrateClientErrorStateFromRest(token, fingerprint, nowMs);
        if (!rehydratedRes.ok) {
          return {
            ok: false,
            action: "dedup-search-failed",
            retryable: true,
            fingerprint,
            reason: rehydratedRes.reason,
          };
        }
        const rehydrated = rehydratedRes.state;
        if (!rehydrated || rehydrated.issueNumber === state.issueNumber) {
          return await createClientErrorIssue(token, env, payload, fingerprint, nowMs);
        }
        if (rehydrated.issueState === "open") {
          const rehydratedCount = rehydrated.count + 1;
          const nextLatestBuild = incomingVersion ?? rehydrated.lastBuildVersion;
          const nextSeenVersions = appendSeenBuildVersion(
            rehydrated.seenBuildVersions,
            incomingVersion,
          );
          if (
            !(await writeClientErrorKvState(env, {
              ...rehydrated,
              count: rehydratedCount,
              lastSeen: nowIso,
              lastGitHubSyncAt: nowIso,
              lastBuildVersion: nextLatestBuild,
              seenBuildVersions: nextSeenVersions,
            }))
          ) {
            return {
              ok: false,
              action: "kv-sync-failed",
              retryable: true,
              fingerprint,
              issueNumber: rehydrated.issueNumber,
              reason: "kv-put-failed",
            };
          }
          return {
            ok: true,
            action: "deduped-kv",
            fingerprint,
            issueNumber: rehydrated.issueNumber,
            count: rehydratedCount,
          };
        }
        state = rehydrated;
      } else if (liveIssue.state === "open") {
        const nextLatestBuild = incomingVersion ?? state.lastBuildVersion;
        const liveBodyStats = parseStatsFromIssueBody(liveIssue.body ?? "", state.firstSeen);
        const nextSeenVersions = appendSeenBuildVersion(
          normalizeSeenBuildList(
            [...liveBodyStats.seenBuildVersions, ...state.seenBuildVersions],
            state.lastBuildVersion,
          ),
          incomingVersion,
        );
        const updatedBody = updateClientErrorStatsBlock(liveIssue.body ?? "", {
          fingerprint,
          count: nextCount,
          firstSeen: state.firstSeen,
          lastSeen: nowIso,
          latestBuild: nextLatestBuild,
          seenBuilds: nextSeenVersions,
        });
        await ghRest(token, "PATCH", `/repos/${REPO_FULL}/issues/${state.issueNumber}`, {
          body: updatedBody,
        });
        if (
          !(await writeClientErrorKvState(env, {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
            lastGitHubSyncAt: nowIso,
            lastBuildVersion: nextLatestBuild,
            seenBuildVersions: nextSeenVersions,
          }))
        ) {
          return {
            ok: false,
            action: "kv-sync-failed",
            retryable: true,
            fingerprint,
            issueNumber: state.issueNumber,
            reason: "kv-put-failed",
          };
        }
        return {
          ok: true,
          action: "updated-stats",
          fingerprint,
          issueNumber: state.issueNumber,
          count: nextCount,
        };
      } else {
        const commentsResp = await fetchAllIssueRestComments(token, state.issueNumber);
        if (commentsResp.truncated) {
          console.warn(
            JSON.stringify({
              kind: "client-error-comments-truncated",
              fingerprint,
              issue: state.issueNumber,
            }),
          );
        }
        const parsedVerdict = parseClientErrorVerdict(commentsResp.items);
        const duplicateOf =
          parsedVerdict.verdict === null ? findBridgeDuplicateTarget(commentsResp.items) : null;
        if (duplicateOf !== null) {
          const rehydratedRes = await hydrateClientErrorStateFromRest(token, fingerprint, nowMs);
          if (!rehydratedRes.ok) {
            return {
              ok: false,
              action: "dedup-search-failed",
              retryable: true,
              fingerprint,
              reason: rehydratedRes.reason,
            };
          }
          const rehydrated = rehydratedRes.state;
          if (!rehydrated || rehydrated.issueNumber === state.issueNumber) {
            return await createClientErrorIssue(token, env, payload, fingerprint, nowMs);
          }
          if (rehydrated.issueState === "open") {
            const rehydratedCount = rehydrated.count + 1;
            const nextLatestBuild = incomingVersion ?? rehydrated.lastBuildVersion;
            const nextSeenVersions = appendSeenBuildVersion(
              rehydrated.seenBuildVersions,
              incomingVersion,
            );
            if (
              !(await writeClientErrorKvState(env, {
                ...rehydrated,
                count: rehydratedCount,
                lastSeen: nowIso,
                lastGitHubSyncAt: nowIso,
                lastBuildVersion: nextLatestBuild,
                seenBuildVersions: nextSeenVersions,
              }))
            ) {
              return {
                ok: false,
                action: "kv-sync-failed",
                retryable: true,
                fingerprint,
                issueNumber: rehydrated.issueNumber,
                reason: "kv-put-failed",
              };
            }
            return {
              ok: true,
              action: "deduped-kv",
              fingerprint,
              issueNumber: rehydrated.issueNumber,
              count: rehydratedCount,
            };
          }
          state = rehydrated;
        } else {
          const closedReason =
            liveIssue.state_reason === "completed" || liveIssue.state_reason === "not_planned"
              ? liveIssue.state_reason
              : null;
          const closedVerdict: ClientErrorVerdictKind =
            parsedVerdict.verdict ??
            (commentsResp.truncated
              ? state.verdict
              : closedReason === "completed"
                ? "ready_for_fix"
                : closedReason === "not_planned"
                  ? "not_planned"
                  : state.verdict);
          const closedTarget = parsedVerdict.targetIssue ?? state.targetIssue;
          const liveClosedAtMs =
            typeof liveIssue.closed_at === "string" &&
            !Number.isNaN(Date.parse(liveIssue.closed_at))
              ? Date.parse(liveIssue.closed_at)
              : nowMs;
          const tracksLinkedTarget =
            (closedVerdict === "will_fix_at_other_issues" || closedVerdict === "ready_for_fix") &&
            closedTarget !== null;
          state = {
            ...state,
            issueState: "closed",
            stateReason: closedReason,
            verdict: closedVerdict,
            targetIssue: closedTarget,
            lastGitHubSyncAt: tracksLinkedTarget ? null : state.lastGitHubSyncAt,
            suppressedUntil:
              closedVerdict === "not_planned"
                ? new Date(liveClosedAtMs + CLIENT_ERROR_NOT_PLANNED_SUPPRESS_MS).toISOString()
                : null,
          };
        }
      }
    }

    const closedLastSyncMs =
      state.lastGitHubSyncAt && !Number.isNaN(Date.parse(state.lastGitHubSyncAt))
        ? Date.parse(state.lastGitHubSyncAt)
        : null;
    const nextCount = state.count + 1;
    const isNewBuild = isUnseenBuildVersion(incomingVersion, state);

    if (
      (state.verdict === "will_fix_at_other_issues" || state.verdict === "ready_for_fix") &&
      state.targetIssue !== null
    ) {
      const targetNum = state.targetIssue;
      const shouldCheckTarget =
        isNewBuild ||
        closedLastSyncMs === null ||
        nowMs - closedLastSyncMs >= CLIENT_ERROR_MERGED_SYNC_MS;
      if (!shouldCheckTarget) {
        if (
          !(await writeClientErrorKvState(env, {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
          }))
        ) {
          return {
            ok: false,
            action: "kv-sync-failed",
            retryable: true,
            fingerprint,
            issueNumber: state.issueNumber,
            targetIssue: targetNum,
            reason: "kv-put-failed",
          };
        }
        return {
          ok: true,
          action: "merged-target-throttled",
          fingerprint,
          issueNumber: state.issueNumber,
          targetIssue: targetNum,
          count: nextCount,
        };
      }
      const token = await getToken();
      let targetIssue: RestIssueSummary | null = null;
      try {
        targetIssue = await ghRest<RestIssueSummary>(
          token,
          "GET",
          `/repos/${REPO_FULL}/issues/${targetNum}`,
        );
      } catch (err) {
        if (!isMissingIssueHttpError(err)) throw err;
      }
      if (!targetIssue) {
        return await createClientErrorIssue(token, env, payload, fingerprint, nowMs, {
          priorIssue: state.issueNumber,
          priorTargetIssue: targetNum,
        });
      }
      if (targetIssue.state === "open" && !targetIssue.pull_request) {
        const shouldSyncNote =
          closedLastSyncMs === null || nowMs - closedLastSyncMs >= CLIENT_ERROR_MERGED_SYNC_MS;
        const nextLatestBuild = incomingVersion ?? state.lastBuildVersion;
        const nextSeenVersions = appendSeenBuildVersion(state.seenBuildVersions, incomingVersion);
        if (shouldSyncNote) {
          await upsertMergedTargetOccurrenceNote(
            token,
            targetNum,
            state.issueNumber,
            fingerprint,
            nextCount,
            nowIso,
            nextLatestBuild,
          );
        }
        if (
          !(await writeClientErrorKvState(env, {
            ...state,
            count: nextCount,
            lastSeen: nowIso,
            lastGitHubSyncAt: shouldSyncNote ? nowIso : state.lastGitHubSyncAt,
            lastBuildVersion: nextLatestBuild,
            seenBuildVersions: nextSeenVersions,
          }))
        ) {
          return {
            ok: false,
            action: "kv-sync-failed",
            retryable: true,
            fingerprint,
            issueNumber: state.issueNumber,
            targetIssue: targetNum,
            reason: "kv-put-failed",
          };
        }
        return {
          ok: true,
          action: shouldSyncNote ? "merged-target-updated" : "merged-target-throttled",
          fingerprint,
          issueNumber: state.issueNumber,
          targetIssue: targetNum,
          count: nextCount,
        };
      }
      if (isNewBuild) {
        return await createClientErrorIssue(token, env, payload, fingerprint, nowMs, {
          priorIssue: state.issueNumber,
          priorTargetIssue: targetNum,
        });
      }
      if (
        !(await writeClientErrorKvState(env, {
          ...state,
          count: nextCount,
          lastSeen: nowIso,
        }))
      ) {
        return {
          ok: false,
          action: "kv-sync-failed",
          retryable: true,
          fingerprint,
          issueNumber: state.issueNumber,
          targetIssue: targetNum,
          reason: "kv-put-failed",
        };
      }
      return {
        ok: true,
        action: "suppressed-stale-build",
        fingerprint,
        issueNumber: state.issueNumber,
        targetIssue: targetNum,
        count: nextCount,
      };
    }

    if (
      state.verdict === "not_planned" ||
      (state.verdict === null && state.stateReason === "not_planned")
    ) {
      const suppressedUntilMs =
        state.suppressedUntil && !Number.isNaN(Date.parse(state.suppressedUntil))
          ? Date.parse(state.suppressedUntil)
          : null;
      const suppressionExpired = suppressedUntilMs === null || nowMs >= suppressedUntilMs;
      const nextNewBuildHits = isNewBuild
        ? state.newBuildVersion === incomingVersion
          ? state.newBuildHits + 1
          : 1
        : state.newBuildHits;
      const shouldRefile =
        isNewBuild &&
        (suppressionExpired || nextNewBuildHits >= CLIENT_ERROR_NEW_BUILD_REFILE_HITS);
      if (shouldRefile) {
        const token = await getToken();
        return await createClientErrorIssue(token, env, payload, fingerprint, nowMs, {
          priorIssue: state.issueNumber,
        });
      }
      if (
        !(await writeClientErrorKvState(env, {
          ...state,
          count: nextCount,
          lastSeen: nowIso,
          newBuildVersion: isNewBuild ? incomingVersion : state.newBuildVersion,
          newBuildHits: nextNewBuildHits,
        }))
      ) {
        return {
          ok: false,
          action: "kv-sync-failed",
          retryable: true,
          fingerprint,
          issueNumber: state.issueNumber,
          reason: "kv-put-failed",
        };
      }
      return {
        ok: true,
        action: "suppressed-not-planned",
        fingerprint,
        issueNumber: state.issueNumber,
        count: nextCount,
      };
    }

    if (isNewBuild) {
      const token = await getToken();
      return await createClientErrorIssue(token, env, payload, fingerprint, nowMs, {
        priorIssue: state.issueNumber,
      });
    }
    if (
      !(await writeClientErrorKvState(env, {
        ...state,
        count: nextCount,
        lastSeen: nowIso,
      }))
    ) {
      return {
        ok: false,
        action: "kv-sync-failed",
        retryable: true,
        fingerprint,
        issueNumber: state.issueNumber,
        reason: "kv-put-failed",
      };
    }
    return {
      ok: true,
      action: "suppressed-stale-build",
      fingerprint,
      issueNumber: state.issueNumber,
      count: nextCount,
    };
  } catch (err) {
    const reason = errorMessage(err);
    const retryable = isTransientGitHubError(err);
    console.error(
      JSON.stringify({
        kind: "client-error-bridge-failed",
        ...(fingerprint ? { fingerprint } : {}),
        ...(retryable ? { retryable: true } : {}),
        error: reason,
      }),
    );
    return {
      ok: false,
      action: "error",
      ...(retryable ? { retryable: true } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      reason,
    };
  }
};

export class ClientErrorBridge extends WorkerEntrypoint<Bindings> {
  async reportClientError(payload: unknown): Promise<ClientErrorBridgeResult> {
    return handleClientErrorReport(payload, this.env);
  }
}

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Bindings, ctx: ExecutionContext): void {
    ctx.waitUntil(handleScheduled(controller, env));
  },
};
