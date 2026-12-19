#!/usr/bin/env node
// tools/harness/task-accept.mjs
// Unified strict accept validator (HRN-04, GHS-07) applied to ALL task sources.
// Parses a single ```accept fenced block (1 line) and enforces a strict O(n) positive command allowlist:
// - Only `&&`-chained allowlisted verification commands (zero pipes, subshells, backticks, redirects, `;`, `||`, `$`, `&`).
// - Intentionally forbids `node -e`, shell variable expansion (`$`), `>` redirects, and arbitrary `test -f` per HRN-04
//   (legacy Wave-2 batch generator `pm-work/tools/gen-wave-plugins.mjs` is superseded by single-plugin C-4 tasks).
// - Never permits tools/harness/* (token/report/pm helpers), pm-work/findings/*.md, --no-run, --list, --report-only,
//   guard/scan.sh flags or nonexistent file paths (preventing silent no-op checks), or unbounded
//   tools/e2e/run.mjs --area without a non-empty, non-flag --only <id[,id]> value.
// - Two-stage target validation (stopping #2433-class nonexistent-scenario loops without blocking tasks that add new tests/scripts):
//   - Stage 1 (default — PM validation & worker prep): enforces strict 2-segment <area>/<name> E2E IDs (rejecting
//     3-segment feature IDs like `windows/browser/search`), existing E2E areas/legacy sets & locked legacy smoke/regression
//     scenario names, existing locked runners/guards (`tools/e2e/run.mjs`, `tools/place-plugin-dlls.mjs`, `guard/*.sh`),
//     non-empty `node --test` suite directories (`spec/ci`, `spec/harness`, `spec/bridge`, `tools/e2e/test`), and single `cd`.
//   - Stage 2 (`--require-existing --repo-root <dir>` — post-commit worker judge `run-worker-judge.sh`): additionally
//     verifies every explicit E2E `--only <area>/<name>` scenario file (and declared ID), `node [--test] <file>`,
//     `bash spec/<file>.sh`, `npm test -- <file>`, and `npx vitest|playwright <file>` exists inside the worker checkout.
// - Supports stricter `source: 'client-error'` profile matching V2's minimal browser-originated subset.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Keep synchronized with AREAS in tools/e2e/lib/scenario.mjs.
export const E2E_AREAS = new Set([
  'page',
  'input',
  'file',
  'menus',
  'windows',
  'audio',
  'settings',
  'plugins',
  'topbar',
  'resilience',
  'visual',
  'perf',
  'delivery',
]);
const E2E_PROMOTED_GATING_AREAS = new Set(['delivery', 'page']);
const E2E_SCENARIO_ID_RE = /^([a-z]+)\/([a-z0-9][a-z0-9-]*)$/;
const E2E_LEGACY_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const E2E_LEGACY_SET_RE = /^[a-z][a-z0-9-]*$/;
const NPX_TEST_FILE_RE = /(?:^(?:src|test|tests|spec)\/|\.(?:test|spec)\.[cm]?[jt]s$)/;

