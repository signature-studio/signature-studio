#!/usr/bin/env node
// tools/harness-v2/mint-app-token.mjs
// Mints a step-local GitHub App installation token directly via node:crypto + fetch (zero external binary downloads).
// Writes GH_CONFIG_DIR/hosts.yml (0600) and, unless --no-git-identity is passed,
// git/token (0600), git/cred-helper.sh (0700), and git/config (0600)
// inside a 0700 temporary directory supplied by tools/harness-v2/mint-app-token.sh.
import { createPrivateKey, sign } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_API_BASE = 'https://api.github.com';
export const TRANSIENT_HTTP_STATUSES = new Set([499, 500, 502, 503, 504]);
export const DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000, 12000];
export const DEFAULT_MAX_RATE_LIMIT_DELAY_MS = 60_000;
export const DEFAULT_JITTER_MS = 250;
export const DEFAULT_TIMEOUT_MS = 20_000;

const GITHUB_API_VERSION = '2022-11-28';
const USER_AGENT = 'signature-studio-harness-v2';
const RATE_LIMIT_BODY_RE = /\brate[\s-]limit/i;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

export function isRateLimitResponse(status, headers, bodyText = '') {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (String(getHeader(headers, 'retry-after') ?? '').trim()) return true;
  if (String(getHeader(headers, 'x-ratelimit-remaining') ?? '').trim() === '0') return true;
  return RATE_LIMIT_BODY_RE.test(String(bodyText ?? ''));
}

function parseRetryAfterMs(rawValue, nowMs) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const sec = Number(raw);
    return Number.isFinite(sec) ? Math.ceil(sec * 1000) : null;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  const targetMs = Date.parse(raw);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, targetMs - nowMs);
}

function parseRateLimitResetMs(rawValue, nowMs) {
  const raw = String(rawValue ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const resetSec = Number(raw);
  if (!Number.isFinite(resetSec)) return null;
  return Math.max(0, resetSec * 1000 - nowMs);
}

export function computeRateLimitDelayMs({
  headers,
  baseDelayMs,
  maxRateLimitDelayMs = DEFAULT_MAX_RATE_LIMIT_DELAY_MS,
  jitterMs = DEFAULT_JITTER_MS,
  nowMs = Date.now(),
}) {
  const floorMs = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : 0;
  const capMs =
    Number.isFinite(maxRateLimitDelayMs) && maxRateLimitDelayMs >= 0
      ? maxRateLimitDelayMs
      : DEFAULT_MAX_RATE_LIMIT_DELAY_MS;
  const effectiveFloor = Math.min(floorMs, capMs);
  const retryAfterMs = parseRetryAfterMs(getHeader(headers, 'retry-after'), nowMs);
  const resetMs = retryAfterMs === null ? parseRateLimitResetMs(getHeader(headers, 'x-ratelimit-reset'), nowMs) : null;
  const targetMs = retryAfterMs ?? resetMs ?? floorMs;
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
  return Math.min(capMs, Math.max(effectiveFloor, targetMs) + jitter);
}

const sanitizePathForLog = (url) => {
  try {
    return new URL(url).pathname;
  } catch {
    return 'github-api';
  }
};

export function signAppJwt({ clientId, privateKey, nowSec = Math.floor(Date.now() / 1000) }) {
  const iss = String(clientId ?? '').trim();
  const pem = String(privateKey ?? '');
  if (!iss) throw new Error('mint-app-token: APP_CLIENT_ID is required');
  if (!pem.trim()) throw new Error('mint-app-token: APP_PRIVATE_KEY is required');
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const key = createPrivateKey(pem);
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), key).toString('base64url');
  return `${signingInput}.${signature}`;
}

