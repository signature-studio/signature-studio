export type IssueState = "Backlog" | "Ready" | "Running" | "InReview" | "Done" | "Halted";

export type ProjectStatus = "Backlog" | "Ready" | "In progress" | "In review" | "Done";

export type ModelTier = "primary" | "slow_pending" | "slow_used";

export type HaltedReason =
  | "identical_failure"
  | "substantive_cap"
  | "cr_pingpong"
  | "needs_owner"
  | "spec_invalid"
  | "infra_loop"
  | null;

export type DispatchMode = "comment-router";

export type DependabotState = "Pending" | "Running" | "Approved" | "Disarmed" | "Merged";

export interface IssueRecord {
  issueNumber: number;
  nodeId: string | null;
  state: IssueState;
  isTask: boolean;
  authorTrusted: boolean;
  attemptCount: number;
  substantiveFailures: number;
  lastFailureSignature: string | null;
  consecutiveIdenticalFailures: number;
  lastInfraSignature: string | null;
  consecutiveInfraFailures: number;
  changesRequestedShas: string[];
  decomposeRequestCount: number;
  pmDecomposedCount: number;
  modelTier: ModelTier;
  activePrNumber: number | null;
  activePrSha: string | null;
  activeRunId: number | null;
  leaseExpiresAt: number | null;
  blockedBy: number[];
  haltedReason: HaltedReason;
  updatedAt: number;
}

export interface PrRecord {
  prNumber: number;
  headSha: string;
  state: DependabotState;
  dispatchedSha: string | null;
  lastRecheckAt: number | null;
  updatedAt: number;
}

export type WorkerFailureStage = "infra" | "spec" | "agent" | "judge" | "diff-review" | "open-pr";

export interface QueuedAgentPrRef {
  prNumber: number;
  headSha: string;
}

export interface LiveBlockedDependent {
  issueNumber: number;
  nodeId: string | null;
  isOpen: boolean;
  isTask: boolean;
  authorTrusted: boolean;
  hasNeedsOwnerLabel: boolean;
  /** Open blockers discovered on GitHub (native open blockedBy unioned with body-text blockers). */
  openBlockedBy: number[];
  /** Blocker issue numbers GitHub confirmed are CLOSED (always includes the closed trigger issue). */
  closedBlockedBy?: number[];
  /** True when returned by GitHub's native `blocking` connection on the closed issue. */
  fromNativeBlocking: boolean;
  failClosed?: boolean;
  /** Live open same-repo PR for `agent/issue-<N>` currently queued in GitHub Merge Queue. */
  queuedPr?: QueuedAgentPrRef | null;
}

export type TransitionEvent =
  | {
      type: "issue.opened" | "issue.typed" | "issue.reopened";
      isTask: boolean;
      authorTrusted: boolean;
      blockedBy: number[];
      nodeId?: string | null;
      killSwitch: boolean;
    }
  | {
      type: "blocker.closed";
      blockerNumber: number;
      liveOpenBlockedBy?: number[];
      liveClosedBlockedBy?: number[];
      fromNativeBlocking: boolean;
      hasNeedsOwnerLabel?: boolean;
      isTask?: boolean;
      authorTrusted?: boolean;
      nodeId?: string | null;
      queuedPr?: QueuedAgentPrRef | null;
      killSwitch: boolean;
    }
  | { type: "project.moved_to_ready"; senderTrusted: boolean; killSwitch: boolean }
  | { type: "operator.reset"; senderTrusted: boolean; killSwitch: boolean }
  | { type: "operator.sendback"; senderTrusted: boolean; killSwitch: boolean }
  | { type: "dispatch.launch"; killSwitch: boolean }
  | { type: "worker.pr_opened"; prNumber: number; headSha?: string | null; attempt?: number | null }
  | { type: "pr.enqueued"; prNumber: number; headSha: string }
  | {
      type: "worker.failed";
      stage: WorkerFailureStage;
      summary: string;
      attempt?: number | null;
      runId?: number | null;
      queuedPr?: QueuedAgentPrRef | null;
      killSwitch: boolean;
    }
  | { type: "pm.done"; prereqNumbers?: number[]; killSwitch: boolean }
  | { type: "pm.failed"; summary?: string; killSwitch: boolean }
  | { type: "cron.lease_expired"; killSwitch: boolean }
  | { type: "review.changes_requested"; headSha: string; killSwitch: boolean }
  | { type: "ci.failed"; headSha: string; checkName: string; killSwitch: boolean }
  | {
      type: "pr.dequeued";
      reason: string | null;
      headSha?: string | null;
      dirty?: boolean;
      allRequiredGreen?: boolean;
      pmApproved?: boolean;
      priorMqRecheckCount?: number;
      suppressDispatch?: boolean;
      killSwitch: boolean;
    }
  | {
      type: "pr.conflict";
      headSha?: string | null;
      suppressDispatch?: boolean;
      killSwitch: boolean;
    }
  | {
      type: "check_suite.succeeded";
      headSha: string;
      allRequiredGreen: boolean;
      pmApproved: boolean;
      killSwitch: boolean;
    }
  | {
      type: "review.approved";
      headSha: string;
      allRequiredGreen: boolean;
      suppressDispatch?: boolean;
      killSwitch: boolean;
    }
  | { type: "pr.closed_unmerged"; issueOpen: boolean; killSwitch: boolean }
  | {
      type: "issue.closed";
      stateReason: string | null;
      liveDependents?: LiveBlockedDependent[];
      unblockRetryNeeded?: boolean;
      killSwitch: boolean;
    }
  | { type: "pm.decomposed"; prereqNumbers: number[]; killSwitch: boolean };

export type TransitionEffect =
  | {
      kind: "set-project-status";
      issueNumber: number;
      status: ProjectStatus;
      nodeId?: string | null;
    }
  | {
      kind: "dispatch-worker";
      issueNumber: number;
      attempt: number;
      modelTier: "primary" | "slow";
      reason: string;
      idempotencyKey: string;
    }
  | { kind: "schedule-retry-alarm"; issueNumber: number; runAt: number; reason: string }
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
      mode: "review" | "auto-merge-recheck";
      idempotencyKey: string;
    }
  | { kind: "add-label"; issueNumber: number; label: string }
  | { kind: "post-comment"; issueNumber: number; body: string; idempotencyKey: string }
  | { kind: "unblock-dependents"; closedIssue: number }
  | {
      kind: "defer-review-recheck";
      issueNumber: number;
      prNumber: number;
      headSha: string;
      notBefore?: number;
    };

export interface TransitionResult {
  next: IssueRecord;
  effects: TransitionEffect[];
}

export interface ReadOnlyKv {
  get(key: string): Promise<string | null>;
}

export interface KillSwitchResumeState {
  lastSeen: "on" | "off";
  resumePending: boolean;
  resumeTicks: number;
  unprocessedCount?: number;
  updatedAt: string;
}

export interface Env {
  GITHUB_APP_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  BRIDGE_INTERNAL_SECRET?: string;
  DISPATCH_MODE?: DispatchMode;
  KILL_SWITCH_KV?: ReadOnlyKv;
  BRIDGE_STATE_KV?: KVNamespace;
  BRIDGE_STATE_DO?: DurableObjectNamespace;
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

export interface ClientErrorKvState {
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
  pmDispatched?: boolean;
}

export interface ClientErrorBridgeResult {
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
}