function isWithinRepo(repoRoot, relPath, wantDir = false) {
  if (!relPath || relPath.startsWith('/') || relPath.includes('..') || relPath.includes('\\')) return false;
  if (!existsSync(repoRoot)) return false;
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, relPath);
  const rootWithSep = absRoot.endsWith('/') ? absRoot : `${absRoot}/`;
  if (!absTarget.startsWith(rootWithSep) || !existsSync(absTarget)) return false;
  try {
    const realRoot = realpathSync(absRoot);
    const realTarget = realpathSync(absTarget);
    const realRootWithSep = realRoot.endsWith('/') ? realRoot : `${realRoot}/`;
    if (!realTarget.startsWith(realRootWithSep)) return false;
    const st = statSync(absTarget);
    return wantDir ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

function isExistingRepoFile(repoRoot, relPath) {
  return isWithinRepo(repoRoot, relPath, false);
}

function isExistingRepoDir(repoRoot, relPath) {
  return isWithinRepo(repoRoot, relPath, true);
}

function hasNodeTestFiles(repoRoot, relDir) {
  if (!isExistingRepoDir(repoRoot, relDir)) return false;
  try {
    return readdirSync(resolve(repoRoot, relDir), { withFileTypes: true }).some(
      (e) => e.isFile() && /\.test\.m?js$/.test(e.name),
    );
  } catch {
    return false;
  }
}

function e2eAreaScenarioExists(repoRoot, area, name) {
  if (!E2E_AREAS.has(area)) return false;
  const rel = `tools/e2e/scenarios/${area}/${name}.mjs`;
  if (!isExistingRepoFile(repoRoot, rel)) return false;
  const src = readFileSync(resolve(repoRoot, rel), 'utf8');
  const fullId = `${area}/${name}`;
  return src.includes(`'${fullId}'`) || src.includes(`"${fullId}"`);
}

function collectLegacyScenarioNames(repoRoot, setName) {
  if (!E2E_LEGACY_SET_RE.test(setName)) return null;
  const indexRel = `tools/e2e/scenarios/${setName}/index.mjs`;
  if (!isExistingRepoFile(repoRoot, indexRel)) return null;
  const indexSrc = readFileSync(resolve(repoRoot, indexRel), 'utf8');
  const names = new Set();
  for (const m of indexSrc.matchAll(/\bimport\s+[^'"]+\s+from\s+['"]\.\/([A-Za-z0-9_.-]+\.mjs)['"]/g)) {
    const fileRel = `tools/e2e/scenarios/${setName}/${m[1]}`;
    if (!isExistingRepoFile(repoRoot, fileRel)) continue;
    const src = readFileSync(resolve(repoRoot, fileRel), 'utf8');
    const nm = /\b(?:name|id)\s*:\s*['"]([A-Za-z0-9_/-]+)['"]/.exec(src);
    if (nm) names.add(nm[1]);
  }
  return names;
}

function validateE2eSelection({ repoRoot, areaVal, scenariosVal, onlyVals, seg, requireExistingTargets = false }) {
  if (areaVal !== null) {
    if (!E2E_AREAS.has(areaVal) || !isExistingRepoDir(repoRoot, `tools/e2e/scenarios/${areaVal}`)) {
      return { ok: false, reason: `tools/e2e/run.mjs --area "${areaVal}" does not exist in repository: ${seg}` };
    }
  }
  if (scenariosVal !== null) {
    if (
      !E2E_LEGACY_SET_RE.test(scenariosVal) ||
      !isExistingRepoFile(repoRoot, `tools/e2e/scenarios/${scenariosVal}/index.mjs`)
    ) {
      return {
        ok: false,
        reason: `tools/e2e/run.mjs --scenarios "${scenariosVal}" does not exist in repository: ${seg}`,
      };
    }
  }
  if (onlyVals.length === 0) return { ok: true };

  const allIds = [];
  for (const rawOnly of onlyVals) {
    const parts = rawOnly.split(',');
    if (parts.length === 0 || parts.some((p) => !p)) {
      return { ok: false, reason: `tools/e2e/run.mjs --only contains empty scenario id: ${seg}` };
    }
    allIds.push(...parts);
  }

  if (areaVal !== null) {
    for (const id of allIds) {
      const m = E2E_SCENARIO_ID_RE.exec(id);
      if (!m) {
        return {
          ok: false,
          reason: `tools/e2e/run.mjs --only "${id}" is not a valid 2-segment <area>/<name> scenario id: ${seg}`,
        };
      }
      if (m[1] !== areaVal) {
        return {
          ok: false,
          reason: `tools/e2e/run.mjs --only "${id}" does not match --area "${areaVal}": ${seg}`,
        };
      }
      if (requireExistingTargets && !e2eAreaScenarioExists(repoRoot, m[1], m[2])) {
        return {
          ok: false,
          reason: `tools/e2e/run.mjs --only scenario "${id}" does not exist in repository: ${seg}`,
        };
      }
    }
    return { ok: true };
  }

  if (scenariosVal !== null) {
    const legacyNames = collectLegacyScenarioNames(repoRoot, scenariosVal);
    if (!legacyNames) {
      return {
        ok: false,
        reason: `tools/e2e/run.mjs --scenarios "${scenariosVal}" could not be loaded: ${seg}`,
      };
    }
    for (const id of allIds) {
      if (legacyNames.has(id)) continue;
      const m = E2E_SCENARIO_ID_RE.exec(id);
      if (
        scenariosVal === 'smoke' &&
        m &&
        E2E_PROMOTED_GATING_AREAS.has(m[1]) &&
        e2eAreaScenarioExists(repoRoot, m[1], m[2])
      ) {
        continue;
      }
      return {
        ok: false,
        reason: `tools/e2e/run.mjs --only "${id}" does not exist in --scenarios "${scenariosVal}": ${seg}`,
      };
    }
    return { ok: true };
  }

  // Neither --area nor --scenarios: mirrors run.mjs loadSet() (all 2-segment area IDs, or all bare smoke names).
  const allAreaFormatted = allIds.every((id) => {
    const m = E2E_SCENARIO_ID_RE.exec(id);
    return Boolean(m && E2E_AREAS.has(m[1]));
  });
  if (allAreaFormatted) {
    if (requireExistingTargets) {
      for (const id of allIds) {
        const [, area, name] = E2E_SCENARIO_ID_RE.exec(id);
        if (!e2eAreaScenarioExists(repoRoot, area, name)) {
          return {
            ok: false,
            reason: `tools/e2e/run.mjs --only scenario "${id}" does not exist in repository: ${seg}`,
          };
        }
      }
    }
    return { ok: true };
  }

  const allBareLegacy = allIds.every((id) => E2E_LEGACY_NAME_RE.test(id));
  if (allBareLegacy) {
    const smokeNames = collectLegacyScenarioNames(repoRoot, 'smoke');
    for (const id of allIds) {
      if (!smokeNames || !smokeNames.has(id)) {
        return {
          ok: false,
          reason: `tools/e2e/run.mjs --only "${id}" does not exist in default smoke set: ${seg}`,
        };
      }
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `tools/e2e/run.mjs --only "${allIds.join(',')}" is invalid or nonexistent (expected valid <area>/<name> scenario IDs, never 3-segment feature IDs): ${seg}`,
  };
}
const FENCE_OPEN_RE = /^```accept[ \t]*$/;
const FENCE_CLOSE_RE = /^```[ \t]*$/;
const FORBIDDEN_META_RE = /[;|`<>(){}\\\r\n\0$]|(?<!&)&(?!&)|&&&/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.,/:=+-]+$/;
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
const CLIENT_ERROR_NPM_PREFIXES = new Set(['app']);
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
const CLIENT_ERROR_NPM_SCRIPTS = new Set([
  'fmt:check',
  'lint',
  'build',
  'typecheck',
  'test:worker',
  'test:unit',
  'test',
]);

const ALLOWED_CARGO_MANIFESTS = new Set(['lift/Cargo.toml', 'lift/crates/ss-interp/Cargo.toml']);
const CLIENT_ERROR_CARGO_MANIFESTS = new Set(['lift/Cargo.toml']);
const ALLOWED_CARGO_SUBCMDS = new Set(['test', 'check', 'build', 'clippy']);
const CLIENT_ERROR_CARGO_SUBCMDS = new Set(['test', 'check', 'build']);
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
const CLIENT_ERROR_CARGO_BOOL_FLAGS = new Set([
  '--lib',
  '--bins',
  '--all-targets',
  '--workspace',
  '--release',
  '--locked',
  '--nocapture',
  '--',
]);
const ALLOWED_CARGO_VAL_FLAGS = new Set(['-p', '--package', '--test', '--bin', '--target']);
const CLIENT_ERROR_CARGO_VAL_FLAGS = new Set(['-p', '--package', '--test']);
const CARGO_IDENT_RE = /^[A-Za-z0-9_-]+$/;

// Strictly excludes tools/harness/* (token minting, PR review, PM apply, report posting) and unverified tools.
// Explicitly allows tools/place-plugin-dlls.mjs (canonical C-4 accept per pm-work/tools/gen-wave-plugins.mjs L248) for non-client-error tasks only.
const ALLOWED_NODE_SCRIPT_RE = /^(?:app|spec|tools\/(?:e2e|plugin-run|boot-check|smoke))\/[A-Za-z0-9_./-]+\.m?js$/;
const ALLOWED_NODE_TEST_DIRS = new Set(['spec/ci', 'spec/harness', 'spec/bridge', 'tools/e2e/test']);
const LOCKED_STAGE1_NODE_SCRIPTS = new Set(['tools/e2e/run.mjs', 'tools/place-plugin-dlls.mjs']);
const ALLOWED_C4_NODE_SCRIPTS = new Set(['tools/place-plugin-dlls.mjs']);
// Strictly bounded cache-cleanup paths for canonical C-4 accept (`rm -rf lift/out-app/b2d-src lift/out-app/gen`).
const ALLOWED_RM_BUILD_CACHE_PATHS = new Set(['lift/out-app/b2d-src', 'lift/out-app/gen']);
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
  '--plugin',
  '--plugins',
  '--strict',
  '--json',
  '--check',
  '--root',
]);
// Flags actually read by tools/e2e/run.mjs (blocks --scenario/--plugin/--plugins/--scene/--bundle/--strict/--json/--check/--root and ignored/throwing --dpr/--timeout/--url/--headed/--headless).
const E2E_RUNNER_FLAGS = new Set([
  '--only',
  '--area',
  '--scenarios',
  '--displays',
  '--shard',
  '--repeat',
  '--budget',
  '--clock',
]);
const CLIENT_ERROR_E2E_FLAGS = new Set(['--scenarios', '--displays']);
const CLIENT_ERROR_NODE_FLAGS = new Set([
  '--scenario',
  '--scenarios',
  '--dpr',
  '--headed',
  '--headless',
  '--timeout',
  '--bundle',
  '--url',
]);
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/[A-Za-z0-9._/-]*)?$/i;

// Strictly allows guard/* and spec/* shell checks (never tools/harness/*). Client-error allows spec/*.sh only (no flags).
const ALLOWED_BASH_SCRIPT_RE = /^(?:guard|spec)\/[A-Za-z0-9_./-]+\.sh$/;
const CLIENT_ERROR_BASH_SCRIPT_RE = /^spec\/[A-Za-z0-9_.-]+\.sh$/;
const ALLOWED_BASH_FLAGS = new Set(['--workflow-only', '--strict', '--check']);

const ALLOWED_NPX_BINS = new Set(['tsc', 'vitest', 'playwright', 'oxlint', 'oxfmt']);
const ALLOWED_NPX_FLAGS = new Set([
  '--noEmit',
  '--check',
  '--deny-warnings',
  '--run',
  '--reporter',
  '--project',
  '--grep',
  '--shard',
]);

// Bounded local build subcommands for prebuilt ss-build (C-4 plugin Tasks per V2 PM contract).
// Maintenance/cloud subcommands (`upload`, `prune`, `endpoint`) are strictly excluded.
const ALLOWED_SS_BUILD_HEADS = new Set(['lift/target/release/ss-build', './lift/target/release/ss-build']);
const ALLOWED_SS_BUILD_SUBCMDS = new Set(['engine', 'extract', 'external', 'tables', 'bundle']);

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
  if (blocks.length > 1) {
    return { ok: false, cmd: '', reason: `found ${blocks.length} \`\`\`accept blocks (exactly 1 required)` };
  }
  if (blocks[0] === null) return { ok: false, cmd: '', reason: 'unclosed ```accept block' };
  const cmds = blocks[0].map((l) => l.trim()).filter((l) => l !== '');
  if (cmds.length !== 1) {
    return { ok: false, cmd: '', reason: `\`\`\`accept block must contain 1 command line (got ${cmds.length})` };
  }
  return { ok: true, cmd: cmds[0], reason: '' };
}

const ALLOWED_NPM_POST_DD_BOOL_FLAGS = new Set(['--run', '--bail', '--silent']);
const ALLOWED_NPM_POST_DD_VAL_FLAGS = new Set(['--reporter', '--project']);
const ALLOWED_NPM_TEST_FILE_RE = /^(?:src|test|tests|spec)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]s$/;

