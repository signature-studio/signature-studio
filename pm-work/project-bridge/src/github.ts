import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  CRON_LIMITS,
  isNonBlockingCheckName,
  isTrustedTaskAuthor,
  parseAgentIssueNumber,
  parseBlockedByFromBody,
  parseProjectStatusName,
  resolveDispatchMode,
} from "./config.ts";
import type {
  BridgeEffect,
  CheckRunSummary,
  DispatchMode,
  Env,
  LiveComment,
  LiveIssueSnapshot,
  LivePrSnapshot,
  LiveReview,
  ProjectStatus,
} from "./types.ts";

const PKCS8_RSA_PREFIX = new Uint8Array([
  0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

const TRANSIENT_STATUSES = new Set([499, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE"]);
const RETRY_DELAYS_MS = [250, 750, 1500] as const;
const TRANSIENT_NET_RE =
  /fetch failed|failed to fetch|networkerror|network error|connection reset|econnreset|etimedout|socket hang up|unexpected end of json/i;

export class GhHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export const isTransientGitHubError = (err: unknown): boolean => {
  if (err instanceof GhHttpError) return TRANSIENT_STATUSES.has(err.status);
  return err instanceof Error && TRANSIENT_NET_RE.test(err.message);
};

export const isMissingIssueError = (err: unknown): boolean =>
  err instanceof GhHttpError && (err.status === 404 || err.status === 410);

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SubrequestBudget {
  used: number;
  limit: number;
}

export class SubrequestBudgetError extends Error {
  constructor(used: number, limit: number) {
    super(`Scheduled subrequest budget exhausted (${used}/${limit})`);
  }
}

export const ghRest = async <T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  allowRetry = IDEMPOTENT_METHODS.has(method.toUpperCase()),
  budget?: SubrequestBudget,
): Promise<T> => {
  const url = `${BRIDGE_CONFIG.apiBase}${path}`;
  const maxRetries = allowRetry ? RETRY_DELAYS_MS.length : 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (budget) {
      if (budget.used + 1 > budget.limit) {
        throw new SubrequestBudgetError(budget.used + 1, budget.limit);
      }
      budget.used++;
    }
    try {
      const res = await fetch(url, {
        method,
        headers: ghHeaders(token),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const canRetry =
          allowRetry &&
          TRANSIENT_STATUSES.has(res.status) &&
          attempt < maxRetries &&
          (!budget || budget.used + 1 <= budget.limit);
        if (canRetry) {
          await sleep(RETRY_DELAYS_MS[attempt] ?? 1500);
          continue;
        }
        throw new GhHttpError(
          `GitHub REST ${method} ${path} failed (${res.status}): ${errText}`,
          res.status,
        );
      }
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    } catch (err) {
      lastErr = err;
      const canRetry =
        allowRetry &&
        !(err instanceof GhHttpError) &&
        !(err instanceof SubrequestBudgetError) &&
        isTransientGitHubError(err) &&
        attempt < maxRetries &&
        (!budget || budget.used + 1 <= budget.limit);
      if (canRetry) {
        await sleep(RETRY_DELAYS_MS[attempt] ?? 1500);
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
};

export const ghGraphql = async <T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  budget?: SubrequestBudget,
): Promise<T> => {
  const json = await ghRest<{ data?: T; errors?: Array<{ message?: string }> }>(
    token,
    "POST",
    "/graphql",
    { query, variables },
    true,
    budget,
  );
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message ?? "").join("; ")}`);
  }
  return json.data as T;
};

let cachedToken: { key: string; token: string; expiresAtMs: number } | null = null;

export const clearTokenCache = (): void => {
  cachedToken = null;
};

export const mintInstallationToken = async (
  env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_INSTALLATION_ID" | "GITHUB_APP_PRIVATE_KEY">,
  nowMs = Date.now(),
  budget?: SubrequestBudget,
): Promise<string> => {
  const cacheKey = `${env.GITHUB_APP_ID}:${env.GITHUB_APP_INSTALLATION_ID}`;
  if (cachedToken && cachedToken.key === cacheKey && nowMs < cachedToken.expiresAtMs - 300_000) {
    return cachedToken.token;
  }
  const jwt = await signAppJwt(
    env.GITHUB_APP_ID,
    env.GITHUB_APP_PRIVATE_KEY,
    Math.floor(nowMs / 1000),
  );
  const data = await ghRest<{ token: string; expires_at?: string }>(
    jwt,
    "POST",
    `/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
    undefined,
    true,
    budget,
  );
  const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : nowMs + 3_300_000;
  cachedToken = { key: cacheKey, token: data.token, expiresAtMs };
  return data.token;
};

export const setProjectStatus = async (
  token: string,
  contentNodeId: string,
  status: ProjectStatus,
  budget?: SubrequestBudget,
  existingItemId?: string | null,
): Promise<string> => {
  let itemId = existingItemId ?? null;
  if (!itemId) {
    const added = await ghGraphql<{ addProjectV2ItemById: { item: { id: string } } }>(
      token,
      "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
      { project: BRIDGE_CONFIG.projectId, content: contentNodeId },
      budget,
    );
    itemId = added.addProjectV2ItemById.item.id;
  }
  await ghGraphql<unknown>(
    token,
    "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }",
    {
      project: BRIDGE_CONFIG.projectId,
      item: itemId,
      field: BRIDGE_CONFIG.statusFieldId,
      option: BRIDGE_CONFIG.statusOptions[status],
    },
    budget,
  );
  return itemId;
};

const MAX_GRAPHQL_PAGES = 10;
const MAX_REST_PAGES = 10;
const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

export interface RestIssueComment {
  id?: number;
  body?: string | null;
  created_at?: string;
  user?: { login?: string; type?: string } | null;
}

export interface PullReviewSummary {
  id?: number;
  state?: string | null;
  commit_id?: string | null;
  submitted_at?: string | null;
  user?: { login?: string; type?: string } | null;
}

export const normalizeGraphqlActorLogin = (
  author?: { __typename?: string | null; login?: string | null } | null,
): string | null => {
  if (!author?.login) return null;
  if (author.__typename === "Bot" && !author.login.endsWith("[bot]")) {
    return `${author.login}[bot]`;
  }
  return author.login;
};

const parseIsoMs = (raw?: string | null): number => {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
};

export const fetchOpenBlockedBy = async (
  token: string,
  issueNumber: number,
  budget?: SubrequestBudget,
): Promise<number[]> => {
  const blockers = new Set<number>();
  let cursor: string | null = null;
  let truncated = false;
  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    const data: {
      repository?: {
        issue?: {
          blockedBy?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<{ number?: number; state?: string } | null>;
          };
        };
      };
    } = await ghGraphql(
      token,
      `query($owner: String!, $repo: String!, $num: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          issue(number: $num) {
            blockedBy(first: 50, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes { number state }
            }
          }
        }
      }`,
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: issueNumber, cursor },
      budget,
    );
    const conn = data.repository?.issue?.blockedBy;
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== "boolean") {
      throw new Error(`blockedBy connection missing for issue #${issueNumber}`);
    }
    for (const node of conn.nodes) {
      if (
        !node ||
        typeof node.number !== "number" ||
        !Number.isInteger(node.number) ||
        node.number <= 0
      ) {
        throw new Error(`blockedBy contains unreadable node for issue #${issueNumber}`);
      }
      if (node.state?.toUpperCase() !== "CLOSED") {
        blockers.add(node.number);
      }
    }
    if (!conn.pageInfo.hasNextPage) {
      truncated = false;
      break;
    }
    if (!conn.pageInfo.endCursor || page + 1 >= MAX_GRAPHQL_PAGES) {
      truncated = true;
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  if (truncated) {
    throw new Error(`blockedBy pagination truncated for issue #${issueNumber}`);
  }
  return [...blockers].sort((a, b) => a - b);
};

/**
 * Checks live OPEN/CLOSED state of body-only blocker issue numbers in a single GraphQL batch.
 * Tolerates ONLY per-alias NOT_FOUND errors whose path is strictly ["repository", "i<idx>"]
 * (deleted/transferred issues or non-issue PR numbers); throws fail-closed on missing repository
 * or any other GraphQL error.
 */
const fetchOpenIssueNumbersBatch = async (
  token: string,
  issueNumbers: readonly number[],
  budget?: SubrequestBudget,
): Promise<number[]> => {
  const unique = [...new Set(issueNumbers.filter((n) => Number.isInteger(n) && n > 0))];
  if (unique.length === 0) return [];
  const fields = unique.map((n, idx) => `i${idx}: issue(number: ${n}) { number state }`).join(" ");
  const resp = await ghRest<{
    data?: {
      repository?: Record<string, { number?: number; state?: string | null } | null> | null;
    };
    errors?: Array<{ type?: string; path?: unknown[]; message?: string }>;
  }>(
    token,
    "POST",
    "/graphql",
    {
      query: `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
      variables: { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo },
    },
    true,
    budget,
  );
  const isPerAliasNotFound = (e: { type?: string; path?: unknown[] }): boolean =>
    e.type?.toUpperCase() === "NOT_FOUND" &&
    Array.isArray(e.path) &&
    e.path.length === 2 &&
    e.path[0] === "repository" &&
    typeof e.path[1] === "string" &&
    /^i\d+$/.test(e.path[1]);
  const fatalErrors = (resp.errors ?? []).filter((e) => !isPerAliasNotFound(e));
  if (fatalErrors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${fatalErrors.map((e) => e.message ?? "").join("; ")}`);
  }
  const repoObj = resp.data?.repository;
  if (!repoObj || typeof repoObj !== "object") {
    throw new Error("GitHub GraphQL error: repository missing in body-blocker lookup");
  }
  const open: number[] = [];
  for (let i = 0; i < unique.length; i++) {
    const alias = `i${i}`;
    if (!Object.prototype.hasOwnProperty.call(repoObj, alias)) {
      throw new Error(`GitHub GraphQL error: missing alias ${alias} in body-blocker lookup`);
    }
    const node = repoObj[alias];
    if (node && typeof node.number === "number" && node.state?.toUpperCase() !== "CLOSED") {
      open.push(node.number);
    }
  }
  return open.sort((a, b) => a - b);
};

