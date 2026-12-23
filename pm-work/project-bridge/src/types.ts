export type ProjectStatus = "Backlog" | "Ready" | "In progress" | "In review" | "Done";

export type HaltedReason =
  | "identical_failure"
  | "substantive_cap"
  | "cr_pingpong"
  | "needs_owner"
  | "spec_invalid"
  | "infra_loop";

export type DispatchMode = "comment-router";

export type WorkerFailureStage = "infra" | "spec" | "agent" | "judge" | "diff-review" | "open-pr";

export interface ReadOnlyKv {
  get(key: string): Promise<string | null>;
}

export interface Env {
  GITHUB_APP_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  DISPATCH_MODE?: DispatchMode;
  KILL_SWITCH_KV?: ReadOnlyKv;
}

export interface LiveComment {
  authorLogin: string | null;
  authorType?: string | null;
  body: string;
  createdAtMs: number;
}

export interface LiveReview {
  id?: number;
  authorLogin: string | null;
  state: string;
  commitOid: string | null;
  submittedAtMs: number;
}

export interface CheckRunSummary {
  id?: number;
  name?: string;
  status?: string | null;
  conclusion?: string | null;
  completed_at?: string | null;
  started_at?: string | null;
  app?: { slug?: string | null } | null;
  output?: {
    annotations_count?: number | null;
    title?: string | null;
    summary?: string | null;
  } | null;
}

export interface LivePrSnapshot {
  prNumber: number;
  headRef: string;
  headSha: string;
  baseRef: string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  autoMergeEnabled: boolean;
  inMergeQueue: boolean;
  updatedAtMs: number | null;
  reviews: readonly LiveReview[];
  reviewsTruncated?: boolean;
  checkRuns: readonly CheckRunSummary[];
  checkRunsTruncated?: boolean;
  comments: readonly LiveComment[];
  commentsTruncated?: boolean;
  hasCodeQlAnnotations?: boolean;
}

export interface LiveIssueSnapshot {
  issueNumber: number;
  nodeId: string | null;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  isTask: boolean;
  authorTrusted: boolean;
  hasNeedsOwnerLabel: boolean;
  /** Live open blocker issue numbers (native open blockedBy unioned with open body blockers). */
  openBlockedBy: readonly number[];
  projectItemId: string | null;
  projectStatus: ProjectStatus | null;
  comments: readonly LiveComment[];
  commentsTruncated?: boolean;
  isClientErrorTriage?: boolean;
  /** Verified same-issue reviews from closed agent/issue-* PRs (preserves per-issue cr_pingpong across PR replacement). */
  historicalPrReviews?: readonly LiveReview[];
  /** True when open PR pagination truncated before proving this issue has no open agent PR. */
  openPrUnknown?: boolean;
  openPr: LivePrSnapshot | null;
}

export type ReconcileTrigger =
  | "issue.opened"
  | "issue.typed"
  | "issue.reopened"
  | "issue.closed"
  | "blocker.closed"
  | "project.moved_to_ready"
  | "operator.reset"
  | "operator.sendback"
  | "worker.pr_opened"
  | "worker.failed"
  | "pm.done"
  | "pm.failed"
  | "pr.opened"
  | "pr.enqueued"
  | "pr.dequeued"
  | "pr.conflict"
  | "pr.closed_unmerged"
  | "review.changes_requested"
  | "review.approved"
  | "check_suite"
  | "codeql.blocked"
  | "cron";

export type BridgeEffect =
  | {
      kind: "set-project-status";
      issueNumber: number;
      status: ProjectStatus;
      nodeId?: string | null;
      projectItemId?: string | null;
    }
  | {
      kind: "dispatch-worker";
      issueNumber: number;
      attempt: number;
      modelTier: "primary" | "slow";
      reason: string;
      idempotencyKey: string;
    }
  | {
      kind: "dispatch-pm";
      mode: "replenish" | "decompose" | "client-error";
      triggerIssue: number;
      idempotencyKey: string;
    }
  | {
      kind: "dispatch-review";
      prNumber: number;
      headSha: string;
      mode: "review" | "auto-merge";
      reason?: string;
      idempotencyKey: string;
    }
  | { kind: "add-label"; issueNumber: number; label: string }
  | { kind: "remove-label"; issueNumber: number; label: string }
  | { kind: "post-comment"; issueNumber: number; body: string; idempotencyKey: string }
  | {
      kind: "close-orphan-pr";
      issueNumber: number;
      prNumber: number;
      headRef: string;
      suppressComment?: boolean;
    };

export interface ReconcileResult {
  desiredStatus: ProjectStatus | null;
  effects: BridgeEffect[];
  reason: string;
  haltedReason?: HaltedReason;
}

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

export interface ClientErrorEngineStop {
  lastEngine: string | null;
  stopLine: string;
  abortKind: string | null;
  memoryBytes: number | null;
}

export interface ClientErrorBundle {
  version: string | null;
  sha: string | null;
}

export interface ClientErrorBrowser {
  name: string | null;
  version: string | null;
  os: string | null;
  arch: string | null;
  mobile: boolean | null;
}

export interface ClientErrorCapabilities {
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
}

export interface ClientErrorPayload {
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
}

export type ClientErrorVerdictKind =
  | "not_planned"
  | "will_fix_at_other_issues"
  | "ready_for_fix"
  | null;

export interface ClientErrorBridgeResult {
  ok: boolean;
  action:
    | "invalid-payload"
    | "kill-switch"
    | "rate-limited"
    | "dedup-search-failed"
    | "error"
    | "created"
    | "refiled-regression"
    | "updated-stats"
    | "deduped-github"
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
}
