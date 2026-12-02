#!/usr/bin/env node
// tools/harness-v2/dependabot-pr.mjs resolve [EVENT_PATH]
// Fail-closed resolver & validator for project-bridge Dependabot PR issue_comment triggers.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPrScope, isDependabotAllowedFiles, isDependabotPr } from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN } from './constants.mjs';

export const DEPENDABOT_RUN_RE = /^<!-- project-bridge:dependabot:(run|recheck) ([0-9a-f]{40}) -->$/i;

export function parseDependabotTriggerComment(comment = {}) {
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) {
    return { ok: false, reason: `untrusted comment author: ${String(comment?.user?.login ?? '')}` };
  }
  const body = String(comment?.body ?? '').trim();
  const m = DEPENDABOT_RUN_RE.exec(body);
  if (!m) {
    return { ok: false, reason: 'comment body does not match dependabot trigger marker' };
  }
  return { ok: true, mode: m[1].toLowerCase(), headSha: m[2].toLowerCase() };
}

export function extractDependabotEventTrigger(eventName, event = {}) {
  if (eventName !== 'issue_comment') {
    return { ok: false, reason: `unsupported event_name: ${eventName}` };
  }
  if (String(event?.action ?? '') !== 'created') {
    return { ok: false, reason: `unsupported action: ${String(event?.action ?? '')}` };
  }
  if (!event?.issue?.pull_request) {
    return { ok: false, reason: 'issue_comment is not on a pull request' };
  }
  const prNumber = Number(event?.issue?.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { ok: false, reason: `invalid PR number: ${String(event?.issue?.number ?? '')}` };
  }
  const parsed = parseDependabotTriggerComment(event?.comment);
  if (!parsed.ok) return parsed;
  return { ok: true, mode: parsed.mode, prNumber, expectedSha: parsed.headSha };
}

export function validateDependabotPrPayload({
  pr = {},
  files = [],
  repo = '',
  expectedSha = '',
  mode = '',
  prAfter = null,
} = {}) {
  const baseFail = {
    ok: false,
    mode: mode === 'run' || mode === 'recheck' ? mode : '',
    prNumber: Number.isInteger(Number(pr?.number)) && Number(pr?.number) > 0 ? Number(pr.number) : null,
    headSha: '',
    baseRef: '',
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
  if (mode !== 'run' && mode !== 'recheck') {
    return { ...baseFail, reason: `invalid mode: ${String(mode)}` };
  }
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { ...baseFail, reason: `PR is not open (${String(pr?.state ?? '')})` };
  }
  if (pr?.draft) {
    return { ...baseFail, reason: 'PR is draft' };
  }
  if (!isDependabotPr(pr)) {
    return { ...baseFail, reason: 'PR is not a same-repo main-targeting dependabot[bot] dependabot/* PR' };
  }
  if (repo && String(pr?.base?.repo?.full_name ?? '') !== repo) {
    return { ...baseFail, reason: `repository mismatch (${String(pr?.base?.repo?.full_name ?? '')} != ${repo})` };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(actualSha) || actualSha !== targetSha) {
    return { ...baseFail, reason: `stale or mismatched head SHA (${actualSha} != ${targetSha})` };
  }
  if (prAfter != null) {
    const afterSha = String(prAfter?.head?.sha ?? '').toLowerCase();
    if (afterSha !== actualSha) {
      return {
        ...baseFail,
        reason: `PR head SHA changed while fetching files (${actualSha} -> ${afterSha})`,
      };
    }
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (!/^[A-Za-z0-9._/-]+$/.test(baseRef)) {
    return { ...baseFail, reason: `invalid base ref: ${baseRef}` };
  }
  if (Array.isArray(files) && files.length >= 3000) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: `PR file list truncated at API limit (${files.length} >= 3000)`,
    };
  }
  if (Array.isArray(files) && Number.isInteger(pr?.changed_files) && files.length !== pr.changed_files) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: `PR file list incomplete (${files.length} != ${pr.changed_files})`,
    };
  }
  if (!isDependabotAllowedFiles(files)) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: 'PR modifies files outside Dependabot dependency allowlist',
    };
  }
  const scope = detectPrScope(files);
  return {
    ok: true,
    mode,
    prNumber: Number(pr.number),
    headSha: actualSha,
    baseRef,
    engineChanged: scope.engineChanged,
    appOrHarnessChanged: scope.appOrHarnessChanged,
    allowedFiles: true,
  };
}

function writeResolveOutputs(result) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    const lines = [
      `ok=${Boolean(result.ok)}`,
      `mode=${result.mode ?? ''}`,
      `pr_number=${result.prNumber ?? ''}`,
      `head_sha=${result.headSha ?? ''}`,
      `base_ref=${result.baseRef ?? ''}`,
      `engine_changed=${Boolean(result.engineChanged)}`,
      `app_or_harness_changed=${Boolean(result.appOrHarnessChanged)}`,
      `allowed_files=${Boolean(result.allowedFiles)}`,
    ];
    appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  }
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp) {
    const resolvePath = join(runnerTemp, 'resolve.json');
    mkdirSync(dirname(resolvePath), { recursive: true });
    writeFileSync(resolvePath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ghApiJson(path) {
  return JSON.parse(gh(['api', path]));
}

function ghApiPaginateArray(path) {
  const sep = path.includes('?') ? '&' : '?';
  const raw = gh(['api', '--paginate', '--slurp', `${path}${sep}per_page=100`]);
  const pages = JSON.parse(raw || '[]');
  return pages.flatMap((p) => (Array.isArray(p) ? p : [p]));
}

function main(argv) {
  const [cmd, eventPathArg] = argv;
  if (cmd !== 'resolve' || argv.length > 2) {
    process.stderr.write('usage: dependabot-pr.mjs resolve [EVENT_PATH]\n');
    return 2;
  }
  const eventPath = eventPathArg || process.env.GITHUB_EVENT_PATH;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!eventPath || !eventName || !repo) {
    process.stderr.write(
      'dependabot-pr: GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, and GH_REPO/GITHUB_REPOSITORY are required\n',
    );
    return 2;
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const trigger = extractDependabotEventTrigger(eventName, event);
  if (!trigger.ok) {
    const out = {
      ok: false,
      mode: '',
      prNumber: null,
      headSha: '',
      baseRef: '',
      engineChanged: false,
      appOrHarnessChanged: false,
      allowedFiles: false,
      reason: trigger.reason,
    };
    writeResolveOutputs(out);
    process.stderr.write(`dependabot-pr: skip (${trigger.reason})\n`);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  const pr = ghApiJson(`repos/${repo}/pulls/${trigger.prNumber}`);
  const files = ghApiPaginateArray(`repos/${repo}/pulls/${trigger.prNumber}/files`);
  const prAfter = ghApiJson(`repos/${repo}/pulls/${trigger.prNumber}`);
  const validated = validateDependabotPrPayload({
    pr,
    files,
    repo,
    expectedSha: trigger.expectedSha,
    mode: trigger.mode,
    prAfter,
  });
  writeResolveOutputs(validated);
  if (!validated.ok) {
    process.stderr.write(`dependabot-pr: skip (${validated.reason})\n`);
  }
  process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`dependabot-pr: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
