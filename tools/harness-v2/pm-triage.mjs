#!/usr/bin/env node
// tools/harness-v2/pm-triage.mjs collect-open | collect-decompose | precheck | build-prompt | validate | apply
// Event-driven Actions PM issue-filing controller (zero schedule, zero sticky session).
// Enforces hard anti-runaway caps, Japanese-safe duplicate suppression, non-trivial single-line
// ```accept validation, proactive hot-file serialization, live pre-create budget re-checks,
// and Project #3 placement (Ready when unblocked per L-039(6), Backlog when blocked).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_BOT_LOGIN } from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, TRUSTED_OPERATOR_LOGINS, WORKER_BOT_LOGIN } from './constants.mjs';
import { LEGACY_FL_NAME_RE } from './diff-review.mjs';
import { extractJsonBlock } from './llm-review.mjs';
import { normalizeGraphqlAuthorLogin } from './reconcile.mjs';

export const PM_MARKER = '<!-- harness-v2:pm-triage -->';
export const PM_DECOMPOSED_MARKER_PREFIX = '<!-- harness-v2:pm-decomposed';
export const PM_REPLENISHED_MARKER_PREFIX = '<!-- harness-v2:pm-replenished';
export const CIRCUIT_BREAKER_MARKER = '<!-- harness-v2:circuit-breaker -->';
export const MAX_ISSUES_PER_RUN = 2;
export const MAX_OPEN_TASKS = 8;
export const MAX_OPEN_TASKS_HARD = 12;
export const MAX_PM_ISSUES_24H = 4;
export const MAX_DECOMPOSE_PER_ISSUE = 1;
export const MAX_ISSUES_PER_DECOMPOSE = 1;
export const MAX_OPEN_TASKS_DECOMPOSE = 12;
export const MAX_PM_ISSUES_24H_DECOMPOSE = 6;
export const CLOSED_DEDUP_WINDOW = 100;
export const TITLE_DUP_THRESHOLD = 0.65;
export const HIGH_TITLE_DUP_THRESHOLD = 0.82;
export const COMPOSITE_DUP_THRESHOLD = 0.7;
export const MAX_PLAN_CHARS = 40000;
export const MAX_INSTRUCTIONS_CHARS = 16000;
export const VALID_SIZES = ['M', 'L', 'XL'];
export const SHARED_HOT_FILES = [
  'worker.ts',
  'render-worker.ts',
  'desk-gl.ts',
  'ss_thread.c',
  'ss_desk.c',
  'plugins.rs',
];
export const PROJECT_ORG = 'signature-studio';
export const PROJECT_NUMBER = 3;

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD_OUTPUT_PREFIXES = ['lift/out-app', 'lift/target', 'app/dist'];
const PLANNED_PLUGIN_FILE_RE =
  /^lift\/plugins\/([a-z0-9][a-z0-9-]*)\/(?:plugin\.tsv|data\.tsv|seeds\.tsv|rva-tables\.txt)$/;
const MAX_DECOMPOSE_BODY_CHARS = 8000;
const MAX_DECOMPOSE_COMMENTS_CHARS = 12000;
const MAX_TRANSITIVE_DEPENDENTS = 50;

const GLOBAL_LEGACY_FL_RE = new RegExp(LEGACY_FL_NAME_RE.source, `${LEGACY_FL_NAME_RE.flags.replace(/g/g, '')}g`);
const LINKED_ISSUE_BODY_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/gi;
const AGENT_ISSUE_BRANCH_RE = /^agent\/issue-\d+$/;
const REPO_PATH_RE =
  /(?:^|[^\w./-])((?:app|lift|ci|tools|guard|spec|pm-work|inputs|docs|\.github)\/[A-Za-z0-9_./*{},-]+)/g;
const NOOP_SEGMENT_RE = /^(?:true|:|echo(?:\s|$).*|printf(?:\s|$).*|ls(?:\s|$).*|pwd|date|whoami|exit\s+0)$/i;
const EARLY_ZERO_EXIT_RE = /^(?:(?:exit|return)\s+0(?:\s|$)|exit$|exec\s+(?:true|:|echo|printf|ls)(?:\s|$))/i;
const SET_PIPEFAIL_RE = /^set\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;
const NOOP_PIPE_SINK_RE = /^(?:true|:|cat(?:\s|$).*|head(?:\s|$).*|tail(?:\s|$).*|wc(?:\s|$).*|echo(?:\s|$).*|printf(?:\s|$).*|tee(?:\s|$).*)$/i;
const EXPLICIT_FAIL_RE = /^(?:false|exit\s+(?:[1-9]\d*|\$\?))(?:\s|$)/;
const REAL_VERIFY_SEGMENT_RE =
  /^(?:node\s+--test\b|(?:node|bash|sh)\s+(?:\.\/)?(?:tools|guard|spec)\/\S+|(?:\.\/)?(?:tools|guard|spec)\/\S+|npm\s+(?:(?:--prefix\s+\S+|-C\s+\S+)\s+)*(?:test\b|run\s+(?:test|build|lint|fmt|check|typecheck|type-check|e2e)(?:[:._-][A-Za-z0-9._-]+)?\b)|cargo\s+(?:(?:--manifest-path(?:=|\s+)\S+|--locked|--release|--offline|--frozen|--quiet|-q|--verbose|-v|-p\s+\S+|--package(?:=|\s+)\S+)\s+)*(?:test|build|check|clippy|fmt|run)\b|(?:(?:\.\/)?lift\/target\/(?:release|debug)\/)?ss-build\s+[a-z]|(?:(?:npx\s+(?:(?:--no-install|--yes|-y|--prefix\s+\S+)\s+)*|(?:\.\/)?node_modules\/\.bin\/))?(?:vitest|tsc|oxlint|oxfmt|playwright)\b)/;
const WAVE_ORDINAL_RE = /(?:第\s*(\d+)\s*(?:段|波|弾|段階|フェーズ|部|章)|\b(?:wave|phase|stage|batch|part|round)\s*[-#]?\s*(\d+)\b)/gi;

export function sanitizePromptLegacyTokens(text = '') {
  let out = String(text ?? '');
  if (!out) return '';
  for (let pass = 0; pass < 5 && LEGACY_FL_NAME_RE.test(out); pass++) {
    const next = out.replace(GLOBAL_LEGACY_FL_RE, (match) => {
      let lead = '';
      let core = match;
      if (core.length > 1 && /[^A-Za-z0-9_]/.test(core[0]) && LEGACY_FL_NAME_RE.test(core.slice(1))) {
        lead = core[0];
        core = core.slice(1);
      }
      let trail = '';
      if (core.length > 1 && /[^A-Za-z0-9_]/.test(core[core.length - 1]) && LEGACY_FL_NAME_RE.test(core.slice(0, -1))) {
        trail = core[core.length - 1];
      }
      return `${lead}[retired-legacy-name]${trail}`;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

const Q_OPEN_ISSUES = `
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        createdAt
        blockedBy(first: 20) {
          pageInfo { hasNextPage }
          nodes { number state }
        }
        comments(last: 100) {
          pageInfo { hasPreviousPage }
          nodes {
            author { __typename login }
            body
            createdAt
          }
        }
      }
    }
  }
}
`;
const Q_PROJECT =
  'query($login: String!, $number: Int!) { organization(login: $login) { projectV2(number: $number) { id fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } } } } }';
const M_ADD =
  'mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }';
const M_SET =
  'mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }';

export function selectInitialProjectStatus(opts) {
  if (!opts || !Array.isArray(opts.blockedBy) || opts.blockedBy.length > 0) return 'Backlog';
  return 'Ready';
}

export function attachLiveOpenBlockers(blockerNums = [], fetchBlocker, attachBlocker) {
  const openBlockers = [];
  for (const blockerNum of blockerNums ?? []) {
    const blocker = fetchBlocker(blockerNum);
    if (!blocker?.id) continue;
    attachBlocker(blocker.id);
    if (blocker.state === 'open') openBlockers.push(blockerNum);
  }
  return openBlockers;
}

export function shouldPromoteAfterBacklogWrite(openBlockers = [], fetchBlocker) {
  if (!Array.isArray(openBlockers) || openBlockers.length === 0) return false;
  return openBlockers.every((blockerNum) => fetchBlocker(blockerNum)?.state === 'closed');
}

export function prHasLinkedIssue(pr = null, repo = 'signature-studio/signature-studio') {
  if (!pr || typeof pr !== 'object') return false;
  if (Number(pr.closingIssuesCount ?? 0) > 0) return true;
  const headRef = String(pr.headRef ?? pr.head?.ref ?? pr.headRefName ?? '').trim();
  if (AGENT_ISSUE_BRANCH_RE.test(headRef)) return true;
  const targetRepo = String(pr.repo ?? repo ?? '').trim().toLowerCase();
  const body = String(pr.body ?? '');
  for (const m of body.matchAll(LINKED_ISSUE_BODY_RE)) {
    const refRepo = m[1] ? m[1].toLowerCase() : '';
    if (!refRepo || (targetRepo && refRepo === targetRepo)) return true;
  }
  return false;
}

export function extractSingleAcceptCommand(body = '') {
  const lines = String(body).replace(/\r/g, '').split('\n');
  const fence = /^```accept[ \t]*$/;
  const close = /^```[ \t]*$/;
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fence.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    blocks.push(j < lines.length ? lines.slice(i + 1, j) : null);
    i = j;
  }
  if (blocks.length !== 1 || blocks[0] === null) return null;
  const cmds = blocks[0].map((l) => l.trim()).filter(Boolean);
  return cmds.length === 1 ? cmds[0] : null;
}

function unwrapOuterGroup(text = '') {
  let s = String(text ?? '').trim();
  for (;;) {
    if (s.length < 2) break;
    const open = s[0];
    const close = open === '(' ? ')' : open === '{' ? '}' : null;
    if (!close || s[s.length - 1] !== close) break;
    let depth = 0;
    let quote = null;
    let escape = false;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\' && quote !== "'") {
        escape = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelStatements(cmd = '') {
  const s = unwrapOuterGroup(cmd);
  const stmts = [];
  let cur = '';
  let quote = null;
  let escape = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let blockDepth = 0;
  let word = '';
  const flushWord = () => {
    if (!word) return;
    if (word === 'for' || word === 'while' || word === 'until' || word === 'if' || word === 'case') blockDepth++;
    else if ((word === 'done' || word === 'fi' || word === 'esac') && blockDepth > 0) blockDepth--;
    word = '';
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      flushWord();
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      flushWord();
      quote = ch;
      cur += ch;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      word += ch;
      cur += ch;
      continue;
    }
    flushWord();
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === ';' && parenDepth === 0 && braceDepth === 0 && blockDepth === 0) {
      if (cur.trim()) stmts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  flushWord();
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

function splitShellSegments(cmd = '') {
  const segments = [];
  let cur = '';
  let prevOp = '';
  let quote = null;
  let escape = false;
  let parenDepth = 0;
  let braceDepth = 0;
  const push = (nextOp) => {
    const text = cur.trim();
    if (text) segments.push({ op: prevOp, text });
    cur = '';
    prevOp = nextOp;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      cur += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      cur += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      cur += ch;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth--;
      cur += ch;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        push(cmd.slice(i, i + 2));
        i++;
        continue;
      }
      if (ch === ';' || ch === '|') {
        push(ch);
        continue;
      }
    }
    cur += ch;
  }
  push('');
  return segments;
}

function hasUnquotedBackgroundOperator(cmd = '') {
  let quote = null;
  let escape = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== '&') continue;
    const prev = cmd[i - 1] ?? '';
    const next = cmd[i + 1] ?? '';
    if (next === '&') {
      i++;
      continue;
    }
    if (prev === '>' || prev === '<' || next === '>') continue;
    return true;
  }
  return false;
}

function stripSegmentPreamble(segment = '') {
  let s = unwrapOuterGroup(segment);
  for (;;) {
    const unwrapped = unwrapOuterGroup(s);
    if (unwrapped !== s) {
      s = unwrapped;
      continue;
    }
    const kw = /^do\b\s*/.exec(s);
    if (kw) {
      s = s.slice(kw[0].length);
      continue;
    }
    const env = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.exec(s);
    if (env) {
      s = s.slice(env[0].length);
      continue;
    }
    break;
  }
  return s.replace(/[;)}]+$/g, '').trim();
}