export interface LiveBlockingDependentRef {
  issueNumber: number;
  isOpen: boolean;
  isTask: boolean;
  authorTrusted: boolean;
}

export const fetchBlockingDependentNumbers = async (
  token: string,
  closedIssueNumber: number,
  budget?: SubrequestBudget,
): Promise<number[]> => {
  const numbers = new Set<number>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    const data: {
      repository?: {
        issue?: {
          blocking?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<{
              number?: number;
              state?: string | null;
              issueType?: { name?: string | null } | null;
              author?: { __typename?: string | null; login?: string | null } | null;
            } | null>;
          };
        };
      };
    } = await ghGraphql(
      token,
      `query($owner: String!, $repo: String!, $num: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          issue(number: $num) {
            blocking(first: 50, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                number
                state
                issueType { name }
                author { __typename login }
              }
            }
          }
        }
      }`,
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: closedIssueNumber, cursor },
      budget,
    );
    const conn = data.repository?.issue?.blocking;
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== "boolean") {
      throw new Error(`blocking connection missing for issue #${closedIssueNumber}`);
    }
    for (const node of conn.nodes) {
      if (
        !node ||
        typeof node.number !== "number" ||
        !Number.isInteger(node.number) ||
        node.number <= 0
      ) {
        throw new Error(`blocking contains unreadable node for issue #${closedIssueNumber}`);
      }
      if (node.number === closedIssueNumber) continue;
      if (
        node.state?.toUpperCase() === "OPEN" &&
        node.issueType?.name === "Task" &&
        isTrustedTaskAuthor(normalizeGraphqlActorLogin(node.author))
      ) {
        numbers.add(node.number);
      }
    }
    if (!conn.pageInfo.hasNextPage) break;
    if (!conn.pageInfo.endCursor || page + 1 >= MAX_GRAPHQL_PAGES) {
      throw new Error(`blocking pagination truncated for issue #${closedIssueNumber}`);
    }
    cursor = conn.pageInfo.endCursor;
  }

  // Also discover open trusted issues that declare a body-only "Blocked by #N" / "Depends on #N"
  // reference (outside native GraphQL blocking) via GitHub Search API.
  const searchQuery = `repo:${BRIDGE_CONFIG.repoFull} is:issue is:open "#${closedIssueNumber}" in:body`;
  const searchResp = await ghRest<{
    items?: Array<{
      number?: number;
      state?: string;
      body?: string | null;
      pull_request?: unknown;
      user?: { login?: string | null } | null;
    }>;
  }>(
    token,
    "GET",
    `/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=100`,
    undefined,
    true,
    budget,
  );
  for (const item of Array.isArray(searchResp?.items) ? searchResp.items : []) {
    if (
      !item ||
      item.pull_request ||
      typeof item.number !== "number" ||
      item.number === closedIssueNumber ||
      item.state?.toLowerCase() !== "open"
    ) {
      continue;
    }
    if (!isTrustedTaskAuthor(item.user?.login)) continue;
    if (!parseBlockedByFromBody(item.body).includes(closedIssueNumber)) continue;
    numbers.add(item.number);
  }

  return [...numbers].sort((a, b) => a - b);
};

export interface QueuedAgentPr {
  prNumber: number;
  headSha: string;
  position: number | null;
  state: string | null;
}

interface QueuedAgentPrNode {
  number?: number;
  headRefOid?: string | null;
  isCrossRepository?: boolean | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  mergeQueueEntry?: { position?: number | null; state?: string | null } | null;
}

export const parseQueuedAgentPrResponse = (data: unknown): QueuedAgentPr | null => {
  if (typeof data !== "object" || data === null) return null;
  const repo = (data as { repository?: { pullRequests?: { nodes?: unknown } } }).repository;
  const nodes = repo?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) return null;
  const candidates: QueuedAgentPr[] = [];
  for (const raw of nodes) {
    if (typeof raw !== "object" || raw === null) continue;
    const node = raw as QueuedAgentPrNode;
    if (typeof node.number !== "number" || !Number.isInteger(node.number) || node.number <= 0) {
      continue;
    }
    if (typeof node.headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(node.headRefOid)) {
      continue;
    }
    if (node.isCrossRepository !== false) continue;
    if (node.headRepository?.nameWithOwner !== BRIDGE_CONFIG.repoFull) continue;
    if (!isTrustedTaskAuthor(normalizeGraphqlActorLogin(node.author))) continue;
    const entry = node.mergeQueueEntry;
    if (!entry || typeof entry !== "object") continue;
    const position =
      typeof entry.position === "number" && Number.isInteger(entry.position) && entry.position > 0
        ? entry.position
        : null;
    const state =
      typeof entry.state === "string" && entry.state.trim().length > 0 ? entry.state.trim() : null;
    candidates.push({
      prNumber: node.number,
      headSha: node.headRefOid.toLowerCase(),
      position,
      state,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.position !== null && b.position !== null && a.position !== b.position) {
      return a.position - b.position;
    }
    if (a.position !== null && b.position === null) return -1;
    if (a.position === null && b.position !== null) return 1;
    return a.prNumber - b.prNumber;
  });
  return candidates[0] ?? null;
};

export const fetchQueuedAgentPr = async (
  token: string,
  issueNumber: number,
  budget?: SubrequestBudget,
): Promise<QueuedAgentPr | null> => {
  const data = await ghGraphql<unknown>(
    token,
    `query($owner: String!, $repo: String!, $headRefName: String!) {
      repository(owner: $owner, name: $repo) {
        pullRequests(first: 10, states: [OPEN], headRefName: $headRefName) {
          nodes {
            number
            headRefOid
            isCrossRepository
            author { __typename login }
            headRepository { nameWithOwner }
            mergeQueueEntry { position state }
          }
        }
      }
    }`,
    {
      owner: BRIDGE_CONFIG.owner,
      repo: BRIDGE_CONFIG.repo,
      headRefName: `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}`,
    },
    budget,
  );
  return parseQueuedAgentPrResponse(data);
};

interface GqlCheckRunNode {
  databaseId?: number | null;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  completedAt?: string | null;
  startedAt?: string | null;
  checkSuite?: { app?: { slug?: string | null } | null } | null;
  annotations?: { totalCount?: number | null } | null;
}

interface GqlPrNode {
  number?: number;
  isDraft?: boolean | null;
  headRefName?: string | null;
  headRefOid?: string | null;
  baseRefName?: string | null;
  mergeable?: string | null;
  updatedAt?: string | null;
  changedFiles?: number | null;
  isCrossRepository?: boolean | null;
  headRepository?: { nameWithOwner?: string | null } | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  mergeQueueEntry?: { position?: number | null; state?: string | null } | null;
  reviews?: {
    pageInfo?: { hasPreviousPage?: boolean };
    nodes?: Array<{
      author?: { __typename?: string | null; login?: string | null } | null;
      state?: string | null;
      commit?: { oid?: string | null } | null;
      submittedAt?: string | null;
    } | null>;
  } | null;
  comments?: {
    totalCount?: number;
    nodes?: Array<{
      author?: { __typename?: string | null; login?: string | null } | null;
      body?: string | null;
      createdAt?: string | null;
    } | null>;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: { hasNextPage?: boolean };
            nodes?: Array<GqlCheckRunNode | null>;
          } | null;
        } | null;
      } | null;
    } | null>;
  } | null;
}

interface GqlIssueNode {
  id?: string | null;
  number?: number;
  state?: string | null;
  stateReason?: string | null;
  body?: string | null;
  author?: { __typename?: string | null; login?: string | null } | null;
  issueType?: { name?: string | null } | null;
  labels?: {
    pageInfo?: { hasNextPage?: boolean };
    nodes?: Array<{ name?: string | null } | null>;
  } | null;
  blockedBy?: {
    pageInfo?: { hasNextPage?: boolean };
    nodes?: Array<{ number?: number; state?: string | null } | null>;
  } | null;
  projectItems?: {
    nodes?: Array<{
      id?: string | null;
      project?: { id?: string | null } | null;
      fieldValueByName?: { name?: string | null; optionId?: string | null } | null;
    } | null>;
  } | null;
  comments?: {
    totalCount?: number;
    nodes?: Array<{
      author?: { __typename?: string | null; login?: string | null } | null;
      body?: string | null;
      createdAt?: string | null;
    } | null>;
  } | null;
}

const mapGqlComments = (
  nodes?: Array<{
    author?: { __typename?: string | null; login?: string | null } | null;
    body?: string | null;
    createdAt?: string | null;
  } | null>,
): LiveComment[] => {
  const out: LiveComment[] = [];
  for (const n of nodes ?? []) {
    if (!n || typeof n.body !== "string") continue;
    out.push({
      authorLogin: normalizeGraphqlActorLogin(n.author),
      authorType: n.author?.__typename ?? null,
      body: n.body,
      createdAtMs: parseIsoMs(n.createdAt),
    });
  }
  return out;
};

