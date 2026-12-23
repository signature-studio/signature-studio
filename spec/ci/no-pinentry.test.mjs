// spec/ci/no-pinentry.test.mjs
// Permanent static regression guard (L-020): every test spawning git init/commit/tag/merge/rebase/cherry-pick
// MUST isolate global/system git config, disable interactive prompts, and disable commit/tag GPG signing
// so running `node --test` on machines with `commit.gpgsign = true` in `~/.gitconfig` can NEVER spawn pinentry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SELF_REL = 'spec/ci/no-pinentry.test.mjs';

const GIT_SPAWN_RE = /\b(?:execFileSync|spawnSync|execSync|execFile|spawn)\s*\(\s*['"`]git(?:\b|['"`])/s;
const SHELL_GIT_MUTATION_RE =
  /(?:^|[;\n\r&|(\s])git\s+(?:-[^\n]*?\s+)?(?:init|commit|tag|merge|rebase|cherry-pick|revert)\b/m;
const GIT_MUTATION_TOKEN_RE =
  /(?:['"`]\s*(?:init|commit|tag|merge|rebase|cherry-pick|revert|clone)\s*['"`]|(?:^|[;\n\r&|(\s])git\s+(?:-[^\n]*?\s+)?(?:init|commit|tag|merge|rebase|cherry-pick|revert|clone)\b)/m;

function walkTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.tmp-')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTestFiles(full, out);
    else if (entry.name.endsWith('.test.mjs') || entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

function extractBalancedCall(source, openParenIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openParenIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIdx, i + 1);
    }
  }
  return source.slice(openParenIdx);
}

function auditTestSource(relPath, source) {
  const spawnsGit = GIT_SPAWN_RE.test(source) || SHELL_GIT_MUTATION_RE.test(source);
  const mutatesGit = GIT_MUTATION_TOKEN_RE.test(source);
  if (!spawnsGit || !mutatesGit) return { spawnsGitMutation: false, errors: [] };

  const errors = [];
  if (!/GIT_CONFIG_GLOBAL\s*[:=]\s*['"]\/dev\/null['"]/.test(source)) {
    errors.push(`${relPath}: missing GIT_CONFIG_GLOBAL='/dev/null' isolation`);
  }
  if (!/GIT_CONFIG_NOSYSTEM\s*[:=]\s*['"]1['"]/.test(source)) {
    errors.push(`${relPath}: missing GIT_CONFIG_NOSYSTEM='1' isolation`);
  }
  if (!/GIT_TERMINAL_PROMPT\s*[:=]\s*['"]0['"]/.test(source)) {
    errors.push(`${relPath}: missing GIT_TERMINAL_PROMPT='0' isolation`);
  }
  if (!/commit\.gpgsign\s*=\s*false/i.test(source)) {
    errors.push(`${relPath}: missing -c commit.gpgsign=false`);
  }
  if (!/tag\.gpgsign\s*=\s*false/i.test(source)) {
    errors.push(`${relPath}: missing -c tag.gpgsign=false`);
  }

  // Every direct child_process git invocation must explicitly pass `env` and disable commit/tag signing
  // (or delegate through a single hardened helper in the file).
  const callRe = /\b(?:execFileSync|spawnSync|execSync|execFile|spawn)\s*\(\s*['"`]git(?:\b|['"`])/g;
  for (const match of source.matchAll(callRe)) {
    const openIdx = source.indexOf('(', match.index);
    const callText = extractBalancedCall(source, openIdx);
    const lineNo = source.slice(0, match.index).split('\n').length;
    if (!/\benv\s*[:,}]/.test(callText)) {
      errors.push(`${relPath}:${lineNo}: direct git spawn missing isolated env option`);
    }
    if (!/commit\.gpgsign\s*=\s*false/i.test(callText) || !/tag\.gpgsign\s*=\s*false/i.test(callText)) {
      errors.push(`${relPath}:${lineNo}: direct git spawn missing -c commit.gpgsign=false -c tag.gpgsign=false`);
    }
  }

  // Embedded shell fixtures (e.g., fake opencode scripts) running git commit/tag/merge must also disable signing.
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;
    if (/\bgit\s+(?:-[^\n]*?\s+)?(?:commit|tag|merge|rebase|cherry-pick|revert)\b/.test(line)) {
      if (/diff --git/.test(line)) continue;
      if (!/commit\.gpgsign\s*=\s*false|--no-gpg-sign/i.test(line)) {
        errors.push(`${relPath}:${i + 1}: embedded shell git mutation missing -c commit.gpgsign=false / --no-gpg-sign`);
      }
    }
  }

  return { spawnsGitMutation: true, errors };
}

describe('no-pinentry git isolation across all test specs (L-020)', () => {
  it('enforces GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1, GIT_TERMINAL_PROMPT=0, and gpgsign=false on every git-mutating test', () => {
    const files = [...walkTestFiles(path.join(REPO, 'spec')), ...walkTestFiles(path.join(REPO, 'tools', 'e2e', 'test'))]
      .map((full) => ({ full, rel: path.relative(REPO, full).replace(/\\/g, '/') }))
      .filter(({ rel }) => rel !== SELF_REL)
      .sort((a, b) => a.rel.localeCompare(b.rel));

    const audited = [];
    const violations = [];
    for (const { full, rel } of files) {
      const res = auditTestSource(rel, fs.readFileSync(full, 'utf8'));
      if (res.spawnsGitMutation) {
        audited.push(rel);
        violations.push(...res.errors);
      }
    }

    assert.ok(
      audited.length >= 10,
      `expected to audit at least 10 git-mutating test specs, found ${audited.length}: ${audited.join(', ')}`,
    );
    assert.deepEqual(violations, [], `unisolated git test specs found:\n${violations.join('\n')}`);
  });

  it('auditTestSource rejects unisolated git commits/stray calls and accepts properly hardened specs', () => {
    const badBare = `
      import { execFileSync } from 'node:child_process';
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    `;
    const resBare = auditTestSource('spec/fake-bad.test.mjs', badBare);
    assert.equal(resBare.spawnsGitMutation, true);
    assert.ok(resBare.errors.length >= 5, `expected multiple violations, got: ${resBare.errors.join('; ')}`);

    const badStray = `
      const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
      const runGit = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: GIT_ENV });
      runGit(dir, ['init']);
      execFileSync('git', ['commit', '-m', 'stray'], { cwd: dir });
    `;
    const resStray = auditTestSource('spec/fake-stray.test.mjs', badStray);
    assert.equal(resStray.spawnsGitMutation, true);
    assert.ok(
      resStray.errors.some((e) => e.includes('direct git spawn missing isolated env')),
      `expected stray-call violation, got: ${resStray.errors.join('; ')}`,
    );

    const badShell = `
      const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
      const runGit = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: GIT_ENV });
      const script = 'git add a && git commit -m "unsign"';
    `;
    const resShell = auditTestSource('spec/fake-shell.test.mjs', badShell);
    assert.equal(resShell.spawnsGitMutation, true);
    assert.ok(
      resShell.errors.some((e) => e.includes('embedded shell git mutation')),
      `expected embedded shell violation, got: ${resShell.errors.join('; ')}`,
    );

    const good = `
      const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
      const runGit = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: GIT_ENV });
      runGit(dir, ['init', '-b', 'main']);
      runGit(dir, ['commit', '-m', 'ok']);
    `;
    const resGood = auditTestSource('spec/fake-good.test.mjs', good);
    assert.equal(resGood.spawnsGitMutation, true);
    assert.deepEqual(resGood.errors, []);

    const readOnly = `
      const tracked = execFileSync('git', ['ls-files', '.opencode'], { cwd: repo, encoding: 'utf8' });
    `;
    const resReadOnly = auditTestSource('spec/fake-ro.test.mjs', readOnly);
    assert.equal(resReadOnly.spawnsGitMutation, false);
    assert.deepEqual(resReadOnly.errors, []);
  });
});