function isExplicitFailFallback(segment = '') {
  const innerStmts = splitTopLevelStatements(segment);
  if (innerStmts.length === 0) return false;
  const tail = stripSegmentPreamble(innerStmts[innerStmts.length - 1]);
  return EXPLICIT_FAIL_RE.test(tail);
}

function inspectStatementSegments(stmt = '', initialPipefail = false) {
  const segments = splitShellSegments(unwrapOuterGroup(stmt));
  let hasRealVerification = false;
  let verifiedBeforeLoop = false;
  let inLoop = false;
  let pipefail = initialPipefail;
  let lastMeaningful = null;
  for (const seg of segments) {
    const trimmed = seg.text.trim();
    const rawCore = stripSegmentPreamble(trimmed);
    if (!rawCore || rawCore === 'done' || rawCore === 'fi' || rawCore === 'esac') {
      if (rawCore === 'done') inLoop = false;
      continue;
    }
    if (SET_PIPEFAIL_RE.test(rawCore)) {
      pipefail = true;
      lastMeaningful = { op: seg.op, core: rawCore };
      continue;
    }
    if (/^!\s*/.test(rawCore)) {
      return { ok: false, reason: `accept command negates exit status with "!" (${rawCore.slice(0, 60)})` };
    }
    if (EARLY_ZERO_EXIT_RE.test(rawCore)) {
      return { ok: false, reason: `accept command exits early with "${rawCore}"` };
    }
    if (/^(?:if|elif|else|then|while|until)\b/.test(rawCore)) {
      return { ok: false, reason: `accept command uses conditional branch "${rawCore.slice(0, 40)}" that can skip verification` };
    }
    if (/^for\b/.test(rawCore)) {
      if (hasRealVerification) verifiedBeforeLoop = true;
      inLoop = true;
      continue;
    }
    if (seg.op === ';') {
      hasRealVerification = verifiedBeforeLoop;
    }
    if (seg.op === '||') {
      if (!isExplicitFailFallback(trimmed)) {
        return { ok: false, reason: `accept command masks failures with non-failing fallback "|| ${rawCore}"` };
      }
      continue;
    }
    if (seg.op === '|') {
      if (!pipefail) {
        return { ok: false, reason: `accept command uses unquoted pipe "| ${rawCore.slice(0, 40)}" without "set -o pipefail"` };
      }
      if (NOOP_PIPE_SINK_RE.test(rawCore)) {
        return { ok: false, reason: `accept command pipes into trivial sink "| ${rawCore}"` };
      }
    }
    const unwrapped = unwrapOuterGroup(trimmed);
    if (unwrapped !== trimmed) {
      const innerStmts = splitTopLevelStatements(unwrapped);
      let innerFinal = null;
      let innerPipefail = pipefail;
      for (const innerStmt of innerStmts) {
        const innerRes = inspectStatementSegments(innerStmt, innerPipefail);
        if (!innerRes.ok) return innerRes;
        innerFinal = innerRes;
        innerPipefail = innerRes.pipefail;
      }
      if (innerFinal?.hasRealVerification) hasRealVerification = true;
      lastMeaningful = { op: seg.op, core: innerFinal?.lastCore ?? rawCore };
      continue;
    }
    if (REAL_VERIFY_SEGMENT_RE.test(rawCore)) hasRealVerification = true;
    lastMeaningful = { op: seg.op, core: rawCore };
    if (!inLoop && hasRealVerification) verifiedBeforeLoop = false;
  }
  return { ok: true, hasRealVerification, pipefail, lastCore: lastMeaningful?.core ?? '', lastOp: lastMeaningful?.op ?? '' };
}

export function validateAcceptCommand(cmd = '') {
  const raw = String(cmd ?? '').trim();
  if (!raw || raw.startsWith('#')) {
    return { ok: false, reason: 'accept command is empty or comment-only' };
  }
  if (hasUnquotedBackgroundOperator(raw)) {
    return { ok: false, reason: 'accept command backgrounds a job with "&"' };
  }
  const stmts = splitTopLevelStatements(raw);
  if (stmts.length === 0) {
    return { ok: false, reason: 'accept command is empty' };
  }
  let finalCheck = null;
  let pipefail = false;
  for (const stmt of stmts) {
    const res = inspectStatementSegments(stmt, pipefail);
    if (!res.ok) return res;
    finalCheck = res;
    pipefail = res.pipefail;
  }
  if (!finalCheck || !finalCheck.lastCore) {
    return { ok: false, reason: 'accept command is empty' };
  }
  if (finalCheck.lastOp === '' && NOOP_SEGMENT_RE.test(finalCheck.lastCore)) {
    return { ok: false, reason: `accept command ends with trivial no-op "${finalCheck.lastCore}"` };
  }
  if (!finalCheck.hasRealVerification) {
    return {
      ok: false,
      reason: 'accept command is trivial/no-op (final command chain must execute a real build, test, guard, measure, or probe command)',
    };
  }
  return { ok: true };
}

export function normalizeDedupText(text = '') {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function charNgrams(text = '') {
  const norm = normalizeDedupText(text);
  const grams = new Set();
  if (!norm) return grams;
  if (norm.length < 2) {
    grams.add(norm);
    return grams;
  }
  for (let i = 0; i <= norm.length - 2; i++) grams.add(`2:${norm.slice(i, i + 2)}`);
  for (let i = 0; i <= norm.length - 3; i++) grams.add(`3:${norm.slice(i, i + 3)}`);
  return grams;
}

function setDice(sa, sb) {
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const tok of sa) if (sb.has(tok)) common++;
  return (2 * common) / (sa.size + sb.size);
}

function setJaccard(sa, sb) {
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const tok of sa) if (sb.has(tok)) common++;
  return common / (sa.size + sb.size - common);
}

export function ngramDice(a = '', b = '') {
  return setDice(charNgrams(a), charNgrams(b));
}

export function ngramJaccard(a = '', b = '') {
  return setJaccard(charNgrams(a), charNgrams(b));
}

function expandBracePath(rawPath) {
  const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(rawPath);
  if (!m) return [rawPath];
  return m[2]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `${m[1]}${part}${m[3]}`);
}

export function extractRawReferencedPaths(text = '') {
  const out = new Set();
  const src = String(text ?? '');
  for (const match of src.matchAll(REPO_PATH_RE)) {
    const cleaned = match[1].replace(/[.,;:)\]'"`]+$/g, '');
    if (cleaned.length < 4) continue;
    for (const expanded of expandBracePath(cleaned)) {
      const normalized = expanded.replace(/\/+$/, '');
      if (normalized.length >= 4) out.add(normalized);
    }
  }
  return [...out].sort();
}

export function extractReferencedPaths(text = '') {
  return [...new Set(extractRawReferencedPaths(text).map((p) => p.toLowerCase()))].sort();
}

function loadKnownPluginSlugs(root) {
  const tsvPath = resolve(root, 'inputs/plugin-classes.tsv');
  if (!existsSync(tsvPath)) return new Set();
  const slugs = new Set();
  for (const line of readFileSync(tsvPath, 'utf8').split(/\r?\n/).slice(1)) {
    const guestPath = line.split('\t')[0]?.trim();
    if (!guestPath) continue;
    const folder = guestPath.split('\\')[3];
    if (!folder) continue;
    const slug = folder
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    if (slug) slugs.add(slug);
  }
  return slugs;
}

export function validateReferencedRepoPaths(
  candidate = {},
  repoRoot = DEFAULT_REPO_ROOT,
  { requireAtLeastOne = true } = {},
) {
  const root = resolve(repoRoot);
  const rawPaths = extractRawReferencedPaths(`${candidate?.title ?? ''}\n${candidate?.body ?? ''}`);
  if (rawPaths.length === 0) {
    if (!requireAtLeastOne) {
      return { ok: true, invalidPaths: [], existingPaths: [] };
    }
    return {
      ok: false,
      reason: 'issue must reference at least one concrete repository file path',
      invalidPaths: [],
      existingPaths: [],
    };
  }
  const pluginsRoot = resolve(root, 'lift/plugins');
  const hasPluginsRoot = existsSync(pluginsRoot) && statSync(pluginsRoot).isDirectory();
  let knownPluginSlugs = null;
  const invalidPaths = [];
  const existingPaths = [];
  for (const rawPath of rawPaths) {
    const segments = rawPath.split('/');
    if (rawPath.startsWith('/') || segments.some((s) => s === '..' || s === '')) {
      invalidPaths.push(`${rawPath} (invalid path traversal)`);
      continue;
    }
    if (BUILD_OUTPUT_PREFIXES.some((prefix) => rawPath === prefix || rawPath.startsWith(`${prefix}/`))) {
      continue;
    }
    if (rawPath.includes('*')) {
      const wildIdx = segments.findIndex((s) => s.includes('*'));
      const staticPrefix = segments.slice(0, wildIdx).join('/');
      if (!staticPrefix) {
        invalidPaths.push(`${rawPath} (missing static directory prefix)`);
        continue;
      }
      const absPrefix = resolve(root, staticPrefix);
      const relPrefix = relative(root, absPrefix);
      if (relPrefix.startsWith('..') || !existsSync(absPrefix) || !statSync(absPrefix).isDirectory()) {
        invalidPaths.push(`${rawPath} (glob prefix "${staticPrefix}" does not exist)`);
        continue;
      }
      existingPaths.push(rawPath);
      continue;
    }
    const absPath = resolve(root, rawPath);
    const relPath = relative(root, absPath);
    if (relPath.startsWith('..')) {
      invalidPaths.push(`${rawPath} (escapes repository root)`);
      continue;
    }
    if (existsSync(absPath)) {
      existingPaths.push(rawPath);
      continue;
    }
    const plannedPluginMatch = hasPluginsRoot ? PLANNED_PLUGIN_FILE_RE.exec(rawPath) : null;
    if (plannedPluginMatch) {
      knownPluginSlugs ??= loadKnownPluginSlugs(root);
      if (knownPluginSlugs.has(plannedPluginMatch[1])) {
        continue;
      }
    }
    const parentDir = dirname(absPath);
    const relParent = relative(root, parentDir);
    if (!relParent || relParent.startsWith('..') || !existsSync(parentDir) || !statSync(parentDir).isDirectory()) {
      invalidPaths.push(`${rawPath} (file and parent directory "${dirname(rawPath)}" do not exist)`);
    }
  }
  if (invalidPaths.length > 0) {
    return {
      ok: false,
      reason: `issue references non-existent repo path(s): ${invalidPaths.join(', ')}`,
      invalidPaths,
      existingPaths,
    };
  }
  if (requireAtLeastOne && existingPaths.length === 0) {
    return {
      ok: false,
      reason: 'issue must reference at least one existing repository file or directory',
      invalidPaths: [],
      existingPaths: [],
    };
  }
  return { ok: true, invalidPaths: [], existingPaths };
}

