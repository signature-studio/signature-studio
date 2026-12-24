#!/usr/bin/env node
// tools/harness/dispatch.mjs [EVENT_PATH]
// Fail-closed parser for the Harness V3 Path B dispatch comment (ADR-008, docs/HARNESS_V3.md).
// Contract: comment by oc-bridge-for-signature-studio[bot] whose FIRST line is
//   <!-- harness-v3:dispatch {compact-json} -->
// Writes target/issue/pr/head_sha/attempt/model_tier/reason/mode/idempotency_key to $GITHUB_OUTPUT.
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_BOT_LOGIN } from './constants.mjs';

export const DISPATCH_MARKER_RE = /^<!-- harness-v3:dispatch (\{.*\}) -->$/;
export const MAX_MARKER_BYTES = 2048;
export const OUTPUT_KEYS = Object.freeze([
  'target',
  'issue',
  'pr',
  'head_sha',
  'attempt',
  'model_tier',
  'reason',
  'mode',
  'idempotency_key',
]);

const posInt = (v) => Number.isSafeInteger(v) && v >= 1;
const FIELD_RULES = Object.freeze({
  issue: posInt,
  pr: posInt,
  attempt: (v) => Number.isSafeInteger(v) && v >= 1 && v <= 99,
  model_tier: (v) => v === 'primary' || v === 'slow',
  head_sha: (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v),
  reason: (v) => typeof v === 'string' && /^[A-Za-z0-9 _.:/#-]{0,200}$/.test(v),
  idempotency_key: (v) => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v),
});

// required / optional keys and allowed `mode` values per target; `on` = where the comment must live.
export const TARGETS = Object.freeze({
  worker: {
    on: 'issue',
    required: ['issue', 'attempt', 'model_tier', 'idempotency_key'],
    optional: ['reason'],
  },
  pm: {
    on: 'issue',
    required: ['issue', 'mode', 'idempotency_key'],
    optional: ['reason'],
    modes: ['replenish', 'decompose', 'client-error'],
  },
  'dependabot-ci': {
    on: 'pr',
    required: ['pr', 'head_sha', 'idempotency_key'],
    optional: ['reason'],
  },
  'review-recheck': {
    on: 'pr',
    required: ['pr', 'head_sha', 'mode', 'idempotency_key'],
    optional: ['reason'],
    modes: ['review', 'auto-merge'],
  },
});

const fail = (reason) => ({ ok: false, reason });

export function parseDispatch(event = {}) {
  if (String(event?.action ?? '') !== 'created') return fail('unsupported action');
  const user = event?.comment?.user ?? {};
  if (user.login !== BRIDGE_BOT_LOGIN || user.type !== 'Bot') {
    return fail(`untrusted comment author: ${String(user.login ?? '')}`);
  }
  const firstLine = String(event?.comment?.body ?? '')
    .split('\n', 1)[0]
    .replace(/\r$/, '');
  if (Buffer.byteLength(firstLine, 'utf8') > MAX_MARKER_BYTES) return fail('marker too long');
  const m = DISPATCH_MARKER_RE.exec(firstLine);
  if (!m) return fail('first line is not a harness-v3:dispatch marker');
  let payload;
  try {
    payload = JSON.parse(m[1]);
  } catch {
    return fail('marker JSON does not parse');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return fail('marker JSON is not an object');
  }
  const spec = Object.hasOwn(TARGETS, payload.target) ? TARGETS[payload.target] : null;
  if (!spec) return fail(`unknown target: ${String(payload.target)}`);
  const allowed = new Set(['target', ...spec.required, ...spec.optional]);
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) return fail(`unexpected key for ${payload.target}: ${key}`);
  }
  for (const key of spec.required) {
    if (!Object.hasOwn(payload, key)) return fail(`missing key for ${payload.target}: ${key}`);
  }
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'target') continue;
    if (key === 'mode') {
      if (!spec.modes.includes(value)) return fail(`invalid mode for ${payload.target}: ${String(value)}`);
    } else if (!FIELD_RULES[key](value)) {
      return fail(`invalid value for ${key}`);
    }
  }
  const number = Number(event?.issue?.number);
  const isPr = Boolean(event?.issue?.pull_request);
  if (spec.on === 'issue' && (isPr || payload.issue !== number)) {
    return fail(`issue ${payload.issue} must match the Issue the comment is on (#${number})`);
  }
  if (spec.on === 'pr' && (!isPr || payload.pr !== number)) {
    return fail(`pr ${payload.pr} must match the PR the comment is on (#${number})`);
  }
  const outputs = Object.fromEntries(OUTPUT_KEYS.map((k) => [k, payload[k] == null ? '' : String(payload[k])]));
  return { ok: true, outputs };
}

