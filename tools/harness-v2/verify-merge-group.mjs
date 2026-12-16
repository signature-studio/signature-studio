#!/usr/bin/env node
// tools/harness-v2/verify-merge-group.mjs EVENT_PATH
// Fail-closed trust gate for GitHub Merge Queue (merge_group) runs.
// Runs in secret-free Tier-0 / scope jobs (read-only github.token only) BEFORE any job with R2 secrets starts:
// rejects fork / cross-repo PRs, untrusted authors, unauthorized Dependabot file changes, and non-operator .github/ edits.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDependabotAllowedFiles,
  isDependabotPr,
  touchesProtectedHarness,
} from './auto-merge-gate.mjs';
import {
  DEPENDABOT_LOGIN,
  REGRESSION_INDEX_FILE,
  TRUSTED_OPERATOR_LOGINS,
  WORKER_BOT_LOGIN,
  isAdditiveOnlyRegressionIndexChange,
  isAllowedNewRegressionScenario,
  isLockedGatingPath,
  validateAddedRegressionScenario,
} from './constants.mjs';

const SHA_RE = /^[0-9a-f]{40}$/i;
const HEAD_REF_PR_RE = /(?:^|\/)pr-(\d+)-/;
const MERGE_MSG_PR_RE = /\bMerge pull request #(\d+)\b/g;

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}

function ghApiJson(endpoint) {
  return JSON.parse(gh(['api', endpoint]));
}

function ghApiPaginatedArray(endpoint) {
  const raw = gh(['api', '--paginate', endpoint]);
  const merged = JSON.parse(execFileSync('jq', ['-s', '[.[][]]'], { input: raw, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }));
  return Array.isArray(merged) ? merged : [];
}

export function extractMergeGroupPrNumbers({
  headRef = '',
  commitMessages = [],
  commitPrs = [],
  queuePrs = [],
} = {}) {
  const nums = new Set();
  const add = (n) => {
    const v = Number(n);
    if (Number.isInteger(v) && v > 0) nums.add(v);
  };
  const mRef = HEAD_REF_PR_RE.exec(String(headRef ?? ''));
  if (mRef) add(mRef[1]);
  for (const msg of commitMessages ?? []) {
    for (const m of String(msg ?? '').matchAll(MERGE_MSG_PR_RE)) add(m[1]);
  }
  for (const p of commitPrs ?? []) add(typeof p === 'object' ? p?.number : p);
  for (const p of queuePrs ?? []) add(typeof p === 'object' ? p?.number : p);
  return [...nums].sort((a, b) => a - b);
}

function checkWorkerMergeGroupFiles(files, pr, { readFileAtRef, groupBaseSha = '', groupHeadSha = '' } = {}) {
  const nonRegProtected = [];
  const regFiles = [];
  for (const f of files) {
    const names = [f?.filename, f?.previous_filename].filter((n) => typeof n === 'string' && n.trim());
    const touchesReg = names.some((n) => n.startsWith('tools/e2e/scenarios/regression/'));
    if (touchesReg) {
      regFiles.push(f);
      continue;
    }
    if (touchesProtectedHarness([f]) || names.some((n) => n.startsWith('.github/') || n.startsWith('.opencode/') || isLockedGatingPath(n))) {
      nonRegProtected.push(...names);
    }
  }
  if (nonRegProtected.length > 0) {
    return { ok: false, reason: `non-regression protected files (${nonRegProtected.slice(0, 3).join(', ')})` };
  }
  if (regFiles.length === 0) return { ok: true, reason: '' };
  if (typeof readFileAtRef !== 'function') {
    return { ok: false, reason: 'regression blob reader unavailable (fail closed)' };
  }
  const headRef = String(pr?.head?.sha || groupHeadSha || '').trim();
  const baseRef = String(pr?.base?.sha || groupBaseSha || '').trim();
  const validatedAdded = new Set();
  let indexFileEntry = null;
  for (const f of regFiles) {
    const name = String(f?.filename ?? '').trim();
    if (f?.previous_filename || String(f?.status ?? '').trim().toLowerCase() === 'renamed') {
      return { ok: false, reason: `renamed regression file ${f?.previous_filename || name}` };
    }
    if (name === REGRESSION_INDEX_FILE) {
      const st = String(f?.status ?? '').trim().toLowerCase();
      if (st !== 'm' && st !== 'modified') {
        return { ok: false, reason: `non-modification (${st || 'unknown'}) of ${REGRESSION_INDEX_FILE}` };
      }
      indexFileEntry = f;
      continue;
    }
    if (!isAllowedNewRegressionScenario(name, f?.status)) {
      return { ok: false, reason: `modified or deleted locked regression file ${name}` };
    }
    const blob = headRef ? readFileAtRef(headRef, name) : null;
    const v = validateAddedRegressionScenario({
      relPath: name,
      headMode: blob?.mode ?? '',
      headText: blob?.text ?? '',
    });
    if (!v.ok) {
      return { ok: false, reason: `added regression scenario ${name}: ${v.reason}` };
    }
    validatedAdded.add(name);
  }
  if (indexFileEntry) {
    if (validatedAdded.size === 0) {
      return { ok: false, reason: `${REGRESSION_INDEX_FILE} edited without a valid added regression scenario` };
    }
    const baseIdx = baseRef ? readFileAtRef(baseRef, REGRESSION_INDEX_FILE) : null;
    const headIdx = headRef ? readFileAtRef(headRef, REGRESSION_INDEX_FILE) : null;
    if (!baseIdx || !headIdx || headIdx.mode !== '100644') {
      return { ok: false, reason: `unreadable ${REGRESSION_INDEX_FILE} base/head blobs` };
    }
    if (!isAdditiveOnlyRegressionIndexChange(baseIdx.text, headIdx.text, validatedAdded)) {
      return { ok: false, reason: `non-additive edit to ${REGRESSION_INDEX_FILE}` };
    }
  }
  return { ok: true, reason: '' };
}