function isTrustedIssueAuthor(user) {
  if (!user || typeof user.login !== 'string') return false;
  if (user.type === 'User') return TRUSTED_OPERATOR_LOGINS.has(user.login);
  return user.type === 'Bot' && user.login === WORKER_BOT_LOGIN;
}

const NON_SUBSTANTIVE_BREAKER_RE =
  /infra\/open-pr failures|merge-conflict retries|ci[- ]failure retries|unblocked-retry limit|already tripped in current cycle|unmerged PR closures|pr-review failure rerun/i;

export function isSubstantiveBreakerComment(comment) {
  if (!comment || typeof comment !== 'object') return false;
  if (comment.user?.type !== 'Bot' || comment.user?.login !== WORKER_BOT_LOGIN) return false;
  const body = String(comment.body ?? '').trim();
  return body.startsWith(CIRCUIT_BREAKER_MARKER) && !NON_SUBSTANTIVE_BREAKER_RE.test(body);
}

export function deriveCircuitBreakerState(comments = []) {
  if (!Array.isArray(comments)) return 'unknown';
  let state = 'unknown';
  for (const c of comments) {
    const type = String(c?.user?.type ?? '');
    const login = String(c?.user?.login ?? '');
    const body = String(c?.body ?? '').trim();
    if (type === 'Bot') {
      if (login === BRIDGE_BOT_LOGIN) {
        if (body.startsWith(CIRCUIT_BREAKER_MARKER)) {
          state = 'active';
        } else if (body.startsWith('<!-- project-bridge:run')) {
          state = 'cleared';
        }
      } else if (login === WORKER_BOT_LOGIN) {
        if (body.startsWith(CIRCUIT_BREAKER_MARKER)) {
          state = 'active';
        } else if (body.startsWith('<!-- harness-v2:status:in-progress')) {
          state = 'cleared';
        }
      }
    } else if (type === 'User' && TRUSTED_OPERATOR_LOGINS.has(login)) {
      state = 'cleared';
    }
  }
  return state;
}

export function hasActiveCircuitBreaker(comments = []) {
  return deriveCircuitBreakerState(comments) === 'active';
}

export function hasActiveSubstantiveBreaker(comments = []) {
  if (!Array.isArray(comments)) return false;
  let active = false;
  for (const c of comments) {
    if (c?.user?.type !== 'Bot') continue;
    const login = String(c.user?.login ?? '');
    const body = String(c?.body ?? '').trim();
    if (login === BRIDGE_BOT_LOGIN && (body.startsWith('<!-- project-bridge:run') || body.startsWith(CIRCUIT_BREAKER_MARKER))) {
      active = false;
    } else if (login === WORKER_BOT_LOGIN) {
      if (body.startsWith('<!-- harness-v2:status:in-progress')) {
        active = false;
      } else if (body.startsWith(CIRCUIT_BREAKER_MARKER)) {
        active = !NON_SUBSTANTIVE_BREAKER_RE.test(body);
      }
    }
  }
  return active;
}

export function countPmDecomposedComments(comments = []) {
  if (!Array.isArray(comments)) return 0;
  let count = 0;
  for (const c of comments) {
    if (c?.user?.type !== 'Bot' || c?.user?.login !== WORKER_BOT_LOGIN) continue;
    const body = String(c?.body ?? '');
    if (body.includes(PM_DECOMPOSED_MARKER_PREFIX) || body.includes(PM_REPLENISHED_MARKER_PREFIX)) count++;
  }
  return count;
}

export function inferHotFiles(issue = {}) {
  const combined = `${issue?.title ?? ''}\n${issue?.body ?? ''}`;
  const paths = extractReferencedPaths(combined);
  const hot = new Set();
  const haystack = `${combined}\n${paths.join('\n')}`;
  for (const file of SHARED_HOT_FILES) {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, 'i');
    if (re.test(haystack)) hot.add(file);
  }
  return { hotFiles: [...hot], referencedPaths: paths };
}

function toIssueEntry(item) {
  if (typeof item === 'string') return { title: item, body: '' };
  return { title: String(item?.title ?? ''), body: String(item?.body ?? '') };
}

