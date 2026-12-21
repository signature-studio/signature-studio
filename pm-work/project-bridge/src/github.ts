import {
  BOT_LOGINS,
  BRIDGE_CONFIG,
  FSM_THRESHOLDS,
  isNonBlockingCheckName,
  isTrustedTaskAuthor,
  parseBlockedByFromBody,
  resolveDispatchMode,
} from "./config.ts";
import type {
  DispatchMode,
  Env,
  LiveBlockedDependent,
  ProjectStatus,
  TransitionEffect,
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
): Promise<string> => {
  const added = await ghGraphql<{ addProjectV2ItemById: { item: { id: string } } }>(
    token,
    "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
    { project: BRIDGE_CONFIG.projectId, content: contentNodeId },
    budget,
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

export interface SubrequestBudget {
  used: number;
  limit: number;
}

export class SubrequestBudgetError extends Error {
  constructor(used: number, limit: number) {
    super(`Scheduled subrequest budget exhausted (${used}/${limit})`);
  }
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

export interface PullReviewSummary {
  id?: number;
  state?: string | null;
  commit_id?: string | null;
  user?: { login?: string; type?: string } | null;
}

export const fetchOpenBlockedBy = async (token: string, issueNumber: number): Promise<number[]> => {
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

const normalizeGraphqlActorLogin = (
  author?: { __typename?: string | null; login?: string | null } | null,
): string | null => {
  if (!author?.login) return null;
  if (author.__typename === "Bot" && !author.login.endsWith("[bot]")) {
    return `${author.login}[bot]`;
  }
  return author.login;
};

interface BlockingNode {
  id?: string | null;
  number?: number;
  state?: string | null;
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
}

export const fetchBlockingDependents = async (
  token: string,
  closedIssueNumber: number,
): Promise<LiveBlockedDependent[]> => {
  const byNumber = new Map<number, LiveBlockedDependent>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    const data: {
      repository?: {
        issue?: {
          blocking?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<BlockingNode | null>;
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
                id
                number
                state
                body
                author { __typename login }
                issueType { name }
                labels(first: 100) {
                  pageInfo { hasNextPage }
                  nodes { name }
                }
                blockedBy(first: 50) {
                  pageInfo { hasNextPage }
                  nodes { number state }
                }
              }
            }
          }
        }
      }`,
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: closedIssueNumber, cursor },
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
        node.number <= 0 ||
        node.number === closedIssueNumber
      ) {
        continue;
      }
      const isOpen = node.state?.toUpperCase() === "OPEN";
      if (!isOpen) {
        byNumber.set(node.number, {
          issueNumber: node.number,
          nodeId: typeof node.id === "string" ? node.id : null,
          isOpen: false,
          isTask: false,
          authorTrusted: false,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          closedBlockedBy: [closedIssueNumber],
          fromNativeBlocking: true,
        });
        continue;
      }
      const labelNodes = node.labels?.nodes;
      const labelsTruncated =
        !Array.isArray(labelNodes) ||
        node.labels?.pageInfo?.hasNextPage !== false ||
        labelNodes.some((l) => !l || typeof l.name !== "string");
      const hasNeedsOwnerLabel =
        labelsTruncated ||
        labelNodes.some(
          (l) => l?.name?.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel.toLowerCase(),
        );

      let openNativeBlockedBy: number[] | null = null;
      const closedBlockedSet = new Set<number>([closedIssueNumber]);
      const bbConn = node.blockedBy;
      const bbReadable =
        bbConn &&
        Array.isArray(bbConn.nodes) &&
        bbConn.pageInfo?.hasNextPage === false &&
        bbConn.nodes.every(
          (b) => b && typeof b.number === "number" && Number.isInteger(b.number) && b.number > 0,
        );
      if (bbReadable) {
        for (const b of bbConn.nodes!) {
          if (b!.state?.toUpperCase() === "CLOSED") {
            closedBlockedSet.add(b!.number!);
          }
        }
        openNativeBlockedBy = bbConn
          .nodes!.filter(
            (b) => !closedBlockedSet.has(b!.number!) && b!.state?.toUpperCase() !== "CLOSED",
          )
          .map((b) => b!.number!);
      } else {
        try {
          openNativeBlockedBy = (await fetchOpenBlockedBy(token, node.number)).filter(
            (n) => !closedBlockedSet.has(n),
          );
        } catch {
          // Fail closed: record sentinel so even SQL-tracked dependents are never unblocked/launched
          // when their live native blocker list could not be fully verified.
          byNumber.set(node.number, {
            issueNumber: node.number,
            nodeId: typeof node.id === "string" ? node.id : null,
            isOpen: true,
            isTask: node.issueType?.name === "Task",
            authorTrusted: isTrustedTaskAuthor(normalizeGraphqlActorLogin(node.author)),
            hasNeedsOwnerLabel: true,
            openBlockedBy: [closedIssueNumber],
            closedBlockedBy: [],
            fromNativeBlocking: true,
            failClosed: true,
          });
          continue;
        }
      }

      const bodyBlockers = parseBlockedByFromBody(node.body).filter(
        (n) => n !== node.number && !closedBlockedSet.has(n),
      );
      const openBlockedBy = [...new Set([...openNativeBlockedBy, ...bodyBlockers])].sort(
        (a, b) => a - b,
      );
      const closedBlockedBy = [...closedBlockedSet].sort((a, b) => a - b);

      byNumber.set(node.number, {
        issueNumber: node.number,
        nodeId: typeof node.id === "string" ? node.id : null,
        isOpen: true,
        isTask: node.issueType?.name === "Task",
        authorTrusted: isTrustedTaskAuthor(normalizeGraphqlActorLogin(node.author)),
        hasNeedsOwnerLabel,
        openBlockedBy,
        closedBlockedBy,
        fromNativeBlocking: true,
      });
    }
    if (!conn.pageInfo.hasNextPage) break;
    if (!conn.pageInfo.endCursor || page + 1 >= MAX_GRAPHQL_PAGES) {
      throw new Error(`blocking pagination truncated for issue #${closedIssueNumber}`);
    }
    cursor = conn.pageInfo.endCursor;
  }
  return [...byNumber.values()].sort((a, b) => a.issueNumber - b.issueNumber);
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

export const resolveLiveDependentsForClosedIssue = async (
  token: string,
  closedIssueNumber: number,
  sqlDependentNumbers: readonly number[],
): Promise<{ dependents: LiveBlockedDependent[]; incomplete: boolean }> => {
  const dependents = await fetchBlockingDependents(token, closedIssueNumber);
  let incomplete = dependents.some((d) => d.failClosed === true);
  const seen = new Set(dependents.map((d) => d.issueNumber));
  for (const depNum of sqlDependentNumbers) {
    if (seen.has(depNum) || depNum === closedIssueNumber) continue;
    seen.add(depNum);
    try {
      const [liveIssue, nativeOpen] = await Promise.all([
        ghRest<{
          node_id?: string | null;
          state?: string;
          pull_request?: unknown;
          type?: { name?: string | null } | null;
          user?: { login?: string | null } | null;
          labels?: Array<{ name?: string | null } | string | null>;
        }>(token, "GET", `/repos/${BRIDGE_CONFIG.repoFull}/issues/${depNum}`),
        fetchOpenBlockedBy(token, depNum),
      ]);
      const isOpen = !liveIssue.pull_request && liveIssue.state?.toLowerCase() === "open";
      const labels = Array.isArray(liveIssue.labels) ? liveIssue.labels : null;
      const hasNeedsOwnerLabel =
        !labels ||
        labels.some((l) => {
          const name = typeof l === "string" ? l : l?.name;
          return (
            typeof name !== "string" ||
            name.toLowerCase() === BRIDGE_CONFIG.needsOwnerLabel.toLowerCase()
          );
        });
      dependents.push({
        issueNumber: depNum,
        nodeId: typeof liveIssue.node_id === "string" ? liveIssue.node_id : null,
        isOpen,
        isTask: liveIssue.type?.name === "Task",
        authorTrusted: isTrustedTaskAuthor(liveIssue.user?.login ?? null),
        hasNeedsOwnerLabel,
        openBlockedBy: nativeOpen.filter((n) => n !== closedIssueNumber),
        closedBlockedBy: [closedIssueNumber],
        fromNativeBlocking: false,
      });
    } catch (err) {
      if (isMissingIssueError(err)) {
        dependents.push({
          issueNumber: depNum,
          nodeId: null,
          isOpen: false,
          isTask: false,
          authorTrusted: false,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          closedBlockedBy: [closedIssueNumber],
          fromNativeBlocking: false,
        });
        continue;
      }
      console.error(`verify SQL-only dependent #${depNum} failed; failing closed:`, err);
      incomplete = true;
      dependents.push({
        issueNumber: depNum,
        nodeId: null,
        isOpen: true,
        isTask: false,
        authorTrusted: false,
        hasNeedsOwnerLabel: true,
        openBlockedBy: [closedIssueNumber],
        closedBlockedBy: [],
        fromNativeBlocking: false,
        failClosed: true,
      });
    }
  }
  for (const dep of dependents) {
    if (
      !dep.isOpen ||
      dep.failClosed ||
      !dep.isTask ||
      !dep.authorTrusted ||
      dep.hasNeedsOwnerLabel ||
      dep.openBlockedBy.length > 0
    ) {
      continue;
    }
    try {
      const queued = await fetchQueuedAgentPr(token, dep.issueNumber);
      if (queued) {
        dep.queuedPr = { prNumber: queued.prNumber, headSha: queued.headSha };
      }
    } catch (err) {
      console.error(
        `fetchQueuedAgentPr(#${dep.issueNumber}) failed during unblock; skipping:`,
        err,
      );
    }
  }
  return { dependents, incomplete };
};

export const notifyUnblockRetryDelayed = async (
  token: string,
  closedIssueNumber: number,
  pendingDependents: readonly number[],
): Promise<void> => {
  const marker = `<!-- harness-v3:unblock-retry-delayed blocker=#${closedIssueNumber} -->`;
  let comments: { items: RestIssueComment[]; truncated: boolean };
  try {
    comments = await fetchAllIssueComments(token, closedIssueNumber);
  } catch (err) {
    if (isMissingIssueError(err)) return;
    throw err;
  }
  const alreadyPosted = comments.items.some(
    (c) => typeof c.body === "string" && c.body.includes(marker),
  );
  if (alreadyPosted) return;
  const depList =
    pendingDependents.length > 0
      ? ` (SQL-tracked: ${pendingDependents.map((n) => `#${n}`).join(", ")})`
      : "";
  try {
    await ghRest(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${closedIssueNumber}/comments`,
      {
        body: `${marker}\nLive dependent verification for closed blocker #${closedIssueNumber} is still failing after ${FSM_THRESHOLDS.outboxMaxAttempts} attempts${depList}; dependents remain held fail-closed and DO alarm will keep retrying with capped 15m backoff until GitHub recovers.`,
      },
      false,
    );
  } catch (err) {
    if (!isMissingIssueError(err)) throw err;
  }
};