export function evaluateMergeGroupTrust({
  repo = '',
  baseRef = 'main',
  prs = [],
  filesByPr = new Map(),
  readFileAtRef = null,
  groupBaseSha = '',
  groupHeadSha = '',
} = {}) {
  if (!repo) return { ok: false, hasDependabot: false, prNumbers: [], reason: 'missing repository' };
  const baseBranch = String(baseRef || 'main').replace(/^refs\/heads\//, '');
  if (!Array.isArray(prs) || prs.length === 0) {
    return { ok: false, hasDependabot: false, prNumbers: [], reason: 'no pull requests resolved for merge_group' };
  }

  let dependabotCount = 0;
  let nonDependabotCount = 0;
  const prNumbers = [];

  for (const pr of prs) {
    const num = Number(pr?.number ?? 0);
    if (!Number.isInteger(num) || num <= 0) {
      return { ok: false, hasDependabot: false, prNumbers: [], reason: 'invalid pull request entry in merge_group' };
    }
    prNumbers.push(num);

    const headRepo = String(pr?.head?.repo?.full_name ?? pr?.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr?.base?.repo?.full_name ?? pr?.baseRepository?.nameWithOwner ?? '');
    const headRef = String(pr?.head?.ref ?? pr?.headRefName ?? '');
    const prBase = String(pr?.base?.ref ?? pr?.baseRefName ?? '');
    const author = String(pr?.user?.login ?? pr?.author?.login ?? '');

    if (pr?.isCrossRepository === true || !headRepo || headRepo !== repo || baseRepo !== repo) {
      return {
        ok: false,
        hasDependabot: false,
        prNumbers,
        reason: `fork or cross-repo PR #${num} (${headRepo || 'unknown'}) is rejected on merge_group`,
      };
    }
    if (prBase && prBase !== baseBranch) {
      return {
        ok: false,
        hasDependabot: false,
        prNumbers,
        reason: `PR #${num} targets ${prBase}, expected ${baseBranch}`,
      };
    }

    const files = filesByPr instanceof Map ? filesByPr.get(num) : filesByPr?.[num];
    const hasTruncatedFiles = (list) =>
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length >= 3000 ||
      (Number.isInteger(pr?.changed_files) && list.length !== pr.changed_files);

    if (TRUSTED_OPERATOR_LOGINS.has(author)) {
      nonDependabotCount += 1;
      continue;
    }
    if (author === WORKER_BOT_LOGIN) {
      if (!headRef.startsWith('agent/issue-')) {
        return {
          ok: false,
          hasDependabot: false,
          prNumbers,
          reason: `worker PR #${num} head ref '${headRef}' must start with agent/issue-`,
        };
      }
      if (hasTruncatedFiles(files)) {
        return {
          ok: false,
          hasDependabot: false,
          prNumbers,
          reason: `worker PR #${num} files unavailable or truncated (fail closed)`,
        };
      }
      const workerFileCheck = checkWorkerMergeGroupFiles(files, pr, { readFileAtRef, groupBaseSha, groupHeadSha });
      if (!workerFileCheck.ok) {
        return {
          ok: false,
          hasDependabot: false,
          prNumbers,
          reason: `worker PR #${num} modifies protected CI/harness files (${workerFileCheck.reason}) and is rejected on merge_group`,
        };
      }
      nonDependabotCount += 1;
      continue;
    }
    if (author === DEPENDABOT_LOGIN) {
      if (!isDependabotPr(pr)) {
        return {
          ok: false,
          hasDependabot: false,
          prNumbers,
          reason: `dependabot PR #${num} failed branch/repo validation`,
        };
      }
      if (hasTruncatedFiles(files) || !isDependabotAllowedFiles(files)) {
        return {
          ok: false,
          hasDependabot: false,
          prNumbers,
          reason: `dependabot PR #${num} modifies files outside dependency allowlist or file list is truncated`,
        };
      }
      dependabotCount += 1;
      continue;
    }
    return {
      ok: false,
      hasDependabot: false,
      prNumbers,
      reason: `untrusted PR #${num} author '${author || 'unknown'}' is rejected on merge_group`,
    };
  }

  if (dependabotCount > 0 && nonDependabotCount > 0) {
    return {
      ok: false,
      hasDependabot: true,
      prNumbers,
      reason: 'mixed dependabot and non-dependabot PRs in merge_group cannot share ref:main isolation (fail closed)',
    };
  }

  const allDependabot = dependabotCount > 0 && nonDependabotCount === 0;
  return {
    ok: true,
    hasDependabot: allDependabot,
    prNumbers,
    reason: allDependabot ? 'trusted same-repo dependabot-only merge_group' : 'trusted same-repo merge_group',
  };
}

const MERGE_QUEUE_QUERY = `
query($owner: String!, $name: String!, $branch: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          headCommit { oid }
          pullRequest { number }
        }
      }
    }
  }
}`;

export function collectQueuePrNumbersUpToHead(nodes = [], headSha = '') {
  const target = String(headSha ?? '').toLowerCase();
  const targetIdx = nodes.findIndex(
    (n) => n?.headCommit?.oid && String(n.headCommit.oid).toLowerCase() === target,
  );
  if (targetIdx < 0) return { found: false, prNumbers: [] };
  const prNumbers = [];
  for (let i = 0; i <= targetIdx; i++) {
    const n = Number(nodes[i]?.pullRequest?.number ?? 0);
    if (Number.isInteger(n) && n > 0) prNumbers.push(n);
  }
  return { found: true, prNumbers };
}

function fetchQueuePrNumbers(repo, baseBranch, headSha) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`invalid repository: ${repo}`);
  const allNodes = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `branch=${baseBranch}`, '-f', `query=${MERGE_QUEUE_QUERY}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const data = JSON.parse(gh(args));
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      throw new Error(`mergeQueue GraphQL error: ${data.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
    }
    const entries = data?.data?.repository?.mergeQueue?.entries;
    if (!entries) {
      throw new Error(`mergeQueue entries unavailable for ${repo}@${baseBranch}`);
    }
    allNodes.push(...(entries.nodes ?? []));
    const res = collectQueuePrNumbersUpToHead(allNodes, headSha);
    if (res.found) return res.prNumbers;
    if (!entries.pageInfo?.hasNextPage || !entries.pageInfo?.endCursor) break;
    cursor = entries.pageInfo.endCursor;
  }
  throw new Error(`merge_group head_sha ${headSha} not found in mergeQueue entries (fail closed)`);
}