export function extractWaveOrdinals(title = '') {
  const norm = String(title ?? '').normalize('NFKC');
  const out = new Set();
  for (const match of norm.matchAll(WAVE_ORDINAL_RE)) {
    const n = Number(match[1] ?? match[2]);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

function hasDisjointWaveOrdinals(titleA, titleB) {
  const oa = extractWaveOrdinals(titleA);
  const ob = extractWaveOrdinals(titleB);
  if (oa.length > 0 && ob.length > 0) {
    const sb = new Set(ob);
    return !oa.some((n) => sb.has(n));
  }
  // Treat an explicit sequential follow-up wave (>= 2, e.g. "第 2 段" / "Wave 2") as distinct from an unnumbered Wave-1 title
  if (oa.length > 0 && ob.length === 0) return oa.some((n) => n >= 2);
  if (ob.length > 0 && oa.length === 0) return ob.some((n) => n >= 2);
  return false;
}

const GENERIC_TITLE_SUBJECT_TOKENS = new Set([
  'wasm',
  'dll',
  'x64',
  'ui',
  'api',
  'e2e',
  'ci',
  'pr',
  'v2',
  'ok',
  'fix',
  'add',
  'task',
  '0',
  '1',
]);

function extractTitleSubjectTokens(title = '') {
  const cleaned = String(title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(WAVE_ORDINAL_RE, ' ')
    .replace(/\b(?:c-\d+|p[123]|l-\d+)\b/g, ' ');
  const tokens = cleaned.match(/[a-z][a-z0-9_.-]*|\b\d+(?:\.\d+)?\b/g) ?? [];
  return new Set(tokens.filter((t) => !GENERIC_TITLE_SUBJECT_TOKENS.has(t)));
}

function hasDistinctTitleSubjects(titleA, titleB) {
  const sa = extractTitleSubjectTokens(titleA);
  const sb = extractTitleSubjectTokens(titleB);
  const onlyA = [...sa].filter((t) => !sb.has(t));
  const onlyB = [...sb].filter((t) => !sa.has(t));
  if (onlyA.length > 0 && onlyB.length > 0) return true;
  const isNum = (t) => /^\d+(?:\.\d+)?$/.test(t);
  const sharedAlpha = [...sa].some((t) => sb.has(t) && /[a-z]/.test(t));
  if (sharedAlpha && (onlyA.some(isNum) || onlyB.some(isNum))) return true;
  return false;
}

export function inferHotFileBlockers(candidate = {}, openIssues = []) {
  const candidateHot = new Set(inferHotFiles(candidate).hotFiles);
  if (candidateHot.size === 0) return [];
  const blockers = new Set();
  for (const issue of openIssues) {
    if (!issue || issue.pull_request) continue;
    const num = Number(issue.number);
    if (!Number.isInteger(num)) continue;
    if (inferHotFiles(issue).hotFiles.some((hf) => candidateHot.has(hf))) {
      blockers.add(num);
    }
  }
  return [...blockers].sort((a, b) => a - b);
}

export function issueSimilarity(a, b) {
  const ea = toIssueEntry(a);
  const eb = toIssueEntry(b);
  const titleScore = ngramDice(ea.title, eb.title);
  const acceptA = extractSingleAcceptCommand(ea.body);
  const acceptB = extractSingleAcceptCommand(eb.body);
  const acceptScore = acceptA && acceptB ? ngramDice(acceptA, acceptB) : null;
  const stripAcceptBlock = (body) => String(body ?? '').replace(/```accept[^\n]*\n[\s\S]*?```/g, ' ');
  const pathsA = extractReferencedPaths(`${ea.title}\n${stripAcceptBlock(ea.body)}`);
  const pathsB = extractReferencedPaths(`${eb.title}\n${stripAcceptBlock(eb.body)}`);
  const pathScore = pathsA.length > 0 && pathsB.length > 0 ? setDice(new Set(pathsA), new Set(pathsB)) : null;

  let weight = 0.6;
  let weightedSum = 0.6 * titleScore;
  if (acceptScore !== null) {
    weight += 0.2;
    weightedSum += 0.2 * acceptScore;
  }
  if (pathScore !== null) {
    weight += 0.2;
    weightedSum += 0.2 * pathScore;
  }
  const compositeScore = weightedSum / weight;
  const disjointOrdinals = hasDisjointWaveOrdinals(ea.title, eb.title);
  const disjointConcretePaths = pathScore !== null && pathScore < 0.25;
  const disjointTargets = disjointConcretePaths || (acceptScore !== null && acceptScore < 0.45);

  const strippedTitleA = String(ea.title ?? '').normalize('NFKC').replace(WAVE_ORDINAL_RE, ' ');
  const strippedTitleB = String(eb.title ?? '').normalize('NFKC').replace(WAVE_ORDINAL_RE, ' ');
  const normStrippedA = normalizeDedupText(strippedTitleA);
  const normStrippedB = normalizeDedupText(strippedTitleB);
  const exactStrippedTitle = Boolean(normStrippedA) && normStrippedA === normStrippedB;
  const bothExplicitOrdinals = extractWaveOrdinals(ea.title).length > 0 && extractWaveOrdinals(eb.title).length > 0;
  const sameAccept = Boolean(acceptA && acceptB && (acceptA === acceptB || (acceptScore !== null && acceptScore >= 0.95)));
  const waveExemption =
    disjointOrdinals &&
    disjointConcretePaths &&
    !sameAccept &&
    (bothExplicitOrdinals || !exactStrippedTitle);

  const effectiveTitleScore = waveExemption ? titleScore : Math.max(titleScore, ngramDice(strippedTitleA, strippedTitleB));
  const exactNormalizedTitle = Boolean(normalizeDedupText(ea.title)) && normalizeDedupText(ea.title) === normalizeDedupText(eb.title);
  const distinctSubjects = hasDistinctTitleSubjects(ea.title, eb.title);
  let isDuplicate = false;
  if (waveExemption) {
    isDuplicate = false;
  } else if (exactNormalizedTitle || (!distinctSubjects && effectiveTitleScore >= HIGH_TITLE_DUP_THRESHOLD)) {
    isDuplicate = true;
  } else if (disjointTargets) {
    isDuplicate = compositeScore >= COMPOSITE_DUP_THRESHOLD;
  } else {
    isDuplicate = effectiveTitleScore >= TITLE_DUP_THRESHOLD || compositeScore >= COMPOSITE_DUP_THRESHOLD;
  }
  return { titleScore, acceptScore, pathScore, compositeScore, disjointOrdinals, isDuplicate };
}

export function checkBudget({
  openIssues = [],
  closedIssues = [],
  recentIssues24h = null,
  triggerPr = null,
  decomposeTarget = null,
  nowMs = Date.now(),
} = {}) {
  const nonPrOpen = openIssues.filter((i) => !i?.pull_request);
  const openTaskCount = nonPrOpen.length;
  const isIssueBlocked = (i) =>
    (Array.isArray(i?.openBlockers) && i.openBlockers.length > 0) || i?.blockedTruncated === true;
  const haltedTaskCount = nonPrOpen.filter((i) => i?.circuitBroken === true).length;
  const blockedTaskCount = nonPrOpen.filter((i) => i?.circuitBroken !== true && isIssueBlocked(i)).length;
  const truncatedCommentsTaskCount = nonPrOpen.filter(
    (i) => i?.circuitBroken !== true && !isIssueBlocked(i) && i?.commentsTruncated === true,
  ).length;
  const activeOpenCount = openTaskCount - haltedTaskCount;
  const runnableOpenCount = Math.max(0, activeOpenCount - blockedTaskCount - truncatedCommentsTaskCount);
  const queueStats = { openTaskCount, activeOpenCount, runnableOpenCount, blockedTaskCount, haltedTaskCount, truncatedCommentsTaskCount };
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const byNumber = new Map();
  const recentPool = Array.isArray(recentIssues24h) ? recentIssues24h : [...openIssues, ...closedIssues];
  for (const item of recentPool) {
    if (!item || item.pull_request) continue;
    const key = item.number ?? `${item.title ?? ''}:${item.created_at ?? ''}`;
    if (!byNumber.has(key)) byNumber.set(key, item);
  }
  let recentPmCount = 0;
  for (const i of byNumber.values()) {
    const created = Date.parse(i.created_at ?? '');
    if (Number.isFinite(created) && created >= cutoff && String(i.body ?? '').includes(PM_MARKER)) {
      recentPmCount++;
    }
  }
  if (decomposeTarget != null) {
    const targetNum = Number(decomposeTarget?.number);
    const denyBreaker = (mode, reason) => ({
      allow: false,
      mode,
      ...(Number.isInteger(targetNum) && targetNum > 0 ? { targetIssue: targetNum } : {}),
      reason,
      ...queueStats,
      recentPmCount,
      remainingSlots: 0,
    });
    if (!Number.isInteger(targetNum) || targetNum <= 0) {
      return denyBreaker('decompose', 'invalid decompose target issue number');
    }
    if (decomposeTarget.pull_request) {
      return denyBreaker('decompose', `issue #${targetNum} is a pull request`);
    }
    if (String(decomposeTarget.state ?? '').toLowerCase() !== 'open') {
      return denyBreaker('decompose', `issue #${targetNum} is not open`);
    }
    const issueType = String(decomposeTarget.issueType ?? decomposeTarget.type?.name ?? '');
    if (issueType !== 'Task') {
      return denyBreaker('decompose', `issue #${targetNum} type is not Task (${issueType || 'none'})`);
    }
    if (decomposeTarget.user !== undefined && !isTrustedIssueAuthor(decomposeTarget.user)) {
      return denyBreaker('decompose', `issue #${targetNum} author is not trusted`);
    }
    if (!Array.isArray(decomposeTarget.comments)) {
      return denyBreaker('decompose', `issue #${targetNum} comments unverified`);
    }
    const hasExplicitBreaker = decomposeTarget.breakerComment !== undefined && decomposeTarget.breakerComment !== null;
    if (hasExplicitBreaker && !isSubstantiveBreakerComment(decomposeTarget.breakerComment)) {
      return denyBreaker('decompose', `issue #${targetNum} trigger comment is not a substantive circuit-breaker from ${WORKER_BOT_LOGIN}`);
    }
    if (!hasActiveSubstantiveBreaker(decomposeTarget.comments)) {
      return denyBreaker('decompose', `issue #${targetNum} has no active substantive circuit-breaker (superseded or infra-only)`);
    }
    const openSlots = Math.max(0, MAX_OPEN_TASKS_DECOMPOSE - openTaskCount);
    const dailySlots = Math.max(0, MAX_PM_ISSUES_24H_DECOMPOSE - recentPmCount);
    const remainingSlots = Math.min(MAX_ISSUES_PER_DECOMPOSE, openSlots, dailySlots);
    const queueConfirmedStarved = runnableOpenCount === 0 && truncatedCommentsTaskCount === 0;

    const priorDecomposes = countPmDecomposedComments(decomposeTarget.comments);
    if (priorDecomposes >= MAX_DECOMPOSE_PER_ISSUE) {
      return denyBreaker('decompose', `issue #${targetNum} already decomposed (${priorDecomposes}/${MAX_DECOMPOSE_PER_ISSUE})`);
    }
    if (!Array.isArray(decomposeTarget.openBlockers)) {
      return denyBreaker('decompose', `issue #${targetNum} blocked_by state unverified`);
    }
    const openBlockerCount = decomposeTarget.openBlockers.filter(
      (b) => String(b?.state ?? 'open').toLowerCase() === 'open',
    ).length;
    if (openBlockerCount > 0) {
      return denyBreaker('decompose', `issue #${targetNum} already has ${openBlockerCount} open blocked_by blocker(s)`);
    }
    if (decomposeTarget.blockingDependentsTruncated === true) {
      return denyBreaker(
        'decompose',
        `issue #${targetNum} blocking dependents graph exceeded safety cap (${MAX_TRANSITIVE_DEPENDENTS}); fail-closed to avoid cycles`,
      );
    }
    if (remainingSlots <= 0) {
      return denyBreaker(
        'decompose',
        `decompose budget cap reached (open=${openTaskCount}/${MAX_OPEN_TASKS_DECOMPOSE}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H_DECOMPOSE})`,
      );
    }
    return {
      allow: true,
      mode: 'decompose',
      canReplenish: queueConfirmedStarved,
      targetIssue: targetNum,
      reason: `decompose budget available for #${targetNum} (open=${openTaskCount}/${MAX_OPEN_TASKS_DECOMPOSE}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H_DECOMPOSE}, runnable=${runnableOpenCount}, maxNew=${remainingSlots})`,
      ...queueStats,
      recentPmCount,
      remainingSlots,
    };
  }
  if (prHasLinkedIssue(triggerPr)) {
    return {
      allow: false,
      reason: 'merged PR has linked issue (handled by issues:closed)',
      ...queueStats,
      recentPmCount,
      remainingSlots: 0,
    };
  }
  const openSlots = Math.min(
    Math.max(0, MAX_OPEN_TASKS - activeOpenCount),
    Math.max(0, MAX_OPEN_TASKS_HARD - openTaskCount),
  );
  const dailySlots = Math.max(0, MAX_PM_ISSUES_24H - recentPmCount);
  const remainingSlots = Math.min(MAX_ISSUES_PER_RUN, openSlots, dailySlots);
  if (remainingSlots <= 0) {
    return {
      allow: false,
      reason: `budget cap reached (open=${activeOpenCount}/${MAX_OPEN_TASKS}, total=${openTaskCount}/${MAX_OPEN_TASKS_HARD}, runnable=${runnableOpenCount}, blocked=${blockedTaskCount}, halted=${haltedTaskCount}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H})`,
      ...queueStats,
      recentPmCount,
      remainingSlots: 0,
    };
  }
  return {
    allow: true,
    reason: `budget available (open=${activeOpenCount}/${MAX_OPEN_TASKS}, total=${openTaskCount}/${MAX_OPEN_TASKS_HARD}, runnable=${runnableOpenCount}, blocked=${blockedTaskCount}, halted=${haltedTaskCount}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H}, maxNew=${remainingSlots})`,
    ...queueStats,
    recentPmCount,
    remainingSlots,
  };
}

export function validatePmPlan(
  rawPlan,
  {
    openIssues = [],
    closedIssues = [],
    openPrs = [],
    recentIssues24h = null,
    triggerPr = null,
    decomposeTarget = null,
    repoRoot = DEFAULT_REPO_ROOT,
    nowMs = Date.now(),
  } = {},
) {
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    return { ok: false, error: 'PM plan must be a JSON object' };
  }
  const isDecompose = decomposeTarget != null;
  const targetNum = isDecompose ? Number(decomposeTarget.number) : null;
  const decomposeMeta = isDecompose && Number.isInteger(targetNum) && targetNum > 0 ? { decomposeTarget: { number: targetNum } } : {};
  const action = String(rawPlan.action ?? '').trim().toLowerCase();
  const reason = String(rawPlan.reason ?? '').trim();
  if (!reason) return { ok: false, error: 'reason must be a non-empty string' };
  if (action === 'noop') {
    return { ok: true, action: 'noop', reason: reason.slice(0, 1000), issues: [], ...decomposeMeta };
  }
  if (action !== 'create') {
    return { ok: false, error: `invalid action: ${JSON.stringify(rawPlan.action)}` };
  }
  const budget = checkBudget({ openIssues, closedIssues, recentIssues24h, triggerPr, decomposeTarget, nowMs });
  if (!budget.allow) {
    return { ok: true, action: 'noop', reason: `suppressed by budget cap: ${budget.reason}`, issues: [], ...decomposeMeta };
  }
  const rawMode = rawPlan.mode === undefined || rawPlan.mode === null ? '' : String(rawPlan.mode).trim().toLowerCase();
  let effectiveMode = 'create';
  if (isDecompose) {
    if (rawMode === 'replenish') {
      if (!budget.canReplenish) {
        return { ok: false, error: 'mode "replenish" is only permitted when runnableOpenCount === 0' };
      }
      effectiveMode = 'replenish';
    } else if (rawMode === '' || rawMode === 'decompose') {
      effectiveMode = 'decompose';
    } else {
      return { ok: false, error: `invalid mode: ${JSON.stringify(rawPlan.mode)}` };
    }
  } else if (rawMode) {
    return { ok: false, error: `mode ${JSON.stringify(rawPlan.mode)} is only permitted on circuit-breaker events` };
  }
  if (!Array.isArray(rawPlan.issues) || rawPlan.issues.length === 0) {
    return { ok: false, error: 'action=create requires a non-empty issues array' };
  }
  if (rawPlan.issues.length > budget.remainingSlots) {
    return { ok: false, error: `proposed ${rawPlan.issues.length} issues exceeds remaining slot limit (${budget.remainingSlots})` };
  }

  const existingEntries = [
    ...openIssues.filter((i) => !i?.pull_request).map((i) => ({ title: String(i.title ?? ''), body: String(i.body ?? '') })),
    ...openPrs.map((p) => ({ title: String(p?.title ?? ''), body: String(p?.body ?? '') })),
    ...closedIssues
      .filter((i) => !i?.pull_request)
      .slice(0, CLOSED_DEDUP_WINDOW)
      .map((i) => ({ title: String(i.title ?? ''), body: String(i.body ?? '') })),
  ];
  const openNonPrIssues = openIssues.filter((i) => !i?.pull_request);
  const isDecomposeLink = effectiveMode === 'decompose';
  const isReplenishMode = effectiveMode === 'replenish';
  const excludedCycleNums = isDecomposeLink
    ? new Set([targetNum, ...(decomposeTarget.blockingDependents ?? []).map(Number).filter(Number.isInteger)])
    : new Set();
  const hotEligibleOpenIssues = isDecomposeLink
    ? openNonPrIssues.filter((i) => !excludedCycleNums.has(Number(i.number)))
    : openNonPrIssues;
  const openIssueNums = new Set(hotEligibleOpenIssues.map((i) => Number(i.number)));

  const validated = [];
  const acceptedEntries = [];
  const rejected = [];
  for (const item of rawPlan.issues) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'issue entry must be an object' };
    const title = String(item.title ?? '').trim();
    const body = String(item.body ?? '').trim();
    const size = String(item.size ?? 'L').trim().toUpperCase();
    if (title.length < 10 || title.length > 160) {
      return { ok: false, error: `issue title length out of bounds (10..160): ${title}` };
    }
    if (!VALID_SIZES.includes(size)) {
      return { ok: false, error: `invalid size ${JSON.stringify(size)}; expected ${VALID_SIZES.join('/')}` };
    }
    const acceptCmd = extractSingleAcceptCommand(body);
    if (!acceptCmd) {
      return { ok: false, error: `issue "${title}" missing valid single-line \`\`\`accept block` };
    }
    const acceptCheck = validateAcceptCommand(acceptCmd);
    if (!acceptCheck.ok) {
      return { ok: false, error: `issue "${title}" rejected: ${acceptCheck.reason}` };
    }
    const legacyHit = LEGACY_FL_NAME_RE.exec(title) ?? LEGACY_FL_NAME_RE.exec(body);
    if (legacyHit || title.includes('[retired-legacy-name]') || body.includes('[retired-legacy-name]')) {
      const token = legacyHit ? legacyHit[0].trim() : '[retired-legacy-name]';
      rejected.push(
        `issue "${title}" contains retired legacy naming (${JSON.stringify(token)}); expected Signature Studio / ss-* naming (L-104)`,
      );
      continue;
    }
    const candidate = { title, body };
    const pathCheck = validateReferencedRepoPaths(candidate, repoRoot, { requireAtLeastOne: isDecompose });
    if (!pathCheck.ok) {
      return { ok: false, error: `issue "${title}" rejected: ${pathCheck.reason}` };
    }
    const duplicate = [...existingEntries, ...acceptedEntries].find((entry) => issueSimilarity(candidate, entry).isDuplicate);
    if (duplicate) {
      rejected.push(`issue "${title}" duplicates existing issue "${duplicate.title}"`);
      continue;
    }
    const explicitBlockedBy = Array.isArray(item.blocked_by)
      ? item.blocked_by.map(Number).filter((n) => Number.isInteger(n) && openIssueNums.has(n))
      : [];
    const inferredHotBlockers = inferHotFileBlockers(candidate, hotEligibleOpenIssues);
    const blockedBy = [...new Set([...explicitBlockedBy, ...inferredHotBlockers])].sort((a, b) => a - b);
    if (isReplenishMode && blockedBy.length > 0) {
      return {
        ok: false,
        error: `replenish issue "${title}" must be unblocked (collides with open issue(s): ${blockedBy.map((n) => `#${n}`).join(', ')})`,
      };
    }
    acceptedEntries.push(candidate);
    validated.push({
      title,
      type: 'Task',
      size,
      blocked_by: blockedBy,
      body: body.includes(PM_MARKER) ? body : `${body}\n\n${PM_MARKER}`,
    });
  }

  if (validated.length === 0) {
    return { ok: false, error: rejected.join('; ') || 'no valid issues proposed' };
  }
  return {
    ok: true,
    action: 'create',
    ...(isDecompose ? { mode: effectiveMode } : {}),
    reason: reason.slice(0, 1000),
    issues: validated,
    ...decomposeMeta,
    ...(rejected.length > 0 ? { skipped: rejected } : {}),
  };
}