const mapGqlPrNode = (node: GqlPrNode): LivePrSnapshot | null => {
  if (
    typeof node.number !== "number" ||
    !node.headRefName ||
    !node.headRefOid ||
    !node.baseRefName
  ) {
    return null;
  }
  const mergeable: LivePrSnapshot["mergeable"] =
    node.mergeable === "MERGEABLE" || node.mergeable === "CONFLICTING" ? node.mergeable : "UNKNOWN";
  const reviews: LiveReview[] = [];
  for (const r of node.reviews?.nodes ?? []) {
    if (!r || !r.state) continue;
    reviews.push({
      authorLogin: normalizeGraphqlActorLogin(r.author),
      state: r.state,
      commitOid: r.commit?.oid?.toLowerCase() ?? null,
      submittedAtMs: parseIsoMs(r.submittedAt),
    });
  }
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const checkRuns: CheckRunSummary[] = [];
  for (const cr of rollup?.nodes ?? []) {
    if (!cr || typeof cr.name !== "string") continue;
    checkRuns.push({
      id: typeof cr.databaseId === "number" ? cr.databaseId : undefined,
      name: cr.name,
      status: cr.status?.toLowerCase() ?? null,
      conclusion: cr.conclusion?.toLowerCase() ?? null,
      completed_at: cr.completedAt ?? null,
      started_at: cr.startedAt ?? null,
      app: cr.checkSuite?.app?.slug ? { slug: cr.checkSuite.app.slug } : null,
      ...(typeof cr.annotations?.totalCount === "number"
        ? { output: { annotations_count: cr.annotations.totalCount } }
        : {}),
    });
  }
  const mappedComments = mapGqlComments(node.comments?.nodes);
  const commentsTruncated =
    typeof node.comments?.totalCount === "number" &&
    node.comments.totalCount > mappedComments.length;
  return {
    prNumber: node.number,
    headRef: node.headRefName,
    headSha: node.headRefOid.toLowerCase(),
    baseRef: node.baseRefName,
    isDraft: node.isDraft === true,
    mergeable,
    autoMergeEnabled: Boolean(node.autoMergeRequest),
    inMergeQueue: Boolean(node.mergeQueueEntry),
    updatedAtMs: node.updatedAt ? parseIsoMs(node.updatedAt) : null,
    reviews,
    reviewsTruncated: node.reviews?.pageInfo?.hasPreviousPage === true,
    checkRuns,
    checkRunsTruncated: rollup?.pageInfo?.hasNextPage === true,
    hasCodeQlAnnotations: hasCodeQlCheckAnnotations(checkRuns),
    comments: mappedComments,
    commentsTruncated,
  };
};

const isVerifiedSameRepoAgentPr = (node: GqlPrNode, expectedIssueNumber: number): boolean => {
  if (node.isCrossRepository !== false) return false;
  if (node.headRepository?.nameWithOwner !== BRIDGE_CONFIG.repoFull) return false;
  if (normalizeGraphqlActorLogin(node.author) !== BOT_LOGINS.worker) return false;
  if (parseAgentIssueNumber(node.headRefName) !== expectedIssueNumber) return false;
  const baseRef = node.baseRefName ?? "";
  return baseRef === "main" || parseAgentIssueNumber(baseRef) !== null;
};

const extractProjectInfo = (
  node: GqlIssueNode,
): { projectItemId: string | null; projectStatus: ProjectStatus | null } => {
  for (const item of node.projectItems?.nodes ?? []) {
    if (item?.project?.id === BRIDGE_CONFIG.projectId && typeof item.id === "string") {
      return {
        projectItemId: item.id,
        projectStatus: parseProjectStatusName(item.fieldValueByName?.name),
      };
    }
  }
  return { projectItemId: null, projectStatus: null };
};

const extractNeedsOwner = (node: GqlIssueNode): boolean => {
  const labels = node.labels?.nodes;
  if (!Array.isArray(labels) || node.labels?.pageInfo?.hasNextPage === true) {
    return true;
  }
  return labels.some((l) => l?.name?.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel.toLowerCase());
};

export interface FetchLiveIssueOptions {
  budget?: SubrequestBudget;
  inspectRestChecks?: boolean;
  incomingComment?: LiveComment | null;
  incomingReview?: LiveReview | null;
  /** Read-after-write lag exclusion: triggering blocker issue already known to be CLOSED. */
  knownClosedIssueNumber?: number | null;
}

/**
 * Fetches complete live GitHub truth for a single Issue + its open `agent/issue-N` PR
 * (plus historical `oc-pm` reviews on closed same-issue agent PRs for per-issue `cr_pingpong`).
 * Used by webhooks so every decision is computed directly from GitHub with zero DO/KV state.
 */
export const fetchLiveIssueSnapshot = async (
  token: string,
  issueNumber: number,
  options?: FetchLiveIssueOptions,
): Promise<LiveIssueSnapshot | null> => {
  const budget = options?.budget;
  const data = await ghGraphql<{
    repository?: {
      issue?: GqlIssueNode | null;
      pullRequests?: { nodes?: Array<GqlPrNode | null> } | null;
      closedPrs?: { nodes?: Array<GqlPrNode | null> } | null;
    } | null;
  }>(
    token,
    `query($owner: String!, $repo: String!, $num: Int!, $headRefName: String!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $num) {
          id
          number
          state
          stateReason
          body
          author { __typename login }
          issueType { name }
          labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
          blockedBy(first: 50) { pageInfo { hasNextPage } nodes { number state } }
          projectItems(first: 5) {
            nodes {
              id
              project { id }
              fieldValueByName(name: "Status") {
                ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
              }
            }
          }
          comments(last: 50) {
            totalCount
            nodes { author { __typename login } body createdAt }
          }
        }
        pullRequests(first: 5, states: [OPEN], headRefName: $headRefName) {
          nodes {
            number
            isDraft
            headRefName
            headRefOid
            baseRefName
            mergeable
            updatedAt
            changedFiles
            isCrossRepository
            headRepository { nameWithOwner }
            author { __typename login }
            autoMergeRequest { enabledAt }
            mergeQueueEntry { position state }
            reviews(last: 30) {
              pageInfo { hasPreviousPage }
              nodes { author { __typename login } state commit { oid } submittedAt }
            }
            comments(last: 30) {
              totalCount
              nodes { author { __typename login } body createdAt }
            }
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup {
                    contexts(first: 50) {
                      pageInfo { hasNextPage }
                      nodes {
                        ... on CheckRun {
                          databaseId
                          name
                          status
                          conclusion
                          completedAt
                          startedAt
                          checkSuite { app { slug } }
                          annotations { totalCount }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        closedPrs: pullRequests(last: 10, states: [CLOSED], headRefName: $headRefName) {
          nodes {
            headRefName
            baseRefName
            isCrossRepository
            headRepository { nameWithOwner }
            author { __typename login }
            reviews(last: 20) {
              nodes { author { __typename login } state commit { oid } submittedAt }
            }
          }
        }
      }
    }`,
    {
      owner: BRIDGE_CONFIG.owner,
      repo: BRIDGE_CONFIG.repo,
      num: issueNumber,
      headRefName: `${BRIDGE_CONFIG.agentBranchPrefix}${issueNumber}`,
    },
    budget,
  );

  const issue = data.repository?.issue;
  if (!issue || typeof issue.number !== "number") return null;

  const bbConn = issue.blockedBy;
  let openNative: number[];
  const knownClosed = new Set<number>();
  const closedTriggerNum =
    typeof options?.knownClosedIssueNumber === "number" &&
    Number.isInteger(options.knownClosedIssueNumber) &&
    options.knownClosedIssueNumber > 0
      ? options.knownClosedIssueNumber
      : null;
  if (closedTriggerNum !== null) knownClosed.add(closedTriggerNum);
  const bbReadable =
    bbConn &&
    Array.isArray(bbConn.nodes) &&
    bbConn.pageInfo?.hasNextPage === false &&
    bbConn.nodes.every((b) => b && typeof b.number === "number" && b.number > 0);
  if (bbReadable) {
    openNative = [];
    for (const b of bbConn.nodes!) {
      if (b!.state?.toUpperCase() === "CLOSED" || b!.number === closedTriggerNum) {
        knownClosed.add(b!.number!);
      } else {
        openNative.push(b!.number!);
      }
    }
  } else {
    openNative = (await fetchOpenBlockedBy(token, issueNumber, budget)).filter(
      (n) => n !== closedTriggerNum,
    );
  }
  const openSet = new Set<number>(openNative);
  const bodyOnly = parseBlockedByFromBody(issue.body).filter(
    (n) => n !== issueNumber && !openSet.has(n) && !knownClosed.has(n),
  );
  if (bodyOnly.length > 0 && issue.state?.toUpperCase() === "OPEN") {
    const liveBodyOpen = await fetchOpenIssueNumbersBatch(token, bodyOnly, budget);
    for (const n of liveBodyOpen) openSet.add(n);
  }

  let comments = mapGqlComments(issue.comments?.nodes);
  let commentsTruncated =
    typeof issue.comments?.totalCount === "number" && issue.comments.totalCount > comments.length;
  if (commentsTruncated) {
    const allRest = await fetchAllIssueComments(token, issueNumber, MAX_REST_PAGES, budget);
    comments = allRest.items
      .filter((c) => typeof c.body === "string")
      .map((c) => ({
        authorLogin: c.user?.login ?? null,
        authorType: c.user?.type ?? null,
        body: c.body!,
        createdAtMs: parseIsoMs(c.created_at),
      }));
    commentsTruncated = allRest.truncated;
  }
  if (
    options?.incomingComment &&
    !comments.some(
      (c) =>
        c.authorLogin === options.incomingComment!.authorLogin &&
        c.body === options.incomingComment!.body,
    )
  ) {
    comments.push(options.incomingComment);
  }

  const prNode = (data.repository?.pullRequests?.nodes ?? []).find(
    (n): n is GqlPrNode => Boolean(n) && isVerifiedSameRepoAgentPr(n!, issueNumber),
  );
  let openPr = prNode ? mapGqlPrNode(prNode) : null;
  if (openPr) {
    if (options?.inspectRestChecks || openPr.checkRunsTruncated) {
      const restRuns = await fetchCommitCheckRuns(token, openPr.headSha, MAX_REST_PAGES, budget);
      openPr = {
        ...openPr,
        checkRuns: restRuns.runs,
        checkRunsTruncated: restRuns.truncated,
        hasCodeQlAnnotations: hasCodeQlCheckAnnotations(restRuns.runs),
      };
    }
    if (openPr.reviewsTruncated) {
      const restRevs = await fetchPullReviews(token, openPr.prNumber, MAX_REST_PAGES, budget);
      openPr = {
        ...openPr,
        reviews: restRevs.reviews
          .filter((r) => typeof r.state === "string")
          .map((r) => ({
            id: r.id,
            authorLogin: r.user?.login ?? null,
            state: r.state!,
            commitOid: r.commit_id?.toLowerCase() ?? null,
            submittedAtMs: parseIsoMs(r.submitted_at),
          })),
        reviewsTruncated: restRevs.truncated,
      };
    }
    if (openPr.commentsTruncated) {
      const restPrComments = await fetchAllIssueComments(
        token,
        openPr.prNumber,
        MAX_REST_PAGES,
        budget,
      );
      openPr = {
        ...openPr,
        comments: restPrComments.items
          .filter((c) => typeof c.body === "string")
          .map((c) => ({
            authorLogin: c.user?.login ?? null,
            authorType: c.user?.type ?? null,
            body: c.body!,
            createdAtMs: parseIsoMs(c.created_at),
          })),
        commentsTruncated: restPrComments.truncated,
      };
    }
    if (
      options?.incomingReview &&
      !openPr.reviews.some(
        (r) =>
          r.authorLogin === options.incomingReview!.authorLogin &&
          r.state.toUpperCase() === options.incomingReview!.state.toUpperCase() &&
          r.commitOid === options.incomingReview!.commitOid &&
          Math.abs(r.submittedAtMs - options.incomingReview!.submittedAtMs) < 5_000,
      )
    ) {
      openPr = { ...openPr, reviews: [...openPr.reviews, options.incomingReview] };
    }
  }

  const historicalPrReviews: LiveReview[] = [];
  for (const closedNode of data.repository?.closedPrs?.nodes ?? []) {
    if (!closedNode || !isVerifiedSameRepoAgentPr(closedNode, issueNumber)) continue;
    for (const r of closedNode.reviews?.nodes ?? []) {
      if (!r || typeof r.state !== "string") continue;
      historicalPrReviews.push({
        authorLogin: normalizeGraphqlActorLogin(r.author),
        state: r.state,
        commitOid: r.commit?.oid?.toLowerCase() ?? null,
        submittedAtMs: parseIsoMs(r.submittedAt),
      });
    }
  }

  const { projectItemId, projectStatus } = extractProjectInfo(issue);
  const authorLogin = normalizeGraphqlActorLogin(issue.author);
  return {
    issueNumber: issue.number,
    nodeId: typeof issue.id === "string" ? issue.id : null,
    state: issue.state?.toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN",
    stateReason: issue.stateReason ? issue.stateReason.toLowerCase() : null,
    isTask: issue.issueType?.name === "Task",
    authorTrusted: isTrustedTaskAuthor(authorLogin),
    hasNeedsOwnerLabel: extractNeedsOwner(issue),
    openBlockedBy: [...openSet].sort((a, b) => a - b),
    projectItemId,
    projectStatus,
    comments,
    commentsTruncated,
    isClientErrorTriage:
      authorLogin === BOT_LOGINS.bridge &&
      typeof issue.body === "string" &&
      issue.body.includes(BRIDGE_CONFIG.clientErrorTriageMarker),
    ...(historicalPrReviews.length > 0 ? { historicalPrReviews } : {}),
    openPr,
  };
};