function validateNpmSegment(tokens, seg, isClientError, repoRoot, cwdRel = '', requireExistingTargets = false) {
  const allowedPrefixes = isClientError ? CLIENT_ERROR_NPM_PREFIXES : ALLOWED_NPM_PREFIXES;
  const allowedScripts = isClientError ? CLIENT_ERROR_NPM_SCRIPTS : ALLOWED_NPM_SCRIPTS;
  const ddIdx = tokens.indexOf('--');
  const headTokens = ddIdx >= 0 ? tokens.slice(1, ddIdx) : tokens.slice(1);
  const restTokens = ddIdx >= 0 ? tokens.slice(ddIdx + 1) : [];

  const nonFlag = [];
  let sawPrefix = false;
  let prefixVal = '';
  for (let i = 0; i < headTokens.length; i += 1) {
    const tok = headTokens[i];
    if (tok === '--prefix') {
      if (sawPrefix || !allowedPrefixes.has(headTokens[i + 1])) {
        return { ok: false, reason: `npm --prefix not in allowlist: ${seg}` };
      }
      sawPrefix = true;
      prefixVal = headTokens[i + 1];
      i += 1;
    } else if (tok.startsWith('--prefix=')) {
      const val = tok.slice('--prefix='.length);
      if (sawPrefix || !allowedPrefixes.has(val)) {
        return { ok: false, reason: `npm --prefix not in allowlist: ${seg}` };
      }
      sawPrefix = true;
      prefixVal = val;
    } else if (tok.startsWith('-')) {
      return { ok: false, reason: `npm flag not allowed: ${tok}` };
    } else {
      nonFlag.push(tok);
    }
  }

  let validSub = false;
  if (nonFlag.length === 1 && nonFlag[0] === 'test') {
    validSub = true;
  } else if (nonFlag.length === 2 && nonFlag[0] === 'run' && allowedScripts.has(nonFlag[1])) {
    validSub = true;
  }
  if (!validSub) {
    return { ok: false, reason: `npm subcommand/script not in allowlist: ${seg}` };
  }
  const effectiveBaseDir = prefixVal ? resolveEffectivePath(cwdRel, prefixVal) : cwdRel;
  const testBaseRoot = effectiveBaseDir ? resolve(repoRoot, effectiveBaseDir) : repoRoot;
  // Strictly allowlist post-"--" runner arguments so silent no-op flags (e.g. --passWithNoTests, -t <nonexistent>) cannot slip through.
  for (let i = 0; i < restTokens.length; i += 1) {
    const tok = restTokens[i];
    if (ALLOWED_NPM_POST_DD_BOOL_FLAGS.has(tok)) continue;
    if (ALLOWED_NPM_POST_DD_VAL_FLAGS.has(tok)) {
      const val = restTokens[i + 1];
      if (!val || val.startsWith('-') || !SAFE_TOKEN_RE.test(val)) {
        return { ok: false, reason: `npm trailing flag ${tok} requires a safe non-flag value: ${seg}` };
      }
      i += 1;
      continue;
    }
    if (!tok.includes('..') && ALLOWED_NPM_TEST_FILE_RE.test(tok)) {
      if (requireExistingTargets && !isExistingRepoFile(testBaseRoot, tok)) {
        const displayPath = effectiveBaseDir ? `${effectiveBaseDir}/${tok}` : tok;
        return { ok: false, reason: `npm test file does not exist in repository: ${displayPath}` };
      }
      continue;
    }
    return { ok: false, reason: `npm trailing arg rejected (not in allowlist): ${tok}` };
  }
  return { ok: true, isRealExec: true };
}

