#!/usr/bin/env node
// tools/harness-v2/dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review]
// Fail-closed resolver & validator for project-bridge PR issue_comment triggers.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectPrScope,
  isDependabotAllowedFiles,
  isDependabotPr,
} from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, DEPENDABOT_LOGIN } from './constants.mjs';

export const DEPENDABOT_RUN_RE =
  /^<!-- project-bridge:dependabot:(?:(run) ([0-9a-f]{40})|(recheck) ([0-9a-f]{40})(?: source=dequeued)?) -->$/i;
export const PR_AUTO_MERGE_RECHECK_RE =
  /^<!-- project-bridge:auto-merge:recheck pr=#([1-9][0-9]*) sha=([0-9a-f]{40})(?: source=dequeued)? -->$/i;
export const PR_REVIEW_RERUN_RE =
  /^<!-- project-bridge:pr-review:rerun pr=#([1-9][0-9]*) sha=([0-9a-f]{40}) -->$/i;
const STACKED_BASE_REF_RE = /^agent\/issue-[1-9][0-9]*$/;

export function parseDependabotTriggerComment(comment = {}) {
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) {
    return { ok: false, reason: `untrusted comment author: ${String(comment?.user?.login ?? '')}` };
  }
  const body = String(comment?.body ?? '').trim();
  const m = DEPENDABOT_RUN_RE.exec(body);
  if (!m) {
    return { ok: false, reason: 'comment body does not match dependabot trigger marker' };
  }
  return { ok: true, mode: (m[1] ?? m[3]).toLowerCase(), headSha: (m[2] ?? m[4]).toLowerCase() };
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

export function parsePrReviewTriggerComment(comment = {}) {
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) {
    return { ok: false, reason: `untrusted comment author: ${String(comment?.user?.login ?? '')}` };
  }
  if (String(comment?.user?.type ?? '') !== 'Bot') {
    return { ok: false, reason: `untrusted comment author type: ${String(comment?.user?.type ?? '')}` };
  }
  const body = String(comment?.body ?? '').trim();
  const recheck = PR_AUTO_MERGE_RECHECK_RE.exec(body);
  if (recheck) {
    const prNumber = Number(recheck[1]);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      return { ok: false, reason: `invalid PR number in marker: ${recheck[1]}` };
    }
    return {
      ok: true,
      kind: 'auto-merge-recheck',
      mode: 'recheck',
      prNumber,
      headSha: recheck[2].toLowerCase(),
    };
  }
  const rerun = PR_REVIEW_RERUN_RE.exec(body);
  if (rerun) {
    const prNumber = Number(rerun[1]);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      return { ok: false, reason: `invalid PR number in marker: ${rerun[1]}` };
    }
    return {
      ok: true,
      kind: 'pr-review-rerun',
      mode: 'run',
      prNumber,
      headSha: rerun[2].toLowerCase(),
    };
  }
  return { ok: false, reason: 'comment body does not match pr-review trigger marker' };
}

export function extractPrReviewEventTrigger(eventName, event = {}) {
  const dep = extractDependabotEventTrigger(eventName, event);
  if (dep.ok) return { ...dep, kind: 'dependabot' };
  if (eventName !== 'issue_comment') {
    return { ok: false, reason: `unsupported event_name: ${eventName}` };
  }
  if (String(event?.action ?? '') !== 'created') {
    return { ok: false, reason: `unsupported action: ${String(event?.action ?? '')}` };
  }
  if (event?.issue?.pull_request != null) {
    return { ok: false, reason: 'issue_comment must be on linked issue, not pull request' };
  }
  const issueNumber = Number(event?.issue?.number);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return { ok: false, reason: `invalid issue number: ${String(event?.issue?.number ?? '')}` };
  }
  const parsed = parsePrReviewTriggerComment(event?.comment);
  if (!parsed.ok) return parsed;
  if (parsed.prNumber === issueNumber) {
    return { ok: false, reason: `PR number cannot match linked issue number (#${issueNumber})` };
  }
  return {
    ok: true,
    kind: parsed.kind,
    mode: parsed.mode,
    issueNumber,
    prNumber: parsed.prNumber,
    expectedSha: parsed.headSha,
  };
}