export function hasPriorDuplicateDispatchKey(comments = [], currentCommentId, idempotencyKey) {
  if (!Array.isArray(comments) || !idempotencyKey || !Number.isSafeInteger(currentCommentId)) {
    return false;
  }
  for (const c of comments) {
    if (!c || typeof c.id !== 'number' || c.id >= currentCommentId) continue;
    const user = c.user ?? {};
    if (user.login !== BRIDGE_BOT_LOGIN || user.type !== 'Bot') continue;
    const firstLine = String(c.body ?? '')
      .split('\n', 1)[0]
      .replace(/\r$/, '');
    const m = DISPATCH_MARKER_RE.exec(firstLine);
    if (!m) continue;
    try {
      const payload = JSON.parse(m[1]);
      if (payload && typeof payload === 'object' && payload.idempotency_key === idempotencyKey) {
        return true;
      }
    } catch {
      /* ignore malformed historical marker */
    }
  }
  return false;
}

function parseNextLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  for (const part of linkHeader.split(',')) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="next"(?:\s*;.*)?$/i.exec(part);
    if (m) return m[1];
  }
  return null;
}

const DEFAULT_DEDUP_REQ_TIMEOUT_MS = 15_000;
const DEFAULT_DEDUP_TOTAL_TIMEOUT_MS = 60_000;
const DEFAULT_DEDUP_MAX_PAGES = 50;

export async function fetchIssueCommentsForDedup(repo, issueNumber, token, fetchImpl = fetch, options = {}) {
  const perRequestTimeoutMs = options.perRequestTimeoutMs ?? DEFAULT_DEDUP_REQ_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_DEDUP_TOTAL_TIMEOUT_MS;
  const maxPages = options.maxPages ?? DEFAULT_DEDUP_MAX_PAGES;
  const deadline = Date.now() + totalTimeoutMs;
  const all = [];
  let url = `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments?per_page=100&page=1`;
  const seenUrls = new Set();
  for (let pageCount = 0; url && pageCount < maxPages; pageCount++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return null;
    if (seenUrls.has(url)) return null;
    seenUrls.add(url);
    const reqTimeout = Math.min(perRequestTimeoutMs, remainingMs);
    let res;
    try {
      res = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'signature-studio-dispatch',
        },
        signal: AbortSignal.timeout(reqTimeout),
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const batch = await res.json();
    if (!Array.isArray(batch)) return null;
    if (batch.length === 0) break;
    all.push(...batch);
    const linkHeader = typeof res.headers?.get === 'function' ? res.headers.get('link') : null;
    const nextUrl = parseNextLink(linkHeader);
    if (nextUrl) {
      if (!nextUrl.startsWith('https://api.github.com/')) return null;
      url = nextUrl;
    } else if (linkHeader == null && batch.length === 100) {
      const m = /[?&]page=(\d+)/.exec(url);
      const nextPage = (m ? Number.parseInt(m[1], 10) : 1) + 1;
      url = `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments?per_page=100&page=${nextPage}`;
    } else {
      url = null;
    }
  }
  return all;
}

function writeRejected() {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'target=none\n', 'utf8');
}

async function main(argv) {
  const eventPath = argv[0] || process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    process.stderr.write('usage: dispatch.mjs [EVENT_PATH]\n');
    writeRejected();
    return;
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const result = parseDispatch(event);
  if (!result.ok) {
    if (process.env.GITHUB_ACTIONS === 'true') {
      process.stdout.write(`::notice::dispatch: rejected (${result.reason})\n`);
    }
    process.stderr.write(`dispatch: rejected (${result.reason})\n`);
    writeRejected();
    return;
  }
  const token = process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const commentId = Number(event?.comment?.id);
  const issueNum = Number(event?.issue?.number);
  if (token && repo && Number.isSafeInteger(commentId) && Number.isSafeInteger(issueNum)) {
    try {
      const comments = await fetchIssueCommentsForDedup(repo, issueNum, token);
      if (comments && hasPriorDuplicateDispatchKey(comments, commentId, result.outputs.idempotency_key)) {
        const msg = `dispatch: duplicate idempotency_key (${result.outputs.idempotency_key}) already dispatched; skipping`;
        if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write(`::notice::${msg}\n`);
        process.stderr.write(`${msg}\n`);
        writeRejected();
        return;
      }
    } catch {
      /* fail open on transient comment lookup so legitimate runs are never dropped */
    }
  }
  const lines = OUTPUT_KEYS.map((k) => `${k}=${result.outputs[k]}`).join('\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(result.outputs)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
