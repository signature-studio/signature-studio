import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  isTrustedOperator,
  isTrustedTaskAuthor,
  parseAgentIssueNumber,
} from "./config.ts";
import type { LiveComment, LiveReview, ReconcileTrigger, WorkerFailureStage } from "./types.ts";

export type WebhookPayload = Record<string, unknown>;

export type NormalizedWebhook =
  | {
      kind: "reconcile-issue";
      issueNumber: number;
      trigger: ReconcileTrigger;
      authorTrusted?: boolean;
      senderTrusted?: boolean;
      dequeueReason?: string | null;
      deliveryId?: string;
      prNumber?: number;
      headSha?: string;
      inspectRestChecks?: boolean;
      incomingComment?: LiveComment;
      incomingReview?: LiveReview;
      releaseDependabot?: boolean;
    }
  | {
      kind: "project-event";
      contentNodeId: string;
      trigger: "project.moved_to_ready" | "operator.sendback";
      senderTrusted: boolean;
    }
  | {
      kind: "agent-pr-merged";
      issueNumber: number;
      prNumber: number;
      headSha: string;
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

const isResetCommand = (body: string): boolean =>
  /(?:^|\s)@oc-bridge\s+reset(?:\s|$)/i.test(body.trim());

const WORKER_REPORT_RE = /^<!-- harness-v3:report (\{[^\r\n]+\}) -->/;
const RESTACK_CONFLICT_RE = /^<!--\s*harness-v3:restack-conflict\s+pr=#([1-9]\d*)\s*-->/i;
const CODEQL_BLOCKED_RE =
  /^<!--\s*harness-v3:codeql-blocked\s+pr=#([1-9]\d*)\s+sha=([0-9a-f]{40})\s*-->/i;
const CLIENT_ERROR_DRAIN_RE = /^<!--\s*harness-v3:client-error-drain(?:\s+(rearm))?\s*-->/i;
const WORKER_FAILURE_STAGES = new Set<string>([
  "infra",
  "spec",
  "agent",
  "judge",
  "diff-review",
  "open-pr",
]);
const DEPENDABOT_FATAL_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);
const DEPENDABOT_VERIFY_FAILURE_CONCLUSIONS = new Set(["cancelled", "stale"]);
const DEPENDABOT_RECHECK_CONCLUSIONS = new Set(["success", "neutral"]);

export interface ParsedStructuredReport {
  issueNumber: number;
  event:
    | {
        type: "worker.failed";
        stage: WorkerFailureStage;
        summary: string;
        attempt: number | null;
        runId: number | null;
      }
    | {
        type: "worker.pr_opened";
        prNumber: number;
        headSha: string | null;
        attempt: number | null;
      }
    | { type: "pm.done"; prereqNumbers: number[] }
    | { type: "pm.failed"; summary?: string };
  idempotencyKey?: string;
}

/**
 * Strictly parses the canonical Harness V3 report contract (#1264, docs/HARNESS_V3.md §5).
 */