export interface BoardDependabotPr {
  prNumber: number;
  authorLogin: string;
  headRepoFullName: string;
  baseRepoFullName: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  isDraft: boolean;
  changedFiles: number | undefined;
  autoMergeEnabled: boolean;
  comments: LiveComment[];
  commentsTruncated: boolean;
  checkRuns: CheckRunSummary[];
  checkRunsTruncated: boolean;
}

export interface BoardSnapshot {
  openIssues: LiveIssueSnapshot[];
  openIssuesTruncated: boolean;
  openPrsTruncated: boolean;
  closedIssuesTruncated: boolean;
  orphanAgentPrs: Array<{ issueNumber: number; pr: LivePrSnapshot }>;
  closedNeedsDone: Array<{
    issueNumber: number;
    nodeId: string;
    projectItemId: string;
  }>;
  dependabotPrs: BoardDependabotPr[];
}

/**
 * Fetches live repository state for cron reconciliation in ~5 GraphQL subrequests total.
 * Strictly respects `SubrequestBudget` and reports pagination truncation fail-closed.
 */
export const fetchBoardSnapshot = async (
  token: string,
  budget: SubrequestBudget,
): Promise<BoardSnapshot> => {
  const rawIssuesByNum = new Map<number, GqlIssueNode>();
  const recentClosedRaw: GqlIssueNode[] = [];
  let issueCursor: string | null = null;
  let openIssuesTruncated = false;
  for (let p = 0; p < CRON_LIMITS.maxOpenIssuePages; p++) {
    if (budget.used + 1 > budget.limit) {
      openIssuesTruncated = true;
      break;
    }
    // Bundle recentClosedIssues on page 0 at 0 extra subrequests so closed completed trusted Tasks
    // whose Project Status is already "Done" (dropped webhook / failed dispatch-pm) still get replenished!
    const closedAlias =
      p === 0
        ? `recentClosedIssues: issues(states: [CLOSED], first: 15, orderBy: { field: UPDATED_AT, direction: DESC }) {
            nodes {
              id
              number
              state
              stateReason
              author { __typename login }
              issueType { name }
              projectItems(first: 5) {
                nodes {
                  id
                  project { id }
                  fieldValueByName(name: "Status") {
                    ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
                  }
                }
              }
              comments(last: 30) {
                totalCount
                nodes { author { __typename login } body createdAt }
              }
            }
          }`
        : "";
    const data: {
      repository?: {
        issues?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<GqlIssueNode | null>;
        } | null;
        recentClosedIssues?: {
          nodes?: Array<GqlIssueNode | null>;
        } | null;
      } | null;
    } = await ghGraphql(
      token,
      `query($owner: String!, $repo: String!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          issues(states: [OPEN], first: 100, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              number
              state
              body
              author { __typename login }
              issueType { name }
              labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
              blockedBy(first: 30) { pageInfo { hasNextPage } nodes { number state } }
              projectItems(first: 5) {
                nodes {
                  id
                  project { id }
                  fieldValueByName(name: "Status") {
                    ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
                  }
                }
              }
              comments(last: 15) {
                totalCount
                nodes { author { __typename login } body createdAt }
              }
            }
          }
          ${closedAlias}
        }
      }`,
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, cursor: issueCursor },
      budget,
    );
    const conn = data.repository?.issues;
    for (const n of conn?.nodes ?? []) {
      if (n && typeof n.number === "number" && !rawIssuesByNum.has(n.number)) {
        rawIssuesByNum.set(n.number, n);
      }
    }
    if (p === 0) {
      for (const cn of data.repository?.recentClosedIssues?.nodes ?? []) {
        if (cn && typeof cn.number === "number") recentClosedRaw.push(cn);
      }
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo.endCursor || p + 1 >= CRON_LIMITS.maxOpenIssuePages) {
      openIssuesTruncated = true;
      break;
    }
    issueCursor = conn.pageInfo.endCursor;
  }
  const rawIssues = [...rawIssuesByNum.values()];

  const rawPrsByNum = new Map<number, GqlPrNode>();
  let prCursor: string | null = null;
  let openPrsTruncated = false;
  for (let p = 0; p < CRON_LIMITS.maxOpenPrPages; p++) {
    if (budget.used + 1 > budget.limit) {
      openPrsTruncated = true;
      break;
    }
    const data: {
      repository?: {
        pullRequests?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<GqlPrNode | null>;
        } | null;
      } | null;
    } = await ghGraphql(
      token,
      `query($owner: String!, $repo: String!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequests(states: [OPEN], first: 50, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              isDraft
              headRefName
              headRefOid
              baseRefName
              mergeable
              updatedAt
              changedFiles
              isCrossRepository
              headRepository { nameWithOwner }
              author { __typename login }
              autoMergeRequest { enabledAt }
              mergeQueueEntry { position state }
              reviews(last: 20) {
                pageInfo { hasPreviousPage }
                nodes { author { __typename login } state commit { oid } submittedAt }
              }
              comments(last: 10) {
                totalCount
                nodes { author { __typename login } body createdAt }
              }
              commits(last: 1) {
                nodes {
                  commit {
                    statusCheckRollup {
                      contexts(first: 50) {
                        pageInfo { hasNextPage }
                        nodes {
                          ... on CheckRun {
                            databaseId
                            name
                            status
                            conclusion
                            completedAt
                            startedAt
                            checkSuite { app { slug } }
                            annotations { totalCount }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, cursor: prCursor },
      budget,
    );
    const conn = data.repository?.pullRequests;
    for (const n of conn?.nodes ?? []) {
      if (n && typeof n.number === "number" && !rawPrsByNum.has(n.number)) {
        rawPrsByNum.set(n.number, n);
      }
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo.endCursor || p + 1 >= CRON_LIMITS.maxOpenPrPages) {
      openPrsTruncated = true;
      break;
    }
    prCursor = conn.pageInfo.endCursor;
  }
  const rawPrs = [...rawPrsByNum.values()];

  // Query Project #3 directly with cursor pagination for ALL closed issues whose Status != Done (zero recency window!).
  const closedNeedsDone: BoardSnapshot["closedNeedsDone"] = [];
  const seenClosedNums = new Set<number>();
  let closedIssuesTruncated = false;
  let closedCursor: string | null = null;
  for (let p = 0; p < CRON_LIMITS.maxClosedIssuePages; p++) {
    if (budget.used + 1 > budget.limit) {
      closedIssuesTruncated = true;
      break;
    }
    const closedData: {
      node?: {
        items?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<{
            id?: string | null;
            fieldValueByName?: { name?: string | null } | null;
            content?: {
              id?: string | null;
              number?: number | null;
              state?: string | null;
              repository?: { nameWithOwner?: string | null } | null;
            } | null;
          } | null>;
        } | null;
      } | null;
    } = await ghGraphql(
      token,
      `query($projectId: ID!, $cursor: String) {
        node(id: $projectId) {
          ... on ProjectV2 {
            items(first: 50, after: $cursor, query: "is:closed -status:Done") {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                fieldValueByName(name: "Status") {
                  ... on ProjectV2ItemFieldSingleSelectValue { name }
                }
                content {
                  ... on Issue {
                    id
                    number
                    state
                    repository { nameWithOwner }
                  }
                }
              }
            }
          }
        }
      }`,
      { projectId: BRIDGE_CONFIG.projectId, cursor: closedCursor },
      budget,
    );
    const itemsConn = closedData.node?.items;
    for (const item of itemsConn?.nodes ?? []) {
      const c = item?.content;
      if (
        !item ||
        typeof item.id !== "string" ||
        !c ||
        typeof c.number !== "number" ||
        typeof c.id !== "string"
      ) {
        continue;
      }
      if (c.state?.toUpperCase() !== "CLOSED") continue;
      if (c.repository?.nameWithOwner && c.repository.nameWithOwner !== BRIDGE_CONFIG.repoFull) {
        continue;
      }
      if (item.fieldValueByName?.name !== "Done" && !seenClosedNums.has(c.number)) {
        seenClosedNums.add(c.number);
        closedNeedsDone.push({ issueNumber: c.number, nodeId: c.id, projectItemId: item.id });
      }
    }
    if (!itemsConn?.pageInfo?.hasNextPage) break;
    if (!itemsConn.pageInfo.endCursor || p + 1 >= CRON_LIMITS.maxClosedIssuePages) {
      closedIssuesTruncated = true;
      break;
    }
    closedCursor = itemsConn.pageInfo.endCursor;
  }

  // Backstop for closed completed trusted Tasks whose Project Status is ALREADY "Done" (e.g., dropped
  // issue.closed webhook, failed dispatch-pm POST, or premature Project automation) and lack a pm replenish marker.
  for (const cn of recentClosedRaw) {
    if (typeof cn.number !== "number" || typeof cn.id !== "string") continue;
    if (seenClosedNums.has(cn.number)) continue;
    if (cn.state?.toUpperCase() !== "CLOSED") continue;
    if (cn.stateReason?.toUpperCase() !== "COMPLETED") continue;
    if (cn.issueType?.name !== "Task") continue;
    if (!isTrustedTaskAuthor(normalizeGraphqlActorLogin(cn.author))) continue;
    const mapped = mapGqlComments(cn.comments?.nodes);
    const hasReplenish = mapped.some(
      (c) =>
        c.authorLogin === BOT_LOGINS.bridge &&
        c.body.trimStart().startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix) &&
        c.body.includes('"target":"pm"') &&
        c.body.includes('"mode":"replenish"'),
    );
    if (hasReplenish) continue;
    const { projectItemId } = extractProjectInfo(cn);
    seenClosedNums.add(cn.number);
    closedNeedsDone.push({
      issueNumber: cn.number,
      nodeId: cn.id,
      projectItemId: projectItemId ?? "",
    });
  }

  const openIssueNums = new Set<number>(
    rawIssues.map((i) => i.number).filter((n): n is number => typeof n === "number"),
  );
  const agentPrByIssue = new Map<number, LivePrSnapshot>();
  const dependabotPrs: BoardDependabotPr[] = [];
  const hydrateTruncatedPr = async (
    mapped: LivePrSnapshot,
    hydrateCommentsAndReviews: boolean,
  ): Promise<LivePrSnapshot> => {
    let result = mapped;
    if (result.checkRunsTruncated && budget.used + 4 <= budget.limit) {
      try {
        const restRuns = await fetchCommitCheckRuns(token, result.headSha, 3, budget);
        result = {
          ...result,
          checkRuns: restRuns.runs,
          checkRunsTruncated: restRuns.truncated,
          hasCodeQlAnnotations: hasCodeQlCheckAnnotations(restRuns.runs),
        };
      } catch (err) {
        if (err instanceof SubrequestBudgetError) return result;
        console.error(
          `fetchBoardSnapshot REST check-run fallback(#${result.prNumber}) failed:`,
          err,
        );
      }
    }
    if (hydrateCommentsAndReviews && result.commentsTruncated && budget.used + 4 <= budget.limit) {
      try {
        const restComments = await fetchAllIssueComments(token, result.prNumber, 3, budget);
        result = {
          ...result,
          comments: restComments.items
            .filter((c) => typeof c.body === "string")
            .map((c) => ({
              authorLogin: c.user?.login ?? null,
              authorType: c.user?.type ?? null,
              body: c.body!,
              createdAtMs: parseIsoMs(c.created_at),
            })),
          commentsTruncated: restComments.truncated,
        };
      } catch (err) {
        if (err instanceof SubrequestBudgetError) return result;
        console.error(
          `fetchBoardSnapshot REST PR comments fallback(#${result.prNumber}) failed:`,
          err,
        );
      }
    }
    if (hydrateCommentsAndReviews && result.reviewsTruncated && budget.used + 4 <= budget.limit) {
      try {
        const restRevs = await fetchPullReviews(token, result.prNumber, 3, budget);
        result = {
          ...result,
          reviews: restRevs.reviews.map((r) => ({
            id: r.id,
            authorLogin: r.user?.login ?? null,
            state: r.state ?? "",
            commitOid: r.commit_id?.toLowerCase() ?? null,
            submittedAtMs: parseIsoMs(r.submitted_at),
          })),
          reviewsTruncated: restRevs.truncated,
        };
      } catch (err) {
        if (err instanceof SubrequestBudgetError) return result;
        console.error(
          `fetchBoardSnapshot REST PR reviews fallback(#${result.prNumber}) failed:`,
          err,
        );
      }
    }
    return result;
  };

  for (const prNode of rawPrs) {
    const login = normalizeGraphqlActorLogin(prNode.author);
    if (
      prNode.isCrossRepository === false &&
      prNode.headRepository?.nameWithOwner === BRIDGE_CONFIG.repoFull &&
      login === BOT_LOGINS.dependabot &&
      prNode.headRefName?.startsWith(BRIDGE_CONFIG.dependabotBranchPrefix) &&
      prNode.baseRefName === "main" &&
      prNode.isDraft === false &&
      typeof prNode.number === "number" &&
      typeof prNode.headRefOid === "string"
    ) {
      const rawMapped = mapGqlPrNode(prNode);
      if (rawMapped) {
        const mapped = await hydrateTruncatedPr(rawMapped, false);
        dependabotPrs.push({
          prNumber: mapped.prNumber,
          authorLogin: login ?? "",
          headRepoFullName: prNode.headRepository?.nameWithOwner ?? "",
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: mapped.headRef,
          headSha: mapped.headSha,
          baseRef: mapped.baseRef,
          isDraft: mapped.isDraft,
          changedFiles: typeof prNode.changedFiles === "number" ? prNode.changedFiles : undefined,
          autoMergeEnabled: mapped.autoMergeEnabled,
          comments: [...mapped.comments],
          commentsTruncated: mapped.commentsTruncated === true,
          checkRuns: [...mapped.checkRuns],
          checkRunsTruncated: mapped.checkRunsTruncated === true,
        });
      }
      continue;
    }
    const issueNum = parseAgentIssueNumber(prNode.headRefName);
    if (issueNum && isVerifiedSameRepoAgentPr(prNode, issueNum)) {
      const rawMapped = mapGqlPrNode(prNode);
      if (rawMapped && !agentPrByIssue.has(issueNum)) {
        const mapped = await hydrateTruncatedPr(rawMapped, true);
        agentPrByIssue.set(issueNum, mapped);
      }
    }
  }

  // Verify body-only blocker refs absent from rawIssues (e.g., skipped by mid-pagination UPDATED_AT
  // drift or older than maxOpenIssuePages) in one batched GraphQL call so open blockers are never
  // misclassified as closed!
  const closedNeedsDoneNums = new Set<number>(closedNeedsDone.map((c) => c.issueNumber));
  const unverifiedBodyRefs = new Set<number>();
  for (const node of rawIssues) {
    if (typeof node.number !== "number") continue;
    const bbNodes = node.blockedBy?.nodes;
    const bbUnreadable =
      !Array.isArray(bbNodes) ||
      node.blockedBy?.pageInfo?.hasNextPage === true ||
      bbNodes.some((b) => !b || typeof b.number !== "number" || b.number <= 0);
    const knownClosed = new Set<number>();
    if (!bbUnreadable) {
      for (const b of bbNodes) {
        if (b && typeof b.number === "number" && b.state?.toUpperCase() === "CLOSED") {
          knownClosed.add(b.number);
        }
      }
    }
    for (const bodyRef of parseBlockedByFromBody(node.body)) {
      if (
        bodyRef === node.number ||
        knownClosed.has(bodyRef) ||
        openIssueNums.has(bodyRef) ||
        closedNeedsDoneNums.has(bodyRef)
      ) {
        continue;
      }
      unverifiedBodyRefs.add(bodyRef);
    }
  }
  let verifiedOpenBodyRefs: Set<number> | null = null;
  if (unverifiedBodyRefs.size > 0 && budget.used + 1 <= budget.limit) {
    try {
      verifiedOpenBodyRefs = new Set(
        await fetchOpenIssueNumbersBatch(token, [...unverifiedBodyRefs], budget),
      );
    } catch {
      /* fail closed below: treat unverified body refs as potentially open */
      verifiedOpenBodyRefs = null;
    }
  }

  const openIssues: LiveIssueSnapshot[] = [];
  for (const node of rawIssues) {
    if (typeof node.number !== "number") continue;
    const authorLogin = normalizeGraphqlActorLogin(node.author);
    const isTask = node.issueType?.name === "Task";
    const authorTrusted = isTrustedTaskAuthor(authorLogin);
    const bbNodes = node.blockedBy?.nodes;
    const bbHasNextPage = node.blockedBy?.pageInfo?.hasNextPage === true;
    const bbNodesUnreadable =
      !Array.isArray(bbNodes) ||
      bbNodes.some((b) => !b || typeof b.number !== "number" || b.number <= 0);
    const openBlockers = new Set<number>();
    const knownClosedBlockers = new Set<number>();
    if (bbNodesUnreadable) {
      // Fail closed in cron batch if blockedBy is missing or contains null/unreadable nodes.
      openBlockers.add(node.number);
    } else if (bbHasNextPage) {
      // Hydrate >30 native blockers via fetchOpenBlockedBy when budget allows so cron agrees with
      // fetchLiveIssueSnapshot (keep self-entry fail-closed if budget is exhausted or lookup throws).
      if (isTask && authorTrusted && budget.used + 2 <= budget.limit) {
        try {
          const pagedOpen = await fetchOpenBlockedBy(token, node.number, budget);
          for (const b of pagedOpen) openBlockers.add(b);
          for (const b of bbNodes) {
            if (b && typeof b.number === "number" && b.state?.toUpperCase() === "CLOSED") {
              knownClosedBlockers.add(b.number);
            }
          }
        } catch (err) {
          if (!(err instanceof SubrequestBudgetError)) {
            console.error(`fetchBoardSnapshot blockedBy pagination(#${node.number}) failed:`, err);
          }
          openBlockers.add(node.number);
        }
      } else {
        openBlockers.add(node.number);
      }
    } else {
      for (const b of bbNodes) {
        if (b && typeof b.number === "number") {
          if (b.state?.toUpperCase() === "CLOSED") {
            knownClosedBlockers.add(b.number);
          } else {
            openBlockers.add(b.number);
          }
        }
      }
    }
    for (const bodyRef of parseBlockedByFromBody(node.body)) {
      if (bodyRef === node.number || knownClosedBlockers.has(bodyRef)) continue;
      if (closedNeedsDoneNums.has(bodyRef)) continue;
      // Fail closed when batch verification failed/exhausted budget or confirmed blocker is open.
      if (
        openIssueNums.has(bodyRef) ||
        verifiedOpenBodyRefs === null ||
        verifiedOpenBodyRefs.has(bodyRef)
      ) {
        openBlockers.add(bodyRef);
      }
    }
    const { projectItemId, projectStatus } = extractProjectInfo(node);
    let mappedComments = mapGqlComments(node.comments?.nodes);
    let commentsTruncated =
      typeof node.comments?.totalCount === "number" &&
      node.comments.totalCount > mappedComments.length;
    if (commentsTruncated && isTask && authorTrusted && budget.used + 4 <= budget.limit) {
      try {
        const restComments = await fetchAllIssueComments(token, node.number, 3, budget);
        mappedComments = restComments.items
          .filter((c) => typeof c.body === "string")
          .map((c) => ({
            authorLogin: c.user?.login ?? null,
            authorType: c.user?.type ?? null,
            body: c.body!,
            createdAtMs: parseIsoMs(c.created_at),
          }));
        commentsTruncated = restComments.truncated;
      } catch (err) {
        if (!(err instanceof SubrequestBudgetError)) {
          console.error(`fetchBoardSnapshot REST comments fallback(#${node.number}) failed:`, err);
        }
      }
    }
    openIssues.push({
      issueNumber: node.number,
      nodeId: typeof node.id === "string" ? node.id : null,
      state: "OPEN",
      stateReason: null,
      isTask,
      authorTrusted,
      hasNeedsOwnerLabel: extractNeedsOwner(node),
      openBlockedBy: [...openBlockers].sort((a, b) => a - b),
      projectItemId,
      projectStatus,
      comments: mappedComments,
      commentsTruncated,
      isClientErrorTriage:
        authorLogin === BOT_LOGINS.bridge &&
        typeof node.body === "string" &&
        node.body.includes(BRIDGE_CONFIG.clientErrorTriageMarker),
      // Immutable CREATED_AT DESC cursor pagination is drift-free when complete; fail closed strictly on truncation.
      openPrUnknown: openPrsTruncated && !agentPrByIssue.has(node.number),
      openPr: agentPrByIssue.get(node.number) ?? null,
    });
  }

  const orphanAgentPrs: BoardSnapshot["orphanAgentPrs"] = [];
  if (!openIssuesTruncated) {
    for (const [issueNum, pr] of agentPrByIssue.entries()) {
      // Align with policy.ts CLOSED branch: any open agent/issue-N PR (including drafts) whose
      // linked issue is confirmed CLOSED is an orphan PR to close via close-orphan-pr.
      if (!openIssueNums.has(issueNum)) {
        orphanAgentPrs.push({ issueNumber: issueNum, pr });
      }
    }
  }

  return {
    openIssues,
    openIssuesTruncated,
    openPrsTruncated,
    closedIssuesTruncated,
    orphanAgentPrs,
    closedNeedsDone,
    dependabotPrs,
  };
};

