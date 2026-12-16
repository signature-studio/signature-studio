#!/usr/bin/env node
// tools/harness-v2/external-extra-mode.mjs
// Fail-closed L-133b trusted-operator data-only mode evaluator for .github/actions/setup-external-extra.
// Executed strictly from detached origin/main ($tm) so TRUSTED_OPERATOR_LOGINS is always loaded from
// $tm/tools/harness-v2/constants.mjs with zero workspace-HEAD .mjs execution and zero GitHub API calls.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRUSTED_OPERATOR_LOGINS } from './constants.mjs';

export const EXTERNAL_EXTRA_DATA_FILES = Object.freeze(['ci/external-extra.tsv', 'ci/artifacts.lock']);
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const LS_TREE_ENTRY_RE = /^([0-7]{6}) (blob) ([0-9a-f]{40})\t(.+)$/;
const SAFE_GIT_ARGS = Object.freeze([
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.renames=false',
  '-c', 'core.quotePath=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.attributesFile=/dev/null',
]);
const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

function buildSafeGitEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(k) || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
      continue;
    }
    out[k] = v;
  }
  out.GIT_NO_REPLACE_OBJECTS = '1';
  out.GIT_CONFIG_NOSYSTEM = '1';
  out.GIT_CONFIG_GLOBAL = '/dev/null';
  out.GIT_ATTR_NOSYSTEM = '1';
  return out;
}

function runGit(args, cwd, gitEnv = process.env) {
  return spawnSync('git', [...SAFE_GIT_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env: buildSafeGitEnv(gitEnv),
    maxBuffer: 4 * 1024 * 1024,
  });
}

function verifyDataFiles(cwd, git) {
  const lsTree = git(['ls-tree', '-z', 'HEAD', '--', ...EXTERNAL_EXTRA_DATA_FILES]);
  if (lsTree.error || lsTree.status !== 0) {
    return { ok: false, reason: 'git-ls-tree-failed' };
  }
  const treeModes = new Map();
  for (const rec of String(lsTree.stdout ?? '').split('\0')) {
    if (!rec) continue;
    const m = LS_TREE_ENTRY_RE.exec(rec);
    if (!m) return { ok: false, reason: 'invalid-git-blob-mode' };
    treeModes.set(m[4], m[1]);
  }
  if (treeModes.size !== EXTERNAL_EXTRA_DATA_FILES.length) {
    return { ok: false, reason: 'missing-head-data-file' };
  }
  for (const rel of EXTERNAL_EXTRA_DATA_FILES) {
    if (treeModes.get(rel) !== '100644') {
      return { ok: false, reason: 'invalid-git-blob-mode' };
    }
  }

  const rootAbs = path.resolve(cwd);
  const rootReal = fs.realpathSync(rootAbs);
  for (const rel of EXTERNAL_EXTRA_DATA_FILES) {
    const parts = rel.split('/');
    let cur = rootAbs;
    for (let i = 0; i < parts.length; i += 1) {
      cur = path.join(cur, parts[i]);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-rejected' };
      if (i < parts.length - 1) {
        if (!st.isDirectory()) return { ok: false, reason: 'non-directory-parent' };
      } else if (!st.isFile()) {
        return { ok: false, reason: 'non-regular-file' };
      }
    }
    if (fs.realpathSync(cur) !== path.join(rootReal, ...parts)) {
      return { ok: false, reason: 'realpath-mismatch' };
    }
  }

  const wtDiff = git(['diff', '--no-ext-diff', '--no-textconv', '--quiet', 'HEAD', '--', ...EXTERNAL_EXTRA_DATA_FILES]);
  if (wtDiff.error || wtDiff.status !== 0) {
    return { ok: false, reason: 'working-tree-mismatch' };
  }
  return { ok: true, reason: '' };
}

