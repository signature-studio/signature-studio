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
  | { kind: "trigger-agent"; body: string; requireReadyTask?: boolean }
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
  | { kind: "trigger-dependabot"; mode: "run" | "recheck" }
  | { kind: "recheck-agent-auto-merge" }
  | { kind: "recover-merge-conflict"; body: string }
  | { kind: "requeue-unmerged-pr-issue" }
  | { kind: "recover-ci-failure" };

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
  leaseWindowMs: 130 * 60 * 1000,
  mergeConflictCooldownMs: 5 * 60 * 1000,
  prReviewRerunCooldownMs: 120 * 1000,
  maxLaunchesPerSweep: 20,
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
  llmReviewCheckNames: ["LLM Code Review", "Submit LLM Review Verdict"],
  nonBlockingCheckPrefixes: ["Deploy PR Worker Preview", "Auto-Merge Gate"],
  autoMergeRecheckPrefix: "<!-- project-bridge:auto-merge:recheck ",
  prReviewRerunPrefix: "<!-- project-bridge:pr-review:rerun ",
  dependabotLogin: "dependabot[bot]",
  dependabotBranchPrefix: "dependabot/",
  dependabotRunPrefix: "<!-- project-bridge:dependabot:run ",
  dependabotRecheckPrefix: "<!-- project-bridge:dependabot:recheck ",
} as const;

const REPO_FULL = `${BRIDGE_CONFIG.owner}/${BRIDGE_CONFIG.repo}`;
const MAX_GRAPHQL_PAGES = 20;
const MAX_REST_PAGES = 10;
const READ_CONCURRENCY = 5;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const CI_FAILURE_COMMENT_RE = /^<!-- project-bridge:run:ci-failure sha=([0-9a-f]{40}) -->$/i;
const PR_REVIEW_RERUN_COMMENT_RE =
  /^<!-- project-bridge:pr-review:rerun pr=#([1-9]\d*) sha=([0-9a-f]{40}) -->$/i;
const AUTO_MERGE_RECHECK_COMMENT_RE =
  /^<!-- project-bridge:auto-merge:recheck pr=#([1-9]\d*) sha=([0-9a-f]{40}) -->$/i;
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
const PULL_HEAD_REF_RE = /^refs\/pull\/([1-9]\d*)\/head$/;
const LLM_REVIEW_PR_SHA_RE = /PR #(\d+) \(([0-9a-f]{7,40})\)/i;
const LLM_REVIEW_CHECK_NAME_SET = new Set<string>(BRIDGE_CONFIG.llmReviewCheckNames);
const FATAL_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);
const isNonBlockingCheckRun = (name: unknown): boolean =>
  typeof name === "string" &&
  BRIDGE_CONFIG.nonBlockingCheckPrefixes.some((prefix) => name.startsWith(prefix));
const isLlmReviewCheckRun = (name: unknown): boolean =>
  typeof name === "string" && LLM_REVIEW_CHECK_NAME_SET.has(name);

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
    run: [{ kind: "trigger-agent", body: BRIDGE_CONFIG.sendbackMarker }],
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
      "check_suite.conclusion": ["failure", "timed_out", "action_required", "startup_failure"],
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
      "check_suite.app.slug": "github-advanced-security",
      "check_suite.conclusion": "success",
      "check_suite.head_branch": { startsWith: BRIDGE_CONFIG.agentBranchPrefix },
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

const ghRest = async <T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> => {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: ghHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(`GitHub REST ${method} ${path} failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as T;
};

const ghGraphql = async <T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> => {
  const res = await fetch(`${API_BASE}/graphql`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL failed (${res.status}): ${await res.text()}`);
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (json.errors && json.errors.length > 0)
    throw new Error(json.errors.map((e) => e.message).join("; "));
  return json.data as T;
};

