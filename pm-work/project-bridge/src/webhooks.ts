import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  FSM_THRESHOLDS,
  isTrustedOperator,
  isTrustedTaskAuthor,
  parseAgentIssueNumber,
} from "./config.ts";
import { extractClientErrorFingerprint } from "./client-error.ts";
import type { TransitionEvent } from "./types.ts";

export type WebhookPayload = Record<string, unknown>;

export type NormalizedWebhook =
  | {
      kind: "issue-event";
      issueNumber: number;
      event: TransitionEvent;
      idempotencyKey?: string;
      cooldown?: { key: string; ms: number };
      closedClientError?: {
        fingerprint: string;
        issueNumber: number;
        body: string;
        stateReason: string | null;
        closedAt: string | null;
      };
      orphanPrCheck?: {
        prNumber: number;
        headRef: string;
      };
    }
  | {
      kind: "project-event";
      contentNodeId: string;
      targetStatus: "Ready" | "In progress";
      senderTrusted: boolean;
      killSwitch: boolean;
    }
  | {
      kind: "check-suite-agent";
      issueNumber: number;
      prNumber: number;
      headSha: string;
      conclusion: string;
      killSwitch: boolean;
    }
  | {
      kind: "review-approved-agent";
      issueNumber: number;
      prNumber: number;
      headSha: string;
      killSwitch: boolean;
    }
  | {
      kind: "agent-pr-dequeued";
      issueNumber: number;
      prNumber: number;
      headSha: string;
      reason: string | null;
      dirty: boolean;
      idempotencyKey?: string;
      killSwitch: boolean;
    }
  | {
      kind: "agent-pr-merged";
      issueNumber: number;
      prNumber: number;
      headSha: string;
      killSwitch: boolean;
    }
  | {
      kind: "dependabot";
      mode: "run" | "recheck" | "dequeued" | "disarm" | "verify-failure";
      prNumber: number;
      headSha: string;
      conclusion?: string;
    }
  | {
      kind: "client-error-redrive";
      issueNumber: number;
      rearm: boolean;
      killSwitch: boolean;
    }
  | { kind: "push-main"; headSha: string }
  | { kind: "ignore"; reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asNum = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;

export const verifyHmacSha256 = async (
  secret: string | undefined,
  rawBody: string,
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
  return crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(rawBody));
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

const isResetCommand = (body: string): boolean =>
  /(?:^|\s)@oc-bridge\s+reset(?:\s|$)/i.test(body.trim());

const WORKER_REPORT_RE = /^<!-- harness-v3:report (\{[^\r\n]+\}) -->/;
const RESTACK_CONFLICT_RE = /^<!--\s*harness-v3:restack-conflict\s+pr=#([1-9]\d*)\s*-->/i;
const CODEQL_BLOCKED_RE =
  /^<!--\s*harness-v3:codeql-blocked\s+pr=#([1-9]\d*)\s+sha=([0-9a-f]{40})\s*-->/i;
const CLIENT_ERROR_DRAIN_RE = /^<!--\s*harness-v3:client-error-drain(?:\s+(rearm))?\s*-->/i;
const WORKER_FAILURE_STAGES = new Set(["infra", "agent", "judge", "diff-review", "open-pr"]);
const DEPENDABOT_FATAL_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);
const DEPENDABOT_VERIFY_FAILURE_CONCLUSIONS = new Set(["cancelled", "stale"]);
const DEPENDABOT_RECHECK_CONCLUSIONS = new Set(["success", "neutral"]);

/**
 * Strictly parses the single canonical Harness V3 report contract (#1264, docs/HARNESS_V3.md §5).
 * Never accepts raw TransitionEvent objects or caller-supplied trust/killSwitch flags.
 */