export const parseStructuredReport = (
  raw: unknown,
  fallbackIssue: number | null,
): ParsedStructuredReport | null => {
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
        stage: stage as WorkerFailureStage,
        summary,
        attempt,
        runId,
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
  if (kind === "pm.done") {
    const prereqs = Array.isArray(raw.prereqs)
      ? raw.prereqs.filter(
          (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0,
        )
      : [];
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:pm-done` : undefined,
      event: { type: "pm.done", prereqNumbers: prereqs },
    };
  }
  if (kind === "pm.failed") {
    return {
      issueNumber,
      idempotencyKey: reportKeyBase ? `${reportKeyBase}:pm-failed` : undefined,
      event: { type: "pm.failed", summary: asStr(raw.signature) ?? undefined },
    };
  }
  return null;
};

const parseWorkerReportComment = (
  body: string,
  issueNumber: number,
): ParsedStructuredReport | null => {
  const match = WORKER_REPORT_RE.exec(body.trimStart());
  if (!match?.[1]) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]);
  } catch {
    return null;
  }
  return parseStructuredReport(raw, issueNumber);
};

const commentTsMs = (comment: Record<string, unknown>, nowMs: number): number => {
  const raw = asStr(comment.created_at);
  if (!raw) return nowMs;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? nowMs : ms;
};

export const normalizeWebhook = (
  eventName: string,
  payload: WebhookPayload,
  nowMs = Date.now(),
  deliveryId?: string,
): NormalizedWebhook => {
  const repoFull = isRecord(payload.repository) ? asStr(payload.repository.full_name) : null;
  if (repoFull !== null && repoFull !== BRIDGE_CONFIG.repoFull) {
    return { kind: "ignore", reason: "wrong-repo" };
  }
  const action = asStr(payload.action);
  const senderLogin = isRecord(payload.sender) ? asStr(payload.sender.login) : null;
  const cleanDelivery = deliveryId?.trim() || undefined;

  switch (eventName) {
    case "issues": {
      const issue = isRecord(payload.issue) ? payload.issue : null;
      const issueNumber = issue ? asNum(issue.number) : null;
      if (!issue || !issueNumber || issue.pull_request) {
        return { kind: "ignore", reason: "not-an-issue" };
      }
      if (action === "opened" || action === "typed" || action === "reopened") {
        const issueState = asStr(issue.state);
        if (issueState !== null && issueState.toLowerCase() !== "open") {
          return { kind: "ignore", reason: "issue-not-open" };
        }
        const authorLogin = isRecord(issue.user) ? asStr(issue.user.login) : null;
        return {
          kind: "reconcile-issue",
          issueNumber,
          authorTrusted: isTrustedTaskAuthor(authorLogin),
          trigger:
            action === "opened"
              ? "issue.opened"
              : action === "reopened"
                ? "issue.reopened"
                : "issue.typed",
        };
      }
      if (action === "closed") {
        return { kind: "reconcile-issue", issueNumber, trigger: "issue.closed" };
      }
      return { kind: "ignore", reason: `issues:${action ?? "none"}` };
    }

    case "issue_comment": {
      if (action !== "created") return { kind: "ignore", reason: "comment-not-created" };
      const issue = isRecord(payload.issue) ? payload.issue : null;
      const comment = isRecord(payload.comment) ? payload.comment : null;
      const issueNumber = issue ? asNum(issue.number) : null;
      const body = comment ? asStr(comment.body) : null;
      if (
        !issue ||
        !comment ||
        !issueNumber ||
        !body ||
        issue.pull_request ||
        issue.state !== "open"
      ) {
        return { kind: "ignore", reason: "comment-ineligible" };
      }
      const senderType = isRecord(payload.sender) ? asStr(payload.sender.type) : null;
      const incomingComment: LiveComment = {
        authorLogin: senderLogin,
        authorType: senderType,
        body,
        createdAtMs: commentTsMs(comment, nowMs),
      };

      if (senderLogin === BOT_LOGINS.worker && (senderType === null || senderType === "Bot")) {
        if (RESTACK_CONFLICT_RE.test(body.trimStart())) {
          return {
            kind: "reconcile-issue",
            issueNumber,
            trigger: "pr.conflict",
            incomingComment,
          };
        }
        const codeQlMatch = CODEQL_BLOCKED_RE.exec(body.trimStart());
        if (codeQlMatch?.[1] && codeQlMatch[2]) {
          return {
            kind: "reconcile-issue",
            issueNumber,
            trigger: "codeql.blocked",
            prNumber: Number.parseInt(codeQlMatch[1], 10),
            headSha: codeQlMatch[2].toLowerCase(),
            incomingComment,
          };
        }
        const drainMatch = CLIENT_ERROR_DRAIN_RE.exec(body.trimStart());
        if (drainMatch) {
          return {
            kind: "client-error-redrive",
            issueNumber,
            rearm: Boolean(drainMatch[1]),
          };
        }
        const parsed = parseWorkerReportComment(body, issueNumber);
        if (!parsed) return { kind: "ignore", reason: "worker-comment-non-report" };
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: parsed.event.type,
          incomingComment,
        };
      }
      if (!isTrustedOperator(senderLogin)) {
        return { kind: "ignore", reason: "untrusted-commenter" };
      }
      return {
        kind: "reconcile-issue",
        issueNumber,
        trigger: isResetCommand(body) ? "operator.reset" : "operator.sendback",
        senderTrusted: true,
        incomingComment,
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
        if (pr.draft === true) return { kind: "ignore", reason: "draft-pr" };
        const dirty =
          pr.mergeable === false || asStr(pr.mergeable_state)?.toLowerCase() === "dirty";
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: dirty ? "pr.conflict" : "pr.opened",
          prNumber,
          headSha: headSha.toLowerCase(),
        };
      }
      if (action === "enqueued") {
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: "pr.enqueued",
          prNumber,
          headSha: headSha.toLowerCase(),
        };
      }
      if (action === "dequeued") {
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: "pr.dequeued",
          dequeueReason: asStr(payload.reason),
          ...(cleanDelivery ? { deliveryId: cleanDelivery } : {}),
          prNumber,
          headSha: headSha.toLowerCase(),
          inspectRestChecks: true,
          releaseDependabot: true,
        };
      }
      if (action === "closed" && pr.merged === true) {
        return { kind: "agent-pr-merged", issueNumber, prNumber, headSha: headSha.toLowerCase() };
      }
      if (action === "closed" && pr.merged === false) {
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: "pr.closed_unmerged",
          prNumber,
          headSha: headSha.toLowerCase(),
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
      const prNumber = pr ? asNum(pr.number) : null;
      if (reviewer !== BOT_LOGINS.review || !issueNumber || !headSha) {
        return { kind: "ignore", reason: "review-ineligible" };
      }
      const submittedAtRaw = asStr(review?.submitted_at);
      const parsedSubmittedAt = submittedAtRaw ? Date.parse(submittedAtRaw) : Number.NaN;
      const submittedAtMs = Number.isNaN(parsedSubmittedAt) ? nowMs : parsedSubmittedAt;
      if (reviewState === "changes_requested") {
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: "review.changes_requested",
          ...(prNumber ? { prNumber } : {}),
          headSha: headSha.toLowerCase(),
          incomingReview: {
            id: asNum(review?.id) ?? undefined,
            authorLogin: reviewer,
            state: "CHANGES_REQUESTED",
            commitOid: headSha.toLowerCase(),
            submittedAtMs,
          },
        };
      }
      if (reviewState === "approved") {
        if (!prNumber) return { kind: "ignore", reason: "review-missing-pr-number" };
        return {
          kind: "reconcile-issue",
          issueNumber,
          trigger: "review.approved",
          prNumber,
          headSha: headSha.toLowerCase(),
          inspectRestChecks: true,
          incomingReview: {
            id: asNum(review?.id) ?? undefined,
            authorLogin: reviewer,
            state: "APPROVED",
            commitOid: headSha.toLowerCase(),
            submittedAtMs,
          },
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
      return {
        kind: "reconcile-issue",
        issueNumber,
        trigger: "check_suite",
        prNumber,
        headSha: headSha.toLowerCase(),
        inspectRestChecks: true,
      };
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
          trigger: "project.moved_to_ready",
          senderTrusted: isTrustedOperator(senderLogin),
        };
      }
      if (toId === BRIDGE_CONFIG.statusOptions["In progress"]) {
        return {
          kind: "project-event",
          contentNodeId,
          trigger: "operator.sendback",
          senderTrusted: isTrustedOperator(senderLogin),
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