const mintInstallationToken = async (env: Bindings): Promise<string> => {
  const jwt = await signAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const data = await ghRest<{ token: string }>(
    jwt,
    "POST",
    `/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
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

const setProjectStatus = async (
  token: string,
  contentNodeId: string,
  status: StatusName,
): Promise<string> => {
  const added = await ghGraphql<{ addProjectV2ItemById: { item: { id: string } } }>(
    token,
    "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
    { project: BRIDGE_CONFIG.projectId, content: contentNodeId },
  );
  const itemId = added.addProjectV2ItemById.item.id;
  await ghGraphql<unknown>(
    token,
    "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }",
    {
      project: BRIDGE_CONFIG.projectId,
      item: itemId,
      field: BRIDGE_CONFIG.statusFieldId,
      option: BRIDGE_CONFIG.statusOptions[status],
    },
  );
  return itemId;
};

type IssueProjectItem = {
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
  author?: { __typename?: string; login?: string } | null;
  repository?: { nameWithOwner?: string } | null;
  issueType?: { name?: string } | null;
  subIssues?: { totalCount?: number } | null;
  labels?: ForwardPage<IssueLabelNode> | null;
  blockedBy?: ForwardPage<{ state?: string }> | null;
  projectItems?: ForwardPage<IssueProjectItem> | null;
  comments?: {
    pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null } | null;
    nodes?: Array<IssueCommentNode | null> | null;
  } | null;
};

type RunSignalStatus = "none" | "already-triggered" | "unverified-comments";

type NeedsOwnerStatus = "none" | "needs-owner" | "unverified-labels";

type PendingLlmReview = {
  prNumber: number | null;
  shaPrefix: string | null;
};

type PendingRestackConflict = {
  prNumber: number;
};

type CommentInspection = {
  verified: boolean;
  hasAnyRunSignal: boolean;
  hasPmDecomposed: boolean;
  leaseActive: boolean;
  latestLeaseStartMs: number | null;
  inFlightLease: boolean;
  latestMergeConflictMs: number | null;
  retriedCiFailureShas: ReadonlySet<string>;
  latestPrReviewRerunMs: ReadonlyMap<string, number>;
  autoMergeRecheckKeys: ReadonlySet<string>;
  llmReviewChangesRequestedShas: ReadonlySet<string>;
  pendingLlmReview: PendingLlmReview | null;
  pendingRestackConflict: PendingRestackConflict | null;
  hasPendingHumanSendback: boolean;
  latestWorkerLifecycleKind: "started" | "finished" | null;
  latestFinishedAtMs: number | null;
  latestAttemptFailedAtMs: number | null;
  latestRetryAtMs: number | null;
  hasRetryAfterLatestFailed: boolean;
  hasUnretriedAttemptFailure: boolean;
};

const PROJECT_ITEMS_NODE_SEL =
  'pageInfo { hasNextPage endCursor } nodes { isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } }';
const COMMENTS_NODE_SEL =
  "pageInfo { hasPreviousPage startCursor } nodes { createdAt author { __typename login } body }";
const ISSUE_BASE_SEL = `id number state author { __typename login } repository { nameWithOwner } issueType { name } subIssues(first: 1) { totalCount } projectItems(first: 20) { ${PROJECT_ITEMS_NODE_SEL} }`;
const ISSUE_FIELDS_SELECTION = `${ISSUE_BASE_SEL} labels(first: 50) { pageInfo { hasNextPage endCursor } nodes { name } } blockedBy(first: 50) { pageInfo { hasNextPage endCursor } nodes { state } } comments(last: 100) { ${COMMENTS_NODE_SEL} }`;
const ISSUE_DETAILS_QUERY = `query($id: ID!) { node(id: $id) { ... on Issue { ${ISSUE_FIELDS_SELECTION} } } }`;
const ISSUE_BATCH_DETAILS_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Issue { ${ISSUE_FIELDS_SELECTION} } } }`;
const SWEEP_HYDRATE_BATCH_SIZE = 10;
const ISSUE_BY_NUMBER_QUERY = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { ${ISSUE_FIELDS_SELECTION} } } }`;
const SWEEP_ISSUES_QUERY = `query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${ISSUE_BASE_SEL} } } } }`;
const SWEEP_PRS_QUERY =
  "query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) { pullRequests(states: OPEN, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { number isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus autoMergeRequest { enabledAt } mergeQueueEntry { id } headRepository { nameWithOwner } } } } }";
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

export const isLeafTask = (node: IssueDetailsNode): boolean =>
  node.state === "OPEN" &&
  node.repository?.nameWithOwner === REPO_FULL &&
  node.issueType?.name === "Task" &&
  node.subIssues?.totalCount === 0;

export const isIssueUnblocked = (node: IssueDetailsNode): boolean =>
  node.blockedBy?.pageInfo?.hasNextPage === false &&
  Array.isArray(node.blockedBy.nodes) &&
  node.blockedBy.nodes.every((blocker) => blocker?.state === "CLOSED");

const hasClosedBlocker = (node: IssueDetailsNode): boolean =>
  node.blockedBy?.pageInfo?.hasNextPage === false &&
  Array.isArray(node.blockedBy.nodes) &&
  node.blockedBy.nodes.some((blocker) => blocker?.state === "CLOSED");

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

export const isTrustedIssueAuthor = (node: IssueDetailsNode): boolean => {
  const author = node.author;
  if (!author || typeof author.login !== "string") return false;
  if (author.__typename === "User") {
    return (BRIDGE_CONFIG.trustedOperatorLogins as readonly string[]).includes(author.login);
  }
  return author.__typename === "Bot" && stripBotSuffix(author.login) === WORKER_BOT_SHORT;
};

export const inspectIssueComments = (
  node: IssueDetailsNode,
  nowMs = Date.now(),
): CommentInspection => {
  const hasPage =
    node.comments?.pageInfo?.hasPreviousPage === false && Array.isArray(node.comments.nodes);
  const nodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : [];
  let hasNullNode = false;
  let hasAnyRunSignal = false;
  let hasPmDecomposed = false;
  let leaseActive = false;
  let latestLeaseStartMs: number | null = null;
  let latestMergeConflictMs: number | null = null;
  let latestAttemptFailedAtMs: number | null = null;
  let latestRetryAtMs: number | null = null;
  let hasRetryAfterLatestFailed = false;
  let latestAttemptWasFailed = false;
  let pendingLlmReview: PendingLlmReview | null = null;
  let pendingRestackConflict: PendingRestackConflict | null = null;
  let latestTrustedHumanCommentMs: number | null = null;
  let humanSendbackFlag = false;
  let latestWorkerLifecycleKind: "started" | "finished" | null = null;
  let latestFinishedAtMs: number | null = null;
  const retriedCiFailureShas = new Set<string>();
  const latestPrReviewRerunMs = new Map<string, number>();
  const autoMergeRecheckKeys = new Set<string>();
  const llmReviewChangesRequestedShas = new Set<string>();

  for (const comment of nodes) {
    if (comment === null) {
      hasNullNode = true;
      continue;
    }
    const author = comment.author;
    const body = comment.body;
    if (typeof author?.login !== "string" || typeof body !== "string") {
      continue;
    }
    const parsedMs = typeof comment.createdAt === "string" ? Date.parse(comment.createdAt) : NaN;
    const effectiveMs = Number.isNaN(parsedMs) ? nowMs : parsedMs;

    if (author.__typename === "User") {
      if ((BRIDGE_CONFIG.trustedOperatorLogins as readonly string[]).includes(author.login)) {
        latestTrustedHumanCommentMs =
          latestTrustedHumanCommentMs === null
            ? effectiveMs
            : Math.max(latestTrustedHumanCommentMs, effectiveMs);
        humanSendbackFlag = true;
      }
      continue;
    }
    if (author.__typename !== "Bot") {
      continue;
    }
    const bot = stripBotSuffix(author.login);
    const trimmed = body.trim();

    if (bot === BRIDGE_BOT_SHORT) {
      if (body.startsWith(BRIDGE_CONFIG.requeueMarker)) {
        leaseActive = false;
        latestAttemptWasFailed = false;
        pendingLlmReview = null;
        pendingRestackConflict = null;
        humanSendbackFlag = false;
        continue;
      }
      const recheckMatch = AUTO_MERGE_RECHECK_COMMENT_RE.exec(trimmed);
      if (recheckMatch?.[1] && recheckMatch[2]) {
        autoMergeRecheckKeys.add(`${recheckMatch[1]}:${recheckMatch[2].toLowerCase()}`);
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
      if (body.startsWith("<!-- project-bridge:run")) {
        hasAnyRunSignal = true;
        leaseActive = true;
        latestAttemptWasFailed = false;
        pendingLlmReview = null;
        pendingRestackConflict = null;
        humanSendbackFlag = false;
        latestWorkerLifecycleKind = null;
        latestLeaseStartMs =
          latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
        if (
          trimmed === BRIDGE_CONFIG.sendbackMarker ||
          trimmed === BRIDGE_CONFIG.unblockedRetryMarker
        ) {
          hasPmDecomposed = false;
          retriedCiFailureShas.clear();
          latestPrReviewRerunMs.clear();
          latestMergeConflictMs = null;
          hasRetryAfterLatestFailed = false;
        }
        if (trimmed === BRIDGE_CONFIG.retryMarker) {
          latestRetryAtMs =
            latestRetryAtMs === null ? effectiveMs : Math.max(latestRetryAtMs, effectiveMs);
          if (latestAttemptFailedAtMs !== null) {
            hasRetryAfterLatestFailed = true;
          }
        }
        if (trimmed === BRIDGE_CONFIG.mergeConflictMarker) {
          latestMergeConflictMs =
            latestMergeConflictMs === null
              ? effectiveMs
              : Math.max(latestMergeConflictMs, effectiveMs);
        }
        const ciMatch = CI_FAILURE_COMMENT_RE.exec(trimmed);
        if (ciMatch?.[1]) {
          retriedCiFailureShas.add(ciMatch[1].toLowerCase());
        }
      }
      continue;
    }

    if (bot === WORKER_BOT_SHORT) {
      if (body.startsWith("<!-- harness-v2:")) {
        hasAnyRunSignal = true;
      }
      const restackMatch = RESTACK_CONFLICT_RE.exec(trimmed);
      if (body.startsWith(BRIDGE_CONFIG.startedMarker)) {
        leaseActive = true;
        latestAttemptWasFailed = false;
        latestLeaseStartMs =
          latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
        pendingLlmReview = null;
        pendingRestackConflict = null;
        humanSendbackFlag = false;
        latestWorkerLifecycleKind = "started";
      } else if (restackMatch?.[1]) {
        pendingRestackConflict = { prNumber: Number.parseInt(restackMatch[1], 10) };
      } else if (PM_DECOMPOSED_RE.test(trimmed)) {
        hasPmDecomposed = true;
      } else if (body.startsWith(BRIDGE_CONFIG.attemptPrefix)) {
        leaseActive = false;
        pendingRestackConflict = null;
        latestWorkerLifecycleKind = "finished";
        latestFinishedAtMs =
          latestFinishedAtMs === null ? effectiveMs : Math.max(latestFinishedAtMs, effectiveMs);
        if (body.startsWith(BRIDGE_CONFIG.attemptFailedPrefix)) {
          latestAttemptFailedAtMs = effectiveMs;
          hasRetryAfterLatestFailed = false;
          latestAttemptWasFailed = true;
        } else {
          latestAttemptWasFailed = false;
        }
      }
      continue;
    }

    if (bot === REVIEW_BOT_SHORT) {
      if (body.startsWith(BRIDGE_CONFIG.llmReviewMarker)) {
        const shaMatch = LLM_REVIEW_PR_SHA_RE.exec(body);
        if (shaMatch?.[2]) {
          llmReviewChangesRequestedShas.add(shaMatch[2].toLowerCase());
        }
        pendingLlmReview = {
          prNumber: shaMatch?.[1] ? Number.parseInt(shaMatch[1], 10) : null,
          shaPrefix: shaMatch?.[2] ? shaMatch[2].toLowerCase() : null,
        };
      }
    }
  }

  const verified = hasPage && !hasNullNode;
  const inFlightLease =
    leaseActive &&
    latestLeaseStartMs !== null &&
    nowMs - latestLeaseStartMs < BRIDGE_CONFIG.leaseWindowMs;
  const hasPendingHumanSendback =
    humanSendbackFlag &&
    latestTrustedHumanCommentMs !== null &&
    (latestFinishedAtMs !== null
      ? latestTrustedHumanCommentMs > latestFinishedAtMs
      : latestLeaseStartMs !== null) &&
    (latestLeaseStartMs === null || latestTrustedHumanCommentMs > latestLeaseStartMs);
  const hasUnretriedAttemptFailure =
    latestWorkerLifecycleKind === "finished" &&
    latestAttemptWasFailed &&
    !hasRetryAfterLatestFailed &&
    (latestLeaseStartMs === null ||
      (latestAttemptFailedAtMs !== null && latestLeaseStartMs <= latestAttemptFailedAtMs));

  return {
    verified,
    hasAnyRunSignal,
    hasPmDecomposed,
    leaseActive,
    latestLeaseStartMs,
    inFlightLease,
    latestMergeConflictMs,
    retriedCiFailureShas,
    latestPrReviewRerunMs,
    autoMergeRecheckKeys,
    llmReviewChangesRequestedShas,
    pendingLlmReview,
    pendingRestackConflict,
    hasPendingHumanSendback,
    latestWorkerLifecycleKind,
    latestFinishedAtMs,
    latestAttemptFailedAtMs,
    latestRetryAtMs,
    hasRetryAfterLatestFailed,
    hasUnretriedAttemptFailure,
  };
};

export const inspectRunSignal = (node: IssueDetailsNode): RunSignalStatus => {
  if (node.comments?.pageInfo?.hasPreviousPage !== false || !Array.isArray(node.comments.nodes)) {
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

const paginateForwardConnection = async <T>(
  token: string,
  issueId: string,
  conn: ForwardPage<T> | null | undefined,
  query: string,
  pick: (node: Record<string, unknown>) => ForwardPage<T> | null | undefined,
): Promise<ForwardPage<T> | null | undefined> => {
  if (conn?.pageInfo?.hasNextPage !== true || !conn.pageInfo.endCursor) return conn;
  const nodes = [...(conn.nodes ?? [])];
  let after: string | null = conn.pageInfo.endCursor;
  let hasNext = true;
  for (let page = 0; page < MAX_GRAPHQL_PAGES && hasNext && after; page++) {
    const data: { node: Record<string, unknown> | null } = await ghGraphql<{
      node: Record<string, unknown> | null;
    }>(token, query, { id: issueId, after });
    const next = data.node ? pick(data.node) : null;
    if (!next || !Array.isArray(next.nodes)) break;
    nodes.push(...next.nodes);
    hasNext = next.pageInfo?.hasNextPage === true;
    after = next.pageInfo?.endCursor ?? null;
  }
  return { pageInfo: { hasNextPage: hasNext, endCursor: after }, nodes };
};

type CommentsPageResp = { node: { comments?: IssueDetailsNode["comments"] } | null };

const hydrateIssueConnections = async (
  token: string,
  issue: IssueDetailsNode,
): Promise<IssueDetailsNode> => {
  if (!issue.id) return issue;
  const [blockedBy, projectItems, labels] = await Promise.all([
    paginateForwardConnection(
      token,
      issue.id,
      issue.blockedBy,
      BLOCKED_BY_PAGE_QUERY,
      (n) => n.blockedBy as ForwardPage<{ state?: string }> | null | undefined,
    ),
    paginateForwardConnection(
      token,
      issue.id,
      issue.projectItems,
      PROJECT_ITEMS_PAGE_QUERY,
      (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
    ),
    paginateForwardConnection(
      token,
      issue.id,
      issue.labels,
      LABELS_PAGE_QUERY,
      (n) => n.labels as ForwardPage<IssueLabelNode> | null | undefined,
    ),
  ]);
  let comments = issue.comments;
  if (comments?.pageInfo?.hasPreviousPage === true && comments.pageInfo.startCursor) {
    let nodes = [...(comments.nodes ?? [])];
    let before: string | null = comments.pageInfo.startCursor;
    let hasPrev = true;
    for (let page = 0; page < MAX_GRAPHQL_PAGES && hasPrev && before; page++) {
      const data: CommentsPageResp = await ghGraphql<CommentsPageResp>(token, COMMENTS_PAGE_QUERY, {
        id: issue.id,
        before,
      });
      const conn = data.node?.comments;
      if (!conn || !Array.isArray(conn.nodes)) break;
      nodes = [...conn.nodes, ...nodes];
      hasPrev = conn.pageInfo?.hasPreviousPage === true;
      before = conn.pageInfo?.startCursor ?? null;
    }
    comments = { pageInfo: { hasPreviousPage: hasPrev, startCursor: before }, nodes };
  }
  return { ...issue, blockedBy, projectItems, labels, comments };
};

const fetchIssueDetails = async (
  token: string,
  nodeId: string,
): Promise<IssueDetailsNode | null> => {
  const data = await ghGraphql<{ node?: IssueDetailsNode | null } | undefined>(
    token,
    ISSUE_DETAILS_QUERY,
    { id: nodeId },
  );
  return data?.node ? hydrateIssueConnections(token, data.node) : null;
};

const fetchIssueDetailsByNumber = async (
  token: string,
  issueNumber: number,
): Promise<IssueDetailsNode | null> => {
  const data = await ghGraphql<{
    repository: { issue: IssueDetailsNode | null } | null;
  }>(token, ISSUE_BY_NUMBER_QUERY, {
    owner: BRIDGE_CONFIG.owner,
    repo: BRIDGE_CONFIG.repo,
    number: issueNumber,
  });
  const issue = data.repository?.issue ?? null;
  return issue ? hydrateIssueConnections(token, issue) : null;
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const revertStatus = async (
  token: string,
  issueId: string,
  status: StatusName,
): Promise<string | null> => {
  try {
    await setProjectStatus(token, issueId, status);
    return null;
  } catch (rollbackErr) {
    return errorMessage(rollbackErr);
  }
};

const postComment = (token: string, issueNumber: number, body: string): Promise<unknown> =>
  ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${issueNumber}/comments`, { body });

