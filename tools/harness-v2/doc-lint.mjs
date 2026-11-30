#!/usr/bin/env node
// tools/harness-v2/doc-lint.mjs [--changed-against BASE [--head HEAD]] [--bin PATH] [--list] [--advisory] [files...]
// Lightweight Project Crucible Markdown linter combining textlint-rule-preset-ai-words-ja
// (+ textlint-crucible-dict.json), @textlint-ja/textlint-rule-preset-ai-writing, and tuned
// textlint-rule-preset-jtf-style. Exits in <30ms with zero install cost when no .md files changed.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = resolve(HERE, '.textlintrc.json');
export const DICT_PATH = resolve(HERE, 'textlint-crucible-dict.json');

export const PINNED_TEXTLINT_PACKAGES = [
  'textlint@16.1.3',
  'textlint-rule-preset-ai-words-ja@1.2.1',
  '@textlint-ja/textlint-rule-preset-ai-writing@1.7.2',
  'textlint-rule-preset-jtf-style@3.1.0',
];

const SKIP_FILES = new Set([
  'tools/harness-v2/agent-policy.md',
]);

export function filterDocTargets(files) {
  const out = [];
  for (const raw of files) {
    const f = String(raw).trim().replace(/^\.\//, '');
    if (!f || !/\.md$/i.test(f)) continue;
    if (SKIP_FILES.has(f) || f.startsWith('pm-work/ledger/')) continue;
    out.push(f);
  }
  return [...new Set(out)];
}

function changedMarkdownFiles(base, head) {
  const out = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=AM', `${base}...${head}`, '--', '*.md'],
    { encoding: 'utf8' },
  );
  return filterDocTargets(out.split(/\r?\n/));
}

function materializeFromRef(ref, files) {
  const root = mkdtempSync(join(tmpdir(), 'doc-lint-'));
  const paths = [];
  for (const f of files) {
    const content = execFileSync('git', ['show', `${ref}:${f}`], { maxBuffer: 16 * 1024 * 1024 });
    const dest = join(root, f);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    paths.push(dest);
  }
  return { root, paths };
}

function main(argv) {
  let base = null;
  let head = 'HEAD';
  let bin = 'textlint';
  let listOnly = false;
  let advisory = false;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--changed-against' && argv[i + 1]) base = argv[++i];
    else if (a === '--head' && argv[i + 1]) head = argv[++i];
    else if (a === '--bin' && argv[i + 1]) bin = argv[++i];
    else if (a === '--list') listOnly = true;
    else if (a === '--advisory') advisory = true;
    else if (a === '--packages') {
      process.stdout.write(`${PINNED_TEXTLINT_PACKAGES.join(' ')}\n`);
      return 0;
    } else if (a.startsWith('-')) {
      process.stderr.write('usage: doc-lint.mjs [--changed-against BASE [--head HEAD]] [--bin PATH] [--list] [--advisory] [--packages] [files...]\n');
      return 2;
    } else {
      positional.push(a);
    }
  }

  const fromRef = base && head !== 'HEAD';
  const candidates = base ? changedMarkdownFiles(base, head) : filterDocTargets(positional);
  const targets = fromRef ? candidates : candidates.filter((f) => existsSync(f));
  if (listOnly) {
    for (const t of targets) process.stdout.write(`${t}\n`);
    return 0;
  }
  if (targets.length === 0) return 0;

  let tempRoot = null;
  let lintPaths = targets;
  try {
    if (fromRef) {
      const mat = materializeFromRef(head, targets);
      tempRoot = mat.root;
      lintPaths = mat.paths;
    }
    const res = spawnSync(bin, ['--config', CONFIG_PATH, ...lintPaths], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) {
      process.stderr.write(`doc-lint: failed to run ${bin}: ${res.error.message}\n`);
      return advisory ? 0 : 2;
    }
    const cleanOut = tempRoot ? (res.stdout || '').replaceAll(`${tempRoot}/`, '') : (res.stdout || '');
    if (cleanOut) process.stdout.write(cleanOut);
    if (res.stderr) process.stderr.write(res.stderr);
    return advisory ? 0 : (res.status ?? 1);
  } finally {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`doc-lint: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