export function clipPlanMd(planMd = '', maxChars = MAX_PLAN_CHARS) {
  const text = String(planMd ?? '');
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  return `${text.slice(0, headChars)}\n\n... [middle truncated at ${maxChars} chars to preserve roadmap tail] ...\n\n${text.slice(-tailChars)}`;
}

export function clipInstructionsTail(instructionsTail = '', maxChars = MAX_INSTRUCTIONS_CHARS) {
  const text = String(instructionsTail ?? '');
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  const nl = sliced.indexOf('\n');
  return nl >= 0 ? sliced.slice(nl + 1) : sliced;
}

function formatSnapshotSummaries(snapshot = {}) {
  const prByIssue = new Map();
  for (const p of snapshot.openPrs ?? []) {
    const ref = String(p?.headRefName ?? p?.head?.ref ?? '');
    const m = /^agent\/issue-(\d+)$/.exec(ref);
    if (!m) continue;
    const issueNum = Number(m[1]);
    const prNum = Number(p?.number);
    if (!Number.isInteger(prNum)) continue;
    if (!prByIssue.has(issueNum)) prByIssue.set(issueNum, []);
    prByIssue.get(issueNum).push(prNum);
  }
  const openSummary =
    (snapshot.openIssues ?? [])
      .filter((i) => !i?.pull_request)
      .map((i) => {
        const { hotFiles, referencedPaths } = inferHotFiles(i);
        const hint =
          hotFiles.length > 0
            ? ` [hot files: ${hotFiles.join(', ')}]`
            : referencedPaths.length > 0
              ? ` [files: ${referencedPaths.slice(0, 4).join(', ')}]`
              : '';
        const blockerNums = Array.isArray(i.openBlockers) ? i.openBlockers : [];
        const blockerLabel =
          blockerNums.length > 0
            ? `BLOCKED by ${blockerNums.map((n) => `#${n}`).join(', ')}${i.blockedTruncated ? ', ...' : ''}`
            : i.blockedTruncated === true
              ? 'BLOCKED'
              : '';
        const stateParts = [];
        if (i.circuitBroken === true) stateParts.push('HALTED: circuit-breaker');
        if (blockerLabel) stateParts.push(blockerLabel);
        if (i.circuitBroken !== true && i.commentsTruncated === true) stateParts.push('UNVERIFIED: comments truncated');
        const stateTag = stateParts.length > 0 ? ` [${stateParts.join('; ')}]` : ' [RUNNABLE]';
        const linkedPrs = prByIssue.get(Number(i.number)) ?? [];
        const prTag = linkedPrs.length > 0 ? ` [${linkedPrs.map((n) => `PR #${n}`).join(', ')} open]` : '';
        return `- #${i.number}: ${i.title}${hint}${stateTag}${prTag}`;
      })
      .join('\n') || '(none)';
  const closedSummary =
    (snapshot.closedIssues ?? [])
      .filter((i) => !i?.pull_request)
      .slice(0, CLOSED_DEDUP_WINDOW)
      .map((i) => `- #${i.number}: ${i.title}`)
      .join('\n') || '(none)';
  const openPrSummary =
    (snapshot.openPrs ?? [])
      .map((p) => `- PR #${p.number} (${p.headRefName ?? p.head?.ref ?? ''}): ${p.title}`)
      .join('\n') || '(none)';
  return { openSummary, closedSummary, openPrSummary };
}

function formatDecomposeComments(comments = []) {
  if (!Array.isArray(comments)) return '(none)';
  const relevant = comments.filter((c) => {
    const login = String(c?.user?.login ?? '');
    if (login !== WORKER_BOT_LOGIN && login !== REVIEW_BOT_LOGIN) return false;
    const body = String(c?.body ?? '');
    return (
      body.includes('<!-- harness-v2:attempt:failed') ||
      body.includes(CIRCUIT_BREAKER_MARKER) ||
      body.includes('<!-- harness-v2:llm-review:changes-requested -->')
    );
  });
  const tail = relevant.slice(-8);
  if (tail.length === 0) return '(none)';
  const joined = tail
    .map((c) => {
      const login = String(c?.user?.login ?? 'bot');
      const at = String(c?.created_at ?? '');
      const body = String(c?.body ?? '').trim().slice(0, 2200);
      return `### ${login} (${at})\n${body}`;
    })
    .join('\n\n');
  return joined.length > MAX_DECOMPOSE_COMMENTS_CHARS ? joined.slice(-MAX_DECOMPOSE_COMMENTS_CHARS) : joined;
}