const launchWithStatus = async (
  token: string,
  kind: string,
  issueId: string,
  issueNumber: number,
  body: string,
  targetStatus: StatusName,
  rollbackStatus: StatusName,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const itemId = await setProjectStatus(token, issueId, targetStatus);
  try {
    await postComment(token, issueNumber, body);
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
    const rollbackError = await revertStatus(token, issueId, rollbackStatus);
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
    console.error(JSON.stringify(entry));
    return entry;
  }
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
  if (!comments.verified) return skip(issue.number, "unverified-comments");
  return { ok: true, issue: issue as IssueDetailsNode & { id: string; number: number }, comments };
};

const paginateRepoConn = async <T, R>(
  token: string,
  query: string,
  pick: (data: R) => ForwardPage<T> | null | undefined,
): Promise<{ nodes: T[]; truncated: boolean }> => {
  const nodes: T[] = [];
  let after: string | null = null;
  let hasNext = false;
  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    const data: R = await ghGraphql<R>(token, query, {
      owner: BRIDGE_CONFIG.owner,
      repo: BRIDGE_CONFIG.repo,
      after,
    });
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
  headRefName?: string | null;
  headRefOid?: string | null;
  baseRefName?: string | null;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  mergeQueueEntry?: { id?: string | null } | null;
  headRepository?: { nameWithOwner?: string | null } | null;
};

type SweepOutcome = {
  promoted?: number;
  triggered?: number;
  settled?: number;
  error?: { issue: number; error: string; rollbackError?: string };
};

const fetchAllOpenIssues = (token: string) =>
  paginateRepoConn<
    IssueDetailsNode,
    { repository: { issues?: ForwardPage<IssueDetailsNode> | null } | null }
  >(token, SWEEP_ISSUES_QUERY, (d) => d.repository?.issues);