export async function fetchJsonWithRetry(
  url,
  init,
  {
    fetchFn = fetch,
    sleepFn = defaultSleep,
    nowFn = Date.now,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    maxRateLimitDelayMs = DEFAULT_MAX_RATE_LIMIT_DELAY_MS,
    jitterMs = DEFAULT_JITTER_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    logFn = (msg) => process.stderr.write(`${msg}\n`),
  } = {},
) {
  const maxAttempts = retryDelaysMs.length + 1;
  const label = sanitizePathForLog(url);
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const reqInit =
      init?.signal || timeoutMs <= 0
        ? init
        : { ...init, signal: AbortSignal.timeout(timeoutMs) };
    try {
      const res = await fetchFn(url, reqInit);
      if (res.ok) {
        return await res.json();
      }
      const status = res.status;
      const bodyText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (TRANSIENT_HTTP_STATUSES.has(status) && attempt < retryDelaysMs.length) {
        const baseDelay = retryDelaysMs[attempt];
        const delayMs = baseDelay + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
        logFn(`mint-app-token: transient HTTP ${status} on ${label} (attempt ${attempt + 1}/${maxAttempts}); retrying in ${delayMs}ms`);
        await sleepFn(delayMs);
        continue;
      }
      if ((status === 429 || status === 403) && attempt < retryDelaysMs.length && isRateLimitResponse(status, res.headers, bodyText)) {
        const delayMs = computeRateLimitDelayMs({
          headers: res.headers,
          baseDelayMs: retryDelaysMs[attempt],
          maxRateLimitDelayMs,
          jitterMs,
          nowMs: nowFn(),
        });
        logFn(`mint-app-token: rate-limited HTTP ${status} on ${label} (attempt ${attempt + 1}/${maxAttempts}); retrying in ${delayMs}ms`);
        await sleepFn(delayMs);
        continue;
      }
      throw new Error(`mint-app-token: HTTP ${status} on ${label}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('mint-app-token: HTTP ')) {
        throw err;
      }
      lastError = err;
      if (attempt < retryDelaysMs.length) {
        const baseDelay = retryDelaysMs[attempt];
        const delayMs = baseDelay + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
        const errCode = err?.cause?.code || err?.code || err?.name || 'network error';
        logFn(`mint-app-token: transient ${errCode} on ${label} (attempt ${attempt + 1}/${maxAttempts}); retrying in ${delayMs}ms`);
        await sleepFn(delayMs);
        continue;
      }
      throw new Error(`mint-app-token: request failed on ${label} after ${maxAttempts} attempts (${err?.name || 'Error'})`);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`mint-app-token: request failed on ${label}`);
}

export async function mintInstallationAuth({
  clientId,
  privateKey,
  installationId,
  apiBase = DEFAULT_API_BASE,
  includeGitIdentity = true,
  fetchFn = fetch,
  sleepFn = defaultSleep,
  nowFn = Date.now,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  maxRateLimitDelayMs = DEFAULT_MAX_RATE_LIMIT_DELAY_MS,
  jitterMs = DEFAULT_JITTER_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logFn,
  nowSec,
} = {}) {
  const inst = String(installationId ?? '').trim();
  if (!/^[1-9]\d*$/.test(inst)) {
    throw new Error('mint-app-token: APP_INSTALLATION_ID must be a positive integer');
  }
  const base = String(apiBase).replace(/\/+$/, '');
  const jwt = signAppJwt({
    clientId,
    privateKey,
    nowSec: nowSec ?? Math.floor(nowFn() / 1000),
  });
  const retryOpts = { fetchFn, sleepFn, nowFn, retryDelaysMs, maxRateLimitDelayMs, jitterMs, timeoutMs, logFn };
  const baseHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  };

  const tokenData = await fetchJsonWithRetry(
    `${base}/app/installations/${inst}/access_tokens`,
    {
      method: 'POST',
      headers: { ...baseHeaders, Authorization: `Bearer ${jwt}` },
    },
    retryOpts,
  );
  const token = typeof tokenData?.token === 'string' ? tokenData.token : '';
  if (!token || /[\r\n]/.test(token)) {
    throw new Error('mint-app-token: access_tokens response missing valid token');
  }

  if (!includeGitIdentity) {
    return { token, slug: null, botId: null, botLogin: null, gitName: null, gitEmail: null };
  }

  const appData = await fetchJsonWithRetry(
    `${base}/app`,
    {
      method: 'GET',
      headers: { ...baseHeaders, Authorization: `Bearer ${jwt}` },
    },
    retryOpts,
  );
  const slug = typeof appData?.slug === 'string' ? appData.slug.trim() : '';
  if (!/^[A-Za-z0-9-]+$/.test(slug)) {
    throw new Error('mint-app-token: /app response missing valid slug');
  }

  const botLogin = `${slug}[bot]`;
  const userData = await fetchJsonWithRetry(
    `${base}/users/${encodeURIComponent(botLogin)}`,
    {
      method: 'GET',
      headers: { ...baseHeaders, Authorization: `Bearer ${token}` },
    },
    retryOpts,
  );
  const botId = userData?.id;
  if (typeof botId !== 'number' || !Number.isInteger(botId) || botId <= 0) {
    throw new Error('mint-app-token: /users/<slug>[bot] response missing valid numeric id');
  }

  const gitName = botLogin;
  const gitEmail = `${botId}+${botLogin}@users.noreply.github.com`;
  return { token, slug, botId, botLogin, gitName, gitEmail };
}

function escapeGitConfigValue(val) {
  return `"${String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function writeAuthFiles({ baseDir, token, gitName = null, gitEmail = null, botLogin = null }) {
  if (!baseDir || typeof baseDir !== 'string') {
    throw new Error('mint-app-token: baseDir is required');
  }
  if (!token || typeof token !== 'string' || /[\r\n]/.test(token)) {
    throw new Error('mint-app-token: valid single-line token is required');
  }
  const hasGitIdentity = gitName != null || gitEmail != null;
  if (hasGitIdentity) {
    if (
      typeof gitName !== 'string' ||
      !gitName ||
      /[\r\n]/.test(gitName) ||
      typeof gitEmail !== 'string' ||
      !gitEmail ||
      /[\r\n]/.test(gitEmail)
    ) {
      throw new Error('mint-app-token: invalid git identity');
    }
  }
  if (botLogin != null && (typeof botLogin !== 'string' || !botLogin || /[\r\n]/.test(botLogin))) {
    throw new Error('mint-app-token: invalid git identity');
  }

  const ghConfigDir = join(baseDir, 'gh');
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  chmodSync(baseDir, 0o700);
  mkdirSync(ghConfigDir, { recursive: true, mode: 0o700 });
  chmodSync(ghConfigDir, 0o700);

  const hostsPath = join(ghConfigDir, 'hosts.yml');
  const hostsLines = [
    'github.com:',
    `  oauth_token: ${token}`,
    '  git_protocol: https',
  ];
  if (botLogin) {
    hostsLines.push(`  user: ${botLogin}`);
  }
  hostsLines.push('');
  writeFileSync(hostsPath, hostsLines.join('\n'), { mode: 0o600 });
  chmodSync(hostsPath, 0o600);

  if (!hasGitIdentity) {
    return {
      ghConfigDir,
      gitConfigGlobal: null,
      hostsPath,
      tokenPath: null,
      credHelperPath: null,
    };
  }

  const gitDir = join(baseDir, 'git');
  mkdirSync(gitDir, { recursive: true, mode: 0o700 });
  chmodSync(gitDir, 0o700);

  const tokenPath = join(gitDir, 'token');
  writeFileSync(tokenPath, token, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);

  const credHelperPath = join(gitDir, 'cred-helper.sh');
  const credHelperScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '[ "${1:-}" = "get" ] || exit 0',
    'dir=$(CDPATH=\'\' cd -- "$(dirname -- "$0")" && pwd)',
    'printf \'protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=%s\\n\' "$(cat "$dir/token")"',
    '',
  ].join('\n');
  writeFileSync(credHelperPath, credHelperScript, { mode: 0o700 });
  chmodSync(credHelperPath, 0o700);

  const escapedShellHelper = `'${credHelperPath.replace(/'/g, "'\\''")}'`;
  const gitConfigGlobal = join(gitDir, 'config');
  const gitConfigBody = [
    '[user]',
    `\tname = ${gitName}`,
    `\temail = ${gitEmail}`,
    '[credential "https://github.com"]',
    '\thelper =',
    `\thelper = ${escapeGitConfigValue(`!${escapedShellHelper}`)}`,
    '',
  ].join('\n');
  writeFileSync(gitConfigGlobal, gitConfigBody, { mode: 0o600 });
  chmodSync(gitConfigGlobal, 0o600);

  return { ghConfigDir, gitConfigGlobal, hostsPath, tokenPath, credHelperPath };
}

export async function mintAppTokenToDir({ baseDir, ...authOpts }) {
  const auth = await mintInstallationAuth(authOpts);
  const paths = writeAuthFiles({
    baseDir,
    token: auth.token,
    gitName: auth.gitName,
    gitEmail: auth.gitEmail,
    botLogin: auth.botLogin,
  });
  return {
    ...paths,
    slug: auth.slug,
    botId: auth.botId,
    botLogin: auth.botLogin,
    gitName: auth.gitName,
    gitEmail: auth.gitEmail,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let baseDir = '';
  let includeGitIdentity = true;
  for (const arg of process.argv.slice(2)) {
    if (arg === '--no-git-identity') {
      includeGitIdentity = false;
    } else if (!arg.startsWith('-') && !baseDir) {
      baseDir = arg;
    } else {
      process.stderr.write('usage: mint-app-token.mjs <base-dir> [--no-git-identity]\n');
      process.exit(2);
    }
  }
  if (!baseDir) {
    process.stderr.write('usage: mint-app-token.mjs <base-dir> [--no-git-identity]\n');
    process.exit(2);
  }
  try {
    await mintAppTokenToDir({
      baseDir,
      includeGitIdentity,
      clientId: process.env.APP_CLIENT_ID,
      privateKey: process.env.APP_PRIVATE_KEY,
      installationId: process.env.APP_INSTALLATION_ID,
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
