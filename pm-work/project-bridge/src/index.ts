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
  | { kind: "trigger-agent"; body: string }
  | { kind: "set-status"; status: StatusName }
  | { kind: "sendback-if-in-review"; body: string }
  | { kind: "unblock-ready"; body: string }
  | { kind: "promote-next-backlog"; body: string }
  | { kind: "autostart-opened-issue"; body: string }
  | { kind: "requeue-closed-agent-pr" }
  | { kind: "trigger-dependabot"; mode: "run" | "recheck" };

type Rule = {
  name: string;
  event: string;
  action: string | readonly string[];
  match: Record<string, MatchPredicate>;
  run: readonly ActionSpec[];
};

type Bindings = {
  GITHUB_APP_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
};

type Payload = Record<string, unknown>;

export const BRIDGE_CONFIG = {
  owner: "signature-studio",
  repo: "signature-studio",
  botLogin: "oc-bridge-for-signature-studio[bot]",
  workerBotLogin: "oc-worker-for-signature-studio[bot]",
  reviewBotLogin: "oc-pm-for-signature-studio[bot]",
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
  startedMarker: "<!-- harness-v2:status:in-progress -->",
  attemptPrefix: "<!-- harness-v2:attempt:",
  breakerMarker: "<!-- harness-v2:circuit-breaker -->",
  llmReviewMarker: "<!-- harness-v2:llm-review:changes-requested -->",
  agentBranchPrefix: "agent/issue-",
  dependabotLogin: "dependabot[bot]",
  dependabotBranchPrefix: "dependabot/",
  dependabotRunPrefix: "<!-- project-bridge:dependabot:run ",
  dependabotRecheckPrefix: "<!-- project-bridge:dependabot:recheck ",
} as const;