const fetchOpenAgentPrIssues = async (
  token: string,
): Promise<{
  openPrIssues: Set<number>;
  openAgentPrsByIssue: Map<number, SweepPrNode & { number: number }>;
  truncated: boolean;
}> => {
  const page = await paginateRepoConn<
    SweepPrNode,
    { repository: { pullRequests?: ForwardPage<SweepPrNode> | null } | null }
  >(token, SWEEP_PRS_QUERY, (d) => d.repository?.pullRequests);
  const openPrIssues = new Set<number>();
  const openAgentPrsByIssue = new Map<number, SweepPrNode & { number: number }>();
  for (const pr of page.nodes) {
    if (pr.headRepository?.nameWithOwner !== REPO_FULL) continue;
    const issueNum = parseAgentIssueNumber(pr.headRefName);
    if (issueNum === null) continue;
    openPrIssues.add(issueNum);
    if (pr.isDraft !== true && typeof pr.number === "number") {
      const prev = openAgentPrsByIssue.get(issueNum);
      if (!prev || pr.number > prev.number) {
        openAgentPrsByIssue.set(issueNum, pr as SweepPrNode & { number: number });
      }
    }
  }
  return { openPrIssues, openAgentPrsByIssue, truncated: page.truncated };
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
    body?: string;
    excludeIssues?: ReadonlySet<number>;
  },
): Promise<Record<string, unknown>> => {
  const nowMs = options?.nowMs ?? Date.now();
  const maxLaunchesPerSweep = options?.maxLaunchesPerSweep ?? BRIDGE_CONFIG.maxLaunchesPerSweep;
  const body = options?.body ?? BRIDGE_CONFIG.runMarker;
  const excluded = options?.excludeIssues;
  const [issuesResp, prsResp] = await Promise.all([
    fetchAllOpenIssues(token),
    fetchOpenAgentPrIssues(token),
  ]);
  if (issuesResp.truncated || prsResp.truncated) {
    return skipAct("sweep-unblocked", { reason: "truncated-snapshot" });
  }
  const rawIssues = issuesResp.nodes;
  const openPrIssues = prsResp.openPrIssues;
  const openAgentPrsByIssue = prsResp.openAgentPrsByIssue;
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
    READ_CONCURRENCY,
    async (raw) =>
      raw.projectItems?.pageInfo?.hasNextPage === true
        ? paginateForwardConnection(
            token,
            raw.id,
            raw.projectItems,
            PROJECT_ITEMS_PAGE_QUERY,
            (n) => n.projectItems as ForwardPage<IssueProjectItem> | null | undefined,
          )
        : raw.projectItems,
  );

  type SweepCandidate = {
    id: string;
    number: number;
    status: string;
    sweepPr: (SweepPrNode & { number: number }) | null;
  };
  const inProgressIssues: number[] = [];
  const expiredReadyRuns: number[] = [];
  const candidates: SweepCandidate[] = [];
  for (let i = 0; i < leafTrusted.length; i++) {
    const raw = leafTrusted[i];
    const projectItems = resolvedProjectItems[i];
    if (!raw || projectItems?.pageInfo?.hasNextPage !== false) continue;
    const projectItem = projectItems.nodes?.find(
      (entry): entry is IssueProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
    );
    if (projectItem?.isArchived === true) continue;
    const status = projectItem?.fieldValueByName?.optionId ?? null;
    if (status === BRIDGE_CONFIG.statusOptions["In progress"]) {
      activeIssues.add(raw.number);
      inProgressIssues.push(raw.number);
      continue;
    }
    if (excluded?.has(raw.number)) continue;
    if (status === BRIDGE_CONFIG.statusOptions.Backlog) {
      if (openPrIssues.has(raw.number)) continue;
      candidates.push({ id: raw.id, number: raw.number, status, sweepPr: null });
      continue;
    }
    if (status === BRIDGE_CONFIG.statusOptions.Ready) {
      if (!openPrIssues.has(raw.number)) {
        candidates.push({ id: raw.id, number: raw.number, status, sweepPr: null });
        continue;
      }
      const openPr = openAgentPrsByIssue.get(raw.number);
      if (openPr) {
        candidates.push({ id: raw.id, number: raw.number, status, sweepPr: openPr });
      }
    }
  }

  const eligible: SweepCandidate[] = [];
  const errors: Array<{ issue: number; error: string; rollbackError?: string }> = [];

  const batches: SweepCandidate[][] = [];
  for (let i = 0; i < candidates.length; i += SWEEP_HYDRATE_BATCH_SIZE) {
    batches.push(candidates.slice(i, i + SWEEP_HYDRATE_BATCH_SIZE));
  }
  const batchResults = await mapWithConcurrency(batches, READ_CONCURRENCY, async (batch) => {
    const candById = new Map(batch.map((c) => [c.id, c]));
    const batchData = await ghGraphql<{ nodes?: Array<IssueDetailsNode | null> | null }>(
      token,
      ISSUE_BATCH_DETAILS_QUERY,
      { ids: batch.map((c) => c.id) },
    );
    const pairs: Array<{
      rawNode: IssueDetailsNode;
      cand: SweepCandidate;
    }> = [];
    for (const rawNode of batchData.nodes ?? []) {
      const cand = rawNode?.id ? candById.get(rawNode.id) : undefined;
      if (rawNode && cand) pairs.push({ rawNode, cand });
    }
    return pairs;
  });
  const hydratedPairs = await mapWithConcurrency(
    batchResults.flat(),
    READ_CONCURRENCY,
    async ({ rawNode, cand }) => ({
      cand,
      issue: await hydrateIssueConnections(token, rawNode),
    }),
  );

  for (const { cand, issue } of hydratedPairs) {
    if (!issue.id || typeof issue.number !== "number") continue;
    const latestItem = getProjectItem(issue);
    if (
      issue.projectItems?.pageInfo?.hasNextPage !== false ||
      latestItem?.isArchived === true ||
      (latestItem?.fieldValueByName?.optionId ?? null) !== cand.status
    ) {
      continue;
    }
    const comments = inspectIssueComments(issue, nowMs);
    if (comments.inFlightLease) {
      activeIssues.add(issue.number);
      continue;
    }
    if (excluded?.has(issue.number)) continue;
    if (!isLeafTask(issue) || !isTrustedIssueAuthor(issue) || !isIssueUnblocked(issue)) continue;
    if (inspectNeedsOwner(issue) !== "none") continue;
    if (!comments.verified) continue;
    if (comments.leaseActive && !comments.hasPendingHumanSendback) {
      expiredReadyRuns.push(issue.number);
      continue;
    }
    if (cand.sweepPr === null) {
      if (openPrIssues.has(issue.number)) continue;
      if (
        comments.hasPmDecomposed &&
        !comments.hasPendingHumanSendback &&
        !(cand.status === BRIDGE_CONFIG.statusOptions.Ready && hasClosedBlocker(issue))
      ) {
        continue;
      }
      eligible.push({ id: issue.id, number: issue.number, status: cand.status, sweepPr: null });
    } else {
      if (cand.status !== BRIDGE_CONFIG.statusOptions.Ready) continue;
      if (
        comments.hasPmDecomposed &&
        !comments.hasPendingHumanSendback &&
        !hasClosedBlocker(issue)
      ) {
        continue;
      }
      eligible.push({
        id: issue.id,
        number: issue.number,
        status: cand.status,
        sweepPr: cand.sweepPr,
      });
    }
  }

  eligible.sort((a, b) => a.number - b.number);
  const launchLimit = Math.max(0, maxLaunchesPerSweep);
  const inspectLimit = launchLimit * 3;
  const promoted: number[] = [];
  const triggered: number[] = [];
  const settled: number[] = [];

  const processCandidate = async ({
    id,
    number,
    status,
    sweepPr,
  }: SweepCandidate): Promise<SweepOutcome> => {
    if (sweepPr !== null) {
      return resolveReadyOpenPrAction(token, id, number, sweepPr, nowMs);
    }
    const needsPromote = status !== BRIDGE_CONFIG.statusOptions.Ready;
    let statusMutated = false;
    try {
      if (needsPromote) {
        await setProjectStatus(token, id, "Ready");
        statusMutated = true;
      }
      const [fresh, openPr] = await Promise.all([
        fetchIssueDetails(token, id),
        hasOpenAgentPr(token, number),
      ]);
      const freshItem = fresh ? getProjectItem(fresh) : undefined;
      const freshStatus = freshItem?.fieldValueByName?.optionId ?? null;
      const freshComments = fresh ? inspectIssueComments(fresh, nowMs) : null;
      const allowedDecomposedReady = !needsPromote && fresh !== null && hasClosedBlocker(fresh);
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
        freshComments.verified &&
        (!freshComments.hasPmDecomposed ||
          allowedDecomposedReady ||
          freshComments.hasPendingHumanSendback) &&
        (!freshComments.leaseActive || freshComments.hasPendingHumanSendback) &&
        !freshComments.inFlightLease &&
        !openPr;
      if (!stillLaunchable) {
        if (
          statusMutated &&
          !freshComments?.inFlightLease &&
          freshStatus === BRIDGE_CONFIG.statusOptions.Ready
        ) {
          const rollbackError = await revertStatus(token, id, "Backlog");
          if (rollbackError !== null) {
            return {
              error: { issue: number, error: "post-write-recheck-failed", rollbackError },
            };
          }
        }
        return {};
      }
      const launchMarker =
        freshComments.hasPmDecomposed && allowedDecomposedReady
          ? BRIDGE_CONFIG.unblockedRetryMarker
          : freshComments.hasPendingHumanSendback
            ? BRIDGE_CONFIG.sendbackMarker
            : freshComments.hasUnretriedAttemptFailure
              ? BRIDGE_CONFIG.retryMarker
              : body;
      await postComment(token, number, launchMarker);
      return {
        ...(needsPromote ? { promoted: number } : {}),
        triggered: number,
      };
    } catch (err) {
      const entry: { issue: number; error: string; rollbackError?: string } = {
        issue: number,
        error: errorMessage(err),
      };
      if (statusMutated) {
        const rollbackError = await revertStatus(token, id, "Backlog");
        if (rollbackError !== null) entry.rollbackError = rollbackError;
      }
      console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
      return { error: entry };
    }
  };

  let cursor = 0;
  let inspected = 0;
  while (triggered.length < launchLimit && cursor < eligible.length && inspected < inspectLimit) {
    const batchSize = Math.min(
      READ_CONCURRENCY,
      launchLimit - triggered.length,
      inspectLimit - inspected,
      eligible.length - cursor,
    );
    const batch = eligible.slice(cursor, cursor + batchSize);
    cursor += batch.length;
    inspected += batch.length;
    const outcomes = await mapWithConcurrency(batch, READ_CONCURRENCY, processCandidate);
    for (const outcome of outcomes) {
      if (outcome.promoted !== undefined) promoted.push(outcome.promoted);
      if (outcome.triggered !== undefined) triggered.push(outcome.triggered);
      if (outcome.settled !== undefined) settled.push(outcome.settled);
      if (outcome.error !== undefined) errors.push(outcome.error);
    }
  }

  inProgressIssues.sort((a, b) => a - b);
  expiredReadyRuns.sort((a, b) => a - b);
  return {
    kind: "sweep-unblocked",
    openTasks,
    activeCount: activeIssues.size,
    maxLaunchesPerSweep,
    eligibleCount: eligible.length,
    promoted,
    triggered,
    ...(settled.length > 0 ? { settled } : {}),
    ...(inProgressIssues.length > 0 ? { inProgressIssues } : {}),
    ...(expiredReadyRuns.length > 0 ? { expiredReadyRuns } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
};

type PullSummary = {
  number?: number;
  state?: string;
  draft?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  auto_merge?: unknown;
  user?: { login?: string };
  head?: { ref?: string; sha?: string; repo?: { id?: number; full_name?: string } };
  base?: { ref?: string; repo?: { id?: number; full_name?: string } };
};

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
};

type RestIssueComment = {
  user?: { login?: string; type?: string } | null;
  body?: string | null;
};

type PullReviewSummary = {
  user?: { login?: string; type?: string } | null;
  state?: string;
  commit_id?: string | null;
};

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

const isValidAgentPull = (
  pr: PullSummary,
  expectedBranch: string,
  headSha: string,
): pr is PullSummary & { number: number } =>
  typeof pr.number === "number" &&
  pr.state === "open" &&
  pr.draft === false &&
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
): Promise<{ items: T[]; truncated: boolean }> => {
  const items: T[] = [];
  for (let page = 1; page <= MAX_REST_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const pageItems = await ghRest<T[]>(token, "GET", `${basePath}?${query}`);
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
): Promise<{ items: RestIssueComment[]; truncated: boolean }> =>
  paginateRestArray<RestIssueComment>(token, `/repos/${REPO_FULL}/issues/${issueNumber}/comments`);

const fetchAllPullReviews = (
  token: string,
  prNumber: number,
): Promise<{ items: PullReviewSummary[]; truncated: boolean }> =>
  paginateRestArray<PullReviewSummary>(token, `/repos/${REPO_FULL}/pulls/${prNumber}/reviews`);

const findOpenAgentPr = async (token: string, issueNumber: number): Promise<PullSummary | null> => {
  const ref = `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}`;
  const pulls = await ghRest<PullSummary[]>(
    token,
    "GET",
    `/repos/${REPO_FULL}/pulls?state=open&head=${encodeURIComponent(`${BRIDGE_CONFIG.owner}:${ref}`)}&per_page=10`,
  );
  return Array.isArray(pulls)
    ? (pulls.find(
        (pr) =>
          pr.state === "open" && pr.head?.ref === ref && pr.head?.repo?.full_name === REPO_FULL,
      ) ?? null)
    : null;
};

const hasOpenAgentPr = async (token: string, issueNumber: number): Promise<boolean> =>
  (await findOpenAgentPr(token, issueNumber)) !== null;

const hasLatestApprovedLlmReview = (
  reviews: readonly PullReviewSummary[],
  lowerSha: string,
): boolean => {
  let latestState: string | null = null;
  for (const r of reviews) {
    if (
      r.user?.type !== "Bot" ||
      r.user.login !== BRIDGE_CONFIG.reviewBotLogin ||
      typeof r.commit_id !== "string" ||
      r.commit_id.toLowerCase() !== lowerSha
    ) {
      continue;
    }
    const state = typeof r.state === "string" ? r.state.toUpperCase() : "";
    if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") {
      latestState = state;
    }
  }
  return latestState === "APPROVED";
};

