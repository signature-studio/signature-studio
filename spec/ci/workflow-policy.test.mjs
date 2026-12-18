// spec/ci/workflow-policy.test.mjs
// Pure Node.js CI workflow & action policy behavioral suite (V3 successor to spec/workflow.test.sh --workflow-only):
// - Verifies guard/deploy-lint.sh passes across ALL workflows and Composite Actions (C-09).
// - Verifies zero forbidden triggers (workflow_run, pull_request_target, workflow_dispatch, workflow_call, schedule).
// - Verifies actions.lock tracks every workflow, pins every dependency to a 40-char sha1-<hex>, and covers 100%
//   of external `uses:` references across workflows and Composite Actions.
// - Verifies Composite Actions declare `using: composite` with zero nested `$/` calls.
// - Verifies shallow `--depth=1` git fetches use forced `+` refspecs across workflows, actions, and harness scripts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WF_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const ACT_DIR = path.join(REPO_ROOT, '.github', 'actions');
const ACTIONS_LOCK = path.join(WF_DIR, 'actions.lock');

const FORBIDDEN_TRIGGER_RE =
  /^[ \t]*(?:workflow_run|workflow_dispatch|workflow_call|schedule|pull_request_target)[ \t]*:/m;
const FORBIDDEN_INLINE_ON_RE =
  /^[ \t]*on:[ \t]*\[?[^#\n]*(?:workflow_run|workflow_dispatch|workflow_call|schedule|pull_request_target)\b/m;
const USES_LINE_RE = /^[ \t]*(?:-[ \t]*)?uses:[ \t]*([^\s#]+)/gm;
const SHA40_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const LOCAL_ACTION_RE = /^\$\/\.github\/actions\/[A-Za-z0-9_.-]+$/;

function normalizeActionRef(ref) {
  return String(ref).replace(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/[^@]+(@.+)$/, '$1$2');
}

function listWorkflowFiles() {
  return fs
    .readdirSync(WF_DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => path.join(WF_DIR, f));
}

function listActionFiles() {
  if (!fs.existsSync(ACT_DIR)) return [];
  const out = [];
  for (const dir of fs.readdirSync(ACT_DIR).sort()) {
    const full = path.join(ACT_DIR, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const candidate of ['action.yml', 'action.yaml']) {
      const p = path.join(full, candidate);
      if (fs.existsSync(p)) {
        out.push(p);
        break;
      }
    }
  }
  return out;
}

function parseActionsLock(lockText) {
  const workflows = new Map();
  const dependencies = new Map();
  let section = '';
  let currentWf = '';
  let currentDep = '';

  for (const rawLine of String(lockText).split(/\r?\n/)) {
    if (/^workflows:\s*$/.test(rawLine)) {
      section = 'workflows';
      currentWf = '';
      continue;
    }
    if (/^dependencies:\s*$/.test(rawLine)) {
      section = 'dependencies';
      currentDep = '';
      continue;
    }
    if (/^\S/.test(rawLine) && !rawLine.startsWith('#')) {
      section = '';
      continue;
    }
    if (section === 'workflows') {
      const wfMatch = /^ {2,4}['"]?([^'":]+)['"]?:\s*$/.exec(rawLine);
      if (wfMatch) {
        currentWf = wfMatch[1];
        workflows.set(currentWf, new Set());
        continue;
      }
      const itemMatch = /^ {4,8}-\s+['"]?([^'"]+)['"]?\s*$/.exec(rawLine);
      if (itemMatch && currentWf) {
        workflows.get(currentWf).add(itemMatch[1]);
      }
    } else if (section === 'dependencies') {
      const depMatch = /^ {2,4}['"]?([^'":]+)['"]?:\s*$/.exec(rawLine);
      if (depMatch) {
        currentDep = depMatch[1];
        dependencies.set(currentDep, '');
        continue;
      }
      const commitMatch = /^ {4,8}commit:\s*['"]?([^'"]+)['"]?\s*$/.exec(rawLine);
      if (commitMatch && currentDep) {
        dependencies.set(currentDep, commitMatch[1]);
      }
    }
  }
  return { workflows, dependencies };
}

function extractUses(yamlText) {
  const refs = [];
  for (const m of String(yamlText).matchAll(USES_LINE_RE)) {
    refs.push(m[1].replace(/^['"]|['"]$/g, ''));
  }
  return refs;
}

describe('CI workflow & actions.lock policy enforcement (V3)', () => {
  it('passes guard/deploy-lint.sh across all live workflows and Composite Actions', () => {
    const res = spawnSync('bash', ['guard/deploy-lint.sh'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(res.status, 0, `deploy-lint failed:\n${res.stdout}\n${res.stderr}`);
  });

  it('enforces zero forbidden triggers across all workflows and valid composite actions', () => {
    const workflows = listWorkflowFiles();
    const actions = listActionFiles();
    assert.ok(workflows.length > 0, 'expected at least one workflow file');
    assert.ok(actions.length > 0, 'expected at least one composite action');

    for (const wf of workflows) {
      const text = fs.readFileSync(wf, 'utf8');
      const rel = path.relative(REPO_ROOT, wf);
      assert.equal(FORBIDDEN_TRIGGER_RE.test(text), false, `${rel} contains forbidden workflow trigger`);
      assert.equal(FORBIDDEN_INLINE_ON_RE.test(text), false, `${rel} contains forbidden inline on: trigger`);
    }

    for (const act of actions) {
      const text = fs.readFileSync(act, 'utf8');
      const rel = path.relative(REPO_ROOT, act);
      assert.match(text, /^[ \t]*using:[ \t]*['"]?composite['"]?\s*$/m, `${rel} must declare using: composite`);
      for (const ref of extractUses(text)) {
        assert.equal(ref.startsWith('$/'), false, `${rel} must not contain nested $/ local action reference (${ref})`);
      }
    }
  });

  it('verifies actions.lock tracks every workflow, pins every dependency to 40-char sha1, and covers 100% of uses:', () => {
    assert.equal(fs.existsSync(ACTIONS_LOCK), true, 'missing .github/workflows/actions.lock');
    const { workflows: lockedWfs, dependencies } = parseActionsLock(fs.readFileSync(ACTIONS_LOCK, 'utf8'));
    assert.ok(dependencies.size > 0, 'actions.lock dependencies map must be non-empty');

    for (const [dep, commit] of dependencies.entries()) {
      assert.match(
        commit,
        /^sha1-[0-9a-f]{40}$/,
        `actions.lock dependency ${dep} must pin 40-char sha1 (got ${commit})`,
      );
    }

    const actionUsesMap = new Map();
    for (const act of listActionFiles()) {
      const name = path.basename(path.dirname(act));
      actionUsesMap.set(`$/.github/actions/${name}`, extractUses(fs.readFileSync(act, 'utf8')));
    }

    const liveWfs = listWorkflowFiles().map((wf) => path.relative(REPO_ROOT, wf));
    assert.deepEqual(
      [...lockedWfs.keys()].sort(),
      liveWfs.sort(),
      'actions.lock workflows set must match live workflows',
    );

    for (const rel of liveWfs) {
      const lockedRefs = lockedWfs.get(rel);
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      for (const rawRef of extractUses(text)) {
        if (SHA40_USES_RE.test(rawRef)) continue;
        const expanded = LOCAL_ACTION_RE.test(rawRef) ? actionUsesMap.get(rawRef) : [rawRef];
        assert.ok(Array.isArray(expanded), `${rel}: unknown local composite action ${rawRef}`);
        for (const ext of expanded) {
          if (SHA40_USES_RE.test(ext)) continue;
          const norm = normalizeActionRef(ext);
          assert.ok(lockedRefs.has(norm), `${rel}: external action ${norm} missing from actions.lock workflow entry`);
          assert.ok(dependencies.has(norm), `${rel}: external action ${norm} missing from actions.lock dependencies`);
        }
      }
    }
  });

  function listFilesRecursive(dirPath, extRe) {
    if (!fs.existsSync(dirPath)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) out.push(...listFilesRecursive(full, extRe));
      else if (extRe.test(entry.name)) out.push(full);
    }
    return out;
  }

  const SHALLOW_FETCH_RE =
    /\bfetch\b[\s\S]*?(?:--depth(?:=|\s+['"]?|\s*,\s*['"]?)1\b)|(?:--depth(?:=|\s+['"]?|\s*,\s*['"]?)1\b)[\s\S]*?\bfetch\b/;
  const EXPLICIT_REFSPEC_RE = /["']?(\+?[A-Za-z0-9._/@${}-]+:refs\/[^\s"',\]]+)["']?/g;

  function findUnforcedShallowRefspecs(sourceText = '') {
    const violations = [];
    // Join shell/YAML backslash line continuations so multi-line `run:` blocks stay intact.
    const joinedText = String(sourceText).replace(/\\\r?\n[ \t]*/g, ' ');
    const lines = joinedText.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (line.trimStart().startsWith('#') || line.trimStart().startsWith('//')) continue;
      if (!SHALLOW_FETCH_RE.test(line)) continue;
      for (const m of line.matchAll(EXPLICIT_REFSPEC_RE)) {
        const spec = m[1];
        if (!spec.startsWith('+')) violations.push({ line: idx + 1, spec });
      }
    }
    // Also catch multi-line JS/MJS array-form `git` invocations like `['fetch', '--depth=1', 'origin', 'main:refs/...']`.
    for (const arrMatch of joinedText.matchAll(/\[[^[\]]{1,400}\]/g)) {
      const block = arrMatch[0];
      if (!SHALLOW_FETCH_RE.test(block)) continue;
      for (const m of block.matchAll(EXPLICIT_REFSPEC_RE)) {
        const spec = m[1];
        if (!spec.startsWith('+') && !violations.some((v) => v.spec === spec)) {
          const lineNum = joinedText.slice(0, arrMatch.index ?? 0).split(/\r?\n/).length;
          violations.push({ line: lineNum, spec });
        }
      }
    }
    return violations;
  }

  it('enforces forced + refspec on all shallow --depth=1 git fetches across workflows, actions, and tools/harness/', () => {
    // Self-check: scanner must detect unforced short-source, multiline continuation, and JS array-form shallow fetches.
    assert.deepEqual(
      findUnforcedShallowRefspecs('git fetch --depth=1 origin main:refs/remotes/origin/main').map((v) => v.spec),
      ['main:refs/remotes/origin/main'],
    );
    assert.deepEqual(
      findUnforcedShallowRefspecs('git fetch \\\n  --depth=1 origin refs/heads/main:refs/remotes/origin/main').map(
        (v) => v.spec,
      ),
      ['refs/heads/main:refs/remotes/origin/main'],
    );
    assert.deepEqual(
      findUnforcedShallowRefspecs(
        "execFileSync('git', [\n  'fetch',\n  '--depth=1',\n  'origin',\n  'main:refs/remotes/origin/main',\n])",
      ).map((v) => v.spec),
      ['main:refs/remotes/origin/main'],
    );
    assert.deepEqual(findUnforcedShallowRefspecs('git fetch --depth=1 origin +main:refs/remotes/origin/main'), []);

    const scanFiles = [
      ...listWorkflowFiles(),
      ...listActionFiles(),
      ...listFilesRecursive(path.join(REPO_ROOT, 'tools', 'harness'), /\.(?:sh|ya?ml|m?js)$/),
    ];
    for (const file of scanFiles) {
      const rel = path.relative(REPO_ROOT, file);
      const violations = findUnforcedShallowRefspecs(fs.readFileSync(file, 'utf8'));
      for (const v of violations) {
        assert.fail(`${rel}:${v.line}: shallow fetch refspec must start with '+' (${v.spec})`);
      }
    }
  });
});