function validateCargoSegment(tokens, seg, isClientError) {
  const allowedManifests = isClientError ? CLIENT_ERROR_CARGO_MANIFESTS : ALLOWED_CARGO_MANIFESTS;
  const allowedSubcmds = isClientError ? CLIENT_ERROR_CARGO_SUBCMDS : ALLOWED_CARGO_SUBCMDS;
  const allowedBoolFlags = isClientError ? CLIENT_ERROR_CARGO_BOOL_FLAGS : ALLOWED_CARGO_BOOL_FLAGS;
  const allowedValFlags = isClientError ? CLIENT_ERROR_CARGO_VAL_FLAGS : ALLOWED_CARGO_VAL_FLAGS;

  // Support global --manifest-path before subcommand (e.g. `cargo --manifest-path lift/Cargo.toml test`)
  // as well as after subcommand (e.g. `cargo test --manifest-path lift/Cargo.toml`).
  let idx = 1;
  let preManifest = null;
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    if (tokens[idx] === '--manifest-path') {
      if (!allowedManifests.has(tokens[idx + 1])) {
        return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
      }
      preManifest = tokens[idx + 1];
      idx += 2;
    } else if (tokens[idx].startsWith('--manifest-path=')) {
      const m = tokens[idx].slice('--manifest-path='.length);
      if (!allowedManifests.has(m)) return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
      preManifest = m;
      idx += 1;
    } else {
      return { ok: false, reason: `cargo pre-subcommand flag not allowed: ${tokens[idx]}` };
    }
  }

  const sub = tokens[idx];
  if (sub === 'fmt') {
    if (isClientError) return { ok: false, reason: `cargo fmt not allowed for client-error accept: ${seg}` };
    let i = idx + 1;
    let hasCheck = false;
    while (i < tokens.length) {
      if (tokens[i] === '--manifest-path') {
        if (!allowedManifests.has(tokens[i + 1])) {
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
  if (sub === 'run') {
    if (isClientError) return { ok: false, reason: `cargo run not allowed for client-error accept: ${seg}` };
    const ddIdx = tokens.indexOf('--', idx + 1);
    const preArgs = ddIdx >= 0 ? tokens.slice(idx + 1, ddIdx) : tokens.slice(idx + 1);
    const postArgs = ddIdx >= 0 ? tokens.slice(ddIdx + 1) : [];
    let targetPkg = '';
    for (let j = 0; j < preArgs.length; j += 1) {
      const tok = preArgs[j];
      if (tok === '--manifest-path') {
        if (preManifest || !allowedManifests.has(preArgs[j + 1])) {
          return { ok: false, reason: `cargo run --manifest-path not in allowlist: ${seg}` };
        }
        j += 1;
      } else if (tok.startsWith('--manifest-path=')) {
        const m = tok.slice('--manifest-path='.length);
        if (preManifest || !allowedManifests.has(m)) {
          return { ok: false, reason: `cargo run --manifest-path not in allowlist: ${seg}` };
        }
      } else if (tok === '-p' || tok === '--package' || tok === '--bin') {
        targetPkg = String(preArgs[j + 1] ?? '');
        j += 1;
      } else if (tok === '--release' || tok === '--locked') {
        continue;
      } else {
        return { ok: false, reason: `cargo run flag not allowed: ${tok}` };
      }
    }
    if (targetPkg !== 'ss-build' || postArgs.length !== 1 || !ALLOWED_SS_BUILD_SUBCMDS.has(postArgs[0])) {
      return {
        ok: false,
        reason: `cargo run restricted to ss-build <engine|extract|external|tables|bundle>: ${seg}`,
      };
    }
    // GHS-07: `ss-build tables` is build-prep only and MUST be chained with a real runtime/test verification command.
    return { ok: true, isRealExec: postArgs[0] !== 'tables' };
  }
  if (!sub || !allowedSubcmds.has(sub)) {
    return { ok: false, reason: `cargo subcommand not allowed: ${seg}` };
  }

  let i = idx + 1;
  let afterDoubleDash = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === '--') {
      afterDoubleDash = true;
      i += 1;
      continue;
    }
    if (afterDoubleDash) {
      if (!isClientError && sub === 'clippy' && (tok === '-D' || tok === 'warnings')) {
        i += 1;
        continue;
      }
      if (sub === 'test' && tok === '--nocapture') {
        i += 1;
        continue;
      }
      // Reject arbitrary positional test filters (e.g. `cargo test -p ss-build -- no_such_test`) because
      // cargo test exits 0 when a substring filter matches 0 tests; use `-p <crate>` / `--test <target>` instead.
      return { ok: false, reason: `cargo post-"--" arg not allowed: ${tok}` };
    }
    if (tok === '--manifest-path') {
      if (preManifest || !allowedManifests.has(tokens[i + 1])) {
        return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
      }
      i += 2;
    } else if (tok.startsWith('--manifest-path=')) {
      const m = tok.slice('--manifest-path='.length);
      if (preManifest || !allowedManifests.has(m)) {
        return { ok: false, reason: `cargo --manifest-path not in allowlist: ${seg}` };
      }
      i += 1;
    } else if (allowedBoolFlags.has(tok)) {
      i += 1;
    } else if (allowedValFlags.has(tok)) {
      if (!tokens[i + 1] || !CARGO_IDENT_RE.test(tokens[i + 1])) {
        return { ok: false, reason: `cargo ${tok} value invalid: ${seg}` };
      }
      i += 2;
    } else {
      // Reject positional cargo test filters so nonexistent filter tokens cannot silently run 0 tests and exit 0.
      return { ok: false, reason: `cargo flag/token not allowed: ${tok}` };
    }
  }
  return { ok: true, isRealExec: true };
}

function resolveEffectivePath(cwdRel, relPath) {
  return cwdRel ? `${cwdRel}/${relPath}` : relPath;
}

function validateNodeSegment(tokens, seg, isClientError, repoRoot, cwdRel = '', requireExistingTargets = false) {
  const allowedFlags = isClientError ? CLIENT_ERROR_NODE_FLAGS : ALLOWED_NODE_FLAGS;
  let i = 1;
  let isNodeTest = false;
  if (tokens[i] === '--test') {
    isNodeTest = true;
    i += 1;
  }
  const scriptPath = tokens[i];
  const effectiveScriptPath = resolveEffectivePath(cwdRel, scriptPath ?? '');
  const isAllowedC4Script = !isClientError && !isNodeTest && ALLOWED_C4_NODE_SCRIPTS.has(effectiveScriptPath);
  const isAllowedNodeTestDir = !isClientError && isNodeTest && ALLOWED_NODE_TEST_DIRS.has(effectiveScriptPath);
  if (
    !scriptPath ||
    (!ALLOWED_NODE_SCRIPT_RE.test(effectiveScriptPath) && !isAllowedC4Script && !isAllowedNodeTestDir)
  ) {
    return { ok: false, reason: `node script not in strict allowlist: ${seg}` };
  }
  if (isAllowedNodeTestDir) {
    if (!hasNodeTestFiles(repoRoot, effectiveScriptPath)) {
      return {
        ok: false,
        reason: `node --test suite directory does not exist or has no *.test.mjs files: ${effectiveScriptPath}`,
      };
    }
  } else if (
    LOCKED_STAGE1_NODE_SCRIPTS.has(effectiveScriptPath) ||
    LOCKED_STAGE1_NODE_SCRIPTS.has(scriptPath) ||
    requireExistingTargets
  ) {
    if (!isExistingRepoFile(repoRoot, effectiveScriptPath)) {
      return { ok: false, reason: `node script/test file does not exist in repository: ${effectiveScriptPath}` };
    }
  }
  if (isAllowedC4Script && tokens.length > i + 1) {
    return { ok: false, reason: `${effectiveScriptPath} does not accept arbitrary arguments: ${seg}` };
  }
  const isE2eRunner = effectiveScriptPath === 'tools/e2e/run.mjs';
  const effectiveAllowedFlags = isE2eRunner
    ? isClientError
      ? CLIENT_ERROR_E2E_FLAGS
      : E2E_RUNNER_FLAGS
    : allowedFlags;
  let sawArea = false;
  let sawValidOnly = false;
  let areaVal = null;
  let scenariosVal = null;
  const onlyVals = [];
  i += 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (isNodeTest && !tok.startsWith('-')) {
      const effectiveTarget = resolveEffectivePath(cwdRel, tok);
      if (!isClientError && ALLOWED_NODE_TEST_DIRS.has(effectiveTarget)) {
        if (!hasNodeTestFiles(repoRoot, effectiveTarget)) {
          return {
            ok: false,
            reason: `node --test suite directory does not exist or has no *.test.mjs files: ${effectiveTarget}`,
          };
        }
        i += 1;
        continue;
      }
      if (!ALLOWED_NODE_SCRIPT_RE.test(effectiveTarget)) {
        return { ok: false, reason: `node --test target not in allowlist: ${tok}` };
      }
      if (requireExistingTargets && !isExistingRepoFile(repoRoot, effectiveTarget)) {
        return { ok: false, reason: `node --test file does not exist in repository: ${effectiveTarget}` };
      }
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      if (!effectiveAllowedFlags.has(flagName)) {
        return { ok: false, reason: `node flag not allowed: ${tok}` };
      }
      if (flagName === '--area') {
        const val = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[i + 1];
        if (!val || val.startsWith('-')) {
          return { ok: false, reason: `node --area requires a non-flag area name: ${seg}` };
        }
        sawArea = true;
        areaVal = val;
        if (eqIdx < 0) i += 1;
      }
      if (flagName === '--scenarios') {
        const val = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[i + 1];
        if (!val || val.startsWith('-')) {
          return { ok: false, reason: `node --scenarios requires a non-flag set name: ${seg}` };
        }
        scenariosVal = val;
        if (eqIdx < 0) i += 1;
      }
      if (flagName === '--only') {
        const onlyVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[i + 1];
        if (!onlyVal || onlyVal.startsWith('-')) {
          return { ok: false, reason: `node --only requires a non-empty, non-flag scenario id: ${seg}` };
        }
        sawValidOnly = true;
        onlyVals.push(onlyVal);
        if (eqIdx < 0) i += 1;
      }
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
  if (isE2eRunner && sawArea && !sawValidOnly) {
    return { ok: false, reason: `tools/e2e/run.mjs --area requires --only <id[,id]>: ${seg}` };
  }
  if (isE2eRunner) {
    const e2eCheck = validateE2eSelection({ repoRoot, areaVal, scenariosVal, onlyVals, seg, requireExistingTargets });
    if (!e2eCheck.ok) return e2eCheck;
  }
  // GHS-07: C-4 staging helper `place-plugin-dlls.mjs` cannot stand alone as an accept command without a real runtime/test check.
  return { ok: true, isRealExec: !isAllowedC4Script };
}

function validateBashSegment(tokens, seg, isClientError, repoRoot, cwdRel = '', requireExistingTargets = false) {
  const scriptRe = isClientError ? CLIENT_ERROR_BASH_SCRIPT_RE : ALLOWED_BASH_SCRIPT_RE;
  const script = tokens[1];
  const effectiveScript = resolveEffectivePath(cwdRel, script ?? '');
  if (!script || !scriptRe.test(effectiveScript)) {
    return { ok: false, reason: `bash script not in strict allowlist: ${seg}` };
  }
  if (
    (effectiveScript.startsWith('guard/') || requireExistingTargets) &&
    !isExistingRepoFile(repoRoot, effectiveScript)
  ) {
    return { ok: false, reason: `bash script does not exist in repository: ${effectiveScript}` };
  }
  if (isClientError && tokens.length > 2) {
    return { ok: false, reason: `client-error bash accept does not allow extra arguments: ${seg}` };
  }
  // guard/scan.sh treats unknown flag tokens (e.g. --all) as nonexistent paths and silently exits 0.
  // Reject any flag or nonexistent file path passed to guard/scan.sh so accept cannot be gamed as a no-op.
  if (effectiveScript === 'guard/scan.sh') {
    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.startsWith('-') || tok.startsWith('/')) {
        return { ok: false, reason: `guard/scan.sh does not accept flag or absolute path argument: ${tok}` };
      }
      const effectiveTarget = resolveEffectivePath(cwdRel, tok);
      if (!isExistingRepoFile(repoRoot, effectiveTarget)) {
        return { ok: false, reason: `guard/scan.sh argument is not an existing repo file path: ${effectiveTarget}` };
      }
    }
    return { ok: true, isRealExec: true };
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

function validateNpxSegment(tokens, seg, isClientError, repoRoot, cwdRel = '', requireExistingTargets = false) {
  if (isClientError) return { ok: false, reason: `npx is not allowed in client-error accept: ${seg}` };
  let i = 1;
  let prefixVal = '';
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (tokens[i] === '--no-install') {
      i += 1;
    } else if (tokens[i] === '--prefix') {
      if (!ALLOWED_NPM_PREFIXES.has(tokens[i + 1])) {
        return { ok: false, reason: `npx --prefix not in allowlist: ${seg}` };
      }
      prefixVal = tokens[i + 1];
      i += 2;
    } else {
      return { ok: false, reason: `npx flag not allowed: ${tokens[i]}` };
    }
  }
  const bin = tokens[i];
  if (!bin || !ALLOWED_NPX_BINS.has(bin)) {
    return { ok: false, reason: `npx binary not in verification allowlist: ${seg}` };
  }
  const effectiveBaseDir = prefixVal ? resolveEffectivePath(cwdRel, prefixVal) : cwdRel;
  const baseRoot = effectiveBaseDir ? resolve(repoRoot, effectiveBaseDir) : repoRoot;
  let pendingValFlag = '';
  for (let j = i + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (pendingValFlag) {
      if (tok.startsWith('-') || !SAFE_TOKEN_RE.test(tok)) {
        return { ok: false, reason: `npx ${bin} flag ${pendingValFlag} requires a non-flag value: ${tok}` };
      }
      pendingValFlag = '';
      continue;
    }
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flagHead = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      if (!ALLOWED_NPX_FLAGS.has(flagHead)) {
        return { ok: false, reason: `npx ${bin} flag not allowed: ${tok}` };
      }
      if (eqIdx >= 0) {
        const inlineVal = tok.slice(eqIdx + 1);
        if (!inlineVal || inlineVal.startsWith('-') || !SAFE_TOKEN_RE.test(inlineVal)) {
          return { ok: false, reason: `npx ${bin} flag ${flagHead} requires a safe non-flag value: ${tok}` };
        }
      } else if (
        flagHead === '--reporter' ||
        flagHead === '--project' ||
        flagHead === '--grep' ||
        flagHead === '--shard'
      ) {
        pendingValFlag = flagHead;
      }
    } else if (!SAFE_TOKEN_RE.test(tok)) {
      return { ok: false, reason: `npx ${bin} arg rejected: ${tok}` };
    } else if ((bin === 'vitest' || bin === 'playwright') && NPX_TEST_FILE_RE.test(tok)) {
      if (requireExistingTargets && !isExistingRepoFile(baseRoot, tok)) {
        const displayPath = effectiveBaseDir ? `${effectiveBaseDir}/${tok}` : tok;
        return { ok: false, reason: `npx ${bin} test file does not exist in repository: ${displayPath}` };
      }
    }
  }
  if (pendingValFlag) {
    return { ok: false, reason: `npx ${bin} flag ${pendingValFlag} missing required value: ${seg}` };
  }
  return { ok: true, isRealExec: true };
}