const openAgentPrNeedsRecovery = async (
  token: string,
  pr: PullSummary,
  comments: CommentInspection,
  prefetchedPr?: PullSummary,
): Promise<boolean> => {
  if (
    comments.pendingLlmReview !== null ||
    comments.hasUnretriedAttemptFailure ||
    comments.hasPendingHumanSendback ||
    (comments.pendingRestackConflict !== null &&
      (typeof pr.number !== "number" || comments.pendingRestackConflict.prNumber === pr.number))
  ) {
    return true;
  }
  if (prefetchedPr !== undefined) {
    if (prefetchedPr.mergeable === false || prefetchedPr.mergeable_state === "dirty") return true;
  } else if (typeof pr.number === "number") {
    const p = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${pr.number}`);
    if (p.mergeable === false || p.mergeable_state === "dirty") return true;
  }
  const sha = prefetchedPr?.head?.sha ?? pr.head?.sha;
  if (typeof sha === "string" && SHA40_RE.test(sha)) {
    const { runs } = await fetchCommitCheckRuns(token, sha);
    if (
      latestCheckRuns(runs).some(
        (r) =>
          !isNonBlockingCheckRun(r.name) &&
          !(
            r.status === "completed" &&
            String(r.conclusion ?? "").toLowerCase() === "cancelled" &&
            isMatrixPlaceholderCheckName(r.name)
          ) &&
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
    if (!prev || typeof run.id !== "number" || typeof prev.id !== "number" || run.id >= prev.id) {
      byName.set(run.name, run);
    }
  }
  return [...byName.values(), ...unnamed];
};

export const inspectCommitChecksForRecheck = (
  runs: readonly CheckRunSummary[],
): "ready" | "checks-pending" | "checks-failing" => {
  const relevant = latestCheckRuns(runs).filter(
    (r) =>
      !isNonBlockingCheckRun(r.name) &&
      !(
        r.status === "completed" &&
        String(r.conclusion ?? "").toLowerCase() === "cancelled" &&
        isMatrixPlaceholderCheckName(r.name)
      ),
  );
  if (relevant.length === 0) return "checks-pending";
  for (const r of relevant) {
    if (r.status !== "completed") return "checks-pending";
  }
  for (const r of relevant) {
    if (
      typeof r.conclusion !== "string" ||
      !PASSING_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase())
    ) {
      return "checks-failing";
    }
  }
  return "ready";
};

const fetchPaginatedCheckRuns = async (
  token: string,
  basePath: string,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> => {
  const runs: CheckRunSummary[] = [];
  for (let page = 1; page <= MAX_REST_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const resp = await ghRest<{ check_runs?: CheckRunSummary[] }>(
      token,
      "GET",
      `${basePath}?${query}`,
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
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> =>
  fetchPaginatedCheckRuns(token, `/repos/${REPO_FULL}/check-suites/${checkSuiteId}/check-runs`);

const fetchCommitCheckRuns = (
  token: string,
  headSha: string,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> =>
  fetchPaginatedCheckRuns(token, `/repos/${REPO_FULL}/commits/${headSha}/check-runs`);

const launchReadyOpenPr = async (
  token: string,
  issueId: string,
  issueNumber: number,
  marker: string,
): Promise<SweepOutcome> => {
  const res = await launchWithStatus(
    token,
    "sweep-unblocked",
    issueId,
    issueNumber,
    marker,
    "In progress",
    "Ready",
  );
  if (res.triggered === true) return { triggered: issueNumber };
  if (typeof res.error === "string") {
    return {
      error: {
        issue: issueNumber,
        error: res.error,
        ...(typeof res.rollbackError === "string" ? { rollbackError: res.rollbackError } : {}),
      },
    };
  }
  return {};
};

const postIssueEventAndSettle = async (
  token: string,
  issueId: string,
  issueNumber: number,
  commentBody: string,
): Promise<SweepOutcome> => {
  let statusMutated = false;
  try {
    await setProjectStatus(token, issueId, "In review");
    statusMutated = true;
    await postComment(token, issueNumber, commentBody);
    return { triggered: issueNumber };
  } catch (err) {
    const entry: { issue: number; error: string; rollbackError?: string } = {
      issue: issueNumber,
      error: errorMessage(err),
    };
    if (statusMutated) {
      const rollbackError = await revertStatus(token, issueId, "Ready");
      if (rollbackError !== null) entry.rollbackError = rollbackError;
    }
    console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
    return { error: entry };
  }
};

const resolveReadyOpenPrAction = async (
  token: string,
  issueId: string,
  issueNumber: number,
  sweepPr: SweepPrNode & { number: number },
  nowMs: number,
): Promise<SweepOutcome> => {
  try {
    const [fresh, freshPr] = await Promise.all([
      fetchIssueDetails(token, issueId),
      ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${sweepPr.number}`),
    ]);
    const freshItem = fresh ? getProjectItem(fresh) : undefined;
    const freshStatus = freshItem?.fieldValueByName?.optionId ?? null;
    const freshComments = fresh ? inspectIssueComments(fresh, nowMs) : null;
    const expectedRef = `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}`;
    const prHeadSha = typeof freshPr.head?.sha === "string" ? freshPr.head.sha : "";
    if (
      !fresh?.id ||
      !isLeafTask(fresh) ||
      !isTrustedIssueAuthor(fresh) ||
      !isIssueUnblocked(fresh) ||
      inspectNeedsOwner(fresh) !== "none" ||
      fresh.projectItems?.pageInfo?.hasNextPage !== false ||
      freshItem?.isArchived === true ||
      freshStatus !== BRIDGE_CONFIG.statusOptions.Ready ||
      freshComments === null ||
      !freshComments.verified ||
      (freshComments.leaseActive && !freshComments.hasPendingHumanSendback) ||
      freshComments.inFlightLease ||
      freshPr.number !== sweepPr.number ||
      freshPr.state !== "open" ||
      freshPr.draft === true ||
      freshPr.head?.ref !== expectedRef ||
      freshPr.head?.repo?.full_name !== REPO_FULL ||
      freshPr.base?.repo?.full_name !== REPO_FULL ||
      !SHA40_RE.test(prHeadSha)
    ) {
      return {};
    }
    const lowerSha = prHeadSha.toLowerCase();

    if (freshComments.hasPmDecomposed) {
      if (hasClosedBlocker(fresh)) {
        if (await openAgentPrNeedsRecovery(token, freshPr, freshComments, freshPr)) {
          return launchReadyOpenPr(
            token,
            fresh.id,
            issueNumber,
            BRIDGE_CONFIG.unblockedRetryMarker,
          );
        }
        await setProjectStatus(token, fresh.id, "In review");
        return { settled: issueNumber };
      }
      if (!freshComments.hasPendingHumanSendback) return {};
    }

    if (freshComments.hasPendingHumanSendback) {
      return launchReadyOpenPr(token, fresh.id, issueNumber, BRIDGE_CONFIG.sendbackMarker);
    }

    const pendingReview = freshComments.pendingLlmReview;
    if (
      pendingReview !== null &&
      (pendingReview.prNumber === null || pendingReview.prNumber === freshPr.number) &&
      (pendingReview.shaPrefix === null || lowerSha.startsWith(pendingReview.shaPrefix))
    ) {
      return launchReadyOpenPr(token, fresh.id, issueNumber, BRIDGE_CONFIG.llmSendbackMarker);
    }

    if (freshComments.hasUnretriedAttemptFailure) {
      return launchReadyOpenPr(token, fresh.id, issueNumber, BRIDGE_CONFIG.retryMarker);
    }

    const hasMergeConflict =
      freshPr.mergeable === false ||
      freshPr.mergeable_state === "dirty" ||
      (freshPr.mergeable === null &&
        (sweepPr.mergeable === "CONFLICTING" || sweepPr.mergeStateStatus === "DIRTY")) ||
      (freshComments.pendingRestackConflict?.prNumber === freshPr.number &&
        freshPr.mergeable !== true);
    if (hasMergeConflict) {
      if (
        freshComments.latestMergeConflictMs !== null &&
        nowMs - freshComments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
      ) {
        return {};
      }
      return launchReadyOpenPr(token, fresh.id, issueNumber, BRIDGE_CONFIG.mergeConflictMarker);
    }

    const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
    if (commitRuns.truncated) return {};
    const blockingFatalRuns = latestCheckRuns(commitRuns.runs).filter(
      (r) =>
        !isNonBlockingCheckRun(r.name) &&
        !(
          r.status === "completed" &&
          String(r.conclusion ?? "").toLowerCase() === "cancelled" &&
          isMatrixPlaceholderCheckName(r.name)
        ) &&
        typeof r.conclusion === "string" &&
        FATAL_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()),
    );
    if (blockingFatalRuns.length > 0) {
      const llmReviewHandled = [...freshComments.llmReviewChangesRequestedShas].some((s) =>
        lowerSha.startsWith(s),
      );
      if (blockingFatalRuns.every((r) => isLlmReviewCheckRun(r.name))) {
        if (!llmReviewHandled) {
          const reviews = await fetchAllPullReviews(token, freshPr.number);
          if (reviews.truncated) return {};
          const hasReviewVerdict = reviews.items.some(
            (r) =>
              r.user?.type === "Bot" &&
              r.user.login === BRIDGE_CONFIG.reviewBotLogin &&
              typeof r.commit_id === "string" &&
              r.commit_id.toLowerCase() === lowerSha &&
              (r.state === "CHANGES_REQUESTED" || r.state === "APPROVED"),
          );
          if (!hasReviewVerdict) {
            const rerunKey = `${freshPr.number}:${lowerSha}`;
            const lastRerunMs = freshComments.latestPrReviewRerunMs.get(rerunKey);
            if (
              lastRerunMs !== undefined &&
              nowMs - lastRerunMs < BRIDGE_CONFIG.prReviewRerunCooldownMs
            ) {
              return {};
            }
            return postIssueEventAndSettle(
              token,
              fresh.id,
              issueNumber,
              `${BRIDGE_CONFIG.prReviewRerunPrefix}pr=#${freshPr.number} sha=${lowerSha} -->`,
            );
          }
        }
      } else if (!freshComments.retriedCiFailureShas.has(lowerSha) && !llmReviewHandled) {
        return launchReadyOpenPr(
          token,
          fresh.id,
          issueNumber,
          `${BRIDGE_CONFIG.ciFailurePrefix}sha=${lowerSha} -->`,
        );
      }
    }

    const checkState = inspectCommitChecksForRecheck(commitRuns.runs);
    const recheckKey = `${freshPr.number}:${lowerSha}`;
    if (
      freshPr.base?.ref === "main" &&
      freshPr.auto_merge == null &&
      sweepPr.mergeQueueEntry == null &&
      checkState === "ready" &&
      !freshComments.autoMergeRecheckKeys.has(recheckKey)
    ) {
      const reviews = await fetchAllPullReviews(token, freshPr.number);
      if (reviews.truncated) return {};
      if (hasLatestApprovedLlmReview(reviews.items, lowerSha)) {
        return postIssueEventAndSettle(
          token,
          fresh.id,
          issueNumber,
          `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${freshPr.number} sha=${lowerSha} -->`,
        );
      }
    }

    if (
      sweepPr.mergeQueueEntry != null ||
      (freshPr.mergeable !== null &&
        (freshPr.auto_merge != null || checkState !== "checks-pending"))
    ) {
      await setProjectStatus(token, fresh.id, "In review");
      return { settled: issueNumber };
    }
    return {};
  } catch (err) {
    const entry = { issue: issueNumber, error: errorMessage(err) };
    console.error(JSON.stringify({ kind: "sweep-unblocked", ...entry }));
    return { error: entry };
  }
};