function readRangeCommits(baseSha, headSha) {
  const count = Number(
    execFileSync('git', ['rev-list', '--count', `${baseSha}..${headSha}`], { encoding: 'utf8' }).trim(),
  );
  if (!Number.isInteger(count) || count <= 0 || count > 200) {
    throw new Error(`merge_group commit count ${count} out of verifiable bounds (1..200)`);
  }
  const raw = execFileSync('git', ['log', '--format=%H%x1f%s', `${baseSha}..${headSha}`], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject = ''] = line.split('\x1f');
      return { sha: sha.trim(), subject };
    })
    .filter((c) => SHA_RE.test(c.sha));
}

function main(argv) {
  const [eventPath = process.env.GITHUB_EVENT_PATH || ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!eventPath || !repo) {
    process.stderr.write('usage: verify-merge-group.mjs EVENT_PATH (requires GH_REPO or GITHUB_REPOSITORY)\n');
    return 2;
  }
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const mg = event?.merge_group ?? {};
  const baseSha = String(mg.base_sha ?? '');
  const headSha = String(mg.head_sha ?? '');
  const headRef = String(mg.head_ref ?? '');
  const baseRef = String(mg.base_ref ?? 'refs/heads/main');
  const baseBranch = baseRef.replace(/^refs\/heads\//, '');
  if (!SHA_RE.test(baseSha) || !SHA_RE.test(headSha)) {
    process.stderr.write('verify-merge-group: invalid merge_group.base_sha or head_sha\n');
    return 1;
  }

  const commits = readRangeCommits(baseSha, headSha);
  const commitPrs = [];
  for (const c of commits) {
    const associated = ghApiJson(`repos/${repo}/commits/${c.sha}/pulls`);
    if (Array.isArray(associated)) {
      for (const p of associated) {
        if (p?.state === 'open' && String(p?.base?.ref ?? '') === baseBranch) {
          commitPrs.push(p);
        }
      }
    }
  }
  const queuePrs = fetchQueuePrNumbers(repo, baseBranch, headSha);
  const prNumbers = extractMergeGroupPrNumbers({
    headRef,
    commitMessages: commits.map((c) => c.subject),
    commitPrs,
    queuePrs,
  });

  const prs = [];
  const filesByPr = new Map();
  for (const num of prNumbers) {
    const pr = ghApiJson(`repos/${repo}/pulls/${num}`);
    prs.push(pr);
    const author = String(pr?.user?.login ?? '');
    if (!TRUSTED_OPERATOR_LOGINS.has(author)) {
      filesByPr.set(num, ghApiPaginatedArray(`repos/${repo}/pulls/${num}/files?per_page=100`));
    }
  }

  const readFileAtRef = (sha, filePath) => {
    if (!SHA_RE.test(String(sha ?? ''))) return null;
    try {
      const sgitEnv = {
        ...process.env,
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
      };
      const treeLine = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-tree', '-z', sha, '--', filePath],
        { encoding: 'utf8', env: sgitEnv },
      ).split('\0')[0] || '';
      const mode = treeLine.split(/\s+/)[0] || '';
      if (!mode) return null;
      const text = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'show', `${sha}:${filePath}`],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, env: sgitEnv },
      );
      return { mode, text };
    } catch {
      try {
        const treeRes = ghApiJson(`repos/${repo}/git/trees/${encodeURIComponent(sha)}?recursive=1`);
        if (treeRes?.truncated === true || !Array.isArray(treeRes?.tree)) return null;
        const entry = treeRes.tree.find((t) => t?.path === filePath);
        if (!entry || typeof entry.mode !== 'string' || !entry.sha) return null;
        if (entry.type !== 'blob') return { mode: entry.mode, text: '' };
        const blobRes = ghApiJson(`repos/${repo}/git/blobs/${encodeURIComponent(entry.sha)}`);
        if (blobRes?.encoding !== 'base64') return null;
        return { mode: entry.mode, text: Buffer.from(String(blobRes.content ?? ''), 'base64').toString('utf8') };
      } catch {
        return null;
      }
    }
  };

  const verdict = evaluateMergeGroupTrust({
    repo,
    baseRef: baseBranch,
    prs,
    filesByPr,
    readFileAtRef,
    groupBaseSha: baseSha,
    groupHeadSha: headSha,
  });
  console.log(JSON.stringify(verdict));
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `ok=${verdict.ok ? (verdict.hasDependabot ? 'dependabot' : 'trusted') : 'false'}\nhas_dependabot=${verdict.hasDependabot}\n`,
    );
  }
  if (!verdict.ok) {
    process.stderr.write(`verify-merge-group: REJECTED: ${verdict.reason}\n`);
    return 1;
  }
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`verify-merge-group: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