export function buildDecomposePrompt({ agentsMd = '', planMd = '', instructionsTail = '', snapshot = {} }) {
  const target = snapshot.decomposeTarget ?? {};
  const targetNum = target.number ?? '?';
  const { openSummary, closedSummary, openPrSummary } = formatSnapshotSummaries(snapshot);
  const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    closedIssues: snapshot.closedIssues ?? [],
    recentIssues24h: snapshot.recentIssues24h ?? null,
    decomposeTarget: target,
  });
  const rawBody = String(target.body ?? '').trim();
  const clippedBody = rawBody.length > MAX_DECOMPOSE_BODY_CHARS ? `${rawBody.slice(0, MAX_DECOMPOSE_BODY_CHARS)}\n... [truncated]` : rawBody || '(empty)';
  const failureHistory = formatDecomposeComments(target.comments ?? []);

  return [
    'You are the stateless, read-only Event-Driven PM Prerequisite Decomposer for Signature Studio.',
    `Trigger: substantive circuit-breaker on Issue #${targetNum} (${target.title ?? ''}).`,
    `Budget: at most ${budget.remainingSlots} prerequisite Task issue (decompose open=${budget.openTaskCount}/${MAX_OPEN_TASKS_DECOMPOSE}, pm24h=${budget.recentPmCount}/${MAX_PM_ISSUES_24H_DECOMPOSE}, runnable=${budget.runnableOpenCount}).`,
    '',
    '### Evidence-Grounded Decomposition Rules (L-115)',
    '1. Inspect the repository files directly (read-only) at current HEAD and verify every failure claim against real code before deciding.',
    `2. Propose AT MOST 1 concrete prerequisite unblocking Task (\`"action":"create"\` with 1 issue) ONLY when the failure/review logs AND current HEAD source code prove a concrete, out-of-scope architectural/runtime/build blocker that MUST land before Issue #${targetNum} can succeed (e.g., a shared VFS/runtime/toolchain limit or shared crash outside #${targetNum}'s scope).`,
    ...(budget.canReplenish
      ? [
          `3. Queue starvation fallback (\`runnable === 0\`): if NO verifiable out-of-scope prerequisite exists for #${targetNum}, instead of returning \`{"action":"noop","reason":"...","issues":[]}\` while the board has 0 runnable tasks, you MAY return \`"action":"create","mode":"replenish"\` with AT MOST 1 independent, UNBLOCKED Task (\`"blocked_by":[]\`) from \`pm-work/plan.md\` that does NOT link to #${targetNum} and does NOT mention or edit any shared hot file (${SHARED_HOT_FILES.map((f) => `\`${f}\``).join(', ')}) touched by open issues so it enters \`Ready\` immediately. If no genuine unblocked milestone exists either, return \`{"action":"noop","reason":"...","issues":[]}\`.`,
        ]
      : [
          '3. If NO verifiable out-of-scope prerequisite exists (for example: bug inside the issue own scope, unverified assumption, missing diagnostics, transient/tooling error, or already covered by an open issue/PR), you MUST return `{"action":"noop","reason":"...","issues":[]}` — NEVER file vague, speculative, or busywork tickets.',
        ]),
    '4. Every repository file path referenced in the title, body, or accept block MUST exist in the repository (or be a new file inside an existing repository directory) and you MUST include at least one concrete existing repository file path; hallucinated paths are deterministically rejected.',
    '5. Size MUST be M, L, or XL (never S, L-037). The body MUST be self-contained: Verified Blocker Evidence from #' + targetNum + ', Goal, Concrete File Pointers, Non-Goals/Invariants, and exactly ONE single-line non-trivial ```accept block (same rules as normal PM planning: real `npm`/`cargo`/`node --test`/`tools/`/`guard/`/`spec/`/`ss-build`/`npx` command; NEVER `true`, `:`, `echo`, bare `ls`/`test -f`, non-failing `||`, unquoted `|` without `set -o pipefail`, background `&`, `!`, or `if`/`while`/`until`).',
    `6. Do NOT list #${targetNum} (or issues blocked by #${targetNum}) in \`blocked_by\` — the harness automatically links #${targetNum} as blocked_by your prerequisite Task, moves #${targetNum} to Backlog, and re-ignites #${targetNum} once the prerequisite closes.`,
    '7. Use standard modern Japanese IT terms (no coined jargon), normalized Signature Studio naming (L-104: `ss-*`, `lift/out-app/bundle/raw/ss-Oz`), and follow AGENTS.md (L-103..L-115); NEVER copy retired legacy identifiers or `[retired-legacy-name]` placeholders from historical `pm-work/issue-drafts/` or `pm-work/findings/` — always verify all identifiers directly against current `lift/`, `app/`, `inputs/`, and `tools/`.',
    `8. If the prerequisite touches any shared hot file (${SHARED_HOT_FILES.map((f) => `\`${f}\``).join(', ')}) already touched by an UNRELATED open Issue (excluding #${targetNum} and its dependents), list that open Issue number in \`blocked_by\`.`,
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block:',
    '```json',
    '{',
    '  "action": "noop" | "create",',
    '  "reason": "Concrete evidence-based explanation of why filing a prerequisite or returning noop",',
    '  "issues": [',
    '    {',
    '      "title": "Concise prerequisite Task title (10-160 chars)",',
    '      "size": "M" | "L" | "XL",',
    '      "blocked_by": [],',
    '      "body": "Self-contained Markdown with verified evidence, concrete existing file paths, and exactly one single-line ```accept block"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '---',
    `## Circuit-Broken Issue #${targetNum}: ${target.title ?? ''}`,
    clippedBody,
    '',
    `## Recent Worker / Reviewer Failure Comments on #${targetNum}`,
    failureHistory,
    '',
    '---',
    '## Current Open Issues',
    openSummary,
    '',
    '## Current Open PRs',
    openPrSummary,
    '',
    '## Recently Closed Issues',
    closedSummary,
    '',
    '---',
    '## AGENTS.md',
    agentsMd,
    '',
    '---',
    '## pm-work/plan.md',
    clipPlanMd(sanitizePromptLegacyTokens(planMd)),
    '',
    '---',
    '## Recent Owner Instructions (pm-work/ledger/instructions.tsv tail)',
    clipInstructionsTail(sanitizePromptLegacyTokens(instructionsTail)),
    '',
  ].join('\n');
}

export function buildRetryPrompt({ originalPrompt = '', priorOutput = '', validationError = '' } = {}) {
  const cleanErr = String(validationError ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 2000);
  const cleanOut = String(priorOutput ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 4000);
  return [
    String(originalPrompt ?? '').trimEnd(),
    '',
    '---',
    '## Corrective Retry (Attempt 2 of 2 — Previous Output Failed Deterministic Validation)',
    'Your previous JSON plan failed mechanical validation or `guard/scan.sh` with the exact error below:',
    '```text',
    cleanErr || '(validation error unavailable)',
    '```',
    '',
    '### Previous Output Excerpt',
    '```text',
    cleanOut || '(empty output)',
    '```',
    '',
    '### Required Fix',
    '- Fix the exact error above (for example: replace any retired L-104 legacy identifier with the real Signature Studio symbol verified in HEAD, fix non-existent repository paths, fix the single-line ```accept command, avoid hot-file collisions in replenish mode, or avoid duplicate titles).',
    '- If no valid non-duplicate Task can satisfy all constraints, return `{"action":"noop","reason":"...","issues":[]}`.',
    '- Respond with ONLY a single valid ```json code block.',
    '',
  ].join('\n');
}

export function buildPmPrompt({ agentsMd = '', planMd = '', instructionsTail = '', snapshot = {} }) {
  if (snapshot?.decomposeTarget != null) {
    return buildDecomposePrompt({ agentsMd, planMd, instructionsTail, snapshot });
  }
  const { openSummary, closedSummary, openPrSummary } = formatSnapshotSummaries(snapshot);
  const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    closedIssues: snapshot.closedIssues ?? [],
    recentIssues24h: snapshot.recentIssues24h ?? null,
    triggerPr: snapshot.triggerPr ?? null,
  });

  return [
    'You are the stateless, read-only Event-Driven PM Planner for Signature Studio.',
    `Trigger: ${snapshot.trigger ?? 'issue/pr closed'}.`,
    `Budget: at most ${budget.remainingSlots} new Task issue(s) this run.`,
    `Queue health: runnable=${budget.runnableOpenCount}, blocked=${budget.blockedTaskCount}, halted=${budget.haltedTaskCount}, totalOpen=${budget.openTaskCount}/${MAX_OPEN_TASKS_HARD} (active=${budget.activeOpenCount}/${MAX_OPEN_TASKS}, pm24h=${budget.recentPmCount}/${MAX_PM_ISSUES_24H}, maxNew=${budget.remainingSlots}).`,
    '',
    '### Planning Rules',
    '1. Only propose a new Task issue when a concrete unaddressed gap remains in pm-work/plan.md or recent owner instructions AND is not already covered by an open Issue, open PR, or recently closed Issue.',
    '2. When `runnable > 0` and existing runnable open issues already cover the active roadmap cleanly, return `{"action":"noop","reason":"...","issues":[]}`. However, when `runnable === 0` (all open issues are `[BLOCKED ...]` or `[HALTED: circuit-breaker]`), do NOT return `noop` merely because halted or blocked issues exist — file up to `maxNew` genuine, independent, unblocked milestone(s) from `pm-work/plan.md` whose edited files are disjoint from open issues\' hot files so they enter `Ready` immediately.',
    '3. Every Task must be high-granularity (size M, L, or XL — never S; user-visible feature or architectural milestone, L-037 — never tiny 2-line edits).',
    '4. Every Task body MUST be self-contained (Goal, Concrete File Pointers, Non-Goals/Invariants, and exactly ONE ```accept code block containing a single-line real verification command: `npm test`/`npm run build|lint|fmt|check|typecheck|e2e`, `cargo test|build|check|clippy|fmt|run`, `node --test`, a `tools/`/`guard/`/`spec/` script, `ss-build`, or `npx`/`vitest`/`tsc`/`oxlint`/`oxfmt`/`playwright`; NEVER trivial `true`, `:`, `echo`, bare `ls`, bare `test -f`, non-failing `||` fallbacks other than `|| exit 1`/`|| false`, unquoted `|` pipes without leading `set -o pipefail`, trailing no-ops after `;`, background `&`, early `exit 0`/`return 0`, `!` negation, or `if`/`while`/`until` branches). Every repository file path referenced in the title, body, or accept block MUST exist in the repository (or be a planned new file inside an existing repository directory, or `lift/plugins/<slug>/plugin.tsv` for a slug listed in `inputs/plugin-classes.tsv`); hallucinated paths are deterministically rejected.',
    '5. Newly filed issues enter GitHub Project #3 as Status=Ready immediately when unblocked (L-039), or Status=Backlog when blocked (promoted automatically to Ready when all blockers close).',
    '6. Use standard modern Japanese IT terms (no coined jargon) and follow AGENTS.md (L-103..L-115).',
    '7. Use normalized Signature Studio paths and identifiers (L-104: e.g. `lift/out-app/bundle/raw/ss-Oz`, `ss-build`, `ss-interp`, `ss-engine`, `ss_*`); NEVER copy retired legacy names or `[retired-legacy-name]` placeholders from historical `pm-work/issue-drafts/` or `pm-work/findings/` into issue titles, bodies, or accept blocks — always verify symbols and paths directly against current `lift/`, `app/`, `inputs/`, and `tools/`.',
    `8. Proactive file-overlap serialization (CRITICAL): ANY mention of a shared hot file (${SHARED_HOT_FILES.map((f) => `\`${f}\``).join(', ')}) ANYWHERE in an issue's title or body deterministically attaches \`blocked_by\` to every open Issue citing that file (placing the new Task in \`Backlog\`, NOT \`Ready\`). When a new Task genuinely edits a shared hot file already touched by an open Issue, list that open Issue number in \`blocked_by\`. Conversely, when a Task does NOT edit a shared hot file (e.g., pure \`lift/plugins/<dir>/plugin.tsv\` batches), you MUST NOT mention \`plugins.rs\` or other unrelated hot files anywhere in its title or body — reference non-hot pointer files such as \`lift/plugins/sytrus/plugin.tsv\`, \`inputs/plugin-classes.tsv\`, \`inputs/plugin-hooks.tsv\`, \`tools/place-plugin-dlls.mjs\`, and \`tools/plugin-run/run.mjs\` instead.`,
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block:',
    '```json',
    '{',
    '  "action": "noop" | "create",',
    '  "reason": "Concise explanation of why creating or skipping",',
    '  "issues": [',
    '    {',
    '      "title": "Concise Task title (10-160 chars)",',
    '      "size": "M" | "L" | "XL",',
    '      "blocked_by": [],',
    '      "body": "Self-contained Markdown with exactly one single-line ```accept block"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '---',
    '## Current Open Issues',
    openSummary,
    '',
    '## Current Open PRs',
    openPrSummary,
    '',
    '## Recently Closed Issues',
    closedSummary,
    '',
    '---',
    '## AGENTS.md',
    agentsMd,
    '',
    '---',
    '## pm-work/plan.md',
    clipPlanMd(sanitizePromptLegacyTokens(planMd)),
    '',
    '---',
    '## Recent Owner Instructions (pm-work/ledger/instructions.tsv tail)',
    clipInstructionsTail(sanitizePromptLegacyTokens(instructionsTail)),
    '',
  ].join('\n');
}

function gh(args, input) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function ghApi(method, path, body) {
  const args = ['api', '-X', method, path];
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, body === undefined ? undefined : JSON.stringify(body));
  return out.trim() ? JSON.parse(out) : null;
}

function ghApiPaginate(path) {
  const out = gh(['api', '--paginate', '--slurp', path]);
  if (!out.trim()) return [];
  const pages = JSON.parse(out);
  return Array.isArray(pages) ? pages.flat() : [];
}