function validateCdSegment(tokens, seg, isClientError) {
  if (isClientError) return { ok: false, reason: `cd is not allowed in client-error accept: ${seg}` };
  if (tokens.length !== 2 || !ALLOWED_NPM_PREFIXES.has(tokens[1])) {
    return { ok: false, reason: `cd directory not in allowlist: ${seg}` };
  }
  return { ok: true, isRealExec: false };
}

function validateSsBuildSegment(tokens, seg, isClientError) {
  if (isClientError) return { ok: false, reason: `ss-build is not allowed in client-error accept: ${seg}` };
  if (tokens.length !== 2 || !ALLOWED_SS_BUILD_SUBCMDS.has(tokens[1])) {
    return { ok: false, reason: `ss-build subcommand/args not in strict allowlist: ${seg}` };
  }
  // GHS-07: `ss-build tables` alone is non-executing table generation; must be chained with a real test/runtime check.
  return { ok: true, isRealExec: tokens[1] !== 'tables' };
}

function validateRmCleanSegment(tokens, seg, isClientError) {
  if (isClientError) return { ok: false, reason: `rm is not allowed in client-error accept: ${seg}` };
  if (tokens.length < 3 || tokens[1] !== '-rf') {
    return { ok: false, reason: `rm restricted to 'rm -rf lift/out-app/b2d-src lift/out-app/gen': ${seg}` };
  }
  for (let i = 2; i < tokens.length; i += 1) {
    if (!ALLOWED_RM_BUILD_CACHE_PATHS.has(tokens[i])) {
      return { ok: false, reason: `rm target path not in strict build-cache allowlist: ${tokens[i]}` };
    }
  }
  return { ok: true, isRealExec: false };
}

