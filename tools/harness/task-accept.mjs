#!/usr/bin/env node
// tools/harness/task-accept.mjs
// Unified strict accept validator (HRN-04, GHS-07) applied to ALL task sources.
// Parses a single ```accept fenced block (1 line) and enforces a strict O(n) positive command allowlist:
// - Only `&&`-chained allowlisted verification commands (zero pipes, subshells, backticks, redirects, `;`, `||`, `$`, `&`).
// - Rejects pm-work/findings/*.md checks, cargo test --no-run / --list, node --list, and arbitrary non-allowlisted commands.
// - Accepts clean npm, cargo, node (allowlisted scripts/tests), and bash (guard/spec/tools/harness) verification commands.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FENCE_OPEN_RE = /^```accept[ \t]*$/;
const FENCE_CLOSE_RE = /^```[ \t]*$/;
const FORBIDDEN_META_RE = /[;|`<>(){}\\\r\n\0$]|(?<!&)&(?!&)|&&&/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_./:=+-]+$/;
const FINDINGS_PATH_RE = /(?:^|\/)pm-work\/findings\/[^\s]*\.md$/i;

const FORBIDDEN_ANYWHERE_BINARIES = new Set([
  'curl',
  'wget',
  'nc',
  'ncat',
  'sh',
  'zsh',
  'dash',
  'eval',
  'exec',
  'source',
  'py' + 'thon',
  'py' + 'thon3',
  'perl',
  'ruby',
  'php',
  'ssh',
  'scp',
  'rsync',
  'dd',
  'mkfifo',
  'chmod',
  'chown',
  'rm',
  'mv',
  'cp',
  'tee',
  'env',
  'xargs',
]);

const FORBIDDEN_HEAD_BINARIES = new Set(['cat', 'echo', 'printf', 'true', 'false', 'test', '[']);

const FORBIDDEN_FLAGS = new Set([
  '-c',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--config',
  '-z',
  '--target-dir',
  '--loader',
  '--experimental-loader',
  '--input-type',
  '--no-run',
  '--list',
  '--report-only',
]);

const ALLOWED_NPM_PREFIXES = new Set(['app', 'pm-work/project-bridge', 'tools/e2e']);
const ALLOWED_NPM_SCRIPTS = new Set([
  'fmt:check',
  'lint',
  'build',
  'typecheck',
  'check',
  'test:worker',
  'test:unit',
  'test',
  'e2e',
]);

const ALLOWED_CARGO_MANIFESTS = new Set(['lift/Cargo.toml', 'lift/crates/ss-interp/Cargo.toml']);
const ALLOWED_CARGO_SUBCMDS = new Set(['test', 'check', 'build', 'clippy']);
const ALLOWED_CARGO_BOOL_FLAGS = new Set([
  '--lib',
  '--bins',
  '--all-targets',
  '--workspace',
  '--release',
  '--locked',
  '--nocapture',
  '--no-fail-fast',
  '--all',
  '--',
]);
const ALLOWED_CARGO_VAL_FLAGS = new Set(['-p', '--package', '--test', '--bin', '--target']);
const CARGO_IDENT_RE = /^[A-Za-z0-9_-]+$/;
const CARGO_FILTER_RE = /^[A-Za-z0-9_.:-]+$/;

const ALLOWED_NODE_SCRIPT_RE =
  /^(?:app|spec|tools\/(?:e2e|plugin-run|boot-check|smoke|perf-gate|ab|harness|verify-kit))\/[A-Za-z0-9_./-]+\.m?js$/;
const ALLOWED_NODE_FLAGS = new Set([
  '--only',
  '--area',
  '--scene',
  '--require-audio',
  '--allow-silent',
  '--scenario',
  '--scenarios',
  '--dpr',
  '--displays',
  '--shard',
  '--repeat',
  '--budget',
  '--clock',
  '--headed',
  '--headless',
  '--timeout',
  '--bundle',
  '--url',
  '--filter',
  '--grep',
  '--test-name-pattern',
  '--plugin',
  '--plugins',
  '--strict',
  '--json',
  '--check',
  '--root',
]);
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/[A-Za-z0-9._/-]*)?$/i;