function ghGql(query, variables) {
  const res = ghApi('POST', 'graphql', { query, variables });
  if (res?.errors?.length) throw new Error(res.errors.map((e) => e.message).join('; '));
  return res.data;
}

function ghGqlPaginate(query, variables = {}) {
  const args = ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(variables)) {
    if (v === undefined || v === null) continue;
    args.push('-F', `${k}=${v}`);
  }
  const out = gh(args);
  if (!out.trim()) return [];
  const parsed = JSON.parse(out);
  const pages = Array.isArray(parsed) ? parsed : [parsed];
  for (const page of pages) {
    if (page?.errors?.length) throw new Error(page.errors.map((e) => e.message).join('; '));
  }
  return pages;
}

export function mapOpenIssueNode(node) {
  const mappedComments = (node?.comments?.nodes ?? []).map((c) => ({
    user: c?.author
      ? {
          type:
            c.author.__typename === 'Bot'
              ? 'Bot'
              : c.author.__typename === 'User'
                ? 'User'
                : String(c.author.__typename ?? ''),
          login: normalizeGraphqlAuthorLogin(c.author),
        }
      : null,
    body: typeof c?.body === 'string' ? c.body : '',
    created_at: String(c?.createdAt ?? ''),
  }));
  const openBlockers = (node?.blockedBy?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const breakerState = deriveCircuitBreakerState(mappedComments);
  const commentsTruncated = Boolean(node?.comments?.pageInfo?.hasPreviousPage) && breakerState === 'unknown';
  return {
    number: Number(node?.number ?? 0),
    title: String(node?.title ?? ''),
    body: String(node?.body ?? ''),
    created_at: String(node?.createdAt ?? ''),
    openBlockers,
    blockedTruncated: Boolean(node?.blockedBy?.pageInfo?.hasNextPage),
    commentsTruncated,
    circuitBroken: breakerState === 'active',
  };
}

export function mapOpenIssuePages(pages) {
  const list = Array.isArray(pages) ? pages : pages ? [pages] : [];
  const out = [];
  for (const page of list) {
    for (const node of page?.data?.repository?.issues?.nodes ?? []) {
      if (node) out.push(mapOpenIssueNode(node));
    }
  }
  return out;
}

export function collectOpenIssues(repo, deps = {}) {
  const [owner, name] = String(repo ?? '').split('/');
  if (!owner || !name) {
    throw new Error(`invalid repo for collect-open: ${repo}`);
  }
  const fetchPages = deps.fetchOpenIssuePages ?? ((o, n) => ghGqlPaginate(Q_OPEN_ISSUES, { owner: o, name: n }));
  const fetchIssueComments =
    deps.fetchIssueComments ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/comments?per_page=100`));
  return mapOpenIssuePages(fetchPages(owner, name)).map((issue) => {
    if (!issue.commentsTruncated) return issue;
    const fullComments = fetchIssueComments(repo, issue.number) ?? [];
    return {
      ...issue,
      circuitBroken: hasActiveCircuitBreaker(fullComments),
      commentsTruncated: false,
    };
  });
}

export function collectTransitiveDependents(repo, rootIssueNum, fetchIssueBlocking, maxNodes = MAX_TRANSITIVE_DEPENDENTS) {
  const rootNum = Number(rootIssueNum);
  if (!Number.isInteger(rootNum) || rootNum <= 0) return { dependents: [], truncated: false };
  const visited = new Set([rootNum]);
  const dependents = new Set();
  const queue = [rootNum];
  let truncated = false;
  while (queue.length > 0) {
    const current = queue.shift();
    const blocking = fetchIssueBlocking(repo, current) ?? [];
    for (const item of blocking) {
      const num = Number(item?.number);
      if (!Number.isInteger(num) || num <= 0 || visited.has(num)) continue;
      if (item?.state && String(item.state).toLowerCase() !== 'open') continue;
      if (visited.size >= maxNodes) {
        truncated = true;
        break;
      }
      visited.add(num);
      dependents.add(num);
      queue.push(num);
    }
    if (truncated) break;
  }
  return { dependents: [...dependents].sort((a, b) => a - b), truncated };
}

export function collectDecomposeTarget(repo, issueNum, eventPayload = null, deps = {}) {
  const num = Number(issueNum);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`invalid issue number for collect-decompose: ${issueNum}`);
  }
  const fetchIssue = deps.fetchIssue ?? ((r, n) => ghApi('GET', `repos/${r}/issues/${n}`));
  const fetchIssueComments =
    deps.fetchIssueComments ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/comments?per_page=100`));
  const fetchIssueBlockers =
    deps.fetchIssueBlockers ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocked_by?per_page=100`));
  const fetchIssueBlocking =
    deps.fetchIssueBlocking ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocking?per_page=100`));

  const issue = fetchIssue(repo, num) ?? {};
  const comments = fetchIssueComments(repo, num) ?? [];
  const blockers = fetchIssueBlockers(repo, num) ?? [];
  const { dependents: blockingDependents, truncated: blockingDependentsTruncated } = collectTransitiveDependents(
    repo,
    num,
    fetchIssueBlocking,
  );
  const evComment = eventPayload?.comment;
  const breakerComment = evComment
    ? {
        user: evComment.user ? { login: evComment.user.login, type: evComment.user.type } : null,
        body: String(evComment.body ?? ''),
        created_at: evComment.created_at ?? '',
      }
    : null;

  return {
    number: Number(issue.number ?? num),
    node_id: issue.node_id ?? null,
    title: String(issue.title ?? ''),
    body: String(issue.body ?? ''),
    state: String(issue.state ?? ''),
    pull_request: Boolean(issue.pull_request),
    issueType: issue.type?.name ?? null,
    user: issue.user ? { login: issue.user.login, type: issue.user.type } : null,
    breakerComment,
    comments: comments.map((c) => ({
      user: c?.user ? { login: c.user.login, type: c.user.type } : null,
      body: String(c?.body ?? ''),
      created_at: c?.created_at ?? '',
    })),
    openBlockers: blockers
      .filter((b) => String(b?.state ?? '').toLowerCase() === 'open')
      .map((b) => ({ number: b.number, state: b.state })),
    blockingDependents,
    blockingDependentsTruncated,
  };
}

