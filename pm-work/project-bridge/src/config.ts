import type { DispatchMode, ProjectStatus } from "./types.ts";

export const BRIDGE_VERSION = "v3-stateless" as const;

export const TRUSTED_OPERATOR_LOGINS = ["pycabbage"] as const;

export const BOT_LOGINS = {
  bridge: "oc-bridge-for-signature-studio[bot]",
  worker: "oc-worker-for-signature-studio[bot]",
  review: "oc-pm-for-signature-studio[bot]",
  dependabot: "dependabot[bot]",
} as const;

export const TRUSTED_TASK_AUTHOR_LOGINS = [
  ...TRUSTED_OPERATOR_LOGINS,
  BOT_LOGINS.worker,
  BOT_LOGINS.review,
] as const;

export const FSM_THRESHOLDS = {
  maxIdenticalFailures: 4,
  maxIdenticalInfraFailures: 8,
  maxSubstantiveFailures: 12,
  maxChangesRequestedShas: 10,
  maxDecomposeRequests: 3,
  maxPmDecomposed: 3,
  decomposeCadence: 3,
  staleRecoveryMs: 180 * 60_000,
  pmActiveWindowMs: 45 * 60_000,
  infraRetryBackoffMs: 60_000,
  mergeConflictCooldownMs: 5 * 60_000,
  autoMergeRecheckCooldownMs: 120_000,
  autoMergeRetryAfterMs: 5 * 60_000,
  maxAutoMergeRechecksPerSha: 4,
  reviewEnsureGraceMs: 3 * 60_000,
  maxReviewEnsurePerSha: 2,
  /** #1378: at most one same-SHA dependabot-ci (4x E2E) retry (2 total dispatches max); otherwise gate-only re-check. */
  dependabotCiRetryCooldownMs: 6 * 60 * 60_000,
  maxDependabotCiDispatchesPerSha: 2,
  maxClientErrorRedrives: 2,
  clientErrorRedriveCooldownMs: 60_000,
  maxMqRecheckPerSha: 1,
} as const;

export const CRON_LIMITS = {
  maxScheduledSubrequests: 40,
  maxActionsPerTick: 12,
  maxDeadRecoveriesPerTick: 8,
  maxDependabotSweepPerTick: 3,
  maxOpenIssuePages: 3,
  maxOpenPrPages: 2,
  maxClosedIssuePages: 3,
} as const;

export const DEFAULT_DISPATCH_MODE: DispatchMode = "comment-router";

export const BRIDGE_CONFIG = {
  owner: "signature-studio",
  repo: "signature-studio",
  repoFull: "signature-studio/signature-studio",
  apiBase: "https://api.github.com",
  projectId: "PVT_kwDOFElKxM4Bsk_I",
  statusFieldId: "PVTSSF_lADOFElKxM4Bsk_Izhqygbw",
  statusOptions: {
    Backlog: "f75ad846",
    Ready: "61e4505c",
    "In progress": "47fc9ee4",
    "In review": "df73e18b",
    Done: "98236657",
  } satisfies Record<ProjectStatus, string>,
  killSwitchKey: "agent_kill_switch",
  clientErrorMarkerPrefix: "<!-- project-bridge:client-error ",
  clientErrorTriageMarker: "<!-- harness-v3:client-error-triage -->",
  clientErrorStatsStart: "<!-- project-bridge:client-error-stats:start -->",
  clientErrorStatsEnd: "<!-- project-bridge:client-error-stats:end -->",
  clientErrorMergedPrefix: "<!-- project-bridge:client-error-merged ",
  clientErrorDuplicatePrefix: "<!-- project-bridge:client-error-duplicate ",
  clientErrorRedriveExhaustedMarker: "<!-- harness-v3:client-error:redrive-exhausted -->",
  dispatchMarkerPrefix: "<!-- harness-v3:dispatch ",
  reportMarkerPrefix: "<!-- harness-v3:report ",
  haltMarkerPrefix: "<!-- harness-v3:halt ",
  resetMarkerPrefix: "<!-- harness-v3:reset ",
  deferredPrFixMarkerPrefix: "<!-- harness-v3:deferred-pr-fix ",
  orphanPrClosedPrefix: "<!-- harness-v3:orphan-pr-closed ",
  unblockRetryDelayedPrefix: "<!-- harness-v3:unblock-retry-delayed ",
  agentBranchPrefix: "agent/issue-",
  dependabotBranchPrefix: "dependabot/",
  needsOwnerLabel: "needs-owner",
  requiredTier0CheckName: "Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)",
  llmReviewCheckName: "LLM Code Review",
  nonBlockingCheckPrefixes: ["Deploy PR Worker Preview", "Auto-Merge Gate"],
} as const;

/** L-110/L-120: strict path allowlist for automated Dependabot PRs (no locked/workflow files). */
export const DEPENDABOT_ALLOWED_FILE_RE =
  /^(?:app\/package(?:-lock)?\.json|lift\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/)*Cargo\.(?:toml|lock))$/;

export const isTrustedOperator = (login: unknown): login is string =>
  typeof login === "string" && (TRUSTED_OPERATOR_LOGINS as readonly string[]).includes(login);

export const isTrustedTaskAuthor = (login: unknown): login is string =>
  typeof login === "string" && (TRUSTED_TASK_AUTHOR_LOGINS as readonly string[]).includes(login);

export const isNonBlockingCheckName = (name: unknown): boolean =>
  typeof name === "string" &&
  BRIDGE_CONFIG.nonBlockingCheckPrefixes.some((prefix) => name.startsWith(prefix));

export const parseAgentIssueNumber = (ref: unknown): number | null => {
  if (typeof ref !== "string" || !ref.startsWith(BRIDGE_CONFIG.agentBranchPrefix)) return null;
  const suffix = ref.slice(BRIDGE_CONFIG.agentBranchPrefix.length);
  return /^[1-9]\d*$/.test(suffix) ? Number.parseInt(suffix, 10) : null;
};

export const parseBlockedByFromBody = (body: unknown): number[] => {
  if (typeof body !== "string" || !body) return [];
  const found = new Set<number>();
  for (const match of body.matchAll(
    /(?:blocked[ \t]+by|depends[ \t]+on)[ \t]*:?[ \t]*(#[1-9]\d*(?:[ \t,]+#[1-9]\d*)*)/gi,
  )) {
    const chunk = match[1] ?? "";
    for (const numMatch of chunk.matchAll(/#([1-9]\d*)/g)) {
      const n = Number(numMatch[1]);
      if (Number.isInteger(n) && n > 0) found.add(n);
    }
  }
  return [...found].sort((a, b) => a - b);
};

export const parseProjectStatusName = (raw: unknown): ProjectStatus | null => {
  switch (raw) {
    case "Backlog":
    case "Ready":
    case "In progress":
    case "In review":
    case "Done":
      return raw;
    default:
      return null;
  }
};

export const resolveDispatchMode = (raw: unknown): DispatchMode => {
  if (raw === undefined || raw === null || raw === "" || raw === "comment-router") {
    return DEFAULT_DISPATCH_MODE;
  }
  const label = typeof raw === "string" ? raw : JSON.stringify(raw);
  throw new Error(
    `Unsupported DISPATCH_MODE "${label}": Harness V3 workflows support only "comment-router" (ADR-008/ADR-011)`,
  );
};