export const fetchAllIssueComments = async (
  token: string,
  issueNumber: number,
  maxPages = MAX_REST_PAGES,
): Promise<{ items: RestIssueComment[]; truncated: boolean }> => {
  const items: RestIssueComment[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await ghRest<RestIssueComment[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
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
): Promise<{ runs: CheckRunSummary[]; truncated: boolean }> => {
  const runs: CheckRunSummary[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const resp = await ghRest<{ total_count?: number; check_runs?: CheckRunSummary[] }>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/commits/${headSha}/check-runs?per_page=100&page=${page}`,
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
): Promise<{ reviews: PullReviewSummary[]; truncated: boolean }> => {
  const reviews: PullReviewSummary[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await ghRest<PullReviewSummary[]>(
      token,
      "GET",
      `/repos/${BRIDGE_CONFIG.repoFull}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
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

const estimateEffectSubrequests = (effect: TransitionEffect): number => {
  switch (effect.kind) {
    case "set-project-status":
      return effect.nodeId ? 2 : 3;
    case "dispatch-worker":
      return 2;
    case "dispatch-pm":
    case "dispatch-review":
    case "add-label":
    case "post-comment":
      return 1;
    case "schedule-retry-alarm":
    case "unblock-dependents":
    case "defer-review-recheck":
      return 0;
  }
};

export interface ExecuteEffectsOptions {
  startIndex?: number;
  budget?: SubrequestBudget;
  onEffectDone?: (completedCount: number) => Promise<void> | void;
  onQueuedPrDetected?: (issueNumber: number, queued: QueuedAgentPr) => Promise<void> | void;
}

export const executeEffects = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  effects: readonly TransitionEffect[],
  options?: ExecuteEffectsOptions,
): Promise<{ completedCount: number }> => {
  const mode = resolveDispatchMode(env.DISPATCH_MODE);
  const start = Math.max(0, options?.startIndex ?? 0);
  let completed = start;
  const budget = options?.budget;

  for (let i = start; i < effects.length; i++) {
    const effect = effects[i]!;
    const cost = estimateEffectSubrequests(effect);
    if (budget && cost > 0 && budget.used + cost > budget.limit) {
      throw new SubrequestBudgetError(budget.used + cost, budget.limit);
    }
    switch (effect.kind) {
      case "set-project-status": {
        let nodeId = effect.nodeId ?? null;
        if (!nodeId) {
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
        if (nodeId) {
          await setProjectStatus(token, nodeId, effect.status, budget);
        }
        break;
      }
      case "dispatch-worker": {
        let queued: QueuedAgentPr | null = null;
        try {
          queued = await fetchQueuedAgentPr(token, effect.issueNumber, budget);
        } catch (err) {
          if (err instanceof SubrequestBudgetError) throw err;
          console.error(
            `fetchQueuedAgentPr(#${effect.issueNumber}) failed before worker dispatch; proceeding:`,
            err,
          );
        }
        if (queued) {
          if (!options?.onQueuedPrDetected) {
            throw new Error(
              `dispatch-worker for #${effect.issueNumber} intercepted by queued PR #${queued.prNumber} without onQueuedPrDetected handler`,
            );
          }
          await options.onQueuedPrDetected(effect.issueNumber, queued);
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
      case "dispatch-pm":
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
      case "dispatch-review":
        await dispatchWorkflow(
          token,
          mode,
          {
            target: "review-recheck",
            pr: effect.prNumber,
            head_sha: effect.headSha,
            mode: effect.mode === "auto-merge-recheck" ? "auto-merge" : "review",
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
      // DO-internal effects handled atomically inside BridgeSqlStore transactions (see issue-do.ts).
      case "schedule-retry-alarm":
      case "unblock-dependents":
      case "defer-review-recheck":
        break;
    }
    completed = i + 1;
    await options?.onEffectDone?.(completed);
  }
  return { completedCount: completed };
};
