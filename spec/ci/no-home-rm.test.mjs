// spec/ci/no-home-rm.test.mjs
// Permanent static guard: no tracked file in the repo may delete $HOME, ${HOME}, ~/, os.homedir(),
// .local/share/opencode, .config/opencode, or .opencode/bin; and no .github/ or tools/harness/ file
// may contain rm/cleanup code targeting $HOME or .opencode or shell cleanup traps.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SELF_REL = 'spec/ci/no-home-rm.test.mjs';

const HOME_OR_OPENCODE_TARGET = String.raw`(?:\$HOME\b|\$\{HOME\}|~\/|os\.homedir\s*\(\s*\)|\.local\/share\/opencode|\.config\/opencode|\.opencode\/bin)`;
const SHELL_DELETE_HOME_RE = new RegExp(
  String.raw`(?:^|[;&|(\s])(?:rm|rmdir|unlink)\b[^\n;]*${HOME_OR_OPENCODE_TARGET}`,
  'i',
);
const FIND_DELETE_HOME_RE = new RegExp(String.raw`\bfind\b[^\n;]*${HOME_OR_OPENCODE_TARGET}[^\n;]*-delete\b`, 'i');
const JS_DELETE_HOME_RE = new RegExp(
  String.raw`\b(?:rmSync|rm|unlinkSync|unlink|rmdirSync|rmdir|remove_dir_all|remove_file)\s*\([^\n;)]*${HOME_OR_OPENCODE_TARGET}`,
  'i',
);
const HARNESS_RM_HOME_OR_OPENCODE_RE =
  /(?:^|[;&|(\s])(?:rm|rmdir|unlink)\b[^\n;]*(?:\$HOME\b|\$\{HOME\}|~\/|\.opencode\b)/i;
const HARNESS_CLEANUP_TRAP_RE =
  /(?:(?:^|[;&|(\s])(?:cleanup[A-Za-z0-9_]*\s*\(\s*\)|trap\s+[^\n]*\b(?:rm|cleanup)\b)|setup-trusted-ref\.sh\s+cleanup\b)/;

function isTextFile(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function stripLineContinuation(lines) {
  const joined = [];
  let buf = '';
  let startLine = 1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!buf) startLine = i + 1;
    if (line.endsWith('\\') && !line.trimStart().startsWith('#')) {
      buf += `${line.slice(0, -1)} `;
    } else {
      buf += line;
      joined.push({ lineNo: startLine, text: buf });
      buf = '';
    }
  }
  if (buf) joined.push({ lineNo: startLine, text: buf });
  return joined;
}

export function auditFileForHomeRm(relPath, source) {
  const violations = [];
  const isWorkflowOrHarness = relPath.startsWith('.github/') || relPath.startsWith('tools/harness/');
  const isDocOrArchive =
    relPath.endsWith('.md') ||
    relPath.startsWith('docs/') ||
    relPath.startsWith('pm-work/findings/') ||
    relPath.startsWith('pm-work/old-tasks/') ||
    relPath.startsWith('pm-work/issue-drafts/');

  if (isDocOrArchive && !isWorkflowOrHarness) return violations;

  const logicalLines = stripLineContinuation(source.replace(/\r\n/g, '\n').split('\n'));
  for (const { lineNo, text } of logicalLines) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    if (SHELL_DELETE_HOME_RE.test(text) || FIND_DELETE_HOME_RE.test(text) || JS_DELETE_HOME_RE.test(text)) {
      violations.push(`${relPath}:${lineNo}: forbidden deletion targeting $HOME or opencode dir: ${trimmed}`);
      continue;
    }

    if (isWorkflowOrHarness) {
      if (HARNESS_RM_HOME_OR_OPENCODE_RE.test(text)) {
        violations.push(
          `${relPath}:${lineNo}: forbidden rm targeting $HOME or .opencode in workflow/harness: ${trimmed}`,
        );
      } else if (HARNESS_CLEANUP_TRAP_RE.test(text)) {
        violations.push(`${relPath}:${lineNo}: forbidden cleanup function/trap in workflow/harness: ${trimmed}`);
      }
    }
  }
  return violations;
}