export const fetchAllIssueComments = async (
  token: string,
  issueNumber: number,
  maxPages = MAX_REST_PAGES,
  budget?: SubrequestBudget,
): Promise<{ items: RestIssueComment[]; truncated: boolean }> => {
  const items: RestIssueComment[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await ghRest<RestIssueComment[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
      undefined,
      true,
      budget,
    );
    if (!Array.isArray(batch) || batch.length === 0) {
      return { items, truncated: false };
    }
    items.push(...batch);
    if (batch.length < 100) {
      return { items, truncated: false };
    }
  }
  return { items, truncated: true };
};

export const fetchCommitCheckRuns = async (
  token: string,
  headSha: string,
  maxPages = MAX_REST_PAGES,
  budget?: SubrequestBudget,
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> => {
  const runs: CheckRunSummary[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const resp = await ghRest<{ total_count?: number; check_runs?: CheckRunSummary[] }>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/commits/${headSha}/check-runs?per_page=100&page=${page}`,
      undefined,
      true,
      budget,
    );
    const batch = Array.isArray(resp.check_runs) ? resp.check_runs : [];
    runs.push(...batch);
    if (batch.length < 100) {
      const truncated = typeof resp.total_count === "number" && runs.length < resp.total_count;
      return { runs, truncated };
    }
  }
  return { runs, truncated: true };
};

export const fetchPullReviews = async (
  token: string,
  prNumber: number,
  maxPages = MAX_REST_PAGES,
  budget?: SubrequestBudget,
): Promise<{ reviews: PullReviewSummary[]; truncated: boolean }> => {
  const reviews: PullReviewSummary[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await ghRest<PullReviewSummary[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      undefined,
      true,
      budget,
    );
    if (!Array.isArray(batch) || batch.length === 0) {
      return { reviews, truncated: false };
    }
    reviews.push(...batch);
    if (batch.length < 100) {
      return { reviews, truncated: false };
    }
  }
  return { reviews, truncated: true };
};

export const hasOcPmApproval = (
  reviews: readonly PullReviewSummary[],
  headSha: string,
  truncated = false,
): boolean => {
  if (truncated || !headSha) return false;
  const targetSha = headSha.toLowerCase();
  let latest: PullReviewSummary | null = null;
  for (const r of reviews) {
    if (r.user?.login !== BOT_LOGINS.review) continue;
    const state = r.state?.toUpperCase();
    if (state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    if (!latest || (r.id ?? 0) >= (latest.id ?? 0)) latest = r;
  }
  return (
    latest?.state?.toUpperCase() === "APPROVED" && latest.commit_id?.toLowerCase() === targetSha
  );
};

const latestCheckRunsByName = (runs: readonly CheckRunSummary[]): CheckRunSummary[] => {
  const byName = new Map<string, CheckRunSummary>();
  const unnamed: CheckRunSummary[] = [];
  for (const run of runs) {
    if (!run.name) {
      unnamed.push(run);
      continue;
    }
    const prev = byName.get(run.name);
    if (!prev || (run.id ?? 0) >= (prev.id ?? 0)) {
      byName.set(run.name, run);
    }
  }
  return [...byName.values(), ...unnamed];
};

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

export const isCancelledMatrixPlaceholder = (run: CheckRunSummary): boolean =>
  run.status?.toLowerCase() === "completed" &&
  run.conclusion?.toLowerCase() === "cancelled" &&
  isMatrixPlaceholderCheckName(run.name);

const isLlmReviewCheckRun = (run: CheckRunSummary): boolean => {
  if (run.name !== BRIDGE_CONFIG.llmReviewCheckName) return false;
  const slug = run.app?.slug?.toLowerCase();
  return !slug || slug === "github-actions";
};

export const hasCodeQlCheckAnnotations = (runs: readonly CheckRunSummary[]): boolean => {
  const deduped = latestCheckRunsByName(runs);
  return deduped.some(
    (r) =>
      r.status?.toLowerCase() === "completed" &&
      r.conclusion?.toLowerCase() === "success" &&
      (r.app?.slug?.toLowerCase() === "github-advanced-security" ||
        r.name?.trim().toLowerCase() === "codeql") &&
      typeof r.output?.annotations_count === "number" &&
      r.output.annotations_count > 0,
  );
};

export const inspectCommitChecks = (
  runs: readonly CheckRunSummary[],
  options?: { truncated?: boolean; pmApproved?: boolean },
): { state: "ready" | "pending" | "failing"; failedCheckName: string | null } => {
  if (options?.truncated) return { state: "pending", failedCheckName: null };
  const pmApproved = options?.pmApproved === true;
  const deduped = latestCheckRunsByName(runs);

  if (
    deduped.some(
      (r) =>
        typeof r.name === "string" &&
        r.name.startsWith("Auto-Merge Gate") &&
        r.status?.toLowerCase() !== "completed",
    )
  ) {
    return { state: "pending", failedCheckName: null };
  }

  const relevant = deduped.filter(
    (r) => !isNonBlockingCheckName(r.name) && !isCancelledMatrixPlaceholder(r),
  );
  if (relevant.length === 0) return { state: "pending", failedCheckName: null };

  for (const r of relevant) {
    if (r.status?.toLowerCase() !== "completed" || typeof r.conclusion !== "string") {
      return { state: "pending", failedCheckName: null };
    }
  }

  for (const r of relevant) {
    const conclusion = r.conclusion!.toLowerCase();
    if (!PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
      if (pmApproved && isLlmReviewCheckRun(r)) continue;
      return { state: "failing", failedCheckName: r.name ?? "unknown-check" };
    }
  }

  const tier0 = relevant.find((r) => r.name === BRIDGE_CONFIG.requiredTier0CheckName);
  if (!tier0 || tier0.conclusion?.toLowerCase() !== "success") {
    return { state: "pending", failedCheckName: null };
  }

  return { state: "ready", failedCheckName: null };
};

export const resolveProjectContentNode = async (
  token: string,
  contentNodeId: string,
): Promise<{ issueNumber: number; nodeId: string } | null> => {
  const data = await ghGraphql<{
    node: { number?: number; id?: string; repository?: { nameWithOwner?: string } } | null;
  }>(
    token,
    "query($id: ID!) { node(id: $id) { ... on Issue { id number repository { nameWithOwner } } } }",
    { id: contentNodeId },
  );
  const n = data.node;
  if (
    !n?.id ||
    typeof n.number !== "number" ||
    n.repository?.nameWithOwner !== BRIDGE_CONFIG.repoFull
  ) {
    return null;
  }
  return { issueNumber: n.number, nodeId: n.id };
};

export type DispatchPayload =
  | {
      target: "worker";
      issue: number;
      attempt: number;
      model_tier: "primary" | "slow";
      reason: string;
      idempotency_key: string;
    }
  | {
      target: "review-recheck";
      pr: number;
      head_sha: string;
      mode: "review" | "auto-merge";
      reason?: string;
      idempotency_key: string;
    }
  | {
      target: "pm";
      issue: number;
      mode: "replenish" | "decompose" | "client-error";
      reason?: string;
      idempotency_key: string;
    }
  | {
      target: "dependabot-ci";
      pr: number;
      head_sha: string;
      reason?: string;
      idempotency_key: string;
    };

export const formatDispatchComment = (payload: DispatchPayload): string =>
  `${BRIDGE_CONFIG.dispatchMarkerPrefix}${JSON.stringify(payload)} -->\nBridge V3 dispatch: \`${payload.target}\` (\`${payload.idempotency_key}\`).`;

const dispatchTargetNumber = (payload: DispatchPayload): number => {
  switch (payload.target) {
    case "worker":
    case "pm":
      return payload.issue;
    case "review-recheck":
    case "dependabot-ci":
      return payload.pr;
  }
};

export const dispatchWorkflow = async (
  token: string,
  mode: DispatchMode,
  payload: DispatchPayload,
  budget?: SubrequestBudget,
): Promise<void> => {
  if (mode !== "comment-router") {
    throw new Error(
      `Unsupported DISPATCH_MODE "${String(mode)}": Harness V3 workflows use Path B comment-router exclusively (ADR-008/ADR-011)`,
    );
  }
  const targetNum = dispatchTargetNumber(payload);
  await ghRest<unknown>(
    token,
    "POST",
    `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetNum}/comments`,
    { body: formatDispatchComment(payload) },
    false,
    budget,
  );
};

/**
 * Scans comments newest-first via GraphQL `issueOrPullRequest` (`comments(last: 100, before: $cursor)`)
 * for an exact marker substring (works for both Issues and Pull Requests). Fails closed (returns `true`
 * so duplicate comments are never posted) if older pages remain truncated after `maxPages` or budget cap.
 */
const hasExistingCommentMarker = async (
  token: string,
  number: number,
  marker: string,
  budget?: SubrequestBudget,
  maxPages = 5,
): Promise<boolean> => {
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    if (budget && budget.used + 1 > budget.limit) return true;
    const commentsClause = cursor ? "comments(last: 100, before: $cursor)" : "comments(last: 100)";
    const data: {
      repository?: {
        issueOrPullRequest?: {
          comments?: {
            pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
            nodes?: Array<{ body?: string | null } | null>;
          } | null;
        } | null;
      } | null;
    } = await ghGraphql(
      token,
      cursor
        ? `query($owner: String!, $repo: String!, $num: Int!, $cursor: String) {
            repository(owner: $owner, name: $repo) {
              issueOrPullRequest(number: $num) {
                ... on Issue { ${commentsClause} { pageInfo { hasPreviousPage startCursor } nodes { body } } }
                ... on PullRequest { ${commentsClause} { pageInfo { hasPreviousPage startCursor } nodes { body } } }
              }
            }
          }`
        : `query($owner: String!, $repo: String!, $num: Int!) {
            repository(owner: $owner, name: $repo) {
              issueOrPullRequest(number: $num) {
                ... on Issue { ${commentsClause} { pageInfo { hasPreviousPage startCursor } nodes { body } } }
                ... on PullRequest { ${commentsClause} { pageInfo { hasPreviousPage startCursor } nodes { body } } }
              }
            }
          }`,
      cursor
        ? { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: number, cursor }
        : { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: number },
      budget,
    );
    const conn = data.repository?.issueOrPullRequest?.comments;
    for (const c of conn?.nodes ?? []) {
      if (typeof c?.body === "string" && c.body.includes(marker)) return true;
    }
    if (!conn?.pageInfo?.hasPreviousPage) return false;
    if (!conn.pageInfo.startCursor || page + 1 >= maxPages) return true;
    cursor = conn.pageInfo.startCursor;
  }
  return true;
};

/**
 * Stateless deduplicated diagnostic when dependent-unblock lookup fails on a transient GitHub outage:
 * scans issue comments newest-first for `<!-- harness-v3:unblock-retry-delayed blocker=#N -->` and
 * posts at most once (fails closed on truncation; L-117/L-126: never applies `needs-owner`).
 */
export const notifyUnblockRetryDelayed = async (
  token: string,
  blockerIssueNumber: number,
  detail: string,
  budget?: SubrequestBudget,
): Promise<boolean> => {
  if (budget && budget.used + 3 > budget.limit) return false;
  const marker = `${BRIDGE_CONFIG.unblockRetryDelayedPrefix}blocker=#${blockerIssueNumber} -->`;
  try {
    if (await hasExistingCommentMarker(token, blockerIssueNumber, marker, budget)) {
      return false;
    }
    const cleanDetail = detail.replace(/\s+/g, " ").slice(0, 200);
    await ghRest<unknown>(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${blockerIssueNumber}/comments`,
      {
        body: `${marker}\nDependent unblock lookup for #${blockerIssueNumber} hit a transient GitHub API error (\`${cleanDetail}\`); \`needs-owner\` was not applied and the \`*/2\` cron reconciler will retry automatically.`,
      },
      false,
      budget,
    );
    return true;
  } catch (err) {
    if (err instanceof SubrequestBudgetError) throw err;
    console.error(`notifyUnblockRetryDelayed(#${blockerIssueNumber}) failed:`, err);
    return false;
  }
};

/**
 * Scans comments newest-first via GraphQL (`comments(last: 100, before: $cursor)`) for an existing
 * dispatch `idempotency_key` (1 subrequest in the common case, paging backwards when `hasPreviousPage`
 * is true within budget). Paired with `dispatch.yml`'s full-history dedup.
 */
const hasExistingDispatchKey = async (
  token: string,
  issueNumber: number,
  idempotencyKey: string,
  budget?: SubrequestBudget,
  maxPages = 5,
): Promise<boolean> => {
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    if (page > 0 && budget && budget.used + 1 > budget.limit) break;
    const commentsClause = cursor ? "comments(last: 100, before: $cursor)" : "comments(last: 100)";
    const data: {
      repository?: {
        issue?: {
          comments?: {
            pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
            nodes?: Array<{
              author?: { __typename?: string | null; login?: string | null } | null;
              body?: string | null;
            } | null>;
          } | null;
        } | null;
      } | null;
    } = await ghGraphql(
      token,
      cursor
        ? `query($owner: String!, $repo: String!, $issueNum: Int!, $cursor: String) {
            repository(owner: $owner, name: $repo) {
              issue(number: $issueNum) {
                ${commentsClause} {
                  pageInfo { hasPreviousPage startCursor }
                  nodes {
                    author { __typename login }
                    body
                  }
                }
              }
            }
          }`
        : `query($owner: String!, $repo: String!, $issueNum: Int!) {
            repository(owner: $owner, name: $repo) {
              issue(number: $issueNum) {
                ${commentsClause} {
                  pageInfo { hasPreviousPage startCursor }
                  nodes {
                    author { __typename login }
                    body
                  }
                }
              }
            }
          }`,
      cursor
        ? { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, issueNum: issueNumber, cursor }
        : { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, issueNum: issueNumber },
      budget,
    );
    const conn = data.repository?.issue?.comments;
    for (const c of conn?.nodes ?? []) {
      if (!c || normalizeGraphqlActorLogin(c.author) !== BOT_LOGINS.bridge) continue;
      const firstLine = String(c.body ?? "")
        .split("\n", 1)[0]
        ?.replace(/\r$/, "");
      if (!firstLine?.startsWith(BRIDGE_CONFIG.dispatchMarkerPrefix)) continue;
      const endIdx = firstLine.indexOf(" -->", BRIDGE_CONFIG.dispatchMarkerPrefix.length);
      if (endIdx < 0) continue;
      try {
        const parsed = JSON.parse(
          firstLine.slice(BRIDGE_CONFIG.dispatchMarkerPrefix.length, endIdx),
        ) as { idempotency_key?: unknown };
        if (parsed?.idempotency_key === idempotencyKey) return true;
      } catch {
        /* ignore malformed marker */
      }
    }
    if (!conn?.pageInfo?.hasPreviousPage || !conn.pageInfo.startCursor) break;
    cursor = conn.pageInfo.startCursor;
  }
  return false;
};