function validateAcceptSegment(
  seg,
  { isClientError = false, repoRoot = DEFAULT_REPO_ROOT, cwdRel = '', requireExistingTargets = false } = {},
) {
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
  const isBoundedRmClean = tokens[0] === 'rm' && !isClientError;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const lower = tok.toLowerCase();
    const flagHead = lower.split('=')[0];
    if (FINDINGS_PATH_RE.test(tok)) {
      return { ok: false, reason: `accept command must not check pm-work/findings/*.md: ${tok}` };
    }
    if (FORBIDDEN_ANYWHERE_BINARIES.has(lower) && !(idx === 0 && isBoundedRmClean)) {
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
  if (head === 'npm') return validateNpmSegment(tokens, seg, isClientError, repoRoot, cwdRel, requireExistingTargets);
  if (head === 'cargo') return validateCargoSegment(tokens, seg, isClientError);
  if (head === 'node') return validateNodeSegment(tokens, seg, isClientError, repoRoot, cwdRel, requireExistingTargets);
  if (head === 'bash') return validateBashSegment(tokens, seg, isClientError, repoRoot, cwdRel, requireExistingTargets);
  if (head === 'npx') return validateNpxSegment(tokens, seg, isClientError, repoRoot, cwdRel, requireExistingTargets);
  if (head === 'cd') return { ...validateCdSegment(tokens, seg, isClientError), nextCwdRel: tokens[1] };
  if (head === 'rm') return validateRmCleanSegment(tokens, seg, isClientError);
  if (ALLOWED_SS_BUILD_HEADS.has(head)) return validateSsBuildSegment(tokens, seg, isClientError);
  return { ok: false, reason: `accept command binary "${head}" is not in strict verification allowlist` };
}

export function validateAcceptCommand(
  cmd = '',
  { source = 'default', repoRoot = DEFAULT_REPO_ROOT, requireExistingTargets = false } = {},
) {
  const isClientError = source === 'client-error';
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
  let cwdRel = '';
  for (const segRaw of segments) {
    const seg = segRaw.trim();
    if (!seg) {
      return { ok: false, reason: 'accept command contains empty && segment' };
    }
    const check = validateAcceptSegment(seg, { isClientError, repoRoot, cwdRel, requireExistingTargets });
    if (!check.ok) return { ok: false, reason: check.reason };
    if (check.nextCwdRel) {
      if (cwdRel) {
        return { ok: false, reason: `accept command allows at most one cd segment: ${seg}` };
      }
      cwdRel = check.nextCwdRel;
    }
    if (check.isRealExec) realExecCount += 1;
  }
  if (realExecCount === 0) {
    return { ok: false, reason: 'accept command has no real verification command' };
  }
  return { ok: true, reason: '' };
}

export function parseAndValidateTaskAccept(body = '', opts = {}) {
  const extracted = extractSingleAcceptCommand(body);
  if (!extracted.ok) return extracted;
  const check = validateAcceptCommand(extracted.cmd, opts);
  if (!check.ok) return { ok: false, cmd: extracted.cmd, reason: check.reason };
  return { ok: true, cmd: extracted.cmd, reason: '' };
}

function main(argv) {
  let source = 'default';
  let requireExistingTargets = false;
  let repoRoot = DEFAULT_REPO_ROOT;
  let cmdIndex = -1;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cmd') {
      cmdIndex = i;
      break;
    }
    if (a === '--client-error') {
      source = 'client-error';
    } else if (a === '--require-existing') {
      requireExistingTargets = true;
    } else if (a === '--repo-root') {
      const next = argv[i + 1];
      if (!next || !existsSync(next) || !statSync(next).isDirectory()) {
        process.stderr.write(
          `task-accept: --repo-root must be an existing directory (got ${JSON.stringify(next ?? '')})\n`,
        );
        return 2;
      }
      repoRoot = resolve(next);
      i += 1;
    } else {
      process.stderr.write(
        'usage: task-accept.mjs [--client-error] [--require-existing] [--repo-root DIR] [--cmd COMMAND] (or pass task markdown on stdin)\n',
      );
      return 2;
    }
  }
  const opts = { source, repoRoot, requireExistingTargets };
  if (cmdIndex >= 0) {
    const cmd = argv.slice(cmdIndex + 1).join(' ');
    const res = validateAcceptCommand(cmd, opts);
    if (!res.ok) {
      process.stderr.write(`task-accept: ${res.reason}\n`);
      return 1;
    }
    process.stdout.write(`accept: ${cmd.trim()}\n`);
    return 0;
  }
  const stdin = readFileSync(0, 'utf8');
  const res = parseAndValidateTaskAccept(stdin, opts);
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