describe('no-home-rm static guard across all tracked files', () => {
  it('forbids deleting $HOME, ${HOME}, ~/, os.homedir(), or opencode dirs anywhere in the repo and forbids workflow/harness cleanup traps', () => {
    const raw = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], {
      cwd: REPO,
      maxBuffer: 32 * 1024 * 1024,
    });
    const tracked = raw
      .toString('utf8')
      .split('\0')
      .filter((f) => f && f !== SELF_REL);

    assert.ok(tracked.length > 50, `expected tracked repository files, got ${tracked.length}`);

    const violations = [];
    for (const rel of tracked) {
      const full = path.join(REPO, rel);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const buf = fs.readFileSync(full);
      if (!isTextFile(buf)) continue;
      violations.push(...auditFileForHomeRm(rel, buf.toString('utf8')));
    }

    assert.deepEqual(
      violations,
      [],
      `forbidden $HOME/opencode deletion or cleanup code detected:\n${violations.join('\n')}`,
    );
  });

  it('enforces isolated temp HOME/XDG dirs in run-tier0.sh, run-dependabot-tier0.sh, and all spawning spec/harness/*.test.mjs', () => {
    for (const rel of ['tools/harness/run-tier0.sh', 'tools/harness/run-dependabot-tier0.sh']) {
      const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
      assert.match(src, /HOME="\$(?:tier0_home|test_home)"/, `${rel}: must pass isolated HOME to node --test`);
      assert.match(src, /XDG_DATA_HOME=/, `${rel}: must pass isolated XDG_DATA_HOME to node --test`);
      assert.match(src, /XDG_CONFIG_HOME=/, `${rel}: must pass isolated XDG_CONFIG_HOME to node --test`);
    }
    const harnessDir = path.join(REPO, 'spec', 'harness');
    for (const entry of fs.readdirSync(harnessDir).sort()) {
      if (!entry.endsWith('.test.mjs')) continue;
      const src = fs.readFileSync(path.join(harnessDir, entry), 'utf8');
      if (!src.includes('node:child_process')) continue;
      assert.match(
        src,
        /\bisolatedEnv\b/,
        `spec/harness/${entry}: spawning harness test must use isolatedEnv from ./_isolated-home.mjs`,
      );
    }
  });

  it('auditFileForHomeRm catches shell/JS $HOME and .opencode deletions and workflow cleanup traps', () => {
    const badCases = [
      ['tools/harness/a.sh', 'rm -rf .opencode "$HOME/.local/share/opencode" "$HOME/.config/opencode"'],
      ['tools/harness/b.sh', 'rm -rf "$HOME/.opencode/bin"'],
      ['tools/harness/c.sh', 'rm -rf "${HOME}/.config/opencode"'],
      ['tools/harness/d.sh', 'rm -rf ~/.local/share/opencode'],
      ['tools/harness/e.sh', 'rm -rf \\\n  "$HOME/.opencode/bin"'],
      ['tools/harness/f.mjs', 'fs.rmSync(path.join(os.homedir(), ".opencode"), { recursive: true, force: true });'],
      ['tools/harness/g.sh', 'cleanup() { rm -rf "$tm"; }'],
      ['.github/workflows/x.yml', 'trap \'rm -rf "$tm"\' EXIT'],
      ['.github/actions/x/run.sh', 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"'],
      ['tools/other/bad.sh', 'find "$HOME/.config/opencode" -type f -delete'],
    ];
    for (const [rel, src] of badCases) {
      const hits = auditFileForHomeRm(rel, src);
      assert.ok(hits.length > 0, `expected detector to flag ${rel}: ${src}`);
    }

    const okCases = [
      [
        '.github/actions/setup-opencode/action.yml',
        'install -D -m 755 "$RUNNER_TEMP/package/bin/opencode" "$HOME/.opencode/bin/opencode"',
      ],
      ['tools/harness/worker/run-judge.sh', 'accept_path=$(awk -v h="$HOME/.opencode/bin" \'BEGIN{}\')'],
      ['tools/verify-kit/serve-once.mjs', "const zip = path.join(os.homedir(), 'downloads', 'a.zip');"],
      ['tools/harness/run-worker.sh', 'trap finalize_worker EXIT'],
    ];
    for (const [rel, src] of okCases) {
      const hits = auditFileForHomeRm(rel, src);
      assert.deepEqual(hits, [], `unexpected false positive on ${rel}: ${src}`);
    }
  });
});