const ALLOWED_BASH_SCRIPT_RE = /^(?:guard|spec|tools\/harness)\/[A-Za-z0-9_./-]+\.sh$/;
const ALLOWED_BASH_FLAGS = new Set(['--all', '--workflow-only', '--strict', '--check']);

export function extractSingleAcceptCommand(body = '') {
  const lines = String(body ?? '')
    .replace(/\r/g, '')
    .split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!FENCE_OPEN_RE.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !FENCE_CLOSE_RE.test(lines[j])) j += 1;
    blocks.push(j < lines.length ? lines.slice(i + 1, j) : null);
    i = j;
  }
  if (blocks.length === 0) return { ok: false, cmd: '', reason: 'missing ```accept block (exactly 1 required)' };
  if (blocks.length > 1)
    return { ok: false, cmd: '', reason: `found ${blocks.length} \`\`\`accept blocks (exactly 1 required)` };
  if (blocks[0] === null) return { ok: false, cmd: '', reason: 'unclosed ```accept block' };
  const cmds = blocks[0].map((l) => l.trim()).filter((l) => l !== '');
  if (cmds.length !== 1)
    return { ok: false, cmd: '', reason: `\`\`\`accept block must contain 1 command line (got ${cmds.length})` };
  return { ok: true, cmd: cmds[0], reason: '' };
}

function validateNpmSegment(tokens, seg) {
  let i = 1;
  if (tokens[i] === '--prefix') {
    if (!ALLOWED_NPM_PREFIXES.has(tokens[i + 1])) {
      return { ok: false, reason: `npm --prefix not in allowlist: ${seg}` };
    }
    i += 2;
  }
  let isTestOrVerify = false;
  if (tokens[i] === 'test') {
    isTestOrVerify = true;
    i += 1;
  } else if (tokens[i] === 'run' && ALLOWED_NPM_SCRIPTS.has(tokens[i + 1])) {
    isTestOrVerify = true;
    i += 2;
  } else {
    return { ok: false, reason: `npm subcommand/script not in allowlist: ${seg}` };
  }
  if (i < tokens.length) {
    if (tokens[i] !== '--') {
      return { ok: false, reason: `npm trailing args must follow "--": ${seg}` };
    }
    for (let j = i + 1; j < tokens.length; j += 1) {
      if (!SAFE_TOKEN_RE.test(tokens[j])) {
        return { ok: false, reason: `npm trailing arg rejected: ${tokens[j]}` };
      }
    }
  }
  return { ok: isTestOrVerify, isRealExec: true };
}