export function evaluateExternalExtraMode({ env = process.env, cwd = process.cwd(), gitEnv = process.env } = {}) {
  try {
    const eventName = String(env?.GITHUB_EVENT_NAME ?? '').trim();
    if (eventName !== 'pull_request') {
      return { useHead: false, reason: 'non-pull-request-event' };
    }

    const git = (args) => runGit(args, cwd, gitEnv);
    const diffRes = git([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--quiet',
      'origin/main',
      'HEAD',
      '--',
      ...EXTERNAL_EXTRA_DATA_FILES,
    ]);
    if (diffRes.error) return { useHead: false, reason: 'git-diff-error' };
    if (diffRes.status === 0) return { useHead: false, reason: 'data-files-unchanged' };
    if (diffRes.status !== 1) return { useHead: false, reason: 'git-diff-failed' };

    const repo = String(env?.GITHUB_REPOSITORY ?? '').trim();
    if (!REPO_RE.test(repo)) return { useHead: false, reason: 'invalid-repository' };

    const eventPath = String(env?.GITHUB_EVENT_PATH ?? '').trim();
    if (!eventPath) return { useHead: false, reason: 'missing-event-path' };
    let event;
    try {
      event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    } catch {
      return { useHead: false, reason: 'invalid-event-json' };
    }
    const pr = event?.pull_request;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) {
      return { useHead: false, reason: 'missing-pull-request' };
    }

    if (pr.isCrossRepository === true || pr.head?.repo?.fork === true) {
      return { useHead: false, reason: 'cross-repo-or-fork' };
    }
    const headRepo = String(pr.head?.repo?.full_name ?? '');
    const baseRepo = String(pr.base?.repo?.full_name ?? '');
    if (headRepo !== repo || baseRepo !== repo) {
      return { useHead: false, reason: 'repo-mismatch' };
    }
    if (String(pr.base?.ref ?? '') !== 'main') {
      return { useHead: false, reason: 'non-main-base' };
    }

    const userType = String(pr.user?.type ?? '');
    const userLogin = String(pr.user?.login ?? '');
    if (userType !== 'User' || !TRUSTED_OPERATOR_LOGINS.has(userLogin)) {
      return { useHead: false, reason: 'untrusted-author' };
    }
    const headRef = String(pr.head?.ref ?? '');
    if (!headRef || headRef.startsWith('agent/issue-') || headRef.startsWith('dependabot/')) {
      return { useHead: false, reason: 'disallowed-head-ref' };
    }

    const githubSha = String(env?.GITHUB_SHA ?? '').trim().toLowerCase();
    const prHeadSha = String(pr.head?.sha ?? '').trim().toLowerCase();
    if (!SHA_RE.test(githubSha) || !SHA_RE.test(prHeadSha)) {
      return { useHead: false, reason: 'invalid-sha' };
    }

    const revRes = git(['rev-parse', '--verify', 'HEAD^{commit}']);
    if (revRes.error || revRes.status !== 0) {
      return { useHead: false, reason: 'git-rev-parse-failed' };
    }
    const headSha = String(revRes.stdout ?? '').trim().toLowerCase();
    if (!SHA_RE.test(headSha) || headSha !== githubSha) {
      return { useHead: false, reason: 'head-github-sha-mismatch' };
    }

    if (headSha !== prHeadSha) {
      // Read raw commit object headers directly (git show %P hides parents under .git/shallow on fetch-depth: 1).
      const commitObjRes = git(['cat-file', 'commit', 'HEAD']);
      if (commitObjRes.error || commitObjRes.status !== 0) {
        return { useHead: false, reason: 'git-parents-failed' };
      }
      const parents = [];
      for (const line of String(commitObjRes.stdout ?? '').split(/\r?\n/)) {
        if (line === '') break;
        const m = /^parent ([0-9a-f]{40})$/i.exec(line);
        if (m) parents.push(m[1].toLowerCase());
      }
      if (parents.length !== 2 || parents[1] !== prHeadSha) {
        return { useHead: false, reason: 'head-pr-sha-mismatch' };
      }
    }

    const fileCheck = verifyDataFiles(cwd, git);
    if (!fileCheck.ok) {
      return { useHead: false, reason: fileCheck.reason };
    }

    return { useHead: true, reason: 'trusted-operator-data-only' };
  } catch {
    return { useHead: false, reason: 'unexpected-error' };
  }
}

export function main({ env = process.env, cwd = process.cwd() } = {}) {
  const res = evaluateExternalExtraMode({ env, cwd });
  const allow = res?.useHead === true;
  const safeReason = typeof res?.reason === 'string' && /^[a-z0-9-]+$/.test(res.reason) ? res.reason : 'denied';
  process.stdout.write(allow ? 'use_head=true\n' : 'use_head=false\n');
  process.stderr.write(`external-extra-mode: use_head=${allow} (${safeReason})\n`);
  return 0;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isMain) {
  try {
    process.exitCode = main();
  } catch {
    process.stdout.write('use_head=false\n');
    process.stderr.write('external-extra-mode: use_head=false (unexpected-error)\n');
    process.exitCode = 0;
  }
}