export const parseStructuredReport = (
  raw: unknown,
  fallbackIssue: number | null,
  killSwitch: boolean,
): { issueNumber: number; event: TransitionEvent; idempotencyKey?: string } | null => {
  if (!isRecord(raw)) return null;
  const reportedIssue = asNum(raw.issue);
  if (fallbackIssue !== null && reportedIssue !== null && reportedIssue !== fallbackIssue) {
    return null;
  }
  const issueNumber = reportedIssue ?? fallbackIssue;
  if (!issueNumber) return null;

  const idempotencyKey = asStr(raw.idempotency_key) ?? undefined;
  const runId = asNum(raw.run_id);
  const attempt = asNum(raw.attempt);
  const reportKeyBase = idempotencyKey
    ? runId !== null
      ? `report:${idempotencyKey}:run-${runId}`
      : `report:${idempotencyKey}`
    : undefined;
  const kind = asStr(raw.event);
  if (!kind) return null;

  if (kind === "worker.failed") {
    const stage = asStr(raw.stage);
    const summary = asStr(raw.signature);
    if (!stage || !WORKER_FAILURE_STAGES.has(stage) || !summary) return null;
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:failed` : undefined,
      event: {
        type: "worker.failed",
        stage: stage as "infra" | "agent" | "judge" | "diff-review" | "open-pr",
        summary,
        attempt,
        runId,
        killSwitch,
      },
    };
  }
  if (kind === "worker.pr_opened") {
    const prNumber = asNum(raw.pr);
    const headSha = asStr(raw.head_sha);
    if (!prNumber) return null;
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:pr-${prNumber}` : undefined,
      event: { type: "worker.pr_opened", prNumber, headSha, attempt },
    };
  }
  if (kind === "pm.done" || kind === "pm.decomposed") {
    const prereqs = Array.isArray(raw.prereqs)
      ? raw.prereqs.filter(
          (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0,
        )
      : [];
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:pm-done` : undefined,
      event:
        kind === "pm.decomposed"
          ? { type: "pm.decomposed", prereqNumbers: prereqs, killSwitch }
          : { type: "pm.done", prereqNumbers: prereqs, killSwitch },
    };
  }
  if (kind === "pm.failed") {
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:pm-failed` : undefined,
      event: { type: "pm.failed", summary: asStr(raw.signature) ?? undefined, killSwitch },
    };
  }
  return null;
};

const parseWorkerReportComment = (
  body: string,
  issueNumber: number,
  killSwitch: boolean,
): { event: TransitionEvent; idempotencyKey?: string } | null => {
  const match = WORKER_REPORT_RE.exec(body.trimStart());
  if (!match?.[1]) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const parsed = parseStructuredReport(raw, issueNumber, killSwitch);
  return parsed ? { event: parsed.event, idempotencyKey: parsed.idempotencyKey } : null;
};