function validateCargoSegment(tokens, seg) {
  const sub = tokens[1];
  if (sub === 'fmt') {
    let i = 2;
    let hasCheck = false;
    while (i < tokens.length) {
      if (tokens[i] === '--manifest-path') {
        if (!ALLOWED_CARGO_MANIFESTS.has(tokens[i + 1])) {
          return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
        }
        i += 2;
      } else if (tokens[i] === '--check') {
        hasCheck = true;
        i += 1;
      } else if (tokens[i] === '--all' || tokens[i] === '--') {
        i += 1;
      } else {
        return { ok: false, reason: `cargo fmt arg not allowed: ${tokens[i]}` };
      }
    }
    if (!hasCheck) return { ok: false, reason: `cargo fmt requires --check: ${seg}` };
    return { ok: true, isRealExec: true };
  }
  if (!ALLOWED_CARGO_SUBCMDS.has(sub)) {
    return { ok: false, reason: `cargo subcommand not allowed: ${seg}` };
  }
  let i = 2;
  let afterDoubleDash = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === '--') {
      afterDoubleDash = true;
      i += 1;
      continue;
    }
    if (afterDoubleDash) {
      if (sub === 'clippy' && (tok === '-D' || tok === 'warnings')) {
        i += 1;
        continue;
      }
      if (tok === '--nocapture' || tok === '--exact' || (!tok.startsWith('-') && CARGO_FILTER_RE.test(tok))) {
        i += 1;
        continue;
      }
      return { ok: false, reason: `cargo post-"--" arg not allowed: ${tok}` };
    }
    if (tok === '--manifest-path') {
      if (!ALLOWED_CARGO_MANIFESTS.has(tokens[i + 1])) {
        return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
      }
      i += 2;
    } else if (ALLOWED_CARGO_BOOL_FLAGS.has(tok)) {
      i += 1;
    } else if (ALLOWED_CARGO_VAL_FLAGS.has(tok)) {
      if (!tokens[i + 1] || !CARGO_IDENT_RE.test(tokens[i + 1])) {
        return { ok: false, reason: `cargo ${tok} value invalid: ${seg}` };
      }
      i += 2;
    } else if (!tok.startsWith('-') && CARGO_FILTER_RE.test(tok)) {
      i += 1;
    } else {
      return { ok: false, reason: `cargo flag/token not allowed: ${tok}` };
    }
  }
  return { ok: true, isRealExec: true };
}

function validateNodeSegment(tokens, seg) {
  let i = 1;
  let isNodeTest = false;
  if (tokens[i] === '--test') {
    isNodeTest = true;
    i += 1;
  }
  const scriptPath = tokens[i];
  if (!scriptPath || !ALLOWED_NODE_SCRIPT_RE.test(scriptPath)) {
    return { ok: false, reason: `node script not in strict allowlist: ${seg}` };
  }
  const isE2eRunner = scriptPath === 'tools/e2e/run.mjs';
  let sawArea = false;
  let sawOnly = false;
  i += 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (isNodeTest && !tok.startsWith('-')) {
      if (!ALLOWED_NODE_SCRIPT_RE.test(tok)) {
        return { ok: false, reason: `node --test target not in allowlist: ${tok}` };
      }
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      if (!ALLOWED_NODE_FLAGS.has(flagName)) {
        return { ok: false, reason: `node flag not allowed: ${tok}` };
      }
      if (flagName === '--area') sawArea = true;
      if (flagName === '--only') sawOnly = true;
      if (flagName === '--url') {
        const urlVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[i + 1];
        if (!urlVal || !LOOPBACK_URL_RE.test(urlVal)) {
          return { ok: false, reason: `node --url must target loopback origin (got ${JSON.stringify(urlVal ?? '')})` };
        }
        if (eqIdx < 0) i += 1;
      }
    }
    i += 1;
  }
  if (isE2eRunner && sawArea && !sawOnly) {
    return { ok: false, reason: `tools/e2e/run.mjs --area requires --only <id[,id]>: ${seg}` };
  }
  return { ok: true, isRealExec: true };
}

function validateBashSegment(tokens, seg) {
  if (!tokens[1] || !ALLOWED_BASH_SCRIPT_RE.test(tokens[1])) {
    return { ok: false, reason: `bash script not in strict allowlist: ${seg}` };
  }
  for (let i = 2; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith('-')) {
      if (!ALLOWED_BASH_FLAGS.has(tok)) {
        return { ok: false, reason: `bash script flag not allowed: ${tok}` };
      }
    } else if (!SAFE_TOKEN_RE.test(tok)) {
      return { ok: false, reason: `bash script arg rejected: ${tok}` };
    }
  }
  return { ok: true, isRealExec: true };
}

