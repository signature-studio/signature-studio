#!/usr/bin/env node
// tools/harness/dependabot-pr.mjs resolve --pr N --head-sha SHA [--mode run|recheck]
// Fail-closed Dependabot PR validator for Harness V3 (ci.yml workflow_call dispatched by dispatch.yml).
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPrScope, isDependabotAllowedFiles, isDependabotPr } from './auto-merge-gate.mjs';

const SHA_RE = /^[0-9a-f]{40}$/i;

export function validateDependabotPrPayload({
  pr = {},
  files = [],
  repo = '',
  expectedSha = '',
  mode = 'run',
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
  if (mode !== 'run' && mode !== 'recheck') return { ...baseFail, reason: `invalid mode: ${String(mode)}` };
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { ...baseFail, reason: `PR is not open (${String(pr?.state ?? '')})` };
  }
  if (pr?.draft) return { ...baseFail, reason: 'PR is draft' };
  if (!isDependabotPr(pr)) {
    return { ...baseFail, reason: 'PR is not a same-repo main-targeting dependabot[bot] dependabot/* PR' };
  }
  if (repo && String(pr?.base?.repo?.full_name ?? '') !== repo) {
    return { ...baseFail, reason: `repository mismatch (${String(pr?.base?.repo?.full_name ?? '')} != ${repo})` };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!SHA_RE.test(actualSha) || actualSha !== targetSha) {
    return { ...baseFail, reason: `stale or mismatched head SHA (${actualSha} != ${targetSha})` };
  }
  if (prAfter != null && String(prAfter?.head?.sha ?? '').toLowerCase() !== actualSha) {
    return { ...baseFail, reason: 'PR head SHA changed while fetching files' };
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (!/^[A-Za-z0-9._/-]+$/.test(baseRef)) return { ...baseFail, reason: `invalid base ref: ${baseRef}` };
  if (Array.isArray(files) && files.length >= 3000) {
    return { ...baseFail, headSha: actualSha, baseRef, reason: `PR file list truncated (${files.length})` };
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
  const pages = JSON.parse(gh(['api', '--paginate', '--slurp', `${path}${sep}per_page=100`]) || '[]');
  if (!Array.isArray(pages)) {
    throw new Error(`gh api --paginate --slurp ${path} returned non-array JSON`);
  }
  const out = [];
  for (const page of pages) {
    if (!Array.isArray(page)) {
      throw new Error(`gh api --paginate --slurp ${path} returned non-array page`);
    }
    out.push(...page);
  }
  return out;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'resolve') {
    process.stderr.write('usage: dependabot-pr.mjs resolve --pr N --head-sha SHA [--mode run|recheck]\n');
    return 2;
  }
  let prNumber = Number(process.env.DEPENDABOT_PR || 0);
  let expectedSha = String(process.env.DEPENDABOT_HEAD_SHA || '').trim();
  let mode = String(process.env.DEPENDABOT_MODE || 'run').trim() || 'run';
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--pr' && rest[i + 1]) prNumber = Number(rest[++i]);
    else if (rest[i] === '--head-sha' && rest[i + 1]) expectedSha = String(rest[++i]).trim();
    else if (rest[i] === '--mode' && rest[i + 1]) mode = String(rest[++i]).trim();
    else {
      process.stderr.write(`dependabot-pr: unsupported argument: ${rest[i]}\n`);
      return 2;
    }
  }
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!repo) {
    process.stderr.write('dependabot-pr: GH_REPO or GITHUB_REPOSITORY is required\n');
    return 2;
  }

  if (!Number.isInteger(prNumber) || prNumber <= 0 || !SHA_RE.test(expectedSha)) {
    const fail = {
      ok: false,
      mode: '',
      prNumber: null,
      headSha: '',
      baseRef: '',
      engineChanged: false,
      appOrHarnessChanged: false,
      allowedFiles: false,
      reason: 'valid --pr and 40-hex --head-sha are required',
    };
    writeResolveOutputs(fail);
    process.stderr.write(`dependabot-pr: skip (${fail.reason})\n`);
    process.stdout.write(`${JSON.stringify(fail, null, 2)}\n`);
    return 0;
  }

  const pr = ghApiJson(`repos/${repo}/pulls/${prNumber}`);
  const files = ghApiPaginateArray(`repos/${repo}/pulls/${prNumber}/files`);
  const prAfter = ghApiJson(`repos/${repo}/pulls/${prNumber}`);
  const validated = validateDependabotPrPayload({
    pr,
    files,
    repo,
    expectedSha: expectedSha.toLowerCase(),
    mode,
    prAfter,
  });
  writeResolveOutputs(validated);
  if (!validated.ok) process.stderr.write(`dependabot-pr: skip (${validated.reason})\n`);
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