const REPO_FULL = `${BRIDGE_CONFIG.owner}/${BRIDGE_CONFIG.repo}`;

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
    run: [{ kind: "trigger-agent", body: BRIDGE_CONFIG.runMarker }],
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
      "comment.author_association": ["OWNER", "MEMBER", "COLLABORATOR"],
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
    run: [{ kind: "sendback-if-in-review", body: BRIDGE_CONFIG.llmSendbackMarker }],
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
    run: [{ kind: "set-status", status: "In progress" }],
  },
  {
    name: "agent-finished-in-review",
    event: "issue_comment",
    action: "created",
    match: {
      "issue.pull_request": undefined,
      "sender.login": BRIDGE_CONFIG.workerBotLogin,
      "comment.body": { startsWithAny: [BRIDGE_CONFIG.attemptPrefix, BRIDGE_CONFIG.breakerMarker] },
    },
    run: [{ kind: "set-status", status: "In review" }],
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
      { kind: "promote-next-backlog", body: BRIDGE_CONFIG.runMarker },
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
      "check_suite.app.slug": "github-actions",
      "check_suite.conclusion": "success",
      "check_suite.head_branch": { startsWith: BRIDGE_CONFIG.dependabotBranchPrefix },
    },
    run: [{ kind: "trigger-dependabot", mode: "recheck" }],
  },
  {
    name: "issue-opened-autostart",
    event: "issues",
    action: "opened",
    match: {
      "repository.full_name": REPO_FULL,
      "issue.state": "open",
      "sender.type": { not: "Bot" },
      "sender.login": { not: BRIDGE_CONFIG.workerBotLogin },
      "issue.author_association": ["OWNER", "MEMBER", "COLLABORATOR"],
    },
    run: [{ kind: "autostart-opened-issue", body: BRIDGE_CONFIG.runMarker }],
  },
  {
    name: "unmerged-agent-pr-requeue",
    event: "pull_request",
    action: "closed",
    match: {
      "repository.full_name": REPO_FULL,
      "pull_request.merged": false,
      "pull_request.head.ref": { startsWith: BRIDGE_CONFIG.agentBranchPrefix },
      "pull_request.base.ref": "main",
      "pull_request.head.repo.full_name": REPO_FULL,
      "pull_request.base.repo.full_name": REPO_FULL,
    },
    run: [{ kind: "requeue-closed-agent-pr" }],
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
    const actions = Array.isArray(rule.action) ? rule.action : [rule.action];
    if (typeof action !== "string" || !actions.includes(action)) return false;
    return Object.entries(rule.match).every(([path, pred]) =>
      matchPredicate(getPath(payload, path), pred),
    );
  });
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
  allowNotFound = false,
): Promise<T> => {
  const res = await fetch(`${API_BASE}/graphql`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL failed (${res.status}): ${await res.text()}`);
  const json = (await res.json()) as {
    data?: T;
    errors?: Array<{ type?: string; message: string }>;
  };
  if (json.errors && json.errors.length > 0) {
    if (allowNotFound && json.errors.every((e) => e.type === "NOT_FOUND")) {
      return (json.data ?? {}) as T;
    }
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }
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

const getProjectStatusOptionId = async (token: string, nodeId: string): Promise<string | null> => {
  const data = await ghGraphql<{
    node: {
      projectItems?: {
        nodes: Array<{
          project: { id: string };
          fieldValueByName: { optionId?: string } | null;
        }>;
      };
    } | null;
  }>(
    token,
    'query($id: ID!) { node(id: $id) { ... on Issue { projectItems(first: 10) { nodes { project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } } } }',
    { id: nodeId },
  );
  const item = data.node?.projectItems?.nodes.find(
    (entry) => entry.project.id === BRIDGE_CONFIG.projectId,
  );
  return item?.fieldValueByName?.optionId ?? null;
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

type SnapshotProjectItem = {
  isArchived?: boolean;
  project?: { id?: string } | null;
  fieldValueByName?: { optionId?: string } | null;
};

type SnapshotIssueNode = {
  id?: string;
  number?: number;
  state?: string;
  repository?: { nameWithOwner?: string } | null;
  issueType?: { name?: string } | null;
  subIssues?: { totalCount?: number } | null;
  blockedBy?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes?: Array<{ state?: string } | null> | null;
  } | null;
  projectItems?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes?: Array<SnapshotProjectItem | null> | null;
  } | null;
};

type OpenProjectSnapshot = {
  activeCount: number;
  truncated: boolean;
  nextBacklog: { id: string; number: number } | null;
};

const MAX_SNAPSHOT_PAGES = 20;
const AGENT_BRANCH_RE = /^agent\/issue-(\d+)$/;

const OPEN_PROJECT_SNAPSHOT_QUERY =
  'query($owner: String!, $name: String!, $cursor: String) { repository(owner: $owner, name: $name) { issues(states: OPEN, first: 50, after: $cursor, orderBy: { field: CREATED_AT, direction: ASC }) { pageInfo { hasNextPage endCursor } nodes { id number state issueType { name } subIssues(first: 1) { totalCount } blockedBy(first: 20) { pageInfo { hasNextPage } nodes { state } } projectItems(first: 20) { pageInfo { hasNextPage } nodes { isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } } } } }';

const ISSUE_DETAILS_QUERY =
  'query($id: ID!) { node(id: $id) { ... on Issue { id number state repository { nameWithOwner } issueType { name } subIssues(first: 1) { totalCount } blockedBy(first: 20) { pageInfo { hasNextPage } nodes { state } } projectItems(first: 20) { pageInfo { hasNextPage } nodes { isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } } } }';

const ISSUE_BY_NUMBER_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { id number state projectItems(first: 20) { pageInfo { hasNextPage } nodes { isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } } } }';

export const parseAgentIssueBranch = (ref: unknown): number | null => {
  if (typeof ref !== "string") return null;
  const match = AGENT_BRANCH_RE.exec(ref);
  const digits = match?.[1];
  if (!digits) return null;
  const num = Number(digits);
  return Number.isSafeInteger(num) && num > 0 && String(num) === digits ? num : null;
};

const getProjectItem = (node: SnapshotIssueNode): SnapshotProjectItem | undefined =>
  node.projectItems?.nodes?.find(
    (entry): entry is SnapshotProjectItem => entry?.project?.id === BRIDGE_CONFIG.projectId,
  );

const isIssueUnblocked = (node: SnapshotIssueNode): boolean =>
  node.subIssues?.totalCount === 0 &&
  node.blockedBy?.pageInfo?.hasNextPage === false &&
  Array.isArray(node.blockedBy.nodes) &&
  node.blockedBy.nodes.every((blocker) => blocker?.state === "CLOSED");

export const summarizeOpenProjectIssues = (
  nodes: readonly (SnapshotIssueNode | null)[],
  truncated = false,
): OpenProjectSnapshot => {
  let activeCount = 0;
  const backlogCandidates: Array<{ id: string; number: number }> = [];
  for (const node of nodes) {
    if (!node) {
      activeCount++;
      continue;
    }
    if (node.state !== "OPEN") continue;
    if (node.projectItems?.pageInfo?.hasNextPage !== false) {
      activeCount++;
      continue;
    }
    const projectItem = getProjectItem(node);
    const optionId = projectItem?.fieldValueByName?.optionId;
    if (
      projectItem &&
      projectItem.isArchived !== true &&
      (optionId === BRIDGE_CONFIG.statusOptions.Ready ||
        optionId === BRIDGE_CONFIG.statusOptions["In progress"])
    ) {
      activeCount++;
      continue;
    }
    if (
      typeof node.id === "string" &&
      node.id.length > 0 &&
      typeof node.number === "number" &&
      node.issueType?.name === "Task" &&
      isIssueUnblocked(node) &&
      projectItem?.isArchived === false &&
      optionId === BRIDGE_CONFIG.statusOptions.Backlog
    ) {
      backlogCandidates.push({ id: node.id, number: node.number });
    }
  }
  backlogCandidates.sort((a, b) => a.number - b.number);
  return {
    activeCount,
    truncated,
    nextBacklog: truncated || activeCount > 0 ? null : (backlogCandidates[0] ?? null),
  };
};

type OpenIssuesPageData = {
  repository?: {
    issues?: {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      nodes?: Array<SnapshotIssueNode | null>;
    };
  } | null;
};

const fetchOpenProjectSnapshot = async (token: string): Promise<OpenProjectSnapshot> => {
  const nodes: Array<SnapshotIssueNode | null> = [];
  let cursor: string | null = null;
  let truncated = false;
  for (let page = 0; page < MAX_SNAPSHOT_PAGES; page++) {
    const data: OpenIssuesPageData = await ghGraphql<OpenIssuesPageData>(
      token,
      OPEN_PROJECT_SNAPSHOT_QUERY,
      {
        owner: BRIDGE_CONFIG.owner,
        name: BRIDGE_CONFIG.repo,
        cursor,
      },
    );
    const conn = data.repository?.issues;
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== "boolean") {
      truncated = true;
      break;
    }
    nodes.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    if (page === MAX_SNAPSHOT_PAGES - 1 || !conn.pageInfo.endCursor) {
      truncated = true;
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  return summarizeOpenProjectIssues(nodes, truncated);
};

type DependabotPull = {
  number?: number;
  state?: string;
  draft?: boolean;
  user?: { login?: string };
  head?: { ref?: string; sha?: string; repo?: { id?: number; full_name?: string } };
  base?: { ref?: string; repo?: { id?: number; full_name?: string } };
};

type CheckSuitePull = {
  number?: unknown;
  head?: { ref?: unknown; sha?: unknown; repo?: { id?: unknown } };
  base?: { ref?: unknown; repo?: { id?: unknown } };
};

const isValidDependabotPull = (
  pr: DependabotPull,
  headSha: string,
): pr is DependabotPull & { number: number } =>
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

const runAction = async (
  token: string,
  spec: ActionSpec,
  payload: Payload,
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
    const rawPrs = getPath(payload, "check_suite.pull_requests");
    const candidateNums: number[] = [];
    if (Array.isArray(rawPrs)) {
      for (const entry of rawPrs) {
        const p = entry as CheckSuitePull;
        if (
          typeof p.number === "number" &&
          p.base?.ref === "main" &&
          typeof p.head?.ref === "string" &&
          p.head.ref.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
          p.head.sha === headSha &&
          typeof p.head.repo?.id === "number" &&
          p.head.repo.id === p.base?.repo?.id &&
          !candidateNums.includes(p.number)
        ) {
          candidateNums.push(p.number);
        }
      }
    }
    const verified: Array<DependabotPull & { number: number }> = [];
    if (candidateNums.length > 0) {
      for (const num of candidateNums) {
        const pr = await ghRest<DependabotPull>(token, "GET", `/repos/${REPO_FULL}/pulls/${num}`);
        if (isValidDependabotPull(pr, headSha)) verified.push(pr);
      }
    } else if (!Array.isArray(rawPrs) || rawPrs.length === 0) {
      const pulls = await ghRest<DependabotPull[]>(
        token,
        "GET",
        `/repos/${REPO_FULL}/commits/${headSha}/pulls?per_page=20`,
      );
      for (const pr of pulls) {
        if (
          isValidDependabotPull(pr, headSha) &&
          !verified.some((existing) => existing.number === pr.number)
        ) {
          verified.push(pr);
        }
      }
    }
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
  if (spec.kind === "trigger-agent") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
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
    const itemId = await setProjectStatus(token, target.nodeId, spec.status);
    return { kind: spec.kind, issue: target.number, status: spec.status, itemId };
  }
  if (spec.kind === "sendback-if-in-review") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const current = await getProjectStatusOptionId(token, target.nodeId);
    if (current !== BRIDGE_CONFIG.statusOptions["In review"]) {
      return { kind: spec.kind, issue: target.number, skipped: true, status: current };
    }
    const itemId = await setProjectStatus(token, target.nodeId, "In progress");
    await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${target.number}/comments`, {
      body: spec.body,
    });
    return { kind: spec.kind, issue: target.number, status: "In progress", itemId };
  }
  if (spec.kind === "unblock-ready") {
    const closedNumber = getPath(payload, "issue.number");
    if (typeof closedNumber !== "number") return { kind: spec.kind, skipped: true };
    const blocking = await ghRest<Array<{ number: number; node_id: string; state: string }>>(
      token,
      "GET",
      `/repos/${REPO_FULL}/issues/${closedNumber}/dependencies/blocking?per_page=100`,
    );
    const triggered: number[] = [];
    for (const downstream of blocking) {
      if (downstream.state !== "open") continue;
      const status = await getProjectStatusOptionId(token, downstream.node_id);
      if (status !== BRIDGE_CONFIG.statusOptions.Ready) continue;
      await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${downstream.number}/comments`, {
        body: spec.body,
      });
      triggered.push(downstream.number);
    }
    return { kind: spec.kind, closed: closedNumber, triggered };
  }
  if (spec.kind === "promote-next-backlog") {
    const snapshot = await fetchOpenProjectSnapshot(token);
    if (snapshot.truncated || snapshot.activeCount > 0 || !snapshot.nextBacklog) {
      return {
        kind: spec.kind,
        skipped: true,
        activeCount: snapshot.activeCount,
        truncated: snapshot.truncated,
      };
    }
    const candidate = snapshot.nextBacklog;
    const itemId = await setProjectStatus(token, candidate.id, "Ready");
    await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${candidate.number}/comments`, {
      body: spec.body,
    });
    return { kind: spec.kind, promoted: candidate.number, status: "Ready", itemId };
  }
  if (spec.kind === "autostart-opened-issue") {
    const target = await resolveIssueTarget(token, payload);
    if (!target || !target.open) return { kind: spec.kind, skipped: true };
    const data = await ghGraphql<{ node: SnapshotIssueNode | null }>(token, ISSUE_DETAILS_QUERY, {
      id: target.nodeId,
    });
    const issue = data.node;
    if (
      !issue?.id ||
      typeof issue.number !== "number" ||
      issue.state !== "OPEN" ||
      issue.repository?.nameWithOwner !== REPO_FULL ||
      issue.issueType?.name !== "Task"
    ) {
      return { kind: spec.kind, issue: target.number, skipped: true };
    }
    if (issue.projectItems?.pageInfo?.hasNextPage !== false) {
      return { kind: spec.kind, issue: issue.number, skipped: true };
    }
    const existingItem = getProjectItem(issue);
    if (existingItem?.isArchived === true) {
      return { kind: spec.kind, issue: issue.number, skipped: true };
    }
    const existingStatus = existingItem?.fieldValueByName?.optionId ?? null;
    if (existingStatus !== null && existingStatus !== BRIDGE_CONFIG.statusOptions.Backlog) {
      return { kind: spec.kind, issue: issue.number, skipped: true, status: existingStatus };
    }
    if (isIssueUnblocked(issue)) {
      const snapshot = await fetchOpenProjectSnapshot(token);
      if (!snapshot.truncated && snapshot.activeCount === 0) {
        const itemId = await setProjectStatus(token, issue.id, "Ready");
        await ghRest(token, "POST", `/repos/${REPO_FULL}/issues/${issue.number}/comments`, {
          body: spec.body,
        });
        return { kind: spec.kind, issue: issue.number, status: "Ready", itemId, triggered: true };
      }
    }
    const itemId = await setProjectStatus(token, issue.id, "Backlog");
    return { kind: spec.kind, issue: issue.number, status: "Backlog", itemId, triggered: false };
  }
  const issueNumber = parseAgentIssueBranch(getPath(payload, "pull_request.head.ref"));
  if (issueNumber === null) return { kind: spec.kind, skipped: true };
  const data = await ghGraphql<{ repository?: { issue?: SnapshotIssueNode | null } | null }>(
    token,
    ISSUE_BY_NUMBER_QUERY,
    { owner: BRIDGE_CONFIG.owner, name: BRIDGE_CONFIG.repo, number: issueNumber },
    true,
  );
  const issue = data.repository?.issue;
  if (!issue?.id || typeof issue.number !== "number" || issue.state !== "OPEN") {
    return { kind: spec.kind, issue: issueNumber, skipped: true };
  }
  if (issue.projectItems?.pageInfo?.hasNextPage !== false) {
    return { kind: spec.kind, issue: issue.number, skipped: true };
  }
  const projectItem = getProjectItem(issue);
  if (!projectItem || projectItem.isArchived !== false) {
    return { kind: spec.kind, issue: issue.number, skipped: true };
  }
  const current = projectItem.fieldValueByName?.optionId ?? null;
  if (
    current !== BRIDGE_CONFIG.statusOptions["In progress"] &&
    current !== BRIDGE_CONFIG.statusOptions["In review"]
  ) {
    return { kind: spec.kind, issue: issue.number, skipped: true, status: current };
  }
  const itemId = await setProjectStatus(token, issue.id, "Backlog");
  return { kind: spec.kind, issue: issue.number, status: "Backlog", itemId };
};

export const app = new Hono<{ Bindings: Bindings }>();

app.get("/health", (c) => c.json({ ok: true, rules: RULES.length }));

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
  const token = await mintInstallationToken(c.env);
  const results: Array<{ rule: string; actions: Array<Record<string, unknown>> }> = [];
  for (const rule of matched) {
    const actions: Array<Record<string, unknown>> = [];
    for (const spec of rule.run) actions.push(await runAction(token, spec, payload));
    results.push({ rule: rule.name, actions });
  }
  console.log(JSON.stringify({ delivery, event, action: getPath(payload, "action"), results }));
  return c.json({ ok: true, results });
});

export default app;
