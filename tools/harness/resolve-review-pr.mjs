#!/usr/bin/env node
// tools/harness/resolve-review-pr.mjs --pr N --head-sha SHA --mode review|auto-merge
// Fail-closed validator for review.yml runs dispatched by dispatch.yml (target=review-recheck).
// Dependabot PRs are accepted only for mode=auto-merge (gate re-check without re-running dependabot-ci).
// Writes ok/mode/pr_number/head_sha/base_ref to $GITHUB_OUTPUT (mode: review -> run, auto-merge -> recheck).
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPENDABOT_LOGIN } from './constants.mjs';

const MODES = Object.freeze({ review: 'run', 'auto-merge': 'recheck' });
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000, 12000]);

const REVIEW_PR_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      state
      isDraft
      headRefName
      headRefOid
      headRepository { nameWithOwner }
      baseRefName
      baseRepository { nameWithOwner }
      author { login __typename }
    }
  }
}`;

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

function defaultExecGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function resolveRetryDelaysMs(raw = process.env.RESOLVE_REVIEW_PR_RETRY_DELAYS) {
  if (raw === undefined || String(raw).trim() === '') return [...DEFAULT_RETRY_DELAYS_MS];
  return String(raw)
    .trim()
    .split(/\s+/)
    .map((s) => {
      const sec = Number(s);
      return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : 0;
    });
}

export function isNonRetryableGhError(err) {
  const text = [err?.stderr, err?.stdout, err?.message].map((v) => String(v ?? '')).join('\n');
  return /\bHTTP 4(?:0[0134]|22)\b/.test(text);
}

export function normalizeGraphqlPr(node) {
  if (!node || typeof node !== 'object' || !Number.isSafeInteger(Number(node.number))) {
    throw new Error('GraphQL pullRequest payload missing required number');
  }
  const rawLogin = String(node.author?.login ?? '');
  const login =
    node.author?.__typename === 'Bot' && rawLogin && !rawLogin.endsWith('[bot]') ? `${rawLogin}[bot]` : rawLogin;
  const rawState = String(node.state ?? '').toLowerCase();
  return {
    number: Number(node.number),
    state: rawState === 'merged' ? 'closed' : rawState,
    draft: Boolean(node.isDraft),
    user: { login, type: String(node.author?.__typename ?? 'User') },
    head: {
      ref: String(node.headRefName ?? ''),
      sha: String(node.headRefOid ?? ''),
      repo: node.headRepository?.nameWithOwner ? { full_name: String(node.headRepository.nameWithOwner) } : null,
    },
    base: {
      ref: String(node.baseRefName ?? ''),
      repo: node.baseRepository?.nameWithOwner ? { full_name: String(node.baseRepository.nameWithOwner) } : null,
    },
  };
}

export function fetchReviewPr(
  repo,
  prNumber,
  {
    execGh = defaultExecGh,
    sleepFn = sleepSync,
    retryDelaysMs = resolveRetryDelaysMs(),
    logFn = (msg) => process.stderr.write(`${msg}\n`),
  } = {},
) {
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [...DEFAULT_RETRY_DELAYS_MS];
  let lastRestErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const raw = execGh(['api', `repos/${repo}/pulls/${prNumber}`]);
      const parsed = JSON.parse(String(raw ?? ''));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Number.isSafeInteger(Number(parsed.number)) ||
        !parsed.head ||
        typeof parsed.head !== 'object' ||
        !parsed.base ||
        typeof parsed.base !== 'object'
      ) {
        throw new Error(`REST pulls/${prNumber} returned unexpected JSON shape`);
      }
      return parsed;
    } catch (err) {
      lastRestErr = err;
      if (isNonRetryableGhError(err)) break;
      if (attempt < delays.length) sleepFn(delays[attempt]);
    }
  }

  const parts = String(repo ?? '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw lastRestErr ?? new Error(`failed to fetch PR #${prNumber} for invalid repo ${repo}`);
  }
  const [owner, name] = parts;
  logFn(
    `resolve-review-pr: warning: REST pulls/${prNumber} failed after retries (${lastRestErr?.message ?? lastRestErr}); falling back to GraphQL`,
  );

  const gqlDelays = delays.slice(0, 2);
  let lastGqlErr = null;
  for (let attempt = 0; attempt <= gqlDelays.length; attempt += 1) {
    try {
      const raw = execGh([
        'api',
        'graphql',
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${prNumber}`,
        '-f',
        `query=${REVIEW_PR_GRAPHQL_QUERY}`,
      ]);
      const parsed = JSON.parse(String(raw ?? ''));
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        throw new Error(`GraphQL errors: ${parsed.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
      }
      return normalizeGraphqlPr(parsed?.data?.repository?.pullRequest);
    } catch (err) {
      lastGqlErr = err;
      if (isNonRetryableGhError(err)) break;
      if (attempt < gqlDelays.length) sleepFn(gqlDelays[attempt]);
    }
  }
  throw new Error(
    `resolve-review-pr: failed to fetch PR #${prNumber} via REST (${lastRestErr?.message ?? lastRestErr}) and GraphQL (${lastGqlErr?.message ?? lastGqlErr})`,
  );
}

export function validateReviewPr({ pr = {}, repo = '', expectedSha = '', mode = '' } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!Object.hasOwn(MODES, mode)) return fail(`invalid mode: ${String(mode)}`);
  if (String(pr?.state ?? '').toLowerCase() !== 'open') return fail('PR is not open');
  if (pr?.draft) return fail('PR is draft');
  // Dependabot: never LLM-reviewed (CI runs via target=dependabot-ci); only the cheap auto-merge re-check is allowed.
  if (String(pr?.user?.login ?? '') === DEPENDABOT_LOGIN && mode !== 'auto-merge') {
    return fail('Dependabot PRs use target=dependabot-ci (review-recheck only supports mode=auto-merge)');
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? '');
  const baseRepo = String(pr?.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || baseRepo !== repo) return fail('fork or repository mismatch');
  const headSha = String(pr?.head?.sha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(headSha) || headSha !== String(expectedSha).toLowerCase()) {
    return fail('stale or mismatched head SHA');
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (baseRef !== 'main' && !/^agent\/issue-[1-9][0-9]*$/.test(baseRef))
    return fail(`unsupported base ref: ${baseRef}`);
  return { ok: true, mode: MODES[mode], prNumber: Number(pr.number), headSha, baseRef };
}

function writeRejected() {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'ok=false\n', 'utf8');
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  const prNumber = Number(args['--pr']);
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !repo) {
    process.stderr.write(
      'usage: resolve-review-pr.mjs --pr N --head-sha SHA --mode review|auto-merge (GH_REPO required)\n',
    );
    writeRejected();
    return;
  }
  const pr = fetchReviewPr(repo, prNumber);
  const result = validateReviewPr({ pr, repo, expectedSha: args['--head-sha'] ?? '', mode: args['--mode'] ?? '' });
  if (!result.ok) {
    process.stderr.write(`resolve-review-pr: rejected (${result.reason})\n`);
    writeRejected();
    return;
  }
  const out = `ok=true\nmode=${result.mode}\npr_number=${result.prNumber}\nhead_sha=${result.headSha}\nbase_ref=${result.baseRef}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out, 'utf8');
  process.stdout.write(out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