export function applyPlan(repo, plan, deps = {}) {
  if (plan.action !== 'create' || !Array.isArray(plan.issues) || plan.issues.length === 0) {
    return { applied: [], skipped: [], reason: plan.reason };
  }
  const isDecompose = plan.decomposeTarget != null;
  const isReplenish = String(plan.mode ?? '').trim().toLowerCase() === 'replenish';
  const targetNum = isDecompose ? Number(plan.decomposeTarget.number) : null;
  const triggerEvent = String(deps.triggerEvent ?? '');
  const rawTriggerIssue =
    deps.triggerIssueNum !== undefined && deps.triggerIssueNum !== null && String(deps.triggerIssueNum).trim() !== ''
      ? Number(deps.triggerIssueNum)
      : null;
  if (triggerEvent === 'issue_comment' || isDecompose || isReplenish) {
    if (triggerEvent !== 'issue_comment') {
      throw new Error(`decomposeTarget/replenish is only permitted on issue_comment event (got ${JSON.stringify(triggerEvent)})`);
    }
    if (!isDecompose || !Number.isInteger(targetNum) || targetNum <= 0) {
      throw new Error(`issue_comment event requires a valid decomposeTarget (got ${JSON.stringify(plan.decomposeTarget ?? null)})`);
    }
    if (!Number.isInteger(rawTriggerIssue) || rawTriggerIssue <= 0) {
      throw new Error(`issue_comment event requires a valid positive TRIGGER_ISSUE_NUM (got ${JSON.stringify(deps.triggerIssueNum ?? '')})`);
    }
    if (rawTriggerIssue !== targetNum) {
      throw new Error(`decomposeTarget #${targetNum} does not match trigger issue #${rawTriggerIssue}`);
    }
  }

  const now = deps.nowMs ?? (() => Date.now());
  const repoRoot = deps.repoRoot ?? DEFAULT_REPO_ROOT;
  const fetchOpenIssues = deps.fetchOpenIssues ?? ((r) => collectOpenIssues(r));
  const fetchOpenPrs = deps.fetchOpenPrs ?? ((r) => ghApiPaginate(`repos/${r}/pulls?state=open&per_page=100`));
  const fetchRecentIssues24h =
    deps.fetchRecentIssues24h ??
    ((r, sinceIso) => ghApiPaginate(`repos/${r}/issues?state=all&since=${encodeURIComponent(sinceIso)}&per_page=100`));
  const fetchProject =
    deps.fetchProject ?? (() => ghGql(Q_PROJECT, { login: PROJECT_ORG, number: PROJECT_NUMBER }).organization?.projectV2);
  const createIssue =
    deps.createIssue ??
    ((r, payload) => ghApi('POST', `repos/${r}/issues`, payload));
  const fetchBlocker = deps.fetchBlocker ?? ((r, blockerNum) => ghApi('GET', `repos/${r}/issues/${blockerNum}`));
  const attachBlocker =
    deps.attachBlocker ??
    ((r, issueNum, blockerId) => ghApi('POST', `repos/${r}/issues/${issueNum}/dependencies/blocked_by`, { issue_id: blockerId }));
  const fetchIssue = deps.fetchIssue ?? ((r, n) => ghApi('GET', `repos/${r}/issues/${n}`));
  const fetchIssueComments =
    deps.fetchIssueComments ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/comments?per_page=100`));
  const fetchIssueBlockers =
    deps.fetchIssueBlockers ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocked_by?per_page=100`));
  const fetchIssueBlocking =
    deps.fetchIssueBlocking ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocking?per_page=100`));
  const postIssueComment =
    deps.postIssueComment ?? ((r, n, body) => ghApi('POST', `repos/${r}/issues/${n}/comments`, { body }));
  const addProjectItem =
    deps.addProjectItem ?? ((projectId, nodeId) => ghGql(M_ADD, { project: projectId, content: nodeId }).addProjectV2ItemById.item.id);
  const setProjectField =
    deps.setProjectField ?? ((projectId, itemId, fieldId, optionId) => ghGql(M_SET, { project: projectId, item: itemId, field: fieldId, option: optionId }));

  let projectMeta = null;
  const ensureProject = () => {
    if (projectMeta) return projectMeta;
    const proj = fetchProject();
    if (!proj) throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} not accessible`);
    const statusField = proj.fields.nodes.find((f) => f?.name === 'Status' && f.options);
    const sizeField = proj.fields.nodes.find((f) => f?.name === 'Size' && f.options);
    const statusOpts = new Map((statusField?.options ?? []).map((o) => [o.name, o.id]));
    if (!statusField || !statusOpts.get('Ready') || !statusOpts.get('Backlog')) {
      throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} Status field missing Ready/Backlog options`);
    }
    projectMeta = { proj, statusField, sizeField, statusOpts };
    return projectMeta;
  };

  const mergeByNumber = (baseList = [], extraList = []) => {
    const byNum = new Map();
    const anon = [];
    for (const entry of [...baseList, ...extraList]) {
      if (!entry || entry.pull_request) continue;
      if (entry.number != null) {
        if (!byNum.has(entry.number)) byNum.set(entry.number, entry);
      } else {
        anon.push(entry);
      }
    }
    return [...byNum.values(), ...anon];
  };

  const maxPerRun = isDecompose ? MAX_ISSUES_PER_DECOMPOSE : MAX_ISSUES_PER_RUN;
  const created = [];
  const skipped = [];
  let decomposed = null;
  let replenished = null;
  for (const item of plan.issues) {
    if (created.length >= maxPerRun) {
      skipped.push({ title: item.title, reason: `per-run cap reached (${created.length}/${maxPerRun})` });
      break;
    }
    const nowMs = now();
    const sinceIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const liveOpenIssues = fetchOpenIssues(repo) ?? [];
    const liveOpenPrs = fetchOpenPrs(repo) ?? [];
    const liveRecent24h = fetchRecentIssues24h(repo, sinceIso) ?? [];
    const effectiveOpen = mergeByNumber(liveOpenIssues, created);
    const effectiveRecent24h = mergeByNumber(liveRecent24h, created);

    const pathCheck = validateReferencedRepoPaths(item, repoRoot, { requireAtLeastOne: isDecompose });
    if (!pathCheck.ok) {
      skipped.push({ title: item.title, reason: `live ${pathCheck.reason}` });
      continue;
    }

    let liveDecomposeTarget = null;
    let excludedCycleNums = new Set();
    if (isDecompose) {
      liveDecomposeTarget = collectDecomposeTarget(repo, targetNum, null, {
        fetchIssue,
        fetchIssueComments,
        fetchIssueBlockers,
        fetchIssueBlocking,
      });
      if (!isReplenish) {
        excludedCycleNums = new Set([targetNum, ...(liveDecomposeTarget.blockingDependents ?? [])]);
      }
    }

    const liveBudget = checkBudget({
      openIssues: effectiveOpen,
      recentIssues24h: effectiveRecent24h,
      decomposeTarget: liveDecomposeTarget,
      nowMs,
    });
    if (!liveBudget.allow) {
      skipped.push({ title: item.title, reason: `live ${liveBudget.reason}` });
      break;
    }
    if (isDecompose && isReplenish) {
      if (liveBudget.runnableOpenCount !== 0 || liveBudget.truncatedCommentsTaskCount !== 0) {
        skipped.push({
          title: item.title,
          reason: `live queue not confirmed starved (runnable=${liveBudget.runnableOpenCount}, unverified=${liveBudget.truncatedCommentsTaskCount})`,
        });
        break;
      }
    } else if (isDecompose && liveBudget.mode !== 'decompose') {
      skipped.push({
        title: item.title,
        reason: `live target does not permit decompose mode (${liveBudget.mode})`,
      });
      break;
    }
    const livePool = [
      ...mergeByNumber(effectiveOpen, effectiveRecent24h),
      ...liveOpenPrs.map((p) => ({ title: String(p?.title ?? ''), body: String(p?.body ?? '') })),
    ];
    const liveDup = livePool.find((existing) => issueSimilarity(item, existing).isDuplicate);
    if (liveDup) {
      skipped.push({ title: item.title, reason: `live duplicate of "${liveDup.title}"` });
      continue;
    }

    const fetchOneBlocker = (blockerNum) => fetchBlocker(repo, blockerNum);
    const hotCandidates =
      isDecompose && !isReplenish
        ? effectiveOpen.filter((entry) => !excludedCycleNums.has(Number(entry.number)))
        : effectiveOpen;
    const liveHotBlockers = inferHotFileBlockers(item, hotCandidates);
    const explicitBlockers = (item.blocked_by ?? []).filter((n) => !excludedCycleNums.has(Number(n)));
    const requestedBlockers = [...new Set([...explicitBlockers, ...liveHotBlockers])].sort((a, b) => a - b);
    if (isDecompose && isReplenish && requestedBlockers.length > 0) {
      const liveOpenCollision = requestedBlockers.filter((n) => {
        const blocker = fetchOneBlocker(n);
        return !blocker || String(blocker.state ?? 'open').toLowerCase() !== 'closed';
      });
      if (liveOpenCollision.length > 0) {
        skipped.push({
          title: item.title,
          reason: `live replenish task would be blocked by ${liveOpenCollision.map((n) => `#${n}`).join(', ')}`,
        });
        continue;
      }
    }

    const { proj, statusField, sizeField, statusOpts } = ensureProject();
    const issue = createIssue(repo, {
      title: item.title,
      body: item.body,
      type: item.type,
    });
    const openBlockers =
      isDecompose && isReplenish
        ? []
        : attachLiveOpenBlockers(
            requestedBlockers,
            fetchOneBlocker,
            (blockerId) => attachBlocker(repo, issue.number, blockerId),
          );
    if (isDecompose && !isReplenish && liveDecomposeTarget) {
      postIssueComment(
        repo,
        liveDecomposeTarget.number,
        `${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${issue.number} --> Prerequisite Task #${issue.number} filed to unblock this issue; moved to Backlog until #${issue.number} closes.`,
      );
      try {
        attachBlocker(repo, liveDecomposeTarget.number, issue.id);
        const targetItemId = addProjectItem(proj.id, liveDecomposeTarget.node_id);
        setProjectField(proj.id, targetItemId, statusField.id, statusOpts.get('Backlog'));
      } catch (err) {
        try {
          postIssueComment(
            repo,
            liveDecomposeTarget.number,
            `Warning: prerequisite Task #${issue.number} was created, but linking blocked_by or moving #${liveDecomposeTarget.number} to Backlog failed (${err?.message ?? err}); manual link/status check required.`,
          );
        } catch {
          // Best-effort operator visibility note; preserve original error
        }
        throw err;
      }
      decomposed = { target: liveDecomposeTarget.number, prereq: issue.number };
    } else if (isDecompose && isReplenish && liveDecomposeTarget) {
      postIssueComment(
        repo,
        liveDecomposeTarget.number,
        `${PM_REPLENISHED_MARKER_PREFIX} issue=#${issue.number} --> Filed independent unblocked Task #${issue.number} while queue was starved (0 runnable tasks).`,
      );
      replenished = { triggerIssue: liveDecomposeTarget.number, created: issue.number };
    }
    const itemId = addProjectItem(proj.id, issue.node_id);
    const sizeOpt = sizeField?.options.find((o) => o.name === item.size)?.id;
    if (sizeField && sizeOpt) {
      setProjectField(proj.id, itemId, sizeField.id, sizeOpt);
    }
    let targetStatus = selectInitialProjectStatus({ blockedBy: openBlockers });
    setProjectField(proj.id, itemId, statusField.id, statusOpts.get(targetStatus));
    if (targetStatus === 'Backlog' && shouldPromoteAfterBacklogWrite(openBlockers, fetchOneBlocker)) {
      targetStatus = 'Ready';
      setProjectField(proj.id, itemId, statusField.id, statusOpts.get('Ready'));
    }
    created.push({
      number: issue.number,
      title: item.title,
      body: item.body,
      created_at: issue.created_at ?? new Date(nowMs).toISOString(),
      size: item.size,
      status: targetStatus,
      openBlockers,
      blockedTruncated: false,
      commentsTruncated: false,
      circuitBroken: false,
    });
  }
  return {
    applied: created.map(({ number, title, size, status }) => ({ number, title, size, status })),
    ...(decomposed ? { decomposed } : {}),
    ...(replenished ? { replenished } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
    reason: plan.reason,
  };
}

function readOpt(filePath) {
  return filePath && existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'collect-open') {
    const [repo] = rest;
    if (!repo) {
      process.stderr.write('usage: pm-triage.mjs collect-open REPO\n');
      return 2;
    }
    const issues = collectOpenIssues(repo);
    process.stdout.write(`${JSON.stringify(issues)}\n`);
    return 0;
  }
  if (cmd === 'collect-decompose') {
    const [repo, issueNum, eventPath] = rest;
    if (!repo || !issueNum) {
      process.stderr.write('usage: pm-triage.mjs collect-decompose REPO ISSUE_NUM [EVENT_JSON]\n');
      return 2;
    }
    const eventPayload = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : null;
    const target = collectDecomposeTarget(repo, issueNum, eventPayload);
    process.stdout.write(`${JSON.stringify(target)}\n`);
    return 0;
  }
  if (cmd === 'precheck') {
    const snapshot = JSON.parse(readFileSync(rest[0], 'utf8'));
    const budget = checkBudget({
      openIssues: snapshot.openIssues ?? [],
      closedIssues: snapshot.closedIssues ?? [],
      recentIssues24h: snapshot.recentIssues24h ?? null,
      triggerPr: snapshot.triggerPr ?? null,
      decomposeTarget: snapshot.decomposeTarget ?? null,
    });
    process.stdout.write(`${JSON.stringify(budget)}\n`);
    return 0;
  }
  if (cmd === 'build-prompt') {
    const [agentsFile, planFile, instructionsFile, snapshotFile] = rest;
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const instLines = readOpt(instructionsFile).split('\n').slice(-120).join('\n');
    process.stdout.write(
      buildPmPrompt({
        agentsMd: readOpt(agentsFile),
        planMd: readOpt(planFile),
        instructionsTail: instLines,
        snapshot,
      }),
    );
    return 0;
  }
  if (cmd === 'build-retry-prompt') {
    const [promptFile, rawPlanFile, errFile] = rest;
    if (!promptFile || !rawPlanFile || !errFile) {
      process.stderr.write('usage: pm-triage.mjs build-retry-prompt PROMPT RAW_PLAN ERR_FILE\n');
      return 2;
    }
    process.stdout.write(
      buildRetryPrompt({
        originalPrompt: readOpt(promptFile),
        priorOutput: readOpt(rawPlanFile),
        validationError: readOpt(errFile),
      }),
    );
    return 0;
  }
  if (cmd === 'validate') {
    const [rawFile, snapshotFile] = rest;
    const rawText = readFileSync(rawFile, 'utf8');
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const parsed = extractJsonBlock(rawText);
    const validated = validatePmPlan(parsed, {
      openIssues: snapshot.openIssues ?? [],
      closedIssues: snapshot.closedIssues ?? [],
      openPrs: snapshot.openPrs ?? [],
      recentIssues24h: snapshot.recentIssues24h ?? null,
      triggerPr: snapshot.triggerPr ?? null,
      decomposeTarget: snapshot.decomposeTarget ?? null,
      repoRoot: DEFAULT_REPO_ROOT,
    });
    if (!validated.ok) {
      process.stderr.write(`pm-triage: validation failed (${validated.error})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
    return 0;
  }
  if (cmd === 'apply') {
    const [planFile] = rest;
    const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
    if (!repo) {
      process.stderr.write('pm-triage: GH_REPO or GITHUB_REPOSITORY is required\n');
      return 2;
    }
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    const result = applyPlan(repo, plan, {
      triggerEvent: process.env.TRIGGER_EVENT || '',
      triggerIssueNum: process.env.TRIGGER_ISSUE_NUM || '',
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  process.stderr.write('usage: pm-triage.mjs collect-open REPO | collect-decompose REPO ISSUE [EVENT] | precheck SNAP | build-prompt AGENTS PLAN INST SNAP | build-retry-prompt PROMPT RAW ERR | validate RAW SNAP | apply PLAN\n');
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`pm-triage: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