const isPassiveAction = (spec: ActionSpec): boolean =>
  spec.kind === "set-status" ||
  spec.kind === "requeue-unmerged-pr-issue" ||
  spec.kind === "flush-pending-llm-sendback" ||
  spec.kind === "sendback-if-in-review" ||
  spec.kind === "recover-ci-failure" ||
  spec.kind === "recover-merge-conflict" ||
  spec.kind === "recheck-agent-auto-merge" ||
  spec.kind === "unblock-ready" ||
  spec.kind === "autostart-opened-issue";

const preserveReadyUnderKillSwitch = async (
  token: string,
  kind: string,
  issue: IssueDetailsNode & { id: string; number: number },
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  if (getProjectItem(issue)?.fieldValueByName?.optionId === BRIDGE_CONFIG.statusOptions.Ready) {
    return skipAct(kind, {
      issue: issue.number,
      status: "Ready",
      reason: "already-ready",
      killSwitchPreserved: true,
      ...extra,
    });
  }
  const itemId = await setProjectStatus(token, issue.id, "Ready");
  return {
    kind,
    issue: issue.number,
    status: "Ready",
    itemId,
    killSwitchPreserved: true,
    ...extra,
  };
};

const launchOrPreserveReady = (
  token: string,
  kind: string,
  issue: IssueDetailsNode & { id: string; number: number },
  body: string,
  rollbackStatus: StatusName,
  killSwitch: boolean,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> =>
  killSwitch
    ? preserveReadyUnderKillSwitch(token, kind, issue, extra)
    : launchWithStatus(
        token,
        kind,
        issue.id,
        issue.number,
        body,
        "In progress",
        rollbackStatus,
        extra,
      );

const runAction = async (
  token: string,
  spec: ActionSpec,
  payload: Payload,
  nowMs = Date.now(),
  recentlyTriggered?: ReadonlySet<number>,
  killSwitch = false,
): Promise<Record<string, unknown>> => {
  if (spec.kind === "trigger-dependabot") {
    if (spec.mode === "run") {
      const prNumber = getPath(payload, "pull_request.number");
      const headSha = getPath(payload, "pull_request.head.sha");
      if (
        typeof prNumber !== "number" ||
        typeof headSha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(headSha)
      ) {
        return { kind: spec.kind, mode: spec.mode, skipped: true };
      }
      await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${prNumber}/comments`, {
        body: `${BRIDGE_CONFIG.dependabotRunPrefix}${headSha} -->`,
      });
      return { kind: spec.kind, mode: spec.mode, issue: prNumber, sha: headSha };
    }
    const headSha = getPath(payload, "check_suite.head_sha");
    if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha)) {
      return { kind: spec.kind, mode: spec.mode, skipped: true };
    }
    const verified = await resolveCheckSuitePulls(
      token,
      payload,
      headSha,
      (ref) => ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix),
      isValidDependabotPull,
      true,
    );
    if (verified.length === 0) return { kind: spec.kind, mode: spec.mode, skipped: true };
    const triggered: number[] = [];
    for (const pr of verified) {
      await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${pr.number}/comments`, {
        body: `${BRIDGE_CONFIG.dependabotRecheckPrefix}${headSha} -->`,
      });
      triggered.push(pr.number);
    }
    return { kind: spec.kind, mode: spec.mode, sha: headSha, triggered };
  }
  if (spec.kind === "recheck-agent-auto-merge") {
    const headSha = getPath(payload, "check_suite.head_sha");
    const headBranch = getPath(payload, "check_suite.head_branch");
    if (typeof headSha !== "string" || !SHA40_RE.test(headSha) || typeof headBranch !== "string") {
      return skipAct(spec.kind);
    }
    const issueNumber = parseAgentIssueNumber(headBranch);
    if (issueNumber === null) return skipAct(spec.kind);
    const lowerSha = headSha.toLowerCase();
    const skipRecheck = (reason: string) =>
      skipAct(spec.kind, { issue: issueNumber, sha: lowerSha, reason });
    const commitRuns = await fetchCommitCheckRuns(token, lowerSha);
    if (commitRuns.truncated) return skipRecheck("unverified-check-runs");
    const checkState = inspectCommitChecksForRecheck(commitRuns.runs);
    if (checkState !== "ready") return skipRecheck(checkState);
    const verified = await resolveCheckSuitePulls(
      token,
      payload,
      headSha,
      (ref) => ref === headBranch,
      (pr, sha): pr is PullSummary & { number: number } =>
        isValidAgentPull(pr, headBranch, sha) && pr.base?.ref === "main",
      true,
      true,
    );
    if (verified.length === 0) return skipRecheck("no-matching-pr");
    const unarmed = verified.filter((pr) => pr.auto_merge == null);
    if (unarmed.length === 0) return skipRecheck("auto-merge-armed");
    const issueComments = await fetchAllIssueRestComments(token, issueNumber);
    if (issueComments.truncated) return skipRecheck("unverified-issue-comments");
    const pendingRecheck: Array<{ pr: PullSummary & { number: number }; marker: string }> = [];
    for (const pr of unarmed) {
      const marker = `${BRIDGE_CONFIG.autoMergeRecheckPrefix}pr=#${pr.number} sha=${lowerSha} -->`;
      const alreadyRechecked = issueComments.items.some(
        (c) => isBridgeRestComment(c) && c.body.trim().toLowerCase() === marker,
      );
      if (!alreadyRechecked) pendingRecheck.push({ pr, marker });
    }
    if (pendingRecheck.length === 0) return skipRecheck("already-rechecked");
    if (killSwitch) {
      const checked = checkRecoveryTarget(
        spec.kind,
        issueNumber,
        await fetchIssueDetailsByNumber(token, issueNumber),
        nowMs,
        { sha: lowerSha },
      );
      if (!checked.ok) return checked.result;
      let anyApproved = false;
      for (const { pr } of pendingRecheck) {
        const reviews = await fetchAllPullReviews(token, pr.number);
        if (reviews.truncated) return skipRecheck("unverified-reviews");
        if (hasLatestApprovedLlmReview(reviews.items, lowerSha)) {
          anyApproved = true;
          break;
        }
      }
      if (!anyApproved) return skipRecheck("not-approved");
      return preserveReadyUnderKillSwitch(token, spec.kind, checked.issue, { sha: lowerSha });
    }
    const triggered: number[] = [];
    for (const { pr, marker } of pendingRecheck) {
      await postComment(token, issueNumber, marker);
      triggered.push(pr.number);
    }
    return { kind: spec.kind, issue: issueNumber, sha: lowerSha, triggered };
  }
  if (spec.kind === "trigger-agent") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    if (spec.requireReadyTask) {
      const issue = await fetchIssueDetails(token, target.nodeId);
      if (
        !issue ||
        !isLeafTask(issue) ||
        !isTrustedIssueAuthor(issue) ||
        !isIssueUnblocked(issue)
      ) {
        return skipAct(spec.kind, { issue: target.number });
      }
      const needsOwner = inspectNeedsOwner(issue);
      if (needsOwner !== "none") {
        return skipAct(spec.kind, { issue: target.number, reason: needsOwner });
      }
      const comments = inspectIssueComments(issue, nowMs);
      if (!comments.verified) {
        return skipAct(spec.kind, { issue: target.number, reason: "unverified-comments" });
      }
      if (comments.inFlightLease) {
        return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
      }
      if (await hasOpenAgentPr(token, target.number)) {
        return skipAct(spec.kind, { issue: target.number, reason: "open-agent-pr" });
      }
    }
    await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${target.number}/comments`, {
      body: spec.body,
    });
    return { kind: spec.kind, issue: target.number };
  }
  if (spec.kind === "set-status") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || (!target.open && spec.status !== "Done")) {
      return { kind: spec.kind, skipped: true };
    }
    if (spec.onlyIfLatestStart) {
      const issue = await fetchIssueDetails(token, target.nodeId);
      if (!issue) return skipAct(spec.kind, { issue: target.number, status: spec.status });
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
      const issue = await fetchIssueDetails(token, target.nodeId);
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
      if (
        issue !== null &&
        isKillSwitchFailure &&
        isLeafTask(issue) &&
        isTrustedIssueAuthor(issue) &&
        inspectNeedsOwner(issue) === "none"
      ) {
        if (isIssueUnblocked(issue)) {
          targetStatus = "Ready";
        } else if (!(await hasOpenAgentPr(token, target.number))) {
          targetStatus = "Backlog";
        }
      }
    }
    const itemId = await setProjectStatus(token, target.nodeId, targetStatus);
    return { kind: spec.kind, issue: target.number, status: targetStatus, itemId };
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
      await fetchIssueDetails(token, target.nodeId),
      nowMs,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const pending = comments.pendingLlmReview;
    if (!pending) {
      return skipAct(spec.kind, { issue: issue.number, reason: "no-pending-llm-review" });
    }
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
    if (pending.prNumber !== null && pending.shaPrefix !== null) {
      const pr = await ghRest<PullSummary>(
        token,
        "GET",
        `/repos/${REPO_FULL}/pulls/${pending.prNumber}`,
      );
      const headSha = typeof pr.head?.sha === "string" ? pr.head.sha.toLowerCase() : "";
      if (
        pr.state !== "open" ||
        pr.draft === true ||
        pr.head?.ref !== `${BRIDGE_CONFIG.agentBranchPrefix}${issue.number}` ||
        pr.head?.repo?.full_name !== REPO_FULL ||
        pr.base?.repo?.full_name !== REPO_FULL ||
        !headSha.startsWith(pending.shaPrefix)
      ) {
        return skipAct(spec.kind, { issue: issue.number, reason: "stale-review-sha" });
      }
    } else if (!(await hasOpenAgentPr(token, issue.number))) {
      return skipAct(spec.kind, { issue: issue.number, reason: "no-open-agent-pr" });
    }
    return launchOrPreserveReady(token, spec.kind, issue, spec.body, "In review", killSwitch);
  }
  if (spec.kind === "sendback-if-in-review") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    let resolvedIssue: (IssueDetailsNode & { id: string; number: number }) | null = null;
    if (spec.allowInProgress === true) {
      const checked = checkRecoveryTarget(
        spec.kind,
        target.number,
        await fetchIssueDetails(token, target.nodeId),
        nowMs,
      );
      if (!checked.ok) return checked.result;
      const { issue, comments } = checked;
      resolvedIssue = issue;
      const current = getProjectItem(issue)?.fieldValueByName?.optionId ?? null;
      if (
        current !== BRIDGE_CONFIG.statusOptions["In review"] &&
        current !== BRIDGE_CONFIG.statusOptions["In progress"]
      ) {
        return skipAct(spec.kind, { issue: target.number, status: current });
      }
      if (comments.inFlightLease) {
        return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
      }
      const commentBody = getPath(payload, "comment.body");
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
          pr.state !== "open" ||
          pr.head?.repo?.full_name !== REPO_FULL ||
          !headSha.startsWith(prShaMatch[2].toLowerCase())
        ) {
          return skipAct(spec.kind, { issue: target.number, reason: "stale-review-sha" });
        }
      }
    } else {
      const issue = await fetchIssueDetails(token, target.nodeId);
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
      resolvedIssue = issue as IssueDetailsNode & { id: string; number: number };
      const current = getProjectItem(issue)?.fieldValueByName?.optionId ?? null;
      if (
        current !== BRIDGE_CONFIG.statusOptions["In review"] &&
        current !== BRIDGE_CONFIG.statusOptions["In progress"]
      ) {
        return { kind: spec.kind, issue: target.number, skipped: true, status: current };
      }
      const comments = inspectIssueComments(issue, nowMs);
      if (current === BRIDGE_CONFIG.statusOptions["In progress"]) {
        if (!comments.verified) {
          return skipAct(spec.kind, { issue: target.number, reason: "unverified-comments" });
        }
        if (comments.inFlightLease) {
          return skipAct(spec.kind, { issue: target.number, reason: "in-flight-lease" });
        }
      }
    }
    if (killSwitch) {
      if (!resolvedIssue)
        return skipAct(spec.kind, { issue: target.number, reason: "kill-switch" });
      if (spec.allowInProgress !== true) {
        if (!isIssueUnblocked(resolvedIssue)) {
          return skipAct(spec.kind, { issue: resolvedIssue.number, reason: "blocked" });
        }
        const needsOwner = inspectNeedsOwner(resolvedIssue);
        if (needsOwner !== "none") {
          return skipAct(spec.kind, { issue: resolvedIssue.number, reason: needsOwner });
        }
      }
      return preserveReadyUnderKillSwitch(token, spec.kind, resolvedIssue);
    }
    const itemId = await setProjectStatus(token, target.nodeId, "In progress");
    await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${target.number}/comments`, {
      body: spec.body,
    });
    return { kind: spec.kind, issue: target.number, status: "In progress", itemId };
  }
  if (spec.kind === "auto-retry-failed") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const checked = checkRecoveryTarget(
      spec.kind,
      target.number,
      await fetchIssueDetails(token, target.nodeId),
      nowMs,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    const rawWebhookCreatedAt = getPath(payload, "comment.created_at");
    const webhookCommentMs =
      typeof rawWebhookCreatedAt === "string" ? Date.parse(rawWebhookCreatedAt) : NaN;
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
    return launchWithStatus(
      token,
      spec.kind,
      issue.id,
      issue.number,
      spec.body,
      "In progress",
      "In review",
    );
  }
  if (spec.kind === "unblock-ready") {
    const closedNumber = getPath(payload, "issue.number");
    if (typeof closedNumber !== "number") return { kind: spec.kind, skipped: true };
    const blocking = await fetchAllBlockingDependents(token, closedNumber);
    if (blocking.truncated) {
      console.warn(JSON.stringify({ kind: spec.kind, closed: closedNumber, truncated: true }));
    }
    const openDownstream = blocking.items.filter((d) => d.state === "open");
    type UnblockCandidate =
      | { kind: "skip" }
      | { kind: "error"; issue: number; error: string }
      | {
          kind: "ready";
          id: string;
          number: number;
          previousStatus: "Backlog" | "In review" | "Ready";
          isDecomposedUnblock: boolean;
        };
    const inspected = await mapWithConcurrency(
      openDownstream,
      READ_CONCURRENCY,
      async (downstream): Promise<UnblockCandidate> => {
        try {
          const issue = await fetchIssueDetails(token, downstream.node_id);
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
          const isDecomposedUnblock = comments.hasPmDecomposed;
          if (!comments.verified || comments.inFlightLease) {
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
          if (
            openPr !== null &&
            (!isDecomposedUnblock || !(await openAgentPrNeedsRecovery(token, openPr, comments)))
          ) {
            return { kind: "skip" };
          }
          return {
            kind: "ready",
            id: issue.id,
            number: issue.number,
            previousStatus: wasBacklog ? "Backlog" : wasInReview ? "In review" : "Ready",
            isDecomposedUnblock,
          };
        } catch (err) {
          return { kind: "error", issue: downstream.number, error: errorMessage(err) };
        }
      },
    );
    const triggered: number[] = [];
    const promoted: number[] = [];
    const errors: Array<{ issue: number; error: string; rollbackError?: string }> = [];
    for (const item of inspected) {
      if (item.kind === "skip") continue;
      if (item.kind === "error") {
        const entry = { issue: item.issue, error: item.error };
        console.error(JSON.stringify({ kind: spec.kind, closed: closedNumber, ...entry }));
        errors.push(entry);
        continue;
      }
      const needsPromote = item.previousStatus !== "Ready";
      if (killSwitch) {
        if (needsPromote) {
          try {
            await setProjectStatus(token, item.id, "Ready");
            promoted.push(item.number);
          } catch (err) {
            const entry = { issue: item.number, error: errorMessage(err) };
            console.error(JSON.stringify({ kind: spec.kind, closed: closedNumber, ...entry }));
            errors.push(entry);
          }
        }
        continue;
      }
      let promotedCurrent = false;
      try {
        if (needsPromote) {
          await setProjectStatus(token, item.id, "Ready");
          promotedCurrent = true;
        }
        await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${item.number}/comments`, {
          body: item.isDecomposedUnblock ? BRIDGE_CONFIG.unblockedRetryMarker : spec.body,
        });
        if (needsPromote) promoted.push(item.number);
        triggered.push(item.number);
      } catch (err) {
        const entry: { issue: number; error: string; rollbackError?: string } = {
          issue: item.number,
          error: errorMessage(err),
        };
        if (promotedCurrent) {
          const rollbackError = await revertStatus(token, item.id, item.previousStatus);
          if (rollbackError !== null) entry.rollbackError = rollbackError;
        }
        console.error(JSON.stringify({ kind: spec.kind, closed: closedNumber, ...entry }));
        errors.push(entry);
      }
    }
    return {
      kind: spec.kind,
      closed: closedNumber,
      triggered,
      promoted,
      ...(blocking.truncated ? { truncated: true } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }
  if (spec.kind === "sweep-unblocked") {
    return sweepUnblocked(token, { nowMs, body: spec.body, excludeIssues: recentlyTriggered });
  }
  if (spec.kind === "autostart-opened-issue") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const issue = await fetchIssueDetails(token, target.nodeId);
    if (!issue?.id || typeof issue.number !== "number" || !isLeafTask(issue)) {
      return { kind: spec.kind, issue: target.number, skipped: true };
    }
    const needsOwner = inspectNeedsOwner(issue);
    if (needsOwner !== "none") {
      return { kind: spec.kind, issue: issue.number, skipped: true, reason: needsOwner };
    }
    const eventAction = getPath(payload, "action");
    const isReopened = eventAction === "reopened";
    const comments = inspectIssueComments(issue, nowMs);
    if (!comments.verified)
      return skipAct(spec.kind, { issue: issue.number, reason: "unverified-comments" });
    if (isReopened) {
      if (comments.inFlightLease)
        return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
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
        if (killSwitch) {
          return skipAct(spec.kind, {
            issue: issue.number,
            status: "Ready",
            reason: "already-ready",
            killSwitchPreserved: true,
          });
        }
        try {
          await postComment(token, issue.number, spec.body);
          return { kind: spec.kind, issue: issue.number, status: "Ready", triggered: true };
        } catch (err) {
          const entry = {
            kind: spec.kind,
            issue: issue.number,
            status: "Ready",
            triggered: false,
            error: errorMessage(err),
          };
          console.error(JSON.stringify(entry));
          return entry;
        }
      }
    }
    if (isIssueUnblocked(issue)) {
      if (killSwitch) {
        return preserveReadyUnderKillSwitch(
          token,
          spec.kind,
          issue as IssueDetailsNode & { id: string; number: number },
          {
            triggered: false,
          },
        );
      }
      return launchWithStatus(
        token,
        spec.kind,
        issue.id,
        issue.number,
        spec.body,
        "Ready",
        "Backlog",
      );
    }
    if (killSwitch && existingStatus === BRIDGE_CONFIG.statusOptions.Backlog) {
      return skipAct(spec.kind, {
        issue: issue.number,
        status: "Backlog",
        reason: "already-backlog",
        killSwitchPreserved: true,
      });
    }
    const itemId = await setProjectStatus(token, issue.id, "Backlog");
    const rechecked = await fetchIssueDetails(token, issue.id);
    if (rechecked && isLeafTask(rechecked) && isIssueUnblocked(rechecked)) {
      const recheckedComments = inspectIssueComments(rechecked, nowMs);
      const recheckedReady =
        rechecked.projectItems?.pageInfo?.hasNextPage === false &&
        getProjectItem(rechecked)?.fieldValueByName?.optionId ===
          BRIDGE_CONFIG.statusOptions.Backlog &&
        inspectNeedsOwner(rechecked) === "none" &&
        recheckedComments.verified &&
        (isReopened ? !recheckedComments.inFlightLease : !recheckedComments.hasAnyRunSignal);
      if (recheckedReady) {
        if (killSwitch) {
          const readyItemId = await setProjectStatus(token, issue.id, "Ready");
          return {
            kind: spec.kind,
            issue: issue.number,
            status: "Ready",
            itemId: readyItemId,
            triggered: false,
            killSwitchPreserved: true,
          };
        }
        return launchWithStatus(
          token,
          spec.kind,
          issue.id,
          issue.number,
          spec.body,
          "Ready",
          "Backlog",
        );
      }
    }
    return {
      kind: spec.kind,
      issue: issue.number,
      status: "Backlog",
      itemId,
      triggered: false,
      ...(killSwitch ? { killSwitchPreserved: true } : {}),
    };
  }
  if (spec.kind === "recover-merge-conflict") {
    let issueNumber = parseAgentIssueNumber(getPath(payload, "pull_request.head.ref"));
    let issueNode: IssueDetailsNode | null = null;
    if (issueNumber !== null) {
      if (
        getPath(payload, "pull_request.state") !== "open" ||
        getPath(payload, "pull_request.draft") === true
      ) {
        return skipAct(spec.kind, { issue: issueNumber, reason: "stale-dequeued-pr" });
      }
      issueNode = await fetchIssueDetailsByNumber(token, issueNumber);
    } else {
      const commentBody = getPath(payload, "comment.body");
      const match =
        typeof commentBody === "string" ? RESTACK_CONFLICT_RE.exec(commentBody.trim()) : null;
      if (!match?.[1]) return skipAct(spec.kind);
      const target = await resolveIssueTarget(token, payload);
      if (!target || !target.open) return skipAct(spec.kind);
      issueNumber = target.number;
      const prNumber = Number.parseInt(match[1], 10);
      const pr = await ghRest<PullSummary>(token, "GET", `/repos/${REPO_FULL}/pulls/${prNumber}`);
      if (
        pr.state !== "open" ||
        pr.draft === true ||
        pr.head?.ref !== `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}` ||
        pr.head?.repo?.full_name !== REPO_FULL ||
        pr.base?.repo?.full_name !== REPO_FULL
      ) {
        return skipAct(spec.kind, { issue: issueNumber, pr: prNumber, reason: "stale-restack-pr" });
      }
      issueNode = await fetchIssueDetails(token, target.nodeId);
    }
    const checked = checkRecoveryTarget(spec.kind, issueNumber, issueNode, nowMs);
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    if (comments.inFlightLease)
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    if (
      comments.latestMergeConflictMs !== null &&
      nowMs - comments.latestMergeConflictMs < BRIDGE_CONFIG.mergeConflictCooldownMs
    ) {
      return skipAct(spec.kind, { issue: issue.number, reason: "merge-conflict-cooldown" });
    }
    return launchOrPreserveReady(token, spec.kind, issue, spec.body, "In review", killSwitch);
  }
  if (spec.kind === "requeue-unmerged-pr-issue") {
    const issueNumber = parseAgentIssueNumber(getPath(payload, "pull_request.head.ref"));
    if (issueNumber === null) return skipAct(spec.kind);
    const checked = checkRecoveryTarget(
      spec.kind,
      issueNumber,
      await fetchIssueDetailsByNumber(token, issueNumber),
      nowMs,
      undefined,
      false,
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    if (comments.inFlightLease)
      return skipAct(spec.kind, { issue: issue.number, reason: "in-flight-lease" });
    const currentStatus = getProjectItem(issue)?.fieldValueByName?.optionId ?? null;
    if (currentStatus === BRIDGE_CONFIG.statusOptions.Done) {
      return skipAct(spec.kind, { issue: issue.number, status: currentStatus });
    }
    if (currentStatus === BRIDGE_CONFIG.statusOptions.Backlog) {
      return skipAct(spec.kind, { issue: issue.number, reason: "already-backlog" });
    }
    const itemId = await setProjectStatus(token, issue.id, "Backlog");
    if (!killSwitch) {
      await postComment(token, issue.number, BRIDGE_CONFIG.requeueMarker);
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
    let llmReviewOnlyFailure = false;
    const checkSuiteId = getPath(payload, "check_suite.id");
    if (typeof checkSuiteId === "number") {
      const { runs, truncated } = await fetchAllCheckRuns(token, checkSuiteId);
      const failedRuns = runs.filter(
        (r) => typeof r.conclusion === "string" && FATAL_CHECK_CONCLUSIONS.has(r.conclusion),
      );
      if (!truncated && failedRuns.length > 0) {
        const blockingFailedRuns = failedRuns.filter((r) => !isNonBlockingCheckRun(r.name));
        if (blockingFailedRuns.length === 0) {
          return skipCi("non-blocking-or-llm-review");
        }
        if (blockingFailedRuns.every((r) => isLlmReviewCheckRun(r.name))) {
          llmReviewOnlyFailure = true;
        }
      }
    }
    const checked = checkRecoveryTarget(
      spec.kind,
      issueNumber,
      await fetchIssueDetailsByNumber(token, issueNumber),
      nowMs,
      { sha: headSha },
    );
    if (!checked.ok) return checked.result;
    const { issue, comments } = checked;
    if (llmReviewOnlyFailure) {
      if ([...comments.llmReviewChangesRequestedShas].some((s) => lowerSha.startsWith(s))) {
        return skipCi("llm-review-handled");
      }
      const reviews = await fetchAllPullReviews(token, targetPr.number);
      if (reviews.truncated) return skipCi("unverified-reviews");
      const hasReviewVerdict = reviews.items.some(
        (r) =>
          r.user?.type === "Bot" &&
          r.user.login === BRIDGE_CONFIG.reviewBotLogin &&
          typeof r.commit_id === "string" &&
          r.commit_id.toLowerCase() === lowerSha &&
          (r.state === "CHANGES_REQUESTED" || r.state === "APPROVED"),
      );
      if (hasReviewVerdict) return skipCi("llm-review-handled");
      const rerunKey = `${targetPr.number}:${lowerSha}`;
      const lastRerunMs = comments.latestPrReviewRerunMs.get(rerunKey);
      if (
        lastRerunMs !== undefined &&
        nowMs - lastRerunMs < BRIDGE_CONFIG.prReviewRerunCooldownMs
      ) {
        return skipCi("pr-review-rerun-cooldown");
      }
      if (killSwitch) {
        return preserveReadyUnderKillSwitch(token, spec.kind, issue, {
          pr: targetPr.number,
          sha: lowerSha,
          prReviewRerun: true,
        });
      }
      const rerunMarker = `${BRIDGE_CONFIG.prReviewRerunPrefix}pr=#${targetPr.number} sha=${lowerSha} -->`;
      await postComment(token, issue.number, rerunMarker);
      return {
        kind: spec.kind,
        issue: issue.number,
        pr: targetPr.number,
        sha: lowerSha,
        prReviewRerun: true,
      };
    }
    if (comments.inFlightLease) return skipCi("in-flight-lease");
    if (comments.retriedCiFailureShas.has(lowerSha)) return skipCi("already-retried-sha");
    if ([...comments.llmReviewChangesRequestedShas].some((s) => lowerSha.startsWith(s))) {
      return skipCi("llm-review-handled");
    }
    return launchOrPreserveReady(
      token,
      spec.kind,
      issue,
      `${BRIDGE_CONFIG.ciFailurePrefix}sha=${lowerSha} -->`,
      "In review",
      killSwitch,
      { sha: lowerSha },
    );
  }
  return { kind: (spec as ActionSpec).kind, skipped: true };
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
  const token = await mintInstallationToken(c.env);
  const results: Array<{ rule: string; actions: Array<Record<string, unknown>> }> = [];
  const recentlyTriggered = new Set<number>();
  for (const rule of matched) {
    const actions: Array<Record<string, unknown>> = [];
    for (const spec of rule.run) {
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
        );
        if (typeof res.issue === "number" && res.triggered === true) {
          recentlyTriggered.add(res.issue);
        }
        if (Array.isArray(res.triggered)) {
          for (const item of res.triggered) {
            if (typeof item === "number") recentlyTriggered.add(item);
          }
        }
        actions.push(res);
      } catch (err) {
        const entry = { kind: spec.kind, error: errorMessage(err) };
        console.error(JSON.stringify({ delivery, event, rule: rule.name, ...entry }));
        actions.push(entry);
      }
    }
    results.push({ rule: rule.name, actions });
  }
  const hasActionErrors = results.some((r) =>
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
      results,
    }),
  );
  return c.json(
    { ok: !hasActionErrors, ...(killSwitch ? { killSwitch: true } : {}), results },
    hasActionErrors ? 500 : 200,
  );
});

export const handleScheduled = async (
  controller: { cron?: string; scheduledTime?: number },
  env: Bindings,
  options?: { nowMs?: number; maxLaunchesPerSweep?: number },
): Promise<Record<string, unknown>> => {
  if (await isKillSwitchEnabled(env)) {
    const skipped = {
      scheduled: true,
      cron: controller.cron ?? "",
      killSwitch: true,
      skipped: true,
    };
    console.log(JSON.stringify(skipped));
    return skipped;
  }
  const token = await mintInstallationToken(env);
  const sweep = await sweepUnblocked(token, options);
  const out = { scheduled: true, cron: controller.cron ?? "", sweep };
  console.log(JSON.stringify(out));
  return out;
};

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Bindings, ctx: ExecutionContext): void {
    ctx.waitUntil(handleScheduled(controller, env));
  },
};
