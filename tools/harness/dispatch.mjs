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

function writeRejected() {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'target=none\n', 'utf8');
}

function main(argv) {
  const eventPath = argv[0] || process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    process.stderr.write('usage: dispatch.mjs [EVENT_PATH]\n');
    writeRejected();
    return;
  }
  const result = parseDispatch(JSON.parse(readFileSync(eventPath, 'utf8')));
  if (!result.ok) {
    if (process.env.GITHUB_ACTIONS === 'true') {
      process.stdout.write(`::notice::dispatch: rejected (${result.reason})\n`);
    }
    process.stderr.write(`dispatch: rejected (${result.reason})\n`);
    writeRejected();
    return;
  }
  const lines = OUTPUT_KEYS.map((k) => `${k}=${result.outputs[k]}`).join('\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(result.outputs)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