function validateAcceptSegment(seg) {
  if (seg.includes('..')) {
    return { ok: false, reason: `accept segment contains forbidden path traversal (".."): ${seg}` };
  }
  const tokens = seg.split(/\s+/);
  if (tokens.length < 2) {
    return { ok: false, reason: `accept segment not in strict allowlist: ${seg}` };
  }
  if (FORBIDDEN_HEAD_BINARIES.has(tokens[0].toLowerCase())) {
    return { ok: false, reason: `accept segment uses forbidden head command "${tokens[0]}"` };
  }
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    const flagHead = lower.split('=')[0];
    if (FINDINGS_PATH_RE.test(tok)) {
      return { ok: false, reason: `accept command must not check pm-work/findings/*.md: ${tok}` };
    }
    if (FORBIDDEN_ANYWHERE_BINARIES.has(lower)) {
      return { ok: false, reason: `accept segment contains forbidden binary "${tok}"` };
    }
    if (FORBIDDEN_FLAGS.has(flagHead) && !(tokens[0] === 'cargo' && flagHead === '-p')) {
      return { ok: false, reason: `accept segment contains forbidden flag "${tok}"` };
    }
    if (!SAFE_TOKEN_RE.test(tok)) {
      return { ok: false, reason: `accept segment contains unsafe token "${tok}"` };
    }
  }
  const head = tokens[0];
  if (head === 'npm') return validateNpmSegment(tokens, seg);
  if (head === 'cargo') return validateCargoSegment(tokens, seg);
  if (head === 'node') return validateNodeSegment(tokens, seg);
  if (head === 'bash') return validateBashSegment(tokens, seg);
  return { ok: false, reason: `accept command binary "${head}" is not in strict verification allowlist` };
}

export function validateAcceptCommand(cmd = '') {
  const raw = String(cmd ?? '').trim();
  if (!raw || raw.startsWith('#')) {
    return { ok: false, reason: 'accept command is empty or comment-only' };
  }
  if (FORBIDDEN_META_RE.test(raw)) {
    return {
      ok: false,
      reason:
        'accept command contains forbidden shell metacharacter, pipeline, subshell, or redirect (only &&-chained allowlisted commands permitted)',
    };
  }
  if (/pm-work\/findings\/[^\s]*\.md/i.test(raw)) {
    return { ok: false, reason: 'accept command must not rely on pm-work/findings/*.md checks' };
  }
  const segments = raw.split('&&');
  let realExecCount = 0;
  for (const segRaw of segments) {
    const seg = segRaw.trim();
    if (!seg) {
      return { ok: false, reason: 'accept command contains empty && segment' };
    }
    const check = validateAcceptSegment(seg);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (check.isRealExec) realExecCount += 1;
  }
  if (realExecCount === 0) {
    return { ok: false, reason: 'accept command has no real verification command' };
  }
  return { ok: true, reason: '' };
}

export function parseAndValidateTaskAccept(body = '') {
  const extracted = extractSingleAcceptCommand(body);
  if (!extracted.ok) return extracted;
  const check = validateAcceptCommand(extracted.cmd);
  if (!check.ok) return { ok: false, cmd: extracted.cmd, reason: check.reason };
  return { ok: true, cmd: extracted.cmd, reason: '' };
}

function main(argv) {
  if (argv[0] === '--cmd') {
    const cmd = argv.slice(1).join(' ');
    const res = validateAcceptCommand(cmd);
    if (!res.ok) {
      process.stderr.write(`task-accept: ${res.reason}\n`);
      return 1;
    }
    process.stdout.write(`accept: ${cmd.trim()}\n`);
    return 0;
  }
  if (argv.length > 0) {
    process.stderr.write('usage: task-accept.mjs [--cmd COMMAND] (or pass task markdown on stdin)\n');
    return 2;
  }
  const stdin = readFileSync(0, 'utf8');
  const res = parseAndValidateTaskAccept(stdin);
  if (!res.ok) {
    process.stderr.write(`task-accept: ${res.reason}\n`);
    return 1;
  }
  process.stdout.write(`accept: ${res.cmd}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
