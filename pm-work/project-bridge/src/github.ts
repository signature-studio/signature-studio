import { BRIDGE_CONFIG, resolveDispatchMode, WORKFLOW_FILES } from "./config.ts";
import type { DispatchMode, Env, ProjectStatus, TransitionEffect } from "./types.ts";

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
): Promise<T> => {
  const url = `${BRIDGE_CONFIG.apiBase}${path}`;
  const maxRetries = allowRetry ? RETRY_DELAYS_MS.length : 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: ghHeaders(token),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        if (allowRetry && TRANSIENT_STATUSES.has(res.status) && attempt < maxRetries) {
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
      if (
        allowRetry &&
        !(err instanceof GhHttpError) &&
        isTransientGitHubError(err) &&
        attempt < maxRetries
      ) {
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
): Promise<T> => {
  const json = await ghRest<{ data?: T; errors?: Array<{ message?: string }> }>(
    token,
    "POST",
    "/graphql",
    { query, variables },
    true,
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
  );
  const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : nowMs + 3_300_000;
  cachedToken = { key: cacheKey, token: data.token, expiresAtMs };
  return data.token;
};

export const setProjectStatus = async (
  token: string,
  contentNodeId: string,
  status: ProjectStatus,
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

export const fetchOpenBlockedBy = async (token: string, issueNumber: number): Promise<number[]> => {
  try {
    const data = await ghGraphql<{
      repository?: {
        issue?: { blockedBy?: { nodes?: Array<{ number?: number; state?: string }> } };
      };
    }>(
      token,
      "query($owner: String!, $repo: String!, $num: Int!) { repository(owner: $owner, name: $repo) { issue(number: $num) { blockedBy(first: 20) { nodes { number state } } } } }",
      { owner: BRIDGE_CONFIG.owner, repo: BRIDGE_CONFIG.repo, num: issueNumber },
    );
    const nodes = data.repository?.issue?.blockedBy?.nodes ?? [];
    return nodes
      .filter(
        (n): n is { number: number; state: string } =>
          typeof n.number === "number" && n.state === "OPEN",
      )
      .map((n) => n.number);
  } catch {
    return [];
  }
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
      idempotency_key: string;
    }
  | {
      target: "pm";
      issue: number;
      mode: "replenish" | "decompose" | "client-error";
      idempotency_key: string;
    }
  | {
      target: "dependabot-ci";
      pr: number;
      head_sha: string;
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

const workflowFileFor = (target: DispatchPayload["target"]): string => {
  switch (target) {
    case "worker":
      return WORKFLOW_FILES.worker;
    case "pm":
      return WORKFLOW_FILES.pm;
    case "review-recheck":
      return WORKFLOW_FILES.review;
    case "dependabot-ci":
      return WORKFLOW_FILES.ci;
  }
};

const toWorkflowInputs = (payload: DispatchPayload): Record<string, string> => {
  switch (payload.target) {
    case "worker":
      return {
        issue_number: String(payload.issue),
        attempt: String(payload.attempt),
        model_tier: payload.model_tier,
        reason: payload.reason,
        idempotency_key: payload.idempotency_key,
      };
    case "review-recheck":
      return {
        pr_number: String(payload.pr),
        head_sha: payload.head_sha,
        mode: payload.mode,
      };
    case "pm":
      return {
        mode: payload.mode,
        trigger_issue: String(payload.issue),
      };
    case "dependabot-ci":
      return {
        dependabot_pr: String(payload.pr),
        head_sha: payload.head_sha,
      };
  }
};

export const dispatchWorkflow = async (
  token: string,
  mode: DispatchMode,
  payload: DispatchPayload,
): Promise<void> => {
  if (mode === "workflow-dispatch") {
    const file = workflowFileFor(payload.target);
    await ghRest<void>(
      token,
      "POST",
      `/repos/${BRIDGE_CONFIG.repoFull}/actions/workflows/${file}/dispatches`,
      { ref: "main", inputs: toWorkflowInputs(payload) },
      false,
    );
    return;
  }
  const targetNum = dispatchTargetNumber(payload);
  await ghRest<unknown>(
    token,
    "POST",
    `/repos/${BRIDGE_CONFIG.repoFull}/issues/${targetNum}/comments`,
    { body: formatDispatchComment(payload) },
    false,
  );
};

export const executeEffects = async (
  token: string,
  env: Pick<Env, "DISPATCH_MODE">,
  effects: readonly TransitionEffect[],
): Promise<void> => {
  const mode = resolveDispatchMode(env.DISPATCH_MODE);
  for (const effect of effects) {
    switch (effect.kind) {
      case "set-project-status": {
        let nodeId = effect.nodeId ?? null;
        if (!nodeId) {
          const issue = await ghRest<{ node_id?: string }>(
            token,
            "GET",
            `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}`,
          );
          nodeId = issue.node_id ?? null;
        }
        if (nodeId) await setProjectStatus(token, nodeId, effect.status);
        break;
      }
      case "dispatch-worker":
        await dispatchWorkflow(token, mode, {
          target: "worker",
          issue: effect.issueNumber,
          attempt: effect.attempt,
          model_tier: effect.modelTier,
          reason: effect.reason,
          idempotency_key: effect.idempotencyKey,
        });
        break;
      case "dispatch-pm":
        await dispatchWorkflow(token, mode, {
          target: "pm",
          mode: effect.mode,
          issue: effect.triggerIssue,
          idempotency_key: effect.idempotencyKey,
        });
        break;
      case "dispatch-review":
        await dispatchWorkflow(token, mode, {
          target: "review-recheck",
          pr: effect.prNumber,
          head_sha: effect.headSha,
          mode: effect.mode === "auto-merge-recheck" ? "auto-merge" : "review",
          idempotency_key: effect.idempotencyKey,
        });
        break;
      case "add-label":
        await ghRest<unknown>(
          token,
          "POST",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}/labels`,
          { labels: [effect.label] },
          false,
        );
        break;
      case "post-comment":
        await ghRest<unknown>(
          token,
          "POST",
          `/repos/${BRIDGE_CONFIG.repoFull}/issues/${effect.issueNumber}/comments`,
          { body: effect.body },
          false,
        );
        break;
      case "schedule-retry-alarm":
      case "unblock-dependents":
        break;
    }
  }
};