export function validatePrReviewCommentPayload({
  pr = {},
  repo = '',
  expectedSha = '',
  expectedIssueNumber = null,
  expectedPrNumber = null,
  mode = '',
  kind = '',
} = {}) {
  const baseFail = {
    ok: false,
    kind,
    mode: mode === 'run' || mode === 'recheck' ? mode : '',
    prNumber: Number.isInteger(Number(pr?.number)) && Number(pr?.number) > 0 ? Number(pr.number) : null,
    headSha: '',
    baseRef: '',
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
  if (kind !== 'auto-merge-recheck' && kind !== 'pr-review-rerun') {
    return { ...baseFail, reason: `invalid trigger kind: ${String(kind)}` };
  }
  const expectedMode = kind === 'auto-merge-recheck' ? 'recheck' : 'run';
  if (mode !== expectedMode) {
    return { ...baseFail, reason: `mode mismatch for ${kind}: ${String(mode)}` };
  }
  const issueNum = Number(expectedIssueNumber);
  if (!Number.isSafeInteger(issueNum) || issueNum <= 0) {
    return { ...baseFail, reason: `invalid linked issue number: ${String(expectedIssueNumber ?? '')}` };
  }
  if (expectedPrNumber != null && Number(pr?.number) !== Number(expectedPrNumber)) {
    return { ...baseFail, reason: `PR number mismatch (${String(pr?.number ?? '')} != ${String(expectedPrNumber)})` };
  }
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { ...baseFail, reason: `PR is not open (${String(pr?.state ?? '')})` };
  }
  if (pr?.draft) {
    return { ...baseFail, reason: 'PR is draft' };
  }
  if (String(pr?.user?.login ?? '') === DEPENDABOT_LOGIN) {
    return { ...baseFail, reason: 'Dependabot PR must use project-bridge:dependabot trigger' };
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? '');
  const baseRepo = String(pr?.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || (repo && baseRepo !== repo)) {
    return { ...baseFail, reason: `fork or repository mismatch (${headRepo} -> ${baseRepo})` };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(actualSha) || actualSha !== targetSha) {
    return { ...baseFail, reason: `stale or mismatched head SHA (${actualSha} != ${targetSha})` };
  }
  const expectedHeadRef = `agent/issue-${issueNum}`;
  const headRef = String(pr?.head?.ref ?? '');
  if (headRef !== expectedHeadRef) {
    return { ...baseFail, headSha: actualSha, reason: `PR head ref mismatch (${headRef} != ${expectedHeadRef})` };
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (kind === 'auto-merge-recheck') {
    if (baseRef !== 'main') {
      return { ...baseFail, headSha: actualSha, baseRef, reason: `auto-merge recheck requires base main (got ${baseRef})` };
    }
  } else if (baseRef !== 'main' && !STACKED_BASE_REF_RE.test(baseRef)) {
    return { ...baseFail, headSha: actualSha, baseRef, reason: `unsupported base ref for pr-review rerun: ${baseRef}` };
  }
  return {
    ok: true,
    kind,
    mode,
    prNumber: Number(pr.number),
    headSha: actualSha,
    baseRef,
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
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
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error(`unexpected non-array paginated response for ${path}`);
  }
  return pages.flat();
}

function main(argv) {
  const [cmd, ...rest] = argv;
  let allowPrReview = false;
  let eventPathArg = '';
  for (const arg of rest) {
    if (arg === '--pr-review') allowPrReview = true;
    else if (!eventPathArg) eventPathArg = arg;
    else {
      process.stderr.write('usage: dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review]\n');
      return 2;
    }
  }
  if (cmd !== 'resolve') {
    process.stderr.write('usage: dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review]\n');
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
  const trigger = allowPrReview
    ? extractPrReviewEventTrigger(eventName, event)
    : extractDependabotEventTrigger(eventName, event);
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
  let validated;
  if (trigger.kind === 'auto-merge-recheck' || trigger.kind === 'pr-review-rerun') {
    validated = validatePrReviewCommentPayload({
      pr,
      repo,
      expectedSha: trigger.expectedSha,
      expectedIssueNumber: trigger.issueNumber,
      expectedPrNumber: trigger.prNumber,
      mode: trigger.mode,
      kind: trigger.kind,
    });
  } else {
    const files = ghApiPaginateArray(`repos/${repo}/pulls/${trigger.prNumber}/files`);
    const prAfter = ghApiJson(`repos/${repo}/pulls/${trigger.prNumber}`);
    validated = validateDependabotPrPayload({
      pr,
      files,
      repo,
      expectedSha: trigger.expectedSha,
      mode: trigger.mode,
      prAfter,
    });
  }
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