const estimateEffectSubrequests = (effect: BridgeEffect): number => {
  switch (effect.kind) {
    case "set-project-status":
      return effect.projectItemId ? 1 : effect.nodeId ? 2 : 3;
    case "dispatch-worker":
      return 3;
    case "close-orphan-pr":
      return effect.suppressComment ? 2 : 5;
    case "dispatch-pm":
      return 2;
    case "dispatch-review":
    case "add-label":
    case "remove-label":
    case "post-comment":
      return 1;
  }
};

export interface ExecuteEffectsOptions {
  budget?: SubrequestBudget;
  skipMqCheck?: boolean;
}

export const executeEffects = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  effects: readonly BridgeEffect[],
  options?: ExecuteEffectsOptions,
): Promise<{ completedCount: number; interceptedByMq: boolean; closedOrphanPrs: number[] }> => {
  const mode = resolveDispatchMode(env.DISPATCH_MODE);
  const budget = options?.budget;
  let completed = 0;
  let interceptedByMq = false;
  const closedOrphanPrs: number[] = [];

  for (const effect of effects) {
    const cost = estimateEffectSubrequests(effect);
    if (budget && cost > 0 && budget.used + cost > budget.limit) {
      throw new SubrequestBudgetError(budget.used + cost, budget.limit);
    }
    switch (effect.kind) {
      case "set-project-status": {
        if (interceptedByMq && effect.status === "In progress") {
          // A queued PR intercepted worker dispatch; sync Project Status to In review instead.
          const nodeId = effect.nodeId ?? null;
          if (effect.projectItemId || nodeId) {
            await setProjectStatus(token, nodeId ?? "", "In review", budget, effect.projectItemId);
          }
          break;
        }
        let nodeId = effect.nodeId ?? null;
        if (!effect.projectItemId && !nodeId) {
          const issue = await ghRest<{ node_id?: string }>(
            token,
            "GET",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}`,
            undefined,
            true,
            budget,
          );
          nodeId = issue.node_id ?? null;
        }
        if (effect.projectItemId || nodeId) {
          await setProjectStatus(token, nodeId ?? "", effect.status, budget, effect.projectItemId);
        }
        break;
      }
      case "dispatch-worker": {
        let queued: QueuedAgentPr | null = null;
        if (!options?.skipMqCheck) {
          try {
            queued = await fetchQueuedAgentPr(token, effect.issueNumber, budget);
          } catch (err) {
            if (err instanceof SubrequestBudgetError) throw err;
            console.error(
              `fetchQueuedAgentPr(#${effect.issueNumber}) failed before worker dispatch; proceeding:`,
              err,
            );
          }
        }
        if (queued) {
          interceptedByMq = true;
          break;
        }
        // Stateless pre-POST idempotency check (paired with dispatch.yml hasPriorDuplicateDispatchKey):
        // prevents concurrent webhook + cron reconcilers from posting duplicate worker:<N>:<attempt> comments.
        let alreadyDispatched = false;
        try {
          alreadyDispatched = await hasExistingDispatchKey(
            token,
            effect.issueNumber,
            effect.idempotencyKey,
            budget,
          );
        } catch (err) {
          if (err instanceof SubrequestBudgetError) throw err;
          console.error(
            `hasExistingDispatchKey(#${effect.issueNumber}, ${effect.idempotencyKey}) failed; proceeding:`,
            err,
          );
        }
        if (alreadyDispatched) {
          break;
        }
        await dispatchWorkflow(
          token,
          mode,
          {
            target: "worker",
            issue: effect.issueNumber,
            attempt: effect.attempt,
            model_tier: effect.modelTier,
            reason: effect.reason,
            idempotency_key: effect.idempotencyKey,
          },
          budget,
        );
        break;
      }
      case "dispatch-pm": {
        let alreadyDispatched = false;
        try {
          alreadyDispatched = await hasExistingDispatchKey(
            token,
            effect.triggerIssue,
            effect.idempotencyKey,
            budget,
          );
        } catch (err) {
          if (err instanceof SubrequestBudgetError) throw err;
          console.error(
            `hasExistingDispatchKey(#${effect.triggerIssue}, ${effect.idempotencyKey}) failed; proceeding:`,
            err,
          );
        }
        if (alreadyDispatched) break;
        await dispatchWorkflow(
          token,
          mode,
          {
            target: "pm",
            mode: effect.mode,
            issue: effect.triggerIssue,
            idempotency_key: effect.idempotencyKey,
          },
          budget,
        );
        break;
      }
      case "dispatch-review":
        await dispatchWorkflow(
          token,
          mode,
          {
            target: "review-recheck",
            pr: effect.prNumber,
            head_sha: effect.headSha,
            mode: effect.mode,
            ...(effect.reason ? { reason: effect.reason } : {}),
            idempotency_key: effect.idempotencyKey,
          },
          budget,
        );
        break;
      case "add-label":
        await ghRest<unknown>(
          token,
          "POST",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}/labels`,
          { labels: [effect.label] },
          false,
          budget,
        );
        break;
      case "remove-label":
        try {
          await ghRest<unknown>(
            token,
            "DELETE",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}/labels/${encodeURIComponent(effect.label)}`,
            undefined,
            true,
            budget,
          );
        } catch (err) {
          if (!isMissingIssueError(err)) throw err;
        }
        break;
      case "post-comment":
        await ghRest<unknown>(
          token,
          "POST",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}/comments`,
          { body: effect.body },
          false,
          budget,
        );
        break;
      case "close-orphan-pr": {
        // Always re-verify the linked issue live before closing an agent PR so cursor shifts on
        // paginated board queries can never close a live PR whose issue is still open (L-126).
        let liveLinked: { state?: string; pull_request?: unknown } | null = null;
        try {
          liveLinked = await ghRest<{ state?: string; pull_request?: unknown }>(
            token,
            "GET",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}`,
            undefined,
            true,
            budget,
          );
        } catch (err) {
          if (!isMissingIssueError(err)) throw err;
        }
        if (
          liveLinked &&
          !liveLinked.pull_request &&
          liveLinked.state?.toLowerCase() === "closed"
        ) {
          if (!effect.suppressComment) {
            const marker = `${BRIDGE_CONFIG.orphanPrClosedPrefix}issue=#${effect.issueNumber} -->`;
            const alreadyPosted = await hasExistingCommentMarker(
              token,
              effect.prNumber,
              marker,
              budget,
            );
            if (!alreadyPosted) {
              await ghRest(
                token,
                "POST",
                `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.prNumber}/comments`,
                {
                  body: `${marker}\nClosing orphan PR #${effect.prNumber} (\`${effect.headRef}\`): linked issue #${effect.issueNumber} is already closed.`,
                },
                false,
                budget,
              );
            }
          }
          await ghRest(
            token,
            "PATCH",
            `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${effect.prNumber}`,
            { state: "closed" },
            true,
            budget,
          );
          closedOrphanPrs.push(effect.prNumber);
        }
        break;
      }
    }
    completed++;
  }
  return { completedCount: completed, interceptedByMq, closedOrphanPrs };
};