export const normalizeWebhook = (
  eventName: string,
  payload: WebhookPayload,
  killSwitch: boolean,
  deliveryId = "",
): NormalizedWebhook => {
  const repoFull = isRecord(payload.repository) ? asStr(payload.repository.full_name) : null;
  if (repoFull !== null && repoFull !== BRIDGE_CONFIG.repoFull) {
    return { kind: "ignore", reason: "wrong-repo" };
  }
  const action = asStr(payload.action);
  const senderLogin = isRecord(payload.sender) ? asStr(payload.sender.login) : null;

  switch (eventName) {
    case "issues": {
      const issue = isRecord(payload.issue) ? payload.issue : null;
      const issueNumber = issue ? asNum(issue.number) : null;
      if (!issue || !issueNumber || issue.pull_request) {
        return { kind: "ignore", reason: "not-an-issue" };
      }
      const authorLogin = isRecord(issue.user) ? asStr(issue.user.login) : null;
      const issueType = isRecord(issue.type) ? asStr(issue.type.name) : null;
      const nodeId = asStr(issue.node_id);
      const body = asStr(issue.body) ?? "";

      if (action === "opened" || action === "typed" || action === "reopened") {
        const issueState = asStr(issue.state);
        if (issueState !== null && issueState.toLowerCase() !== "open") {
          return { kind: "ignore", reason: "issue-not-open" };
        }
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          event: {
            type:
              action === "opened"
                ? "issue.opened"
                : action === "reopened"
                  ? "issue.reopened"
                  : "issue.typed",
            isTask: issueType === "Task",
            authorTrusted: isTrustedTaskAuthor(authorLogin),
            blockedBy: parseBlockedByFromBody(body),
            nodeId,
            killSwitch,
          },
        };
      }
      if (action === "closed") {
        const stateReason = asStr(issue.state_reason);
        const closedAt = asStr(issue.closed_at);
        const fp = authorLogin === BOT_LOGINS.bridge ? extractClientErrorFingerprint(body) : null;
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          event: { type: "issue.closed", stateReason, killSwitch },
          ...(fp
            ? { closedClientError: { fingerprint: fp, issueNumber, body, stateReason, closedAt } }
            : {}),
        };
      }
      return { kind: "ignore", reason: `issues:${action ?? "none"}` };
    }

    case "issue_comment": {
      if (action !== "created") return { kind: "ignore", reason: "comment-not-created" };
      const issue = isRecord(payload.issue) ? payload.issue : null;
      const comment = isRecord(payload.comment) ? payload.comment : null;
      const issueNumber = issue ? asNum(issue.number) : null;
      const body = comment ? asStr(comment.body) : null;
      if (!issue || !issueNumber || !body || issue.pull_request || issue.state !== "open") {
        return { kind: "ignore", reason: "comment-ineligible" };
      }
      const senderType = isRecord(payload.sender) ? asStr(payload.sender.type) : null;
      if (senderLogin === BOT_LOGINS.worker && (senderType === null || senderType === "Bot")) {
        if (RESTACK_CONFLICT_RE.test(body.trimStart())) {
          return {
            kind: "issue-event",
            issueNumber,
            cooldown: {
              key: `conflict:${issueNumber}`,
              ms: FSM_THRESHOLDS.mergeConflictCooldownMs,
            },
            event: { type: "pr.conflict", headSha: null, killSwitch },
          };
        }
        const codeQlMatch = CODEQL_BLOCKED_RE.exec(body.trimStart());
        if (codeQlMatch?.[1] && codeQlMatch[2]) {
          const prNumber = Number.parseInt(codeQlMatch[1], 10);
          const headSha = codeQlMatch[2].toLowerCase();
          return {
            kind: "issue-event",
            issueNumber,
            idempotencyKey: `codeql-blocked:${prNumber}:${headSha}`,
            event: { type: "ci.failed", headSha, checkName: "CodeQL", killSwitch },
          };
        }
        const drainMatch = CLIENT_ERROR_DRAIN_RE.exec(body.trimStart());
        if (drainMatch) {
          return {
            kind: "client-error-redrive",
            issueNumber,
            rearm: Boolean(drainMatch[1]),
            killSwitch,
          };
        }
        const parsed = parseWorkerReportComment(body, issueNumber, killSwitch);
        if (!parsed) return { kind: "ignore", reason: "worker-comment-non-report" };
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey:
            parsed.idempotencyKey ?? (deliveryId ? `webhook:${deliveryId}` : undefined),
          event: parsed.event,
        };
      }
      if (!isTrustedOperator(senderLogin)) {
        return { kind: "ignore", reason: "untrusted-commenter" };
      }
      if (isResetCommand(body)) {
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          event: { type: "operator.reset", senderTrusted: true, killSwitch },
        };
      }
      return {
        kind: "issue-event",
        issueNumber,
        idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
        event: { type: "operator.sendback", senderTrusted: true, killSwitch },
      };
    }

    case "pull_request": {
      const pr = isRecord(payload.pull_request) ? payload.pull_request : null;
      const prNumber = pr ? asNum(pr.number) : null;
      const head = pr && isRecord(pr.head) ? pr.head : null;
      const base = pr && isRecord(pr.base) ? pr.base : null;
      const headRef = head ? asStr(head.ref) : null;
      const headSha = head ? asStr(head.sha) : null;
      const baseRef = base ? asStr(base.ref) : null;
      const headRepo = head && isRecord(head.repo) ? asStr(head.repo.full_name) : null;
      const baseRepo = base && isRecord(base.repo) ? asStr(base.repo.full_name) : null;
      const prAuthor = pr && isRecord(pr.user) ? asStr(pr.user.login) : null;
      if (!pr || !prNumber || !headRef || !headSha || !baseRef) {
        return { kind: "ignore", reason: "pr-ineligible" };
      }
      const sameRepo = headRepo === BRIDGE_CONFIG.repoFull && baseRepo === BRIDGE_CONFIG.repoFull;
      if (!sameRepo) return { kind: "ignore", reason: "fork-pr" };

      if (
        prAuthor === BOT_LOGINS.dependabot &&
        headRef.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix)
      ) {
        if (baseRef !== "main") return { kind: "ignore", reason: "dependabot-non-main-base" };
        if (action === "closed") return { kind: "dependabot", mode: "disarm", prNumber, headSha };
        if (action === "dequeued") {
          const reason = asStr(payload.reason);
          if (reason?.toUpperCase() === "MANUAL") {
            return { kind: "dependabot", mode: "disarm", prNumber, headSha };
          }
          return { kind: "dependabot", mode: "dequeued", prNumber, headSha };
        }
        if (
          action === "opened" ||
          action === "synchronize" ||
          action === "reopened" ||
          action === "ready_for_review"
        ) {
          return { kind: "dependabot", mode: "run", prNumber, headSha };
        }
        return { kind: "ignore", reason: `dependabot-pr:${action ?? "none"}` };
      }

      const issueNumber = parseAgentIssueNumber(headRef);
      const validAgentBase = baseRef === "main" || parseAgentIssueNumber(baseRef) !== null;
      if (!issueNumber || prAuthor !== BOT_LOGINS.worker || !validAgentBase) {
        return { kind: "ignore", reason: "non-agent-pr" };
      }
      if (
        action === "opened" ||
        action === "synchronize" ||
        action === "reopened" ||
        action === "ready_for_review"
      ) {
        const orphanPrCheck =
          action === "opened" || action === "reopened" ? { prNumber, headRef } : undefined;
        if (pr.draft === true) return { kind: "ignore", reason: "draft-pr" };
        if (pr.mergeable === false || asStr(pr.mergeable_state)?.toLowerCase() === "dirty") {
          return {
            kind: "issue-event",
            issueNumber,
            cooldown: {
              key: `conflict:${issueNumber}`,
              ms: FSM_THRESHOLDS.mergeConflictCooldownMs,
            },
            ...(orphanPrCheck ? { orphanPrCheck } : {}),
            event: { type: "pr.conflict", headSha, killSwitch },
          };
        }
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          ...(orphanPrCheck ? { orphanPrCheck } : {}),
          event: { type: "worker.pr_opened", prNumber, headSha },
        };
      }
      if (action === "dequeued") {
        const dirty =
          pr.mergeable === false || asStr(pr.mergeable_state)?.toLowerCase() === "dirty";
        return {
          kind: "agent-pr-dequeued",
          issueNumber,
          prNumber,
          headSha,
          reason: asStr(payload.reason),
          dirty,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          killSwitch,
        };
      }
      if (action === "closed" && pr.merged === true) {
        return { kind: "agent-pr-merged", issueNumber, prNumber, headSha, killSwitch };
      }
      if (action === "closed" && pr.merged === false) {
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          event: { type: "pr.closed_unmerged", issueOpen: false, killSwitch },
        };
      }
      return { kind: "ignore", reason: `agent-pr:${action ?? "none"}` };
    }

    case "pull_request_review": {
      if (action !== "submitted") return { kind: "ignore", reason: "review-not-submitted" };
      const review = isRecord(payload.review) ? payload.review : null;
      const pr = isRecord(payload.pull_request) ? payload.pull_request : null;
      const reviewer = review && isRecord(review.user) ? asStr(review.user.login) : null;
      const reviewState = review ? asStr(review.state)?.toLowerCase() : null;
      const head = pr && isRecord(pr.head) ? pr.head : null;
      const headRef = head ? asStr(head.ref) : null;
      const headSha = asStr(review?.commit_id) ?? (head ? asStr(head.sha) : null);
      const issueNumber = parseAgentIssueNumber(headRef);
      if (reviewer !== BOT_LOGINS.review || !issueNumber || !headSha) {
        return { kind: "ignore", reason: "review-ineligible" };
      }
      if (reviewState === "changes_requested") {
        return {
          kind: "issue-event",
          issueNumber,
          idempotencyKey: deliveryId ? `webhook:${deliveryId}` : undefined,
          event: { type: "review.changes_requested", headSha, killSwitch },
        };
      }
      if (reviewState === "approved") {
        const prNumber = pr ? asNum(pr.number) : null;
        if (!prNumber) return { kind: "ignore", reason: "review-missing-pr-number" };
        return {
          kind: "review-approved-agent",
          issueNumber,
          prNumber,
          headSha,
          killSwitch,
        };
      }
      return { kind: "ignore", reason: `review:${reviewState ?? "none"}` };
    }

    case "check_suite": {
      if (action !== "completed") return { kind: "ignore", reason: "check-suite-not-completed" };
      const suite = isRecord(payload.check_suite) ? payload.check_suite : null;
      const headSha = suite ? asStr(suite.head_sha) : null;
      const conclusion = suite ? asStr(suite.conclusion) : null;
      const pulls = suite && Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
      const firstPr = pulls.find(isRecord);
      const prNumber = firstPr ? asNum(firstPr.number) : null;
      const headBranch =
        (firstPr && isRecord(firstPr.head) ? asStr(firstPr.head.ref) : null) ??
        (suite ? asStr(suite.head_branch) : null);
      if (!headSha || !conclusion || !prNumber || !headBranch) {
        return { kind: "ignore", reason: "check-suite-missing-pr" };
      }
      if (headBranch.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix)) {
        const lowerConclusion = conclusion.toLowerCase();
        if (DEPENDABOT_FATAL_CONCLUSIONS.has(lowerConclusion)) {
          return {
            kind: "dependabot",
            mode: "disarm",
            prNumber,
            headSha,
            conclusion: lowerConclusion,
          };
        }
        if (DEPENDABOT_VERIFY_FAILURE_CONCLUSIONS.has(lowerConclusion)) {
          return {
            kind: "dependabot",
            mode: "verify-failure",
            prNumber,
            headSha,
            conclusion: lowerConclusion,
          };
        }
        if (DEPENDABOT_RECHECK_CONCLUSIONS.has(lowerConclusion)) {
          return {
            kind: "dependabot",
            mode: "recheck",
            prNumber,
            headSha,
            conclusion: lowerConclusion,
          };
        }
        return { kind: "ignore", reason: `dependabot-check-suite:${lowerConclusion}` };
      }
      const issueNumber = parseAgentIssueNumber(headBranch);
      if (!issueNumber) return { kind: "ignore", reason: "check-suite-non-agent" };
      return { kind: "check-suite-agent", issueNumber, prNumber, headSha, conclusion, killSwitch };
    }

    case "projects_v2_item": {
      if (action !== "edited" || senderLogin === BOT_LOGINS.bridge) {
        return { kind: "ignore", reason: "project-ignored" };
      }
      const item = isRecord(payload.projects_v2_item) ? payload.projects_v2_item : null;
      const changes = isRecord(payload.changes) ? payload.changes : null;
      const fieldVal = changes && isRecord(changes.field_value) ? changes.field_value : null;
      const toObj = fieldVal && isRecord(fieldVal.to) ? fieldVal.to : null;
      const fromObj = fieldVal && isRecord(fieldVal.from) ? fieldVal.from : null;
      if (
        !item ||
        asStr(item.project_node_id) !== BRIDGE_CONFIG.projectId ||
        asStr(item.content_type) !== "Issue" ||
        item.archived_at !== null ||
        asStr(fieldVal?.field_node_id) !== BRIDGE_CONFIG.statusFieldId
      ) {
        return { kind: "ignore", reason: "project-field-mismatch" };
      }
      const toId = asStr(toObj?.id);
      const fromId = asStr(fromObj?.id);
      const contentNodeId = asStr(item.content_node_id);
      if (!contentNodeId || !toId || toId === fromId) {
        return { kind: "ignore", reason: "project-no-change" };
      }
      if (toId === BRIDGE_CONFIG.statusOptions.Ready) {
        return {
          kind: "project-event",
          contentNodeId,
          targetStatus: "Ready",
          senderTrusted: isTrustedOperator(senderLogin),
          killSwitch,
        };
      }
      if (toId === BRIDGE_CONFIG.statusOptions["In progress"]) {
        return {
          kind: "project-event",
          contentNodeId,
          targetStatus: "In progress",
          senderTrusted: isTrustedOperator(senderLogin),
          killSwitch,
        };
      }
      return { kind: "ignore", reason: "project-other-status" };
    }

    case "push": {
      const ref = asStr(payload.ref);
      const after = asStr(payload.after);
      if (ref === "refs/heads/main" && after) return { kind: "push-main", headSha: after };
      return { kind: "ignore", reason: "push-non-main" };
    }

    default:
      return { kind: "ignore", reason: `unsupported:${eventName}` };
  }
};
