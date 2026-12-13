#!/usr/bin/env node
// tools/harness-v2/pm-triage.mjs collect-open | collect-closed | collect-open-prs | collect-decompose | precheck | build-prompt | validate | apply
// Event-driven Actions PM backlog-repair & issue-filing controller (zero schedule, zero sticky session).
// Enforces canonical action="apply"|"noop" (L-121), per-run JSON sanity caps (L-117: zero artificial open/24h caps),
// Japanese-safe duplicate suppression with target-scoped aborted-split retry exemption, non-trivial single-line ```accept
// validation, explicit-prerequisite-only blocked_by/blocked_by_local DAG links, autonomous unblocks & sequential, pre-checked splits,
// live pre-apply validation, and Project #3 placement (Ready when unblocked per L-039(6), Backlog when blocked).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_BOT_LOGIN,
  REGRESSION_INDEX_FILE,
  REVIEW_BOT_LOGIN,
  TRUSTED_OPERATOR_LOGINS,
  WORKER_BOT_LOGIN,
  isLockedGatingTarget,
  isNewRegressionScenarioPath,
} from './constants.mjs';
import { LEGACY_FL_NAME_RE } from './diff-review.mjs';
import { extractJsonBlock } from './llm-review.mjs';
import {
  DECOMPOSE_REQUEST_MARKER,
  MAX_DECOMPOSE_PER_ISSUE,
  SENDBACK_MARKER,
  UNBLOCKED_RETRY_MARKER,
  formatAttemptFailureExcerpt,
  stripNonGoalsSections,
} from './model-router.mjs';

export const PM_MARKER = '<!-- harness-v2:pm-triage -->';
export const PM_DECOMPOSED_MARKER_PREFIX = '<!-- harness-v2:pm-decomposed';
export const PM_REPLENISHED_MARKER_PREFIX = '<!-- harness-v2:pm-replenished';
export const PM_UNBLOCKED_MARKER_PREFIX = '<!-- harness-v2:pm-unblocked';
export const PM_SPLIT_MARKER_PREFIX = '<!-- harness-v2:pm-split';
export const PM_SPLIT_CHILD_MARKER_PREFIX = '<!-- harness-v2:pm-split-from';
export const PM_SPLIT_ABORTED_MARKER_PREFIX = '<!-- harness-v2:pm-split-aborted';
export const PM_SPLIT_ABORTED_RE = /<!-- harness-v2:pm-split-aborted\s+target=#(\d+)\s*-->/;
export const MAX_ISSUES_PER_RUN = 20;
export const MAX_UNBLOCKS_PER_RUN = 15;
export const MAX_SPLITS_PER_RUN = 5;
export const MAX_GITHUB_ISSUE_BODY_CHARS = 65536;
export const MAX_ISSUES_PER_DECOMPOSE = 1;
export const MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS = 3;
export const CLOSED_DEDUP_WINDOW = 100;
export const TITLE_DUP_THRESHOLD = 0.65;
export const HIGH_TITLE_DUP_THRESHOLD = 0.82;
export const COMPOSITE_DUP_THRESHOLD = 0.7;
export const MAX_PLAN_CHARS = 40000;
export const MAX_INSTRUCTIONS_CHARS = 16000;
export const VALID_SIZES = ['S', 'M', 'L', 'XL'];
export const MIN_E2E_UNCOVERED_FEATURES = 5;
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
const CORE_PRODUCT_PATH_RE = /^(?:app\/|lift\/|ci\/)/;
const E2E_FEATURES_PATH_RE = /(?:tools\/e2e\/features\/|\.tsv\b)/i;
const E2E_FEATURE_TSV_PATH_RE = /^tools\/e2e\/features\/(?:generated\/)?[^/]+\.tsv$/i;
const E2E_COVERAGE_TABLE_ONLY_ACCEPT_RE =
  /^(?:set\s+-[a-zA-Z]*o\s+pipefail\s*&&\s*)?node\s+--test\s+(?:\.\/)?tools\/e2e\/test\/coverage\.test\.mjs(?:\s+2>&1)?$/;
const E2E_RUN_CMD_RE = /\btools\/e2e\/run\.(?:mjs|sh)\b/i;
const E2E_ACCEPT_ONLY_ARG_RE = /--only(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'&|;]+))/g;
const TSV_BOOKKEEPING_ESCAPE_RE =
  /(?:(?:not\s+covered|未網羅)\s*(?:(?:の)?行(?:は|を)?(?:そのまま)?(?:残す|残し)|のまま\s*(?:残す|残し|にする|にし(?!ない)|放置(?!しない)|留め(?!ない)|維持(?!しない)|保つ)|に留め(?!ない)|を(?:残す|残し)|として(?:残す|残し)|(?:(?:の)?行)?(?:の)?理由(?:欄|文|の表現)?(?:だけ|のみ)?(?:に|を)?(?:書(?!かない)|追記(?!しない)|更新(?!しない)|直(?!さない)|変(?!えない)|修正(?!しない)|整理(?!しない)))|(?<!\b(?:not|never)\s+)(?:(?:leave|keep)\s+(?:(?:the|those|these)\s+)?(?:rows?\s+)?(?:as\s+)?[`"']?not\s+covered[`"']?|update\s+(?:the\s+)?[`"']?not\s+covered[`"']?\s+reason))/i;
const E2E_COVERAGE_TITLE_RE =
  /(?:^E2E\s*(?:網羅|カバー|coverage)\s*[:：]|E2E\s*(?:の)?(?:シナリオ|テスト|網羅|カバー)(?:を|へ)?(?:追加|足す|網羅|拡充|作成)|E2E\s*(?:を|へ)(?:追加|足す|拡充)|(?:の)?シナリオ(?:を|へ)(?:追加|足す|拡充|作成)|(?:操作|項目|機能|シナリオ)(?:を|の)?網羅|\b(?:add|expand|cover)\s+e2e\b)/i;
const E2E_SCENARIO_BUGFIX_TITLE_RE =
  /(?:(?:フレーク|安定化|修正|解消|解決)(?:を|の|する|した|して|し|(?=[、,。]|$))|安定させ|直す|直し|(?:^|(?:\band\b|\bto\b|[,:&-])\s+)(?:fix|repair|stabilize)\b|\bflak(?:e|y)\b)/i;
const CORE_PRODUCT_BUGFIX_TITLE_RE =
  /(?:(?:修正|解消|解決|復旧|防止|抑制|除去|削除|安定化)(?:する|した|して|し|させ|(?=[、,。]|$))|直す|直し|防ぐ|防ぎ|抑える|抑え|安定させ|(?:^|(?:\band\b|\bto\b|[,:&-])\s+)(?:fix|repair|resolve|prevent|stabilize)\b)/i;
const E2E_SCENARIO_ADD_TITLE_RE =
  /(?:(?:追加|拡充|網羅|作成)(?:する|した|して|し|(?=[、,。]|$))|足す|足し|(?:^|(?:\band\b|\bto\b|[,:&-])\s+)(?:add|expand|cover)\b)/i;
const BODY_ADDS_E2E_COVERAGE_RE =
  /(?:tools\/e2e\/(?:features|scenarios)\/[^\n。]{0,120}(?:を追加|を足す|を拡充|を網羅|を作成)|(?:E2E\s*)?(?:の)?シナリオ(?:を|へ)(?:追加|足す|拡充|作成|網羅))/i;
const E2E_UNCOVERED_HINT_RE = /(?:未網羅|\bnot\s+covered\b)/i;
const E2E_KNOWN_AREA_TOKEN_RE = /(?:^|[^\w./-])(?:windows|settings|file|page|topbar|audio|resources)\/[a-z0-9-]+/i;
const E2E_FEATURE_SEG = '(?:[a-z0-9_*.-]+(?:\\{[a-z0-9_,.-]+\\}[a-z0-9_*.-]*)?|\\{[a-z0-9_,.-]+\\}[a-z0-9_*.-]*)';
const E2E_FEATURE_TOKEN_SRC = `(?:^|[^\\w./-])([a-z0-9-]+(?:\\/${E2E_FEATURE_SEG}){1,4})`;
const E2E_FEATURE_TOKEN_RE = new RegExp(E2E_FEATURE_TOKEN_SRC, 'gi');
const E2E_FEATURE_TOKEN_TEST_RE = new RegExp(E2E_FEATURE_TOKEN_SRC, 'i');
const JP_SURU_STEMS =
  '(?:修正|実装|追加|対応|改善|導入|削減|解消|削除|除去|置換|統合|整理|移行|有効化|無効化|分離|最適化|拡充|高速化|解決|接続|作成|構築|受理|変更|更新|除外|移植|拡張|改修|登録|生成|設定|調整|整備|適用|補強|補完|抑制|防止|制限|解除|解放|復元|復旧|切替|安定化|短縮|延長|拡大|縮小|圧縮|展開|分割|結合|起動|停止|終了|表示|非表示|描画|出力|保存|送信|受信|反映|同期|統一|固定|確保|保証|回避|吸収|排除|撤去|廃止|再構成|リファクタリング|キャッシュ|隔離)';
const EN_ACTION_VERBS =
  '(?:fix|implement|add|remove|replace|integrate|migrate|optimize|refactor|enable|disable|resolve|wire|build|create|update|improve|reduce|support|port|convert|extend|handle|prevent|tune|switch|rewrite|adjust|align|register|generate|configure|restrict|allow|block|enforce|eliminate|suppress|restore|stabilize|repair|lift|extract|split|merge|bundle|consolidate|ensure|deduplicate|cache|guard|shorten|shrink|expand|compress|launch|start|stop|render|display|open|close|avoid|isolate|drop|trim|clamp|debounce|throttle|coalesce)';
const CONCRETE_CHANGE_VERB_RE = new RegExp(
  `(?:${JP_SURU_STEMS}(?:する|した|して|し|させ|でき|せず|しない|(?=[、,。]|$))|(?:置き換え|書き換え|切り替え|差し替え|付け替え)(?:る|た|て|(?=[、,。]|$))|安定させ|直す|直し|足す|入れる|入れ|外す|外し|戻す|戻し|変える|変え|増やす|増やし|減らす|減らし|抑える|抑え|防ぐ|防ぎ|開く|開き|閉じる|閉じ|切る|切り|通す|通し|保つ|保ち|避ける|避け|省く|省き|削る|削り|縮める|縮め|広げる|広げ|分ける|分け|まとめる|まとめ|揃える|揃え|抜く|抜き|切り出す|切り出し|取り除く|取り除き|組み込む|組み込み|(?:^|(?:\\band\\b|\\bto\\b|[,:&-])\\s+)${EN_ACTION_VERBS}\\b)`,
  'i',
);
const INVESTIGATION_ONLY_TITLE_RE =
  /(?:(?:症状と原因|原因)を(?:突き止め|調査|特定|調べ|分析|究明|検証|把握|洗い出)|(?:原因|実態|現状)(?:調査|確認|特定|究明|分析|把握|評価|洗い出し)\s*$|現状を(?:確認|把握|分析|評価|調べ)|実態を(?:調べ|把握|分析|確認)|(?:存在(?:するか)?|有無)を確認|を(?:調査する|調べる|突き止める|特定する|分析する|把握する|洗い出す|評価する)\s*$|^(?:investigate|analyze|analyse|diagnose|verify|review|inspect|examine|survey|audit|check\s+whether|find\s+(?:the\s+)?root\s+cause)\b|\b(?:investigate|analyze|analyse|diagnose)\s+and\s+report\b)/i;
const CHECK_ONLY_TITLE_SUFFIX_RE =
  /(?:(?:を確認|を検証|を評価|を把握|を分析|を調査)(?:する(?:のみ|だけ)?|し(?:て)?報告する)|を確かめ(?:る(?:のみ|だけ)?|て報告する)|を洗い出(?:す(?:のみ|だけ)?|して報告する)|を調べ(?:る(?:のみ|だけ)?|て報告する)|を突き止め(?:る(?:のみ|だけ)?|て報告する))\s*$/;

function stripTrailingTitleTags(title = '') {
  let s = String(title ?? '').trim();
  for (;;) {
    const prev = s;
    while (s.length > 0 && /[\s。．.]/.test(s[s.length - 1])) s = s.slice(0, -1);
    const last = s[s.length - 1];
    if (last === ')' || last === '）') {
      const open = last === ')' ? '(' : '（';
      const idx = s.lastIndexOf(open);
      if (idx > 0) {
        s = s.slice(0, idx).trimEnd();
      }
    }
    if (s === prev) break;
  }
  return s;
}

function stripAcceptBlockForGranularity(body = '') {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n');
  const out = [];
  let inAccept = false;
  for (const line of lines) {
    if (!inAccept && /^```accept(?:\s|$)/.test(line)) {
      inAccept = true;
      continue;
    }
    if (inAccept) {
      if (/^```[ \t]*$/.test(line)) inAccept = false;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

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

export const Q_OPEN_ISSUES = `
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 25, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        createdAt
        author { login __typename }
        issueType { name }
        comments(last: 50) {
          totalCount
          nodes {
            author { login __typename }
            body
          }
        }
        blockedBy(first: 20) {
          pageInfo { hasNextPage }
          nodes { number state }
        }
        blocking(first: 20) {
          pageInfo { hasNextPage }
          nodes { number state }
        }
      }
    }
  }
}
`;
const Q_CLOSED_ISSUES = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(states: CLOSED, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        body
        createdAt
        closedAt
        stateReason
        author { login __typename }
      }
    }
  }
}
`;
const Q_OPEN_PRS = `
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        headRefName
        headRefOid
      }
    }
  }
}
`;

export function formatRecentMainCommits(raw = '', maxChars = 4000) {
  const limit = Math.max(64, Number(maxChars) || 4000);
  const rawText = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '');
  const sanitized = sanitizePromptLegacyTokens(
    rawText.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ''),
  );
  const lines = sanitized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '(unavailable)';
  const suffix = '\n... [truncated]';
  const kept = [];
  let total = 0;
  let truncated = false;
  for (const line of lines) {
    const addLen = (kept.length > 0 ? 1 : 0) + line.length;
    if (total + addLen > limit) {
      truncated = true;
      break;
    }
    kept.push(line);
    total += addLen;
  }
  if (!truncated) return kept.join('\n');
  while (kept.length > 0 && kept.join('\n').length + suffix.length > limit) {
    kept.pop();
  }
  if (kept.length === 0) {
    return `${lines[0].slice(0, Math.max(1, limit - suffix.length))}${suffix}`;
  }
  return `${kept.join('\n')}${suffix}`;
}
const Q_PROJECT =
  'query($login: String!, $number: Int!) { organization(login: $login) { projectV2(number: $number) { id fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } } } } }';
const Q_ITEM_STATUS =
  'query($node: ID!) { node(id: $node) { ... on Issue { projectItems(first: 20) { nodes { id project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } }';
const ALREADY_IN_PROJECT_RE = /already exists in this project/i;

function isAlreadyInProjectError(err) {
  const parts = [err?.message, err?.stderr, err?.stdout].filter((v) => v != null).map((v) => String(v));
  return ALREADY_IN_PROJECT_RE.test(parts.join('\n'));
}

export function addProjectItemIdempotent(projectId, nodeId, { mutateAdd, queryProjectItems }) {
  try {
    const id = mutateAdd(projectId, nodeId);
    if (typeof id === 'string' && id) return id;
    throw new Error(`addProjectV2ItemById returned no item id for ${nodeId}`);
  } catch (err) {
    if (!isAlreadyInProjectError(err)) throw err;
    const items = queryProjectItems(nodeId) ?? [];
    const existing = items.find((i) => i?.project?.id === projectId && typeof i?.id === 'string' && i.id);
    if (existing) return existing.id;
    throw err;
  }
}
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
    if (isUnboundedE2eAreaSegment(rawCore)) {
      return {
        ok: false,
        reason:
          'accept command runs unbounded full-area tools/e2e/run (--area without --only or --list); add --only <id[,id]> or use fast unit/coverage tests (full-area E2E runs in Tier-1 CI)',
      };
    }
    if (REAL_VERIFY_SEGMENT_RE.test(rawCore)) hasRealVerification = true;
    lastMeaningful = { op: seg.op, core: rawCore };
    if (!inLoop && hasRealVerification) verifiedBeforeLoop = false;
  }
  return { ok: true, hasRealVerification, pipefail, lastCore: lastMeaningful?.core ?? '', lastOp: lastMeaningful?.op ?? '' };
}

const E2E_RUNNER_TOKEN_RE = /^(?:\.\/)?tools\/e2e\/run\.(?:mjs|sh)$/;

function stripSimpleQuotes(tok) {
  if (
    tok.length >= 2 &&
    ((tok[0] === '"' && tok[tok.length - 1] === '"') || (tok[0] === "'" && tok[tok.length - 1] === "'"))
  ) {
    return tok.slice(1, -1);
  }
  return tok;
}

function isUnboundedE2eAreaSegment(core = '') {
  const tokens = String(core ?? '')
    .trim()
    .split(/\s+/)
    .map(stripSimpleQuotes)
    .filter(Boolean);
  if (!tokens.some((t) => E2E_RUNNER_TOKEN_RE.test(t))) return false;
  const hasArea = tokens.some(
    (t, i) => (t === '--area' && i + 1 < tokens.length && tokens[i + 1] && !tokens[i + 1].startsWith('-')) || /^--area=\S/.test(t),
  );
  if (!hasArea) return false;
  if (tokens.includes('--list')) return false;
  const hasOnly = tokens.some(
    (t, i) => (t === '--only' && i + 1 < tokens.length && tokens[i + 1] && !tokens[i + 1].startsWith('-')) || /^--only=\S/.test(t),
  );
  return !hasOnly;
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

export function readUncoveredE2eFeatures(repoRoot = DEFAULT_REPO_ROOT) {
  const featuresDir = resolve(repoRoot, 'tools/e2e/features');
  const all = new Set();
  const known = new Set();
  const byFile = new Map();
  const areas = new Set();
  if (!existsSync(featuresDir) || !statSync(featuresDir).isDirectory()) {
    return { hasFeaturesDir: false, all, known, byFile, areas };
  }
  const scanDir = (dirPath, relPrefix) => {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return;
    for (const name of readdirSync(dirPath).sort()) {
      if (!name.endsWith('.tsv')) continue;
      areas.add(name.slice(0, -4).toLowerCase());
      const relPath = `${relPrefix}${name}`.toLowerCase();
      const set = new Set();
      const lines = readFileSync(resolve(dirPath, name), 'utf8').split(/\r?\n/);
      let headerSeen = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (!headerSeen) {
          headerSeen = true;
          continue;
        }
        const cols = line.split('\t');
        const id = cols[0]?.trim().toLowerCase();
        if (!id) continue;
        known.add(id);
        if (cols.slice(1).some((col) => /\bnot covered\b/i.test(col))) {
          set.add(id);
          all.add(id);
        }
      }
      byFile.set(relPath, set);
    }
  };
  scanDir(featuresDir, 'tools/e2e/features/');
  scanDir(resolve(featuresDir, 'generated'), 'tools/e2e/features/generated/');
  return { hasFeaturesDir: true, all, known, byFile, areas };
}

function expandFeatureBraces(token) {
  let current = [token];
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    const next = [];
    for (const item of current) {
      const expanded = expandBracePath(item);
      if (expanded.length > 1 || expanded[0] !== item) changed = true;
      next.push(...expanded);
    }
    current = next;
    if (!changed) break;
  }
  return current;
}

function matchFeatureSegmentPattern(pattern, value) {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const starIdx = pattern.indexOf('*');
  if (pattern.indexOf('*', starIdx + 1) !== -1) return false;
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  return value.length >= prefix.length + suffix.length && value.startsWith(prefix) && value.endsWith(suffix);
}

function matchUncoveredFeaturePattern(pattern, uncoveredAll) {
  const matched = [];
  const pSegs = pattern.split('/');
  for (const id of uncoveredAll) {
    const idSegs = id.split('/');
    if (pSegs.length === 2 && pSegs[1] === '*') {
      if (idSegs[0] === pSegs[0]) matched.push(id);
      continue;
    }
    if (pSegs.length !== idSegs.length) continue;
    let ok = true;
    for (let i = 0; i < pSegs.length; i++) {
      if (!matchFeatureSegmentPattern(pSegs[i], idSegs[i])) {
        ok = false;
        break;
      }
    }
    if (ok) matched.push(id);
  }
  return matched;
}

function extractE2eAcceptOnlyTargets(acceptCmd = '') {
  const cmd = String(acceptCmd ?? '');
  if (!E2E_RUN_CMD_RE.test(cmd)) return [];
  const out = [];
  for (const m of cmd.matchAll(E2E_ACCEPT_ONLY_ARG_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    for (const part of raw.split(',')) {
      const token = part.trim();
      if (token) out.push(token);
    }
  }
  return out;
}

export function validateL037Granularity(
  candidate = {},
  { repoRoot = DEFAULT_REPO_ROOT } = {},
) {
  const title = String(candidate?.title ?? '').trim();
  const body = String(candidate?.body ?? '').trim();
  const acceptCmd = (extractSingleAcceptCommand(body) ?? '').trim();
  const isCoverageTableOnlyAccept = Boolean(acceptCmd) && E2E_COVERAGE_TABLE_ONLY_ACCEPT_RE.test(acceptCmd);
  const acceptOnlyTargets = extractE2eAcceptOnlyTargets(acceptCmd);
  const fullNonAcceptText = `${title}\n${stripAcceptBlockForGranularity(body)}`;
  const scopedBody = stripAcceptBlockForGranularity(stripNonGoalsSections(body));
  const primaryText = `${title}\n${scopedBody}`;
  const featureScanText = acceptOnlyTargets.length > 0 ? `${primaryText}\n${acceptOnlyTargets.join('\n')}` : primaryText;
  const referencedPaths = extractRawReferencedPaths(primaryText);
  const touchesCoreProduct = !isCoverageTableOnlyAccept && referencedPaths.some((p) => CORE_PRODUCT_PATH_RE.test(p));

  if (E2E_FEATURES_PATH_RE.test(fullNonAcceptText) && TSV_BOOKKEEPING_ESCAPE_RE.test(fullNonAcceptText)) {
    return {
      ok: false,
      reason:
        'pure TSV bookkeeping / "not covered" reason-text edit escape hatch is forbidden (L-037/L-118); verify product behavior directly in pm-plan and file only real implementation or whole-area E2E coverage Tasks',
    };
  }

  const coreTitle = stripTrailingTitleTags(title);
  const hasConcreteChangeVerb = CONCRETE_CHANGE_VERB_RE.test(coreTitle);
  const investigationError =
    'investigation/check-only tasks ("〇〇を確認する" / "症状と原因を突き止める") must be performed directly by the PM agent in read-only mode — do not file an investigation ticket; file a concrete implementation/fix Task with the verified root cause or return noop (L-118)';
  if (!hasConcreteChangeVerb && INVESTIGATION_ONLY_TITLE_RE.test(coreTitle)) {
    return { ok: false, reason: investigationError };
  }

  const referencesFeatureTsv = referencedPaths.some((p) => E2E_FEATURE_TSV_PATH_RE.test(p));
  const referencesE2eScenarios = referencedPaths.some((p) => /^tools\/e2e\/scenarios\//i.test(p));
  const referencesRegressionOnly =
    referencesE2eScenarios &&
    referencedPaths.every((p) => !/^tools\/e2e\/scenarios\//i.test(p) || /^tools\/e2e\/scenarios\/regression\//i.test(p));
  const referencesE2ePaths = referencesFeatureTsv || referencesE2eScenarios;
  const titleDeclaresCoverage =
    E2E_COVERAGE_TITLE_RE.test(title) || ((referencesE2ePaths || isCoverageTableOnlyAccept) && /網羅/.test(title));
  const bodyAddsE2eCoverage = BODY_ADDS_E2E_COVERAGE_RE.test(scopedBody);
  const isCoreProductBugfix =
    touchesCoreProduct &&
    !titleDeclaresCoverage &&
    !isCoverageTableOnlyAccept &&
    !bodyAddsE2eCoverage &&
    CORE_PRODUCT_BUGFIX_TITLE_RE.test(coreTitle) &&
    !E2E_SCENARIO_ADD_TITLE_RE.test(coreTitle);
  const isE2eScenarioBugfix =
    !referencesFeatureTsv &&
    !titleDeclaresCoverage &&
    !bodyAddsE2eCoverage &&
    !E2E_UNCOVERED_HINT_RE.test(primaryText) &&
    E2E_SCENARIO_BUGFIX_TITLE_RE.test(coreTitle) &&
    !E2E_SCENARIO_ADD_TITLE_RE.test(coreTitle);
  const isClosedMarksCleanup =
    !referencesFeatureTsv &&
    (referencedPaths.some((p) => /^tools\/e2e\/test\/closed-marks/i.test(p)) ||
      /expectFail|閉じた\s*Issue/i.test(primaryText)) &&
    !E2E_UNCOVERED_HINT_RE.test(primaryText) &&
    !titleDeclaresCoverage &&
    !bodyAddsE2eCoverage &&
    !E2E_SCENARIO_ADD_TITLE_RE.test(coreTitle);
  const explicitlyE2eCoverage =
    !isE2eScenarioBugfix &&
    !isCoreProductBugfix &&
    (titleDeclaresCoverage ||
      referencesFeatureTsv ||
      (!touchesCoreProduct &&
        !isClosedMarksCleanup &&
        (referencesE2eScenarios || isCoverageTableOnlyAccept)));

  const mayTargetE2eFeatures =
    explicitlyE2eCoverage ||
    (!touchesCoreProduct && (E2E_FEATURE_TOKEN_TEST_RE.test(primaryText) || acceptOnlyTargets.length > 0));

  let isE2eCoverageTask = explicitlyE2eCoverage;
  if (mayTargetE2eFeatures) {
    const uncovered = readUncoveredE2eFeatures(repoRoot);
    if (!uncovered.hasFeaturesDir) {
      if (explicitlyE2eCoverage || acceptOnlyTargets.length > 0 || E2E_KNOWN_AREA_TOKEN_RE.test(primaryText)) {
        return {
          ok: false,
          reason: 'cannot verify E2E coverage granularity: tools/e2e/features directory is missing (fail-closed, L-037/L-118)',
        };
      }
    } else {
      const matchedUncovered = new Set();
      let explicitFeatureTokens = 0;
      for (const m of featureScanText.matchAll(E2E_FEATURE_TOKEN_RE)) {
        const cleaned = m[1].replace(/[.,;:]+$/g, '').toLowerCase();
        for (const expanded of expandFeatureBraces(cleaned)) {
          const area = expanded.split('/')[0];
          if (!uncovered.areas.has(area)) continue;
          if (expanded.includes('*')) {
            if (matchUncoveredFeaturePattern(expanded, uncovered.known).length > 0) {
              explicitFeatureTokens++;
            }
            for (const id of matchUncoveredFeaturePattern(expanded, uncovered.all)) {
              matchedUncovered.add(id);
            }
          } else if (uncovered.known.has(expanded)) {
            explicitFeatureTokens++;
            if (uncovered.all.has(expanded)) {
              matchedUncovered.add(expanded);
            }
          }
        }
      }
      if (!isE2eCoverageTask && matchedUncovered.size > 0) {
        isE2eCoverageTask = true;
      }
      if (isE2eCoverageTask) {
        if (uncovered.all.size === 0) {
          const isNonTsvRegressionTask =
            referencesRegressionOnly &&
            !referencesFeatureTsv &&
            !isCoverageTableOnlyAccept &&
            !E2E_UNCOVERED_HINT_RE.test(primaryText) &&
            explicitFeatureTokens === 0 &&
            !/E2E\s*(?:網羅|カバー|coverage)|網羅/i.test(title);
          if (!isNonTsvRegressionTask) {
            return {
              ok: false,
              reason: 'no uncovered E2E rows remain in tools/e2e/features/*.tsv; return noop or file a core product milestone (L-037/L-118)',
            };
          }
        } else {
          const requiredMin = Math.min(MIN_E2E_UNCOVERED_FEATURES, uncovered.all.size);
          if (matchedUncovered.size > 0) {
            if (matchedUncovered.size < requiredMin) {
              return {
                ok: false,
                reason: `E2E coverage micro-slicing rejected (L-037/L-118): targets only ${matchedUncovered.size} uncovered feature(s) (${[...matchedUncovered].sort().join(', ')}); bundle at least ${requiredMin} uncovered features into a whole-area E2E Task or return noop`,
              };
            }
          } else if (explicitFeatureTokens > 0) {
            return {
              ok: false,
              reason: `E2E coverage Task rejected (L-037/L-118): all explicitly referenced feature IDs are already covered; enumerate at least ${requiredMin} uncovered feature IDs (or area globs like windows/mixer/*) or return noop`,
            };
          } else {
            return {
              ok: false,
              reason: `E2E coverage micro-slicing rejected (L-037/L-118): must explicitly enumerate at least ${requiredMin} uncovered feature IDs (or area/group globs such as windows/mixer/*, file/*, settings/*) from tools/e2e/features/*.tsv`,
            };
          }
        }
      }
    }
  }

  const allowedE2eVerifySuffix = isE2eCoverageTask && /を確かめる\s*$/.test(coreTitle);
  if (!hasConcreteChangeVerb && !allowedE2eVerifySuffix && CHECK_ONLY_TITLE_SUFFIX_RE.test(coreTitle)) {
    return { ok: false, reason: investigationError };
  }

  return { ok: true };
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

const WORKER_EDIT_HEADING_RE =
  /^#{1,6}\s+(?:作ること|変更(?:対象|ファイル|箇所|内容|点)|修正(?:対象|ファイル|箇所|内容)|実装(?:内容|要件|方針|対象|手順)?|作業(?:内容|手順)?|対象(?:ファイル)?|編集(?:対象|ファイル)|Concrete\s+File\s+Pointers\b|Files?\s+to\s+(?:edit|modify|change|update)\b|Changes?\b|Implementation\b|Scope\b)/i;
const WORKER_BACKGROUND_HEADING_RE =
  /^#{1,6}\s+(?:背景|原因|症状|検証済みの根拠|根拠|現状|経緯|参考|参照|前提|Context\b|Background\b|Evidence\b|Root\s+Cause\b|Verified\b)/i;
const WORKER_NON_MODIFY_LINE_RE =
  /(?:確認のみ|変更しない|変えない|触れない|参照のみ|参照[（(]変えない[）)]|編集しない|修正しない|対象外|を緑に保つ|を\s*0\s*指摘で通す|が\s*0\s*指摘になることを確認|照合が通ることを確かめる|の順でビルドし|do\s+not\s+(?:modify|edit|change|touch)|without\s+modifying|read-?only\s+(?:reference|check))/i;
const WORKER_LIST_ITEM_PATH_LEAD_RE =
  /^\s*(?:[-*]|\d+[.)])\s+[`*]*((?:guard|spec|tools|\.github)\/[A-Za-z0-9_./*{},-]+)[`*]*(?:\s*[:：]|\s*$)/;
const WORKER_JP_EDIT_TAIL_RE =
  /(?:追加|追記|修正|変更|更新|書き換え|編集|削除|除去|拡張|広げる|緩和|導入|実装|揃え|直し|直す|足す)/;
const WORKER_JP_READONLY_VERB_RE =
  /(?:参照|確認|実行|起動|使う|使用|利用|通す|保つ|読む|読込|検査|復元|配置|照合)/;
const WORKER_EN_EDIT_PREFIX_RE =
  /\b(?:create|add|edit|modify|update|change|patch|rewrite|extend|fix|delete|remove|write)\s+(?:(?:a|an|new|the)\s+)*[`"']?$/i;
const WORKER_EN_ADD_TO_PREFIX_RE = /\b(?:add|append|insert|wire)\b[^.\n]{0,60}\b(?:to|in|into)\s+[`"']?$/i;
const WORKER_RUN_GUARD_CMD_RE =
  /`?(?:bash\s+guard\/(?:scan|flags|judge|deploy-lint)\.sh|node\s+tools\/place-plugin-dlls\.mjs)`?/gi;
const WORKER_JP_TARGET_BRIDGE_RE =
  /^\s*(?:の\s*[^。、,\nはが]{1,40}?|(?:[（(][^）)\n]{1,30}[）)]\s*)?(?:\d+(?:[〜~-]\d+)?\s*行目(?:付近)?)?)?\s*(?:を|へ|に)/;

function lineTargetsWorkerForbiddenEdit(line, rawPath) {
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const idx = line.indexOf(rawPath, searchFrom);
    if (idx < 0) return false;
    searchFrom = idx + rawPath.length;
    const before = line.slice(Math.max(0, idx - 80), idx);
    const after = line.slice(idx + rawPath.length).replace(/^[`"']+/, '');
    if (WORKER_EN_EDIT_PREFIX_RE.test(before) || WORKER_EN_ADD_TO_PREFIX_RE.test(before)) {
      return true;
    }
    if (
      /^\s*[:：]/.test(after) &&
      (WORKER_JP_EDIT_TAIL_RE.test(after) ||
        /\b(?:add|edit|modify|update|change|patch|rewrite|extend|fix|remove|replace)\b/i.test(after))
    ) {
      return true;
    }
    const bridge = WORKER_JP_TARGET_BRIDGE_RE.exec(after);
    if (bridge) {
      const rest = after.slice(bridge[0].length);
      if (
        /^[^。\n]{0,60}?(?:追加する|追記する|足す|直す|修正する|変更する|更新する|書き換える|編集する|削除する|除去する|拡張する|広げる|緩和する|揃える|導入する)/.test(
          rest,
        )
      ) {
        return true;
      }
      if (
        WORKER_JP_EDIT_TAIL_RE.test(rest.slice(0, 48)) &&
        !WORKER_JP_READONLY_VERB_RE.test(rest.slice(0, 40))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function validateWorkerAllowedTargetPaths(candidate = {}, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const title = String(candidate?.title ?? '').trim();
  const body = String(candidate?.body ?? '').trim();
  const scoped = stripNonGoalsSections(body);
  const forbiddenTargets = new Set();
  const hasNewRegressionTarget = [
    ...extractRawReferencedPaths(title),
    ...extractRawReferencedPaths(scoped),
  ].some((p) => isNewRegressionScenarioPath(p) && !existsSync(resolve(repoRoot, p)));
  const isForbiddenWorkerTarget = (p) => {
    if (!isLockedGatingTarget(p)) return false;
    if (isNewRegressionScenarioPath(p) && !existsSync(resolve(repoRoot, p))) return false;
    if (String(p ?? '').trim().toLowerCase() === REGRESSION_INDEX_FILE && hasNewRegressionTarget) return false;
    return true;
  };

  const titlePaths = extractRawReferencedPaths(title).filter((p) => isForbiddenWorkerTarget(p));
  if (titlePaths.length > 0 && !WORKER_NON_MODIFY_LINE_RE.test(title)) {
    for (const p of titlePaths) forbiddenTargets.add(p);
  }

  const lines = scoped.replace(/\r/g, '').split('\n');
  let inAccept = false;
  let sectionKind = 'default';
  for (const line of lines) {
    if (!inAccept && /^```accept(?:\s|$)/.test(line)) {
      inAccept = true;
      continue;
    }
    if (inAccept) {
      if (/^```[ \t]*$/.test(line)) inAccept = false;
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      const heading = line.trim();
      if (WORKER_EDIT_HEADING_RE.test(heading)) sectionKind = 'edit';
      else if (WORKER_BACKGROUND_HEADING_RE.test(heading)) sectionKind = 'background';
      else sectionKind = 'default';
      continue;
    }
    if (WORKER_NON_MODIFY_LINE_RE.test(line)) continue;
    const withoutRunCmd = line.replace(WORKER_RUN_GUARD_CMD_RE, '');
    const lineForbidden = extractRawReferencedPaths(withoutRunCmd).filter((p) => isForbiddenWorkerTarget(p));
    if (lineForbidden.length === 0) continue;
    const leadMatch = WORKER_LIST_ITEM_PATH_LEAD_RE.exec(line);
    if (sectionKind === 'edit' && leadMatch && isForbiddenWorkerTarget(leadMatch[1])) {
      forbiddenTargets.add(leadMatch[1]);
      continue;
    }
    if (sectionKind !== 'background') {
      for (const p of lineForbidden) {
        if (lineTargetsWorkerForbiddenEdit(withoutRunCmd, p)) {
          forbiddenTargets.add(p);
        }
      }
    }
  }

  if (forbiddenTargets.size > 0) {
    const list = [...forbiddenTargets].sort();
    return {
      ok: false,
      forbiddenPaths: list,
      reason: `task instructs worker to modify worker-forbidden gating/harness/CI path(s) (${list.join(', ')}); guard/judge.sh, diff-review.mjs, and agent-v2.yml hard-reject worker PRs touching isLockedGatingTarget paths (guard/, harness specs, tools/harness-v2/, tools/place-plugin-dlls.mjs, tools/select-targets.mjs, tools/plugin-run/{run,flp}.mjs, tools/e2e/{run,judge*,coverage,lib,test,scenarios/smoke}, existing scenarios/regression/, tools/perf-gate/, tools/boot-check/, tools/smoke/, tools/ab/gates.mjs, or .github/{workflows,actions}/; return noop if the fix requires a harness PR)`,
    };
  }
  return { ok: true, forbiddenPaths: [] };
}

function normalizeGraphqlIssueAuthor(author) {
  if (!author || typeof author !== 'object') return null;
  const rawLogin = String(author.login ?? '').trim();
  if (!rawLogin) return null;
  const typename = String(author.__typename ?? '');
  if (typename === 'Bot') {
    const login = rawLogin.endsWith('[bot]') ? rawLogin : `${rawLogin}[bot]`;
    return { type: 'Bot', login };
  }
  if (typename === 'User') {
    return { type: 'User', login: rawLogin };
  }
  return { type: typename, login: rawLogin };
}

function isTrustedIssueAuthor(user) {
  if (!user || typeof user.login !== 'string') return false;
  if (user.type === 'User') return TRUSTED_OPERATOR_LOGINS.has(user.login);
  return user.type === 'Bot' && user.login === WORKER_BOT_LOGIN;
}

export function isDecomposeRequestComment(comment) {
  if (!comment || typeof comment !== 'object') return false;
  if (comment.user?.type !== 'Bot' || comment.user?.login !== WORKER_BOT_LOGIN) return false;
  const body = String(comment.body ?? '').trim();
  return body.startsWith(DECOMPOSE_REQUEST_MARKER);
}

export function hasActiveDecomposeRequest(comments = []) {
  if (!Array.isArray(comments)) return false;
  let active = false;
  for (const c of comments) {
    if (c?.user?.type !== 'Bot') continue;
    const login = String(c.user?.login ?? '');
    const body = String(c?.body ?? '').trim();
    if (login === BRIDGE_BOT_LOGIN && (body.startsWith(SENDBACK_MARKER) || body.includes(UNBLOCKED_RETRY_MARKER))) {
      active = false;
    } else if (login === WORKER_BOT_LOGIN) {
      if (body.includes(PM_DECOMPOSED_MARKER_PREFIX) || body.includes(PM_REPLENISHED_MARKER_PREFIX)) {
        active = false;
      } else if (body.startsWith(DECOMPOSE_REQUEST_MARKER)) {
        active = true;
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

const PM_DECOMPOSED_PREREQ_RE = /<!--\s*harness-v2:pm-decomposed\s+prereq=#(\d+)\s*-->/g;

export function extractPmDecomposedPrereqs(comments = []) {
  if (!Array.isArray(comments)) return [];
  const prereqs = new Set();
  for (const c of comments) {
    if (!c || typeof c !== 'object') continue;
    const actor = c.user;
    if (!actor || actor.type !== 'Bot' || actor.login !== WORKER_BOT_LOGIN) continue;
    const body = String(c.body ?? '');
    for (const m of body.matchAll(PM_DECOMPOSED_PREREQ_RE)) {
      const num = Number(m[1]);
      if (Number.isInteger(num) && num > 0) prereqs.add(num);
    }
  }
  return [...prereqs].sort((a, b) => a - b);
}

export function inferHotFiles(issue = {}) {
  const scopedBody = stripNonGoalsSections(issue?.body ?? '');
  const combined = `${issue?.title ?? ''}\n${scopedBody}`;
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
  if (typeof item === 'string') return { title: item, body: '', stateReason: null, trustedAuthor: undefined };
  return {
    title: String(item?.title ?? ''),
    body: String(item?.body ?? ''),
    stateReason: item?.stateReason ? String(item.stateReason).trim().toUpperCase() : null,
    trustedAuthor: item?.trustedAuthor,
  };
}

const PM_SPLIT_SUPERSEDED_RE = /<!-- harness-v2:pm-split\s+superseded-by=#\d+(?:,#\d+)*\s*-->/;
const HARNESS_COMMENT_MARKER_RE = /<!--\s*harness-v2:/i;
const PM_MARKER_EXACT_RE = /<!-- harness-v2:pm-triage -->/g;
const PM_SPLIT_CHILD_EXACT_RE = /<!-- harness-v2:pm-split-from #\d+ -->/g;

function hasDisallowedHarnessMarker(text = '', { allowPmMarker = false, allowSplitChildMarker = false } = {}) {
  let stripped = String(text ?? '');
  if (allowPmMarker) stripped = stripped.replace(PM_MARKER_EXACT_RE, '');
  if (allowSplitChildMarker) stripped = stripped.replace(PM_SPLIT_CHILD_EXACT_RE, '');
  return HARNESS_COMMENT_MARKER_RE.test(stripped);
}

export function isSupersededSplitMonolith(entry) {
  return (
    entry?.stateReason === 'NOT_PLANNED' &&
    PM_SPLIT_SUPERSEDED_RE.test(String(entry?.body ?? '')) &&
    entry?.trustedAuthor === true
  );
}

export function extractAbortedSplitTarget(entry) {
  if (entry?.stateReason !== 'NOT_PLANNED' || entry?.trustedAuthor !== true) return null;
  const m = PM_SPLIT_ABORTED_RE.exec(String(entry?.body ?? ''));
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function appendSplitMarkerToBody(body = '', splitMarker = '') {
  const base = String(body ?? '').trimEnd();
  const marker = String(splitMarker ?? '').trim();
  if (!marker) return base.slice(0, MAX_GITHUB_ISSUE_BODY_CHARS);
  const alreadyStamped =
    (PM_SPLIT_SUPERSEDED_RE.test(marker) && PM_SPLIT_SUPERSEDED_RE.test(base)) ||
    (PM_SPLIT_ABORTED_RE.test(marker) && PM_SPLIT_ABORTED_RE.test(base)) ||
    base.includes(marker);
  if (alreadyStamped) {
    return base.length <= MAX_GITHUB_ISSUE_BODY_CHARS ? base : base.slice(0, MAX_GITHUB_ISSUE_BODY_CHARS);
  }
  if (!base) return marker.slice(0, MAX_GITHUB_ISSUE_BODY_CHARS);
  const combined = `${base}\n\n${marker}`;
  if (combined.length <= MAX_GITHUB_ISSUE_BODY_CHARS) return combined;
  const suffix = `\n\n... [truncated]\n\n${marker}`;
  const headBudget = Math.max(0, MAX_GITHUB_ISSUE_BODY_CHARS - suffix.length);
  return `${base.slice(0, headBudget).trimEnd()}${suffix}`.slice(0, MAX_GITHUB_ISSUE_BODY_CHARS);
}

const MULTI_PLUGIN_MONOLITH_TITLE_RE =
  /(?:第\s*\d+\s*段\s*(?:[BG]\d|\d+\s*件)|(?:未着地|残り)\s*(?:[2-9]|\d{2,})\s*件)/i;
const FRUITY_WRAPPER_RE = /fruity[\s_-]*wrapper/i;
const EXTERNAL_VST3_PLUGIN_RES = [/serum\s*2/i, /\bvital\b/i, /\bott\b/i, /fresh\s*air/i, /\bgclip\b/i, /kilohearts/i];

const SUBSTANTIVE_ATTEMPT_FAILED_RE =
  /<!--\s*harness-v2:attempt:failed\s+tier=(primary|slow)\s+stage=(agent|judge|export|diff-review)\s*-->/;

function isSubstantiveFailureResetComment(comment) {
  if (comment?.user?.type !== 'Bot') return false;
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) return false;
  const body = String(comment?.body ?? '');
  return body.includes(SENDBACK_MARKER) || body.includes(UNBLOCKED_RETRY_MARKER);
}

/**
 * Counts worker `attempt:failed` comments on substantive stages (`agent`, `judge`, `export`,
 * `diff-review`) after the latest bridge `SENDBACK_MARKER` or `UNBLOCKED_RETRY_MARKER` comment.
 * Intentionally conservative vs `model-router.mjs` `analyzeAttemptHistory()` (which also counts
 * `llm-review:changes-requested` and slow-tier `open-pr` failures) because this gate only governs
 * splitting `NO_PR` stalled `In progress` targets.
 */
export function countSubstantiveAttemptFailures(comments = []) {
  if (!Array.isArray(comments)) return 0;
  let count = 0;
  for (const c of comments) {
    if (c?.user?.type !== 'Bot') continue;
    if (isSubstantiveFailureResetComment(c)) {
      count = 0;
      continue;
    }
    const login = String(c?.user?.login ?? '');
    const body = String(c?.body ?? '');
    if (login === WORKER_BOT_LOGIN && SUBSTANTIVE_ATTEMPT_FAILED_RE.test(body)) {
      count++;
    }
  }
  return count;
}

/**
 * Gate for splitting an `In progress` target monolith.
 * Continuously-retrying monoliths receive a fresh `status:in-progress` marker within ~30s of every
 * failure while `pm-plan` takes 2-4m, so waiting for `status:in-progress` to clear would deadlock
 * them permanently. Instead, this gate strictly requires >= MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS
 * substantive worker failures since the latest sendback/unblocked-retry, 0 open `agent/issue-<N>`
 * PRs, and `!pm-split-from` (never a split child or attempt 1-2 run). The mid-flight orphan-PR race
 * window is narrowed by `agent-v2.yml` `open-pr` (pre-commit and pre-push live `state === "open"`
 * checks), with residual recovery by `diff-review`/`report` closed-issue guards and `oc-bridge`'s
 * `close-orphan-pr-if-issue-closed` + `set-status` (`issue.state !== "OPEN"`) guards.
 */
export function canSplitInProgressTarget(target = {}, comments = [], linkedPrs = []) {
  if (Array.isArray(linkedPrs) && linkedPrs.length > 0) {
    return { ok: false, failedCount: 0, reason: 'has open PR(s)' };
  }
  const body = String(target?.body ?? '');
  if (body.includes(PM_SPLIT_CHILD_MARKER_PREFIX)) {
    return { ok: false, failedCount: 0, reason: 'is already a split child (pm-split-from)' };
  }
  const failedCount = countSubstantiveAttemptFailures(comments);
  const rawCount = Number(target?.commentsCount ?? target?.comments ?? 0);
  const commentsCount = Math.max(
    Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 0,
    Array.isArray(comments) ? comments.length : 0,
  );
  if (failedCount >= MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS) {
    return { ok: true, failedCount };
  }
  return {
    ok: false,
    failedCount,
    reason: `not stalled enough (failedAttempts=${failedCount}/${MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS}, comments=${commentsCount})`,
  };
}

export function detectBacklogAlerts(issue = {}, linkedPrs = []) {
  const alerts = [];
  const openBlockers = Array.isArray(issue?.openBlockers) ? issue.openBlockers : [];
  const commentsCount = Number(issue?.commentsCount ?? 0);
  const recentFailedWindowCount = Number(issue?.recentFailedWindowCount ?? 0);
  const title = String(issue?.title ?? '');
  const body = String(issue?.body ?? '');
  const scopedBody = stripNonGoalsSections(body);
  const acceptCmd = extractSingleAcceptCommand(body) ?? '';
  const pluginTargets = extractPluginRunTargets(acceptCmd, title);
  const extInTitle = EXTERNAL_VST3_PLUGIN_RES.filter((re) => re.test(title)).length;
  const extInScoped = EXTERNAL_VST3_PLUGIN_RES.filter((re) => re.test(`${title}\n${scopedBody}`)).length;

  if (openBlockers.length > 0 && (commentsCount === 0 || openBlockers.length >= 2)) {
    alerts.push('STALE_BLOCKED');
  }
  if (
    pluginTargets.length >= 2 ||
    MULTI_PLUGIN_MONOLITH_TITLE_RE.test(title) ||
    (FRUITY_WRAPPER_RE.test(title) && extInTitle >= 1) ||
    extInScoped >= 2
  ) {
    alerts.push('MULTI_PLUGIN_BATCH');
  }
  const hasOpenPr = Array.isArray(linkedPrs) && linkedPrs.length > 0;
  if ((commentsCount >= 15 || recentFailedWindowCount >= MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS) && !hasOpenPr) {
    alerts.push('HIGH_CHURN');
  }
  return alerts;
}

function tokenizeShellWords(segment = '') {
  const s = String(segment ?? '');
  const words = [];
  let cur = '';
  let hasToken = false;
  let quote = null;
  let escape = false;
  let skipNextWord = false;
  const flush = () => {
    if (!hasToken) return;
    if (skipNextWord) skipNextWord = false;
    else words.push(cur);
    cur = '';
    hasToken = false;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escape) {
      cur += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Flush any non-fd word preceding the redirection operator; drop pure fd prefix (e.g., 2>, 1>, &>)
      if (hasToken && !/^(?:\d+|&)$/.test(cur)) flush();
      else {
        cur = '';
        hasToken = false;
      }
      // Consume operator characters (>>, >&, <&, &>, etc.) and dup target (&1, &2)
      let j = i + 1;
      if (s[j] === ch) j++;
      if (s[j] === '&') {
        j++;
        if (/[0-9-]/.test(s[j] ?? '')) {
          while (j < s.length && /[0-9-]/.test(s[j])) j++;
          i = j - 1;
          continue;
        }
      }
      // Next word is the redirection target (attached or whitespace-separated)
      skipNextWord = true;
      i = j - 1;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  flush();
  return words;
}

const normalizePluginTargetKey = (name) => String(name ?? '').trim().toLowerCase().replace(/[\s-]+/g, '');

export function extractPluginRunTargets(acceptCmd = '', title = '') {
  if (!acceptCmd) return [];
  const found = new Set();
  for (const seg of splitShellSegments(unwrapOuterGroup(String(acceptCmd)))) {
    if (!seg.text.includes('tools/plugin-run/run.mjs')) continue;
    const words = tokenizeShellWords(seg.text);
    const scriptIdx = words.findIndex((w) => /(?:^|\/)tools\/plugin-run\/run\.mjs$/.test(w));
    if (scriptIdx === -1) continue;
    let skippedBundle = false;
    for (let i = scriptIdx + 1; i < words.length; i++) {
      const w = words[i];
      if (w === '--scene') {
        i++;
        continue;
      }
      if (w.startsWith('--')) continue;
      if (!skippedBundle && /[\/\\$]/.test(w)) {
        skippedBundle = true;
        continue;
      }
      const key = normalizePluginTargetKey(w);
      if (key) found.add(key);
    }
  }
  // Drop standard baseline regression control ("Fruity Balance") when paired with other target plugins
  // unless the title itself explicitly names Fruity Balance.
  if (found.size > 1 && found.has('fruitybalance') && !/fruity[\s-]*balance/i.test(String(title ?? ''))) {
    found.delete('fruitybalance');
  }
  return [...found].sort();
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
  'wasm', 'dll', 'exe', 'x64', 'x86', 'ui', 'ux', 'api', 'e2e', 'ci', 'cd', 'pr', 'prs', 'v1', 'v2', 'ok',
  'fix', 'add', 'implement', 'update', 'remove', 'delete', 'enable', 'disable', 'support', 'create', 'build',
  'resolve', 'prevent', 'stabilize', 'repair', 'refactor', 'improve', 'optimize', 'integrate', 'extract',
  'split', 'merge', 'task', 'bug', 'feature', 'issue', 'plugin', 'plugins', 'effect', 'effects',
  'instrument', 'instruments', 'generator', 'generators', 'builtin', 'built-in', 'external', 'native',
  'single', 'standalone', 'module', 'bundle', 'vst', 'vst2', 'vst3', 'test', 'tests', 'check', 'verify',
  'for', 'the', 'and', 'with', 'from', 'into', 'on', 'in', 'to', 'of', 'by', 'as', 'at', 'is', 'be', 'an',
  'or', 'not', 'no', 'new', 'all', 'only', 'stage', 'part', 'step', 'batch', 'wave', 'phase', 'round',
  'fps', 'hz', 'ms', 'px', 'dpr', 'dpr1', 'dpr2', 'json', 'tsv', 'md', 'sh', 'js', 'mjs', 'ts', 'rs',
  'c', 'h', 'src', 'app', 'lift', 'tools', 'spec', 'docs', 'guard', 'pm', 'r2', 'kv', 'sha', 'sha256',
  'oidc', 'wip', 'mvp', '0', '1',
]);
const SHARED_BRAND_PREFIX_TOKENS = new Set([
  'fruity', 'fab', 'filter', 'fabfilter', 'softube', 'kilohearts', 'aom', 'a.o.m', 'u-he', 'uhe', 'fl', 'studio', 'valhalla', 'khs',
]);
const VERSION_UNIT_AFTER_RE = /^\s*(?:件|段|波|弾|回|秒|分|%|hz|fps|ms|px|mb|gb|kb|プラグイン|wasm)(?![A-Za-z0-9_])/i;

export function extractTitleSubjectTokens(title = '') {
  const nfkc = String(title ?? '')
    .normalize('NFKC')
    .replace(WAVE_ORDINAL_RE, ' ')
    .replace(/\b(?:[Cc]-\d+|[Pp][123]|[Ll]-\d+)\b/g, ' ');
  const matches = [...nfkc.matchAll(/[A-Za-z0-9]+(?:[._/-][A-Za-z0-9]+)*/g)];
  const out = [];
  for (let i = 0; i < matches.length; i++) {
    const raw = matches[i][0];
    if (!/[A-Za-z]/.test(raw)) continue;
    const start = matches[i].index ?? 0;
    const end = start + raw.length;
    const parts = raw.includes('/')
      ? [raw.toLowerCase()]
      : raw
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
    const keptParts = parts.filter((p) => /[a-z]/.test(p) && !GENERIC_TITLE_SUBJECT_TOKENS.has(p));
    if (keptParts.length === 0) continue;
    const lastPart = keptParts[keptParts.length - 1];
    const next = matches[i + 1];
    if (next && /^\d{1,2}(?:\.\d{1,3})*$/.test(next[0]) && !SHARED_BRAND_PREFIX_TOKENS.has(lastPart)) {
      const between = nfkc.slice(end, next.index ?? end);
      const afterNext = nfkc.slice((next.index ?? 0) + next[0].length);
      if (/^[ \t]+$/.test(between) && !VERSION_UNIT_AFTER_RE.test(afterNext)) {
        const normVer = next[0].replace(/(?:\.0)+$/, '');
        if (/^\d+(?:\.\d+)*$/.test(normVer)) {
          keptParts[keptParts.length - 1] = `${lastPart}:${normVer}`;
        }
      }
    }
    for (const p of keptParts) out.push(p);
  }
  return new Set(out);
}

function compactEntityKey(tokens, { sorted = false } = {}) {
  const cleaned = [...tokens].map((t) => t.replace(/[^a-z0-9]/g, '')).filter(Boolean);
  if (sorted) cleaned.sort();
  return cleaned.join('');
}

function analyzeTitleSubjects(titleA = '', titleB = '') {
  const sa = extractTitleSubjectTokens(titleA);
  const sb = extractTitleSubjectTokens(titleB);
  if (sa.size === 0 || sb.size === 0) {
    return { distinct: false, disjoint: false, brandOnlyShared: false, hasVersionMismatch: false };
  }
  const tokenStem = (t) => t.replace(/:\d+(?:\.\d+)*$/, '');
  const tokenMajor = (t) => {
    const m = /:(\d+)(?:\.\d+)*$/.exec(t);
    return m ? m[1] : null;
  };
  const toMajorToken = (t) => {
    const major = tokenMajor(t);
    return major ? `${tokenStem(t)}:${major}` : t;
  };
  const ma = new Set([...sa].map(toMajorToken));
  const mb = new Set([...sb].map(toMajorToken));
  const onlyA = [...ma].filter((t) => !mb.has(t));
  const onlyB = [...mb].filter((t) => !ma.has(t));
  if (
    onlyA.length === 0 ||
    onlyB.length === 0 ||
    compactEntityKey(onlyA) === compactEntityKey(onlyB) ||
    compactEntityKey(onlyA, { sorted: true }) === compactEntityKey(onlyB, { sorted: true })
  ) {
    return { distinct: false, disjoint: false, brandOnlyShared: false, hasVersionMismatch: false };
  }
  const stemsA = new Set([...ma].map(tokenStem));
  const stemsB = new Set([...mb].map(tokenStem));
  const sharedStems = [...stemsA].filter((s) => stemsB.has(s));
  const disjoint = sharedStems.length === 0;
  const brandOnlyShared = !disjoint && sharedStems.every((s) => SHARED_BRAND_PREFIX_TOKENS.has(s));
  const hasFruityBrand = stemsA.has('fruity') && stemsB.has('fruity');
  const hasVersionMismatch = onlyA.some((a) => {
    const stemA = tokenStem(a);
    const majA = tokenMajor(a);
    return onlyB.some((b) => {
      if (b === a || tokenStem(b) !== stemA) return false;
      const majB = tokenMajor(b);
      if (majA !== null && majB !== null && majA !== majB) return true;
      if (hasFruityBrand && ((majA === null && Number(majB) >= 2) || (majB === null && Number(majA) >= 2))) {
        return true;
      }
      return false;
    });
  });
  return { distinct: true, disjoint, brandOnlyShared, hasVersionMismatch };
}

export function hasDistinctTitleSubjects(titleA = '', titleB = '') {
  return analyzeTitleSubjects(titleA, titleB).distinct;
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
  const subjectCmp = analyzeTitleSubjects(ea.title, eb.title);
  const distinctSubjects = subjectCmp.distinct;
  const distinctTitleEntityExemption =
    !exactNormalizedTitle &&
    (subjectCmp.disjoint || subjectCmp.brandOnlyShared || subjectCmp.hasVersionMismatch);
  const targetsA = extractPluginRunTargets(acceptA, ea.title);
  const targetsB = extractPluginRunTargets(acceptB, eb.title);
  const hasBothPluginTargets = targetsA.length > 0 && targetsB.length > 0;
  const setB = new Set(targetsB);
  const pluginOverlapCount = hasBothPluginTargets ? targetsA.filter((t) => setB.has(t)).length : 0;
  const disjointPluginTargets = hasBothPluginTargets && pluginOverlapCount === 0 && !exactNormalizedTitle;
  const aNotPlanned = ea.stateReason === 'NOT_PLANNED';
  const bNotPlanned = eb.stateReason === 'NOT_PLANNED';
  // Narrow exemption strictly to retired pre-L-104 legacy multi-plugin NOT_PLANNED batches (e.g. #1466/#1467 bulk-closed
  // with retired pre-L-104 naming before Project Crucible). Modern human-rejected NOT_PLANNED batches have zero
  // LEGACY_FL_NAME_RE tokens (enforced by L-104) and STILL block single-plugin re-filing loops (L-117).
  const isRetiredPreL104PluginBatch = (entry, targets) =>
    entry.stateReason === 'NOT_PLANNED' && targets.length >= 2 && LEGACY_FL_NAME_RE.test(entry.body);
  const rescopedFromNotPlannedBatch =
    hasBothPluginTargets &&
    !exactNormalizedTitle &&
    ((isRetiredPreL104PluginBatch(eb, targetsB) && !aNotPlanned && targetsA.length === 1) ||
      (isRetiredPreL104PluginBatch(ea, targetsA) && !bNotPlanned && targetsB.length === 1));
  const normWs = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
  const exactSameAccept = Boolean(acceptA && acceptB && normWs(acceptA) === normWs(acceptB));
  const exactSamePaths = Boolean(pathScore !== null && pathScore === 1);
  const identicalAcceptAndPaths = exactSameAccept && exactSamePaths;
  let isDuplicate = false;
  if (waveExemption || disjointPluginTargets || rescopedFromNotPlannedBatch) {
    isDuplicate = false;
  } else if (distinctTitleEntityExemption && !identicalAcceptAndPaths) {
    // Intentional trade-off for Japanese boilerplate plugin templates: disjoint/brand-prefixed
    // entity names bypass compositeScore whenever accept or paths differ (shared boilerplate +
    // shared plugins.rs would otherwise exceed COMPOSITE_DUP_THRESHOLD), while exact identical
    // accept AND identical paths still fall through to compositeScore below.
    isDuplicate = false;
  } else if (exactNormalizedTitle || (!distinctSubjects && effectiveTitleScore >= HIGH_TITLE_DUP_THRESHOLD)) {
    isDuplicate = true;
  } else if (disjointTargets) {
    isDuplicate = compositeScore >= COMPOSITE_DUP_THRESHOLD;
  } else if (distinctTitleEntityExemption) {
    // Identical accept command AND identical referenced paths: do not bypass compositeScore.
    isDuplicate = compositeScore >= COMPOSITE_DUP_THRESHOLD;
  } else {
    isDuplicate = effectiveTitleScore >= TITLE_DUP_THRESHOLD || compositeScore >= COMPOSITE_DUP_THRESHOLD;
  }
  return { titleScore, acceptScore, pathScore, compositeScore, disjointOrdinals, isDuplicate };
}

export function checkBudget({
  openIssues = [],
  triggerPr = null,
  decomposeTarget = null,
} = {}) {
  const nonPrOpen = openIssues.filter((i) => !i?.pull_request);
  const openTaskCount = nonPrOpen.length;
  const isIssueBlocked = (i) =>
    (Array.isArray(i?.openBlockers) && i.openBlockers.length > 0) || i?.blockedTruncated === true;
  const blockedTaskCount = nonPrOpen.filter((i) => isIssueBlocked(i)).length;
  const runnableOpenCount = Math.max(0, openTaskCount - blockedTaskCount);
  const queueStats = { openTaskCount, runnableOpenCount, blockedTaskCount };
  if (decomposeTarget != null) {
    const targetNum = Number(decomposeTarget?.number);
    const pfx = `issue #${targetNum}`;
    const denyDecompose = (reason) => ({
      allow: false,
      mode: 'decompose',
      ...(Number.isInteger(targetNum) && targetNum > 0 ? { targetIssue: targetNum } : {}),
      reason,
      ...queueStats,
      remainingSlots: 0,
    });
    const issueType = String(decomposeTarget.issueType ?? decomposeTarget.type?.name ?? '');
    const cmts = decomposeTarget.comments, blks = decomposeTarget.openBlockers;
    const priorDecomposes = Array.isArray(cmts) ? countPmDecomposedComments(cmts) : 0;
    const openBlockerCount = Array.isArray(blks) ? blks.filter((b) => String(b?.state ?? 'open').toLowerCase() === 'open').length : 0;
    for (const [bad, reason] of [
      [!Number.isInteger(targetNum) || targetNum <= 0, 'invalid decompose target issue number'],
      [Boolean(decomposeTarget.pull_request), `${pfx} is a pull request`],
      [String(decomposeTarget.state ?? '').toLowerCase() !== 'open', `${pfx} is not open`],
      [issueType !== 'Task', `${pfx} type is not Task (${issueType || 'none'})`],
      [decomposeTarget.user !== undefined && !isTrustedIssueAuthor(decomposeTarget.user), `${pfx} author is not trusted`],
      [!Array.isArray(cmts), `${pfx} comments unverified`],
      [decomposeTarget.decomposeComment != null && !isDecomposeRequestComment(decomposeTarget.decomposeComment), `${pfx} trigger comment is not a decompose-request from ${WORKER_BOT_LOGIN}`],
      [priorDecomposes >= MAX_DECOMPOSE_PER_ISSUE, `${pfx} already decomposed (${priorDecomposes}/${MAX_DECOMPOSE_PER_ISSUE})`],
      [Array.isArray(cmts) && !hasActiveDecomposeRequest(cmts), `${pfx} has no active decompose-request comment`],
      [!Array.isArray(blks), `${pfx} blocked_by state unverified`],
      [openBlockerCount > 0, `${pfx} already has ${openBlockerCount} open blocked_by blocker(s)`],
      [decomposeTarget.blockingDependentsTruncated === true, `${pfx} blocking dependents graph exceeded safety cap (${MAX_TRANSITIVE_DEPENDENTS}); fail-closed to avoid cycles`],
    ]) {
      if (bad) return denyDecompose(reason);
    }
    const remainingSlots = MAX_ISSUES_PER_DECOMPOSE;
    const otherRunnableOpenCount = nonPrOpen.filter(
      (i) => Number(i?.number) !== targetNum && !isIssueBlocked(i),
    ).length;
    const queueConfirmedStarved = otherRunnableOpenCount === 0;
    return {
      allow: true,
      mode: 'decompose',
      canReplenish: queueConfirmedStarved,
      otherRunnableOpenCount,
      targetIssue: targetNum,
      reason: `decompose eligible for #${targetNum} (open=${openTaskCount}, runnable=${runnableOpenCount}, maxNew=${remainingSlots})`,
      ...queueStats,
      remainingSlots,
    };
  }
  if (prHasLinkedIssue(triggerPr)) {
    return {
      allow: false,
      reason: 'merged PR has linked issue (handled by issues:closed)',
      ...queueStats,
      remainingSlots: 0,
    };
  }
  const remainingSlots = MAX_ISSUES_PER_RUN;
  return {
    allow: true,
    reason: `triage eligible (open=${openTaskCount}, runnable=${runnableOpenCount}, blocked=${blockedTaskCount}, maxNew=${remainingSlots})`,
    ...queueStats,
    remainingSlots,
  };
}

function validateRationaleText(rawRationale, contextLabel) {
  if (typeof rawRationale !== 'string') {
    return { ok: false, error: `${contextLabel} rationale must be a string` };
  }
  const rationale = rawRationale.trim();
  if (rationale.length < 10 || rationale.length > 1000) {
    return { ok: false, error: `${contextLabel} rationale length out of bounds (10..1000)` };
  }
  if (hasDisallowedHarnessMarker(rationale)) {
    return {
      ok: false,
      error: `${contextLabel} rationale contains reserved harness marker (<!-- harness-v2:...)`,
    };
  }
  const legacyHit = LEGACY_FL_NAME_RE.exec(rationale);
  if (legacyHit || rationale.includes('[retired-legacy-name]')) {
    const token = legacyHit ? legacyHit[0].trim() : '[retired-legacy-name]';
    return {
      ok: false,
      error: `${contextLabel} rationale contains retired legacy naming (${JSON.stringify(token)}); expected Signature Studio / ss-* naming (L-104)`,
    };
  }
  return { ok: true, rationale };
}

function validateBlockedByLocalIndices(rawLocal, idx, contextLabel) {
  if (rawLocal === undefined) return { ok: true, indices: [] };
  if (!Array.isArray(rawLocal)) {
    return { ok: false, error: `${contextLabel} blocked_by_local must be an array` };
  }
  const indices = new Set();
  for (const raw of rawLocal) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw >= idx) {
      return {
        ok: false,
        error: `${contextLabel} blocked_by_local index ${JSON.stringify(raw)} out of bounds (must be integer 0 <= j < ${idx})`,
      };
    }
    indices.add(raw);
  }
  return { ok: true, indices: [...indices].sort((a, b) => a - b) };
}

export function validatePmPlan(
  rawPlan,
  {
    openIssues = [],
    closedIssues = [],
    openPrs = [],
    triggerPr = null,
    decomposeTarget = null,
    repoRoot = DEFAULT_REPO_ROOT,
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
    return { ok: true, action: 'noop', reason: reason.slice(0, 1000), issues: [], unblocks: [], splits: [], ...decomposeMeta };
  }
  if (action !== 'apply') {
    return { ok: false, error: `invalid action: ${JSON.stringify(rawPlan.action)}` };
  }
  const budget = checkBudget({ openIssues, triggerPr, decomposeTarget });
  if (!budget.allow) {
    return {
      ok: true,
      action: 'noop',
      reason: `suppressed by budget cap: ${budget.reason}`,
      issues: [],
      unblocks: [],
      splits: [],
      ...decomposeMeta,
    };
  }
  const rawMode = rawPlan.mode === undefined || rawPlan.mode === null ? '' : String(rawPlan.mode).trim().toLowerCase();
  let effectiveMode = 'apply';
  if (isDecompose) {
    if (rawMode === 'replenish') {
      if (!budget.canReplenish) {
        return { ok: false, error: 'mode "replenish" is only permitted when 0 other runnable tasks exist (excluding target)' };
      }
      effectiveMode = 'replenish';
    } else if (rawMode === '' || rawMode === 'decompose') {
      effectiveMode = 'decompose';
    } else {
      return { ok: false, error: `invalid mode: ${JSON.stringify(rawPlan.mode)}` };
    }
  } else if (rawMode) {
    return { ok: false, error: `mode ${JSON.stringify(rawPlan.mode)} is only permitted on decompose-request events` };
  }

  if (rawPlan.issues !== undefined && !Array.isArray(rawPlan.issues)) {
    return { ok: false, error: 'issues must be an array' };
  }
  if (rawPlan.unblocks !== undefined && !Array.isArray(rawPlan.unblocks)) {
    return { ok: false, error: 'unblocks must be an array' };
  }
  if (rawPlan.splits !== undefined && !Array.isArray(rawPlan.splits)) {
    return { ok: false, error: 'splits must be an array' };
  }
  const rawIssues = rawPlan.issues ?? [];
  const rawUnblocks = rawPlan.unblocks ?? [];
  const rawSplits = rawPlan.splits ?? [];

  if (isDecompose) {
    if (rawUnblocks.length > 0 || rawSplits.length > 0) {
      return { ok: false, error: 'unblocks and splits are not permitted on decompose-request events' };
    }
    if (rawIssues.length === 0) {
      return { ok: false, error: 'decompose/replenish requires 1 issue in issues array' };
    }
    if (rawIssues.length > budget.remainingSlots) {
      return { ok: false, error: `proposed ${rawIssues.length} issues exceeds remaining slot limit (${budget.remainingSlots})` };
    }
  } else {
    if (rawIssues.length + rawUnblocks.length + rawSplits.length === 0) {
      return { ok: false, error: 'action=apply requires at least one of issues, unblocks, or splits' };
    }
    if (rawUnblocks.length > MAX_UNBLOCKS_PER_RUN) {
      return { ok: false, error: `proposed ${rawUnblocks.length} unblocks exceeds limit (${MAX_UNBLOCKS_PER_RUN})` };
    }
    if (rawSplits.length > MAX_SPLITS_PER_RUN) {
      return { ok: false, error: `proposed ${rawSplits.length} splits exceeds limit (${MAX_SPLITS_PER_RUN})` };
    }
    const splitReplacementCount = rawSplits.reduce(
      (sum, s) => sum + (Array.isArray(s?.replacements) ? s.replacements.length : 0),
      0,
    );
    const totalProposedCreated = rawIssues.length + splitReplacementCount;
    if (totalProposedCreated > budget.remainingSlots) {
      return {
        ok: false,
        error: `proposed ${totalProposedCreated} issues exceeds remaining slot limit (${budget.remainingSlots})`,
      };
    }
  }

  const openNonPrIssues = openIssues.filter((i) => !i?.pull_request);
  const openByNum = new Map();
  for (const i of openNonPrIssues) {
    const num = Number(i.number);
    if (Number.isInteger(num) && num > 0) openByNum.set(num, i);
  }
  const openPrsByIssue = new Map();
  for (const p of openPrs) {
    const ref = String(p?.headRefName ?? '');
    const m = /^agent\/issue-(\d+)$/.exec(ref);
    if (!m) continue;
    const issueNum = Number(m[1]);
    if (!openPrsByIssue.has(issueNum)) openPrsByIssue.set(issueNum, []);
    openPrsByIssue.get(issueNum).push(p);
  }

  // Pass 1: validate split targets & headers so splitTargetNums is complete for unblocks/blocked_by checks
  const splitTargetNums = new Set();
  const splitSpecs = [];
  for (let si = 0; si < rawSplits.length; si++) {
    const s = rawSplits[si];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      return { ok: false, error: `splits[${si}] must be an object` };
    }
    if (typeof s.target_issue !== 'number' || !Number.isInteger(s.target_issue) || s.target_issue <= 0) {
      return { ok: false, error: `splits[${si}].target_issue must be a positive integer` };
    }
    const targetIssue = s.target_issue;
    if (splitTargetNums.has(targetIssue)) {
      return { ok: false, error: `duplicate split target_issue #${targetIssue}` };
    }
    const targetOpen = openByNum.get(targetIssue);
    if (!targetOpen) {
      return { ok: false, error: `split target_issue #${targetIssue} is not an open non-PR issue` };
    }
    if (targetOpen.trustedAuthor !== true) {
      return { ok: false, error: `split target_issue #${targetIssue} author is not trusted` };
    }
    if (targetOpen.issueType !== 'Task') {
      return { ok: false, error: `split target_issue #${targetIssue} type is not Task (${targetOpen.issueType || 'none'})` };
    }
    const linkedPrs = openPrsByIssue.get(targetIssue) ?? [];
    if (linkedPrs.length > 0) {
      return {
        ok: false,
        error: `split target_issue #${targetIssue} has open PR(s) (${linkedPrs.map((p) => `#${p.number}`).join(', ')}) on agent/issue-${targetIssue}`,
      };
    }
    if (targetOpen.blockingTruncated === true) {
      return {
        ok: false,
        error: `split target_issue #${targetIssue} blocking dependents list is truncated (blockingTruncated=true); fail-closed to prevent unblocking dependents prematurely`,
      };
    }
    if (targetOpen.blockedTruncated === true) {
      return {
        ok: false,
        error: `split target_issue #${targetIssue} blocked_by list is truncated (blockedTruncated=true); fail-closed to prevent dropping inherited prerequisites`,
      };
    }
    if (s.drop_target_blockers !== undefined && !Array.isArray(s.drop_target_blockers)) {
      return { ok: false, error: `split target_issue #${targetIssue} drop_target_blockers must be an array` };
    }
    const targetCurrentBlockers = new Set((targetOpen.openBlockers ?? []).map(Number).filter(Number.isInteger));
    const targetProtectedPrereqs = new Set((targetOpen.decomposedPrereqs ?? []).map(Number).filter(Number.isInteger));
    const dropSet = new Set();
    for (const b of s.drop_target_blockers ?? []) {
      if (typeof b !== 'number' || !Number.isInteger(b) || b <= 0) {
        return {
          ok: false,
          error: `split target_issue #${targetIssue} drop_target_blockers entry ${JSON.stringify(b)} must be a positive integer`,
        };
      }
      if (b === targetIssue) {
        return {
          ok: false,
          error: `split target_issue #${targetIssue} drop_target_blockers cannot reference self #${targetIssue}`,
        };
      }
      if (!targetCurrentBlockers.has(b)) {
        return {
          ok: false,
          error: `split target_issue #${targetIssue} drop_target_blockers entry #${b} is not currently in openBlockers`,
        };
      }
      if (targetProtectedPrereqs.has(b)) {
        return {
          ok: false,
          error: `split target_issue #${targetIssue} drop_target_blockers cannot drop protected pm-decomposed prerequisite #${b} (${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${b} -->)`,
        };
      }
      dropSet.add(b);
    }
    const dropTargetBlockers = [...dropSet].sort((a, b) => a - b);
    const targetBody = String(targetOpen.body ?? '');
    const targetAccept = extractSingleAcceptCommand(targetBody) ?? '';
    const targetPluginCount = extractPluginRunTargets(targetAccept, targetOpen.title).length;
    const targetCommentsCount = Number(targetOpen.commentsCount ?? 0);
    if (targetBody.includes(PM_SPLIT_CHILD_MARKER_PREFIX) && targetPluginCount < 2 && targetCommentsCount < 10) {
      return {
        ok: false,
        error: `split target_issue #${targetIssue} is already a split child (${PM_SPLIT_CHILD_MARKER_PREFIX}) with <2 plugins and <10 comments (anti-churn guard)`,
      };
    }
    const ratCheck = validateRationaleText(s.rationale, `split #${targetIssue}`);
    if (!ratCheck.ok) return ratCheck;
    if (!Array.isArray(s.replacements) || s.replacements.length < 2) {
      return { ok: false, error: `split #${targetIssue} requires replacements array with length >= 2` };
    }
    splitTargetNums.add(targetIssue);
    splitSpecs.push({
      targetIssue,
      targetOpen,
      targetProtectedPrereqs,
      dropTargetBlockers,
      rationale: ratCheck.rationale,
      replacements: s.replacements,
    });
  }

  // Pass 2: validate unblocks (must not collide with splitTargetNums)
  const seenUnblockNums = new Set();
  const unblockedByIssue = new Map();
  const validatedUnblocks = [];
  for (let ui = 0; ui < rawUnblocks.length; ui++) {
    const u = rawUnblocks[ui];
    if (!u || typeof u !== 'object' || Array.isArray(u)) {
      return { ok: false, error: `unblocks[${ui}] must be an object` };
    }
    if (typeof u.issue !== 'number' || !Number.isInteger(u.issue) || u.issue <= 0) {
      return { ok: false, error: `unblocks[${ui}].issue must be a positive integer` };
    }
    const issueNum = u.issue;
    if (seenUnblockNums.has(issueNum)) {
      return { ok: false, error: `duplicate unblock target issue #${issueNum}` };
    }
    if (splitTargetNums.has(issueNum)) {
      return { ok: false, error: `issue #${issueNum} cannot appear in both unblocks and splits` };
    }
    const openIssue = openByNum.get(issueNum);
    if (!openIssue) {
      return { ok: false, error: `unblock issue #${issueNum} is not an open non-PR issue` };
    }
    if (openIssue.trustedAuthor !== true) {
      return { ok: false, error: `unblock issue #${issueNum} author is not trusted` };
    }
    if (openIssue.issueType !== 'Task') {
      return { ok: false, error: `unblock issue #${issueNum} type is not Task (${openIssue.issueType || 'none'})` };
    }
    if (!Array.isArray(u.remove_blockers) || u.remove_blockers.length === 0) {
      return { ok: false, error: `unblock issue #${issueNum} requires non-empty remove_blockers array` };
    }
    const removeSet = new Set();
    for (const b of u.remove_blockers) {
      if (typeof b !== 'number' || !Number.isInteger(b) || b <= 0) {
        return { ok: false, error: `unblock issue #${issueNum} remove_blockers entry ${JSON.stringify(b)} must be a positive integer` };
      }
      if (b === issueNum) {
        return { ok: false, error: `unblock issue #${issueNum} cannot remove self #${issueNum}` };
      }
      removeSet.add(b);
    }
    const removeBlockers = [...removeSet].sort((a, b) => a - b);
    const currentBlockers = new Set((openIssue.openBlockers ?? []).map(Number).filter(Number.isInteger));
    for (const b of removeBlockers) {
      if (!currentBlockers.has(b)) {
        return {
          ok: false,
          error: `unblock issue #${issueNum}: blocker #${b} is not currently in openBlockers`,
        };
      }
    }
    const protectedPrereqs = new Set((openIssue.decomposedPrereqs ?? []).map(Number).filter(Number.isInteger));
    for (const b of removeBlockers) {
      if (protectedPrereqs.has(b)) {
        return {
          ok: false,
          error: `unblock issue #${issueNum}: blocker #${b} is a protected pm-decomposed prerequisite (${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${b} -->) and cannot be removed`,
        };
      }
    }
    const ratCheck = validateRationaleText(u.rationale, `unblock #${issueNum}`);
    if (!ratCheck.ok) return ratCheck;
    seenUnblockNums.add(issueNum);
    unblockedByIssue.set(issueNum, removeSet);
    validatedUnblocks.push({ issue: issueNum, remove_blockers: removeBlockers, rationale: ratCheck.rationale });
  }

  // Pass 2.5: forbid cross-split dependency edges (all split targets in one plan must be mutually independent)
  // and ensure every open dependent of a split target is detached in unblocks
  for (const spec of splitSpecs) {
    const crossSplitBlockers = (spec.targetOpen.openBlockers ?? [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n !== spec.targetIssue && splitTargetNums.has(n))
      .sort((a, b) => a - b);
    if (crossSplitBlockers.length > 0) {
      return {
        ok: false,
        error: `split target_issue #${spec.targetIssue} has cross-split open blocker(s) (${crossSplitBlockers.map((n) => `#${n}`).join(', ')}); split targets in a single plan must be mutually independent`,
      };
    }
    const openDependents = (spec.targetOpen.openBlocking ?? [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);
    const crossSplitDependents = openDependents
      .filter((depNum) => depNum !== spec.targetIssue && splitTargetNums.has(depNum))
      .sort((a, b) => a - b);
    if (crossSplitDependents.length > 0) {
      return {
        ok: false,
        error: `split target_issue #${spec.targetIssue} has cross-split open blocking dependent(s) (${crossSplitDependents.map((n) => `#${n}`).join(', ')}); split targets in a single plan must be mutually independent`,
      };
    }
    const remainingDeps = openDependents.filter(
      (depNum) => !unblockedByIssue.get(depNum)?.has(spec.targetIssue),
    );
    if (remainingDeps.length > 0) {
      return {
        ok: false,
        error: `split target_issue #${spec.targetIssue} still blocks open dependent(s) (${remainingDeps.map((n) => `#${n}`).join(', ')}); include spurious dependents in unblocks (removing #${spec.targetIssue}) in this same plan so dependent edges are detached when splitting`,
      };
    }
  }

  const openPrEntries = openPrs.map((p) => ({ title: String(p?.title ?? ''), body: String(p?.body ?? '') }));
  const closedDedupEntries = closedIssues
    .filter((i) => !i?.pull_request)
    .slice(0, CLOSED_DEDUP_WINDOW)
    .map((i) => ({
      title: String(i.title ?? ''),
      body: String(i.body ?? ''),
      stateReason: i?.stateReason ? String(i.stateReason).trim().toUpperCase() : null,
      trustedAuthor: i?.trustedAuthor,
    }));

  const isDecomposeLink = effectiveMode === 'decompose';
  const isReplenishMode = effectiveMode === 'replenish';
  const excludedCycleNums = isDecomposeLink
    ? new Set([targetNum, ...(decomposeTarget.blockingDependents ?? []).map(Number).filter(Number.isInteger)])
    : new Set();
  const validBlockerOpenNums = new Set(
    openNonPrIssues
      .map((i) => Number(i.number))
      .filter((n) => Number.isInteger(n) && n > 0 && !excludedCycleNums.has(n) && !splitTargetNums.has(n)),
  );
  // Pass 3: validate splits[*].replacements strictly (fail-closed if ANY replacement fails or duplicates; explicit blocked_by + inherited target blockers ONLY per L-121)
  const acceptedEntries = [];
  const validatedSplits = [];
  for (const spec of splitSpecs) {
    const dropSet = new Set(spec.dropTargetBlockers);
    const inheritedBlockers = [
      ...new Set(
        (spec.targetOpen.openBlockers ?? [])
          .map(Number)
          .filter(
            (n) =>
              Number.isInteger(n) &&
              n > 0 &&
              n !== spec.targetIssue &&
              !splitTargetNums.has(n) &&
              (spec.targetProtectedPrereqs.has(n) || !dropSet.has(n)),
          ),
      ),
    ].sort((a, b) => a - b);
    const splitClosedDedupEntries = closedDedupEntries.filter(
      (c) => extractAbortedSplitTarget(c) !== spec.targetIssue,
    );
    const splitExistingEntries = [
      ...openNonPrIssues
        .filter((i) => Number(i.number) !== spec.targetIssue)
        .map((i) => ({ title: String(i.title ?? ''), body: String(i.body ?? '') })),
      ...openPrEntries,
      ...splitClosedDedupEntries,
    ];
    const validatedReplacements = [];
    const splitChildMarker = `${PM_SPLIT_CHILD_MARKER_PREFIX} #${spec.targetIssue} -->`;
    for (let idx = 0; idx < spec.replacements.length; idx++) {
      const rep = spec.replacements[idx];
      if (!rep || typeof rep !== 'object' || Array.isArray(rep)) {
        return { ok: false, error: `split #${spec.targetIssue} replacement[${idx}] must be an object` };
      }
      const title = String(rep.title ?? '').trim();
      const body = String(rep.body ?? '').trim();
      const size = String(rep.size ?? 'L').trim().toUpperCase();
      if (title.length < 10 || title.length > 160) {
        return { ok: false, error: `split #${spec.targetIssue} replacement title length out of bounds (10..160): ${title}` };
      }
      if (!VALID_SIZES.includes(size)) {
        return { ok: false, error: `split #${spec.targetIssue} invalid size ${JSON.stringify(size)}; expected ${VALID_SIZES.join('/')}` };
      }
      if (hasDisallowedHarnessMarker(title) || hasDisallowedHarnessMarker(body)) {
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement "${title}" contains reserved harness marker (<!-- harness-v2:...)`,
        };
      }
      const acceptCmd = extractSingleAcceptCommand(body);
      if (!acceptCmd) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" missing valid single-line \`\`\`accept block` };
      }
      const acceptCheck = validateAcceptCommand(acceptCmd);
      if (!acceptCheck.ok) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" rejected: ${acceptCheck.reason}` };
      }
      const legacyHit = LEGACY_FL_NAME_RE.exec(title) ?? LEGACY_FL_NAME_RE.exec(body);
      if (legacyHit || title.includes('[retired-legacy-name]') || body.includes('[retired-legacy-name]')) {
        const token = legacyHit ? legacyHit[0].trim() : '[retired-legacy-name]';
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement "${title}" contains retired legacy naming (${JSON.stringify(token)}); expected Signature Studio / ss-* naming (L-104)`,
        };
      }
      const candidate = { title, body };
      const pathCheck = validateReferencedRepoPaths(candidate, repoRoot, { requireAtLeastOne: true });
      if (!pathCheck.ok) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" rejected: ${pathCheck.reason}` };
      }
      const forbiddenPathCheck = validateWorkerAllowedTargetPaths(candidate, { repoRoot });
      if (!forbiddenPathCheck.ok) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" rejected: ${forbiddenPathCheck.reason}` };
      }
      const granularityCheck = validateL037Granularity(candidate, { repoRoot });
      if (!granularityCheck.ok) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" rejected: ${granularityCheck.reason}` };
      }
      if (rep.blocked_by !== undefined && !Array.isArray(rep.blocked_by)) {
        return { ok: false, error: `split #${spec.targetIssue} replacement "${title}" blocked_by must be an array` };
      }
      const crossSplitTargets = Array.isArray(rep.blocked_by)
        ? [
            ...new Set(
              rep.blocked_by
                .map(Number)
                .filter((n) => Number.isInteger(n) && n !== spec.targetIssue && splitTargetNums.has(n)),
            ),
          ].sort((a, b) => a - b)
        : [];
      if (crossSplitTargets.length > 0) {
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement "${title}" blocked_by cannot reference other split target(s) (${crossSplitTargets.map((n) => `#${n}`).join(', ')}) being closed in this plan`,
        };
      }
      const explicitBlockedBy = Array.isArray(rep.blocked_by)
        ? rep.blocked_by.map(Number).filter((n) => Number.isInteger(n) && validBlockerOpenNums.has(n))
        : [];
      const blockedBy = [...new Set([...explicitBlockedBy, ...inheritedBlockers])].sort((a, b) => a - b);
      const localCheck = validateBlockedByLocalIndices(
        rep.blocked_by_local,
        idx,
        `split #${spec.targetIssue} replacement "${title}"`,
      );
      if (!localCheck.ok) return localCheck;
      const duplicate = [...splitExistingEntries, ...acceptedEntries].find((entry) => issueSimilarity(candidate, entry).isDuplicate);
      if (duplicate) {
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement "${title}" duplicates existing issue "${duplicate.title}"`,
        };
      }
      let finalBody = body;
      if (!finalBody.includes(PM_SPLIT_CHILD_MARKER_PREFIX)) {
        finalBody = `${finalBody}\n\n${splitChildMarker}`;
      }
      if (!finalBody.includes(PM_MARKER)) {
        finalBody = `${finalBody}\n\n${PM_MARKER}`;
      }
      if (finalBody.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement "${title}" body exceeds GitHub limit (${finalBody.length} > ${MAX_GITHUB_ISSUE_BODY_CHARS})`,
        };
      }
      acceptedEntries.push(candidate);
      validatedReplacements.push({
        title,
        type: 'Task',
        size,
        blocked_by: blockedBy,
        blocked_by_local: localCheck.indices,
        body: finalBody,
      });
    }
    validatedSplits.push({
      target_issue: spec.targetIssue,
      rationale: spec.rationale,
      drop_target_blockers: spec.dropTargetBlockers,
      replacements: validatedReplacements,
    });
  }

  // Pass 4: validate top-level issues (explicit blocked_by + blocked_by_local ONLY; automatic hot-file blocking abolished per L-121)
  const existingEntries = [
    ...openNonPrIssues.map((i) => ({ title: String(i.title ?? ''), body: String(i.body ?? '') })),
    ...openPrEntries,
    ...closedDedupEntries,
  ];
  const validatedIssues = [];
  const rejected = [];
  const rawIdxToValidatedIdx = new Map();
  for (let rawIdx = 0; rawIdx < rawIssues.length; rawIdx++) {
    const item = rawIssues[rawIdx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'issue entry must be an object' };
    }
    const title = String(item.title ?? '').trim();
    const body = String(item.body ?? '').trim();
    const size = String(item.size ?? 'L').trim().toUpperCase();
    if (title.length < 10 || title.length > 160) {
      return { ok: false, error: `issue title length out of bounds (10..160): ${title}` };
    }
    if (!VALID_SIZES.includes(size)) {
      return { ok: false, error: `invalid size ${JSON.stringify(size)}; expected ${VALID_SIZES.join('/')}` };
    }
    if (hasDisallowedHarnessMarker(title) || hasDisallowedHarnessMarker(body)) {
      return {
        ok: false,
        error: `issue "${title}" contains reserved harness marker (<!-- harness-v2:...)`,
      };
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
    const forbiddenPathCheck = validateWorkerAllowedTargetPaths(candidate, { repoRoot });
    if (!forbiddenPathCheck.ok) {
      return { ok: false, error: `issue "${title}" rejected: ${forbiddenPathCheck.reason}` };
    }
    const granularityCheck = validateL037Granularity(candidate, { repoRoot });
    if (!granularityCheck.ok) {
      return { ok: false, error: `issue "${title}" rejected: ${granularityCheck.reason}` };
    }
    const duplicate = [...existingEntries, ...acceptedEntries].find((entry) => issueSimilarity(candidate, entry).isDuplicate);
    if (duplicate) {
      rejected.push(`issue "${title}" duplicates existing issue "${duplicate.title}"`);
      continue;
    }
    if (item.blocked_by !== undefined && !Array.isArray(item.blocked_by)) {
      return { ok: false, error: `issue "${title}" blocked_by must be an array` };
    }
    const citedSplitTargets = Array.isArray(item.blocked_by)
      ? [...new Set(item.blocked_by.map(Number).filter((n) => Number.isInteger(n) && splitTargetNums.has(n)))].sort(
          (a, b) => a - b,
        )
      : [];
    if (citedSplitTargets.length > 0) {
      return {
        ok: false,
        error: `issue "${title}" blocked_by cannot reference split target(s) (${citedSplitTargets.map((n) => `#${n}`).join(', ')}) being closed in this plan`,
      };
    }
    const explicitBlockedBy = Array.isArray(item.blocked_by)
      ? item.blocked_by.map(Number).filter((n) => Number.isInteger(n) && validBlockerOpenNums.has(n))
      : [];
    const blockedBy = [...new Set(explicitBlockedBy)].sort((a, b) => a - b);
    const localCheck = validateBlockedByLocalIndices(item.blocked_by_local, rawIdx, `issue "${title}"`);
    if (!localCheck.ok) return localCheck;
    const skippedLocalRefs = localCheck.indices.filter((j) => !rawIdxToValidatedIdx.has(j));
    if (skippedLocalRefs.length > 0) {
      rejected.push(
        `issue "${title}" blocked_by_local index ${skippedLocalRefs.join(', ')} references a skipped/rejected sibling issue`,
      );
      continue;
    }
    const remappedLocal = localCheck.indices.map((j) => rawIdxToValidatedIdx.get(j));
    if (
      isReplenishMode &&
      (blockedBy.length > 0 || remappedLocal.length > 0 || (Array.isArray(item.blocked_by) && item.blocked_by.length > 0))
    ) {
      return {
        ok: false,
        error: `replenish issue "${title}" must be unblocked (collides with open issue(s): ${blockedBy.map((n) => `#${n}`).join(', ') || 'explicit blocked_by'})`,
      };
    }
    const finalBody = body.includes(PM_MARKER) ? body : `${body}\n\n${PM_MARKER}`;
    if (finalBody.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
      return {
        ok: false,
        error: `issue "${title}" body exceeds GitHub limit (${finalBody.length} > ${MAX_GITHUB_ISSUE_BODY_CHARS})`,
      };
    }
    acceptedEntries.push(candidate);
    rawIdxToValidatedIdx.set(rawIdx, validatedIssues.length);
    validatedIssues.push({
      title,
      type: 'Task',
      size,
      blocked_by: blockedBy,
      blocked_by_local: remappedLocal,
      body: finalBody,
    });
  }

  if (validatedIssues.length + validatedUnblocks.length + validatedSplits.length === 0) {
    return { ok: false, error: rejected.join('; ') || 'no valid actions proposed' };
  }
  return {
    ok: true,
    action: 'apply',
    ...(isDecompose ? { mode: effectiveMode } : {}),
    reason: reason.slice(0, 1000),
    issues: validatedIssues,
    unblocks: validatedUnblocks,
    splits: validatedSplits,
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
    const ref = String(p?.headRefName ?? '');
    const m = /^agent\/issue-(\d+)$/.exec(ref);
    if (!m) continue;
    const issueNum = Number(m[1]);
    const prNum = Number(p?.number);
    if (!Number.isInteger(prNum)) continue;
    if (!prByIssue.has(issueNum)) prByIssue.set(issueNum, []);
    prByIssue.get(issueNum).push(prNum);
  }
  const auditLines = [];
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
        const stateTag = blockerLabel ? ` [${blockerLabel}]` : ' [RUNNABLE]';
        const linkedPrs = prByIssue.get(Number(i.number)) ?? [];
        const prTag = linkedPrs.length > 0 ? ` [${linkedPrs.map((n) => `PR #${n}`).join(', ')} open]` : '';
        const blockingNums = Array.isArray(i.openBlocking) ? i.openBlocking : [];
        const blockingTag =
          blockingNums.length > 0
            ? ` [blocking: ${blockingNums.map((n) => `#${n}`).join(', ')}${i.blockingTruncated ? ', ...' : ''}]`
            : i.blockingTruncated === true
              ? ' [blocking: ...]'
              : '';
        const commentsCount = Number(i.commentsCount ?? 0);
        const commentsTag = i.commentsCount !== undefined ? ` [comments=${commentsCount}]` : '';
        const recentFailedWindowCount = Number(i.recentFailedWindowCount ?? 0);
        const failedSuffix = i.recentFailedWindowTruncated ? '+' : '';
        const failedTag =
          recentFailedWindowCount > 0 || i.recentFailedWindowTruncated
            ? ` [recent_failed_window=${recentFailedWindowCount}${failedSuffix}]`
            : '';
        const isEligibleForAudit = i.trustedAuthor === true && i.issueType === 'Task';
        const alerts = isEligibleForAudit ? detectBacklogAlerts(i, linkedPrs) : [];
        const alertTag = alerts.length > 0 ? ` [ALERTS: ${alerts.join(', ')}]` : '';
        if (alerts.length > 0) {
          const fPart =
            recentFailedWindowCount > 0 || i.recentFailedWindowTruncated
              ? `, recent_failed_window=${recentFailedWindowCount}${failedSuffix}`
              : '';
          const bPart = blockerNums.length > 0 ? `, blocked_by=[${blockerNums.map((n) => `#${n}`).join(', ')}]` : '';
          const dPart = blockingNums.length > 0 ? `, blocking=[${blockingNums.map((n) => `#${n}`).join(', ')}]` : '';
          const pPart = linkedPrs.length > 0 ? `, open_prs=[${linkedPrs.map((n) => `#${n}`).join(', ')}]` : '';
          auditLines.push(`- #${i.number} [${alerts.join(', ')}]: ${i.title} (comments=${commentsCount}${fPart}${bPart}${dPart}${pPart})`);
        }
        return `- #${i.number}: ${i.title}${hint}${stateTag}${prTag}${blockingTag}${commentsTag}${failedTag}${alertTag}`;
      })
      .join('\n') || '(none)';
  const backlogAuditSummary =
    auditLines.join('\n') || '(none — no stale-blocked, multi-plugin-batch, or high-churn anomalies detected)';
  const closedSummary =
    (snapshot.closedIssues ?? [])
      .filter((i) => !i?.pull_request)
      .slice(0, CLOSED_DEDUP_WINDOW)
      .map((i) => {
        const entry = toIssueEntry(i);
        const abortedTarget = extractAbortedSplitTarget(entry);
        const reason = entry.stateReason ?? '';
        const tag =
          abortedTarget != null
            ? ` [ABORTED_SPLIT_RETRYABLE target=#${abortedTarget}]`
            : isSupersededSplitMonolith(entry)
              ? ' [NOT_PLANNED/SUPERSEDED]'
              : reason === 'COMPLETED' || reason === 'NOT_PLANNED'
                ? ` [${reason}]`
                : '';
        return `- #${i.number}${tag}: ${i.title}`;
      })
      .join('\n') || '(none)';
  const openPrSummary =
    (snapshot.openPrs ?? [])
      .map((p) => `- PR #${p.number} (${p.headRefName ?? ''}): ${p.title}`)
      .join('\n') || '(none)';
  const recentCommitsSummary = formatRecentMainCommits(snapshot.recentMainCommits);
  return { openSummary, backlogAuditSummary, closedSummary, openPrSummary, recentCommitsSummary };
}

export function formatDecomposeComments(comments = []) {
  if (!Array.isArray(comments)) return '(none)';
  const relevant = comments.filter((c) => {
    const login = String(c?.user?.login ?? '');
    if (login !== WORKER_BOT_LOGIN && login !== REVIEW_BOT_LOGIN) return false;
    const body = String(c?.body ?? '');
    return (
      body.includes('<!-- harness-v2:attempt:failed') ||
      body.includes(DECOMPOSE_REQUEST_MARKER) ||
      body.includes('<!-- harness-v2:llm-review:changes-requested -->')
    );
  });
  const tail = relevant.slice(-8);
  if (tail.length === 0) return '(none)';
  const joined = tail
    .map((c) => {
      const login = String(c?.user?.login ?? 'bot');
      const at = String(c?.created_at ?? '');
      const rawBody = String(c?.body ?? '').trim();
      const body =
        login === WORKER_BOT_LOGIN && rawBody.includes('<!-- harness-v2:attempt:failed')
          ? formatAttemptFailureExcerpt(rawBody, { maxLines: 28, maxChars: 2400 })
          : rawBody.slice(0, 2200);
      return `### ${login} (${at})\n${body}`;
    })
    .join('\n\n');
  return joined.length > MAX_DECOMPOSE_COMMENTS_CHARS ? joined.slice(-MAX_DECOMPOSE_COMMENTS_CHARS) : joined;
}

export function buildDecomposePrompt({ agentsMd = '', planMd = '', instructionsTail = '', snapshot = {} }) {
  const target = snapshot.decomposeTarget ?? {};
  const targetNum = target.number ?? '?';
  const { openSummary, closedSummary, openPrSummary, recentCommitsSummary } = formatSnapshotSummaries(snapshot);
  const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    decomposeTarget: target,
  });
  const rawBody = String(target.body ?? '').trim();
  const clippedBody = rawBody.length > MAX_DECOMPOSE_BODY_CHARS ? `${rawBody.slice(0, MAX_DECOMPOSE_BODY_CHARS)}\n... [truncated]` : rawBody || '(empty)';
  const failureHistory = formatDecomposeComments(target.comments ?? []);

  return [
    'You are the stateless, read-only Event-Driven PM Prerequisite Decomposer for Signature Studio.',
    `Trigger: non-halting decompose-request on Issue #${targetNum} (${target.title ?? ''}) after repeated failures (worker continues running on OPENCODE_MODEL per L-117).`,
    `Limit: at most ${budget.remainingSlots} prerequisite Task issue (open=${budget.openTaskCount}, runnable=${budget.runnableOpenCount}, no artificial open/24h cap per L-117).`,
    '',
    '### Evidence-Grounded Decomposition Rules (L-115/L-121)',
    '1. Inspect the repository files directly (read-only) at current HEAD and verify every failure claim against real code before deciding. Treat `pm-work/findings/*.md` and `pm-work/issue-drafts/` strictly as historical snapshots (often predating `main` refactors) — NEVER copy technical premises (imports, codegen flags, dead fallbacks, symbol names) from them without verifying directly against current `lift/`/`app/` source code.',
    `2. Propose AT MOST 1 concrete prerequisite unblocking Task (\`"action":"apply"\` with 1 issue in \`issues\`, and \`"unblocks":[]\`, \`"splits":[]\`) ONLY when the failure/review logs AND current HEAD source code prove a concrete, out-of-scope architectural/runtime/build blocker that MUST land before Issue #${targetNum} can succeed (e.g., a shared VFS/runtime/toolchain limit or shared crash outside #${targetNum}'s scope). Note: \`unblocks\` and \`splits\` are NOT permitted on decompose-request events.`,
    ...(budget.canReplenish
      ? [
          `3. Queue starvation fallback (\`otherRunnable === 0\`, excluding #${targetNum}): if no out-of-scope prerequisite exists, you MAY return \`"action":"apply","mode":"replenish"\` with 1 independent unblocked Task (\`"blocked_by":[]\`, \`"blocked_by_local":[]\`, \`"unblocks":[]\`, \`"splits":[]\`) from \`pm-work/plan.md\` not linking #${targetNum}; else \`{"action":"noop","reason":"...","issues":[],"unblocks":[],"splits":[]}\`.`,
        ]
      : [
          '3. If NO verifiable out-of-scope prerequisite exists (for example: bug inside the issue own scope, unverified assumption, missing diagnostics, transient/tooling error, or already covered by an open issue/PR), you MUST return `{"action":"noop","reason":"...","issues":[],"unblocks":[],"splits":[]}` — NEVER file vague, speculative, or busywork tickets.',
        ]),
    '4. Every repository file path referenced in the title, body, or accept block MUST exist in the repository (or be a new file inside an existing repository directory) and you MUST include at least one concrete existing repository file path; hallucinated paths are deterministically rejected. NEVER file a Task instructing a worker to edit worker-forbidden harness/CI paths (`guard/`, `spec/guard.test.sh`, `spec/workflow.test.sh`, `spec/harness-v2.test.mjs`, `tools/harness-v2/`, `tools/place-plugin-dlls.mjs`, `.github/workflows/`, `.github/actions/`) — `guard/judge.sh` and `agent-v2.yml` mechanically reject worker PRs touching those paths; if the verified blocker requires a harness/workflow PR, return `noop`.',
    '5. Size calibration (L-037/L-118): Size MUST be `S`, `M`, `L`, or `XL` — NEVER `XS`. Calibrate honestly: `S` = focused real engineering fix (e.g., 「このクラッシュを修正する」, runtime/CSP/console error fix in `app/`/`lift/`), `M` = substantial single deliverable (e.g., 「このプラグインを追加する」 — file C-4 built-in plugin onboarding strictly as 1 plugin per `M` Task rather than 3–4+ plugin batches that exceed the ~45–60m OIDC / 70m `agent` step budget, maximizing parallel fan-out across independent `lift/plugins/<slug>/` tasks on 60 GitHub Actions runners per L-117/L-118; also coherent whole-area E2E coverage), `L`/`XL` = genuinely indivisible multi-subsystem or architectural milestone (e.g., C-5 VST3 host bridge, M3 audio worklet — NOT multi-plugin C-4 batches). NEVER file `XS` 2-second busywork, pure `.tsv` `not covered` reason-text edits, or investigation/check-only tasks（「〇〇を確認する」「〇〇の症状と原因を突き止める」「〇〇を調査する」 — perform all code reading, existence checks, and root-cause investigation yourself during this read-only planning run and file only concrete implementation/fix Tasks, or return `noop`). The body MUST be self-contained: Verified Blocker Evidence from #' + targetNum + ', Goal, Concrete File Pointers, Non-Goals/Invariants, and exactly ONE single-line non-trivial ```accept block (same rules as normal PM planning: real `npm`/`cargo`/`node --test`/`tools/`/`guard/`/`spec/`/`ss-build`/`npx` command; for pure `lift/plugins/<slug>/plugin.tsv` C-4 tasks that do NOT modify `lift/crates/`, invoke prebuilt `lift/target/release/ss-build` directly in `accept` and omit redundant `cargo build --release --locked --manifest-path lift/Cargo.toml` because `restore-engine-worker` already restores all 4 `ss-*` binaries and avoiding redundant rebuilds saves build minutes while keeping the `ss-wasmgen` SHA-256 content signature stable for `hyb-cache`; NEVER unbounded full-area `tools/e2e/run.{mjs,sh} --area <area>` without `--only <id[,id]>` or `--list` — target specific `--only <id[,id]>` scenarios or fast unit/coverage tests like `node --test tools/e2e/test/coverage.test.mjs`, since full-area E2E runs in Tier-1 CI; NEVER `true`, `:`, `echo`, bare `ls`/`test -f`, non-failing `||`, unquoted `|` without `set -o pipefail`, background `&`, `!`, or `if`/`while`/`until`).',
    `6. Do NOT list #${targetNum} (or its dependents) in \`blocked_by\` — the harness links #${targetNum} blocked_by your prerequisite, moves #${targetNum} to Backlog when not In progress, and re-ignites #${targetNum} (Backlog or In review) once the prerequisite closes.`,
    '7. Use standard modern Japanese IT terms (no coined jargon), normalized Signature Studio naming (L-104: `ss-*`, `lift/out-app/bundle/raw/ss-Oz`), and follow AGENTS.md (L-103..L-124); NEVER copy retired legacy identifiers or `[retired-legacy-name]` placeholders from historical `pm-work/issue-drafts/` or `pm-work/findings/` — always verify all identifiers directly against current `lift/`, `app/`, `inputs/`, and `tools/`. Note L-123 (`ci/external-extra.tsv` + `lift/out-app/external-extra/<group>/` restored read-only for external plugin workers) and L-124 (open-source libraries such as CPython 3.12 on #1802 may be natively compiled from source to WASM via `clang`, following the `lift/harness/b2d1/` Blend2D precedent, instead of requiring x86-64 PE lifting).',
    `8. Explicit technical prerequisites ONLY (L-121 supersedes L-117 automatic hot-file blocking): automatic hot-file blocking is abolished across all paths — \`inferHotFiles\` (Non-Goals stripped) is strictly a read-only prompt hint (${SHARED_HOT_FILES.map((f) => `\`${f}\``).join(', ')}), and GitHub Merge Queue + \`restack-open-prs.mjs\` + \`clean_merge\` resolve file overlaps. List \`blocked_by\` ONLY for genuine technical prerequisites (excluding #${targetNum} and its dependents).`,
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block:',
    '```json',
    '{',
    '  "action": "noop" | "apply",',
    '  "reason": "Concrete evidence-based explanation of why filing a prerequisite or returning noop",',
    '  "issues": [',
    '    {',
    '      "title": "Concise prerequisite Task title (10-160 chars)",',
    '      "size": "S" | "M" | "L" | "XL",',
    '      "blocked_by": [],',
    '      "body": "Self-contained Markdown with verified evidence, concrete existing file paths, and exactly one single-line ```accept block"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '---',
    `## Decompose-Requested Issue #${targetNum}: ${target.title ?? ''}`,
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
    '## Recent main Commits (git log --first-parent -n 40)',
    recentCommitsSummary,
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
    '- Fix the exact error above (for example: use `"action":"apply"` or `"action":"noop"` — NEVER `"create"`; never emit reserved `<!-- harness-v2:...` markers in titles, bodies, or rationales; replace any retired L-104 legacy identifier with the real Signature Studio symbol verified in HEAD; fix non-existent repository paths; NEVER ask workers to modify worker-forbidden harness/CI paths under `guard/`, `spec/{guard,workflow}.test.sh`, `spec/harness-v2.test.mjs`, `tools/harness-v2/`, `tools/place-plugin-dlls.mjs`, or `.github/{workflows,actions}/` — return `noop` if only a harness PR can fix the blocker; fix the single-line ```accept command; ensure `unblocks` target trusted-author open `Task` issues with currently attached non-`pm-decomposed` blockers and `rationale` 10..1000 chars; ensure `splits` target mutually-independent trusted-author open `Task` issues with zero cross-split dependency edges, zero open worker PRs, `blockedTruncated=false`, and `blockingTruncated=false`, have `>=2` valid non-duplicate replacements with concrete existing paths, `blocked_by_local` indices `0 <= j < ownIndex`, only list currently attached non-`pm-decomposed` blockers in `drop_target_blockers`, detach spurious open dependents in `unblocks`, and do not re-split non-churning split children; ensure replenish tasks have empty `blocked_by` and `blocked_by_local`; avoid duplicate titles; bundle micro-E2E rows into a coherent whole-area Task of >= 5 uncovered features with no `not covered` reason-edit escape hatch; or perform code reading/root-cause investigation directly and convert any check/investigation-only title into a concrete fix/implementation Task per L-118).',
    '- If no valid non-duplicate action can satisfy all constraints, return `{"action":"noop","reason":"...","unblocks":[],"splits":[],"issues":[]}`.',
    '- Respond with ONLY a single valid ```json code block.',
    '',
  ].join('\n');
}

export function buildPmPrompt({ agentsMd = '', planMd = '', instructionsTail = '', snapshot = {} }) {
  if (snapshot?.decomposeTarget != null) {
    return buildDecomposePrompt({ agentsMd, planMd, instructionsTail, snapshot });
  }
  const { openSummary, backlogAuditSummary, closedSummary, openPrSummary, recentCommitsSummary } =
    formatSnapshotSummaries(snapshot);
  const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    triggerPr: snapshot.triggerPr ?? null,
  });

  return [
    'You are the stateless, read-only Event-Driven Autonomous PM Planner & Backlog Repairer for Signature Studio.',
    `Trigger: ${snapshot.trigger ?? 'issue/pr closed'}.`,
    `Per-run response limits: up to ${MAX_UNBLOCKS_PER_RUN} \`unblocks\`, up to ${MAX_SPLITS_PER_RUN} \`splits\`, and up to ${budget.remainingSlots} total newly created Task issues (\`issues.length + sum(splits[*].replacements.length) <= ${budget.remainingSlots}\`; L-117: zero artificial open-task or 24h caps).`,
    `Queue health: runnable=${budget.runnableOpenCount}, blocked=${budget.blockedTaskCount}, totalOpen=${budget.openTaskCount} (maxNew=${budget.remainingSlots}).`,
    '',
    '### Autonomous Backlog Repair & Planning Priority (L-121)',
    'Execute repairs and filings in this strict priority order using `"action": "apply"` (or `"action": "noop"` when nothing needs repair or filing):',
    '1. **PRIORITY 1 — `unblocks` (Anti-Deadlock Repair)**: Audit EVERY `[STALE_BLOCKED]` or `[BLOCKED by ...]` trusted-author open `Task` issue in `## Backlog Health Audit (Action Required)` and `## Current Open Issues` against real `HEAD` source code. Proactively remove spurious or non-prerequisite `blocked_by` edges (such as legacy hot-file auto-blocks caused by Non-Goals mentions or unrelated monoliths blocking independent fixes). NEVER attempt to remove harness-created `pm-decomposed` prerequisite links (`<!-- harness-v2:pm-decomposed prereq=#P -->`). Removing the last open blocker automatically promotes `Backlog` -> `Ready`.',
    '2. **PRIORITY 2 — `splits` (Monolith Decomposition)**: Follow `pm-work/plan.md` priorities (C-5 external VST3 staged foundation + parallel per-plugin integration first, then C-4 legacy multi-plugin batch decomposition into 1 plugin per `M` Task) to proactively split mutually-independent oversized `[MULTI_PLUGIN_BATCH]` and `[HIGH_CHURN]` trusted-author open `Task` monoliths into `>= 2` right-sized, 70m-completable replacement Tasks (pre-checked before any mutation, with all replacements created before detaching coupled dependents & closing `target_issue` as `not_planned`, forbidding cross-split dependency edges within one plan, refusing targets with any open worker PR, `blockedTruncated=true`, `blockingTruncated=true`, or live Status outside `Backlog`/`Ready`/unassigned EXCEPT genuinely stalled `NO_PR` non-split-child `In progress` monoliths with `>= 3` substantive failed attempts — snapshot `recent_failed_window` reflects the GraphQL `comments(last: 50)` window with `+` when older comments predate the window without an in-window reset, while `pm-apply` verifies the exact full comment history strictly on proposed split targets — and protecting split children). Every replacement inherits the split target\'s open `blocked_by` edges by default (preserving prerequisites across splits); supply optional `drop_target_blockers: [...]` ONLY for verified non-prerequisite stale blockers on the target — NEVER permitted on `pm-decomposed` prerequisites (`<!-- harness-v2:pm-decomposed prereq=#P -->`), which are unconditionally inherited. When splitting `#T` that shows `[blocking: #D1, #D2]` in `## Current Open Issues`, include `#D1, #D2` in `unblocks` (removing `#T`) in the same plan whenever those edges are spurious hot-file artifacts (coupled `#D -> #T` unblocks defer until split `#T` commits; splitting `#T` with remaining uncovered open dependents is rejected fail-closed). Use `blocked_by_local: [0]` inside `replacements` for staged foundations -> parallel dependents, and NEVER write reserved `<!-- harness-v2:...` markers into titles, bodies, or rationales.',
    '3. **PRIORITY 3 — `issues` (New Missing Roadmap Milestones)**: Only propose new Task issues for genuine, concrete unaddressed milestones in `pm-work/plan.md` or recent owner instructions that are NOT already covered by an open Issue, open PR, or recently closed Issue. Closed issues are labeled `[COMPLETED]`, `[NOT_PLANNED]`, `[NOT_PLANNED/SUPERSEDED]`, or `[ABORTED_SPLIT_RETRYABLE target=#T]` (re-splitting still-open `#T` exempts its own aborted-split compensations) — do NOT re-file a human-rejected `[NOT_PLANNED]` ticket unless explicitly directed by `pm-work/plan.md` or a newer owner instruction; always verify against `HEAD` files and `Recent main Commits` below before filing.',
    '4. Actively parallelize disjoint milestones (L-117): prioritize C-1〜C-6 core product engineering (P3/P2/P1, C-5 external VST3 plugins, C-4 built-in plugins, C-3 resources/fixes) strictly ahead of E2E coverage tracks. Return `{"action":"noop","reason":"...","unblocks":[],"splits":[],"issues":[]}` when no backlog anomalies remain and all ready/unblocked roadmap tracks are already covered or verified done.',
    '5. Honest size calibration & anti-busywork rules (L-037/L-118): Size MUST be `S`, `M`, `L`, or `XL` — NEVER `XS`. Use honest engineering sizing: `S` = focused real engineering fix (e.g., 「このクラッシュを修正する」, runtime/CSP/console error fix in `app/`/`lift/`), `M` = substantial single deliverable (e.g., 「このプラグインを追加する」 — ALWAYS file C-4 built-in plugin onboarding as 1 plugin per `M` Task rather than 3–4+ plugin batches that systematically exceed the ~45–60m OIDC / 70m `agent` step budget, maximizing parallel fan-out across independent `lift/plugins/<slug>/` tasks on 60 GitHub Actions runners per L-117/L-118; also coherent whole-area E2E coverage), `L`/`XL` = genuinely indivisible multi-subsystem or architectural milestone (e.g., C-5 VST3 host bridge, M3 audio worklet — NOT multi-plugin C-4 batches). NEVER file `XS` 2-second busywork: (a) NEVER peel off 1–4 micro E2E rows (E2E coverage tasks MUST explicitly enumerate >= 5 uncovered feature IDs or area/group globs such as `windows/mixer/*`, `file/*`, `settings/*`; bundle small TSVs like `file.tsv` + `settings.tsv` together), (b) NEVER file pure `.tsv` bookkeeping tasks that allow leaving rows `not covered` and rewriting reason text, and (c) NEVER file investigation/check-only tasks（「〇〇を確認する」「〇〇の症状と原因を突き止める」「〇〇を調査する」）— perform all code reading, existence verification, and root-cause investigation yourself in read-only mode during this PM run, then file only concrete implementation/fix/feature Tasks with verified root cause (or return `noop`).',
    '6. Every Task body (both `issues` and `splits[*].replacements`) MUST be self-contained (Goal, Concrete File Pointers, Non-Goals/Invariants, and exactly ONE ```accept code block containing a single-line real verification command: `npm test`/`npm run build|lint|fmt|check|typecheck|e2e`, `cargo test|build|check|clippy|fmt|run`, `node --test`, a `tools/`/`guard/`/`spec/` script, `ss-build`, or `npx`/`vitest`/`tsc`/`oxlint`/`oxfmt`/`playwright`; for pure `lift/plugins/<slug>/plugin.tsv` C-4 tasks that do NOT modify `lift/crates/`, invoke prebuilt `lift/target/release/ss-build` directly in `accept` and omit redundant `cargo build --release --locked --manifest-path lift/Cargo.toml`, because `restore-engine-worker` already restores all 4 `ss-*` binaries and avoiding redundant rebuilds saves build minutes while keeping the `ss-wasmgen` SHA-256 content signature stable for `hyb-cache`; NEVER unbounded full-area `tools/e2e/run.{mjs,sh} --area <area>` without `--only <id[,id]>` or `--list` — use targeted `--only <id[,id]>` or fast unit/coverage tests such as `node --test tools/e2e/test/coverage.test.mjs` since full-area E2E runs in Tier-1 CI; NEVER trivial `true`, `:`, `echo`, bare `ls`, bare `test -f`, non-failing `||` fallbacks other than `|| exit 1`/`|| false`, unquoted `|` pipes without leading `set -o pipefail`, trailing no-ops after `;`, background `&`, early `exit 0`/`return 0`, `!` negation, or `if`/`while`/`until` branches). Every repository file path referenced in the title, body, or accept block MUST exist in the repository (or be a planned new file inside an existing repository directory, or `lift/plugins/<slug>/plugin.tsv` for a slug listed in `inputs/plugin-classes.tsv`); split replacements MUST include at least one existing repo path; hallucinated paths are deterministically rejected. NEVER file a Task instructing a worker to modify worker-forbidden harness/CI paths (`guard/`, `spec/guard.test.sh`, `spec/workflow.test.sh`, `spec/harness-v2.test.mjs`, `tools/harness-v2/`, `tools/place-plugin-dlls.mjs`, `.github/workflows/`, `.github/actions/`) — `guard/judge.sh` and `agent-v2.yml` hard-reject worker PRs touching those paths (read-only background references and running `bash guard/scan.sh` or `node tools/place-plugin-dlls.mjs` in `accept` remain permitted; return `noop` for harness-only work).',
    '7. Newly filed issues enter GitHub Project #3 as Status=Ready immediately when unblocked (L-039), or Status=Backlog when blocked (promoted automatically to Ready when all blockers close).',
    '8. Use standard modern Japanese IT terms (no coined jargon) and follow AGENTS.md (L-103..L-124). Use normalized Signature Studio paths and identifiers (L-104: e.g. `lift/out-app/bundle/raw/ss-Oz`, `ss-build`, `ss-interp`, `ss-engine`, `ss_*`); treat `pm-work/issue-drafts/` or `pm-work/findings/` (`pm-work/findings/*.md`) strictly as historical snapshots (often predating `main` refactors) — NEVER copy retired legacy names, `[retired-legacy-name]` placeholders, or unverified technical premises (imports, codegen flags, dead fallbacks) from them into issue titles, bodies, or accept blocks; always verify all symbols, paths, and technical claims directly against current `lift/`, `app/`, `inputs/`, and `tools/` code before filing. Note L-123 (`ci/external-extra.tsv` + `lift/out-app/external-extra/<group>/` restored read-only for external plugin workers) and L-124 (open-source libraries such as CPython 3.12 on #1802 may be natively compiled from source to WASM via `clang`, following the `lift/harness/b2d1/` Blend2D precedent, instead of requiring x86-64 PE lifting).',
    `9. Explicit technical prerequisites ONLY (L-121 supersedes L-117 automatic hot-file blocking): automatic hot-file blocking is abolished across all creation paths (\`issues\`, \`decompose\`, \`splits\`, \`replenish\`). \`inferHotFiles\` strips Non-Goals (\`## 非目標と不変条件\` etc.) and surfaces \`[hot files: ...]\` (${SHARED_HOT_FILES.map((f) => `\`${f}\``).join(', ')}) strictly as a read-only visibility hint; GitHub Merge Queue + \`restack-open-prs.mjs\` + \`agent-v2.yml\` \`clean_merge\` resolve file overlaps cleanly without deadlocking unrelated Tasks. Attach \`blocked_by\` (excluding split targets) and \`blocked_by_local\` (0-based indices \`0 <= j < ownIndex\`) ONLY for genuine technical prerequisites.`,
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block:',
    '```json',
    '{',
    '  "action": "noop" | "apply",',
    '  "reason": "Concise explanation of why applying repairs/creations or returning noop",',
    '  "unblocks": [',
    '    {',
    '      "issue": 123,',
    '      "remove_blockers": [101, 102],',
    '      "rationale": "Concrete verified explanation (10-1000 chars) of why these blockers are not technical prerequisites"',
    '    }',
    '  ],',
    '  "splits": [',
    '    {',
    '      "target_issue": 101,',
    '      "rationale": "Concrete explanation (10-1000 chars) of why this monolith must be split into right-sized tasks",',
    '      "drop_target_blockers": [],',
    '      "replacements": [',
    '        {',
    '          "title": "Concise replacement Task title (10-160 chars)",',
    '          "size": "S" | "M" | "L" | "XL",',
    '          "blocked_by": [],',
    '          "blocked_by_local": [],',
    '          "body": "Self-contained Markdown with concrete existing repo paths and exactly one single-line ```accept block"',
    '        }',
    '      ]',
    '    }',
    '  ],',
    '  "issues": [',
    '    {',
    '      "title": "Concise Task title (10-160 chars)",',
    '      "size": "S" | "M" | "L" | "XL",',
    '      "blocked_by": [],',
    '      "blocked_by_local": [],',
    '      "body": "Self-contained Markdown with exactly one single-line ```accept block"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '---',
    '## Backlog Health Audit (Action Required)',
    backlogAuditSummary,
    '',
    '## Current Open Issues',
    openSummary,
    '',
    '## Current Open PRs',
    openPrSummary,
    '',
    '## Recently Closed Issues',
    closedSummary,
    '',
    '## Recent main Commits (git log --first-parent -n 40)',
    recentCommitsSummary,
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

export const GQL_RETRY_DELAYS_MS = [1500, 3000, 6000];
export const GQL_MAX_ATTEMPTS = GQL_RETRY_DELAYS_MS.length + 1;

const DETERMINISTIC_GQL_ERROR_TYPE_RE =
  /^(?:FORBIDDEN|NOT_FOUND|UNPROCESSABLE|UNAUTHORIZED|BAD_USER_INPUT|VALIDATION_FAILED|PARSE_ERROR|INSUFFICIENT_SCOPES|RATE_LIMITED|RATE_LIMIT|MAX_NODE_LIMIT_EXCEEDED|RESOURCE_LIMITS_EXCEEDED)$/i;
const DETERMINISTIC_GQL_ERROR_RE =
  /\b(?:HTTP\s+4(?:0[013459]|1[03]|22|29)|400\s+Bad\s+Request|401\s+Unauthorized|403\s+Forbidden|404\s+Not\s+Found|422\s+Unprocessable(?:\s+Entity|\s+Content)?|429\s+Too\s+Many\s+Requests|FORBIDDEN|NOT_FOUND|UNPROCESSABLE|UNAUTHORIZED|INSUFFICIENT_SCOPES|BAD_USER_INPUT|VALIDATION_FAILED|PARSE_ERROR|RATE_LIMITED|RATE_LIMIT|MAX_NODE_LIMIT_EXCEEDED|RESOURCE_LIMITS_EXCEEDED|secondary\s+rate\s+limit|API\s+rate\s+limit|rate\s+limit(?:\s+exceeded)?|quota\s+exhaust\w*|abuse\s+detection|Parse\s+error\s+on|doesn't\s+exist\s+on\s+type|Type\s+mismatch\s+on\s+variable|Selections\s+can't\s+be\s+made|already\s+exists\s+in\s+this\s+project)\b|\bSyntax\s+Error\s*:|\bVariable\s+\$[^\s]+\s+(?:is\s+used|of\s+type)\b|"status"\s*:\s*"?4(?:0[013459]|1[03]|22|29)"?/i;
const TRANSIENT_GQL_QUERY_EXEC_RE = /Something\s+went\s+wrong\s+while\s+executing\s+your\s+query/i;
const TRANSIENT_GQL_ERROR_RE =
  /\b(?:HTTP\s+50[234]|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout|Something\s+went\s+wrong\s+while\s+executing\s+your\s+query|unexpected\s+end\s+of\s+JSON\s+input|Unterminated\s+string\s+in\s+JSON|ECONNRESET|ETIMEDOUT|EAI_AGAIN|TLS\s+handshake\s+timeout|socket\s+hang\s+up|connection\s+reset|i\/o\s+timeout|unexpected\s+EOF|EOF)\b|"status"\s*:\s*"?50[234]"?/i;

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

function readErrStream(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return typeof value === 'string' ? value : '';
}

function isDeterministicGraphqlErrorEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.type === 'string' && DETERMINISTIC_GQL_ERROR_TYPE_RE.test(entry.type.trim())) return true;
  return DETERMINISTIC_GQL_ERROR_RE.test(String(entry.message ?? ''));
}

function areAllTransientGraphqlErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.every(
    (e) =>
      e &&
      typeof e === 'object' &&
      !isDeterministicGraphqlErrorEntry(e) &&
      TRANSIENT_GQL_QUERY_EXEC_RE.test(String(e.message ?? '')),
  );
}

function parseGraphqlStdoutErrors(stdoutText) {
  const errors = [];
  const messages = [];
  if (!stdoutText) return { errors, errorText: '' };
  let parsed;
  try {
    parsed = JSON.parse(stdoutText);
  } catch {
    return { errors, errorText: '' };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.errors)) {
      for (const e of item.errors) {
        if (e && typeof e === 'object') {
          errors.push(e);
          if (e.type) messages.push(String(e.type));
          if (e.message) messages.push(String(e.message));
        }
      }
    } else if (!('data' in item)) {
      if (item.status != null) messages.push(`"status":${JSON.stringify(item.status)}`);
      if (typeof item.message === 'string' && item.message) messages.push(item.message);
    }
  }
  return { errors, errorText: messages.join('\n') };
}

export function isTransientGqlError(err) {
  if (!err) return false;
  if (Array.isArray(err.graphqlErrors) && err.graphqlErrors.length > 0) {
    return areAllTransientGraphqlErrors(err.graphqlErrors);
  }
  if (err instanceof SyntaxError || err?.name === 'SyntaxError') {
    return !DETERMINISTIC_GQL_ERROR_RE.test(String(err?.message ?? ''));
  }
  const stderr = readErrStream(err.stderr).trim();
  const rawMessage = typeof err.message === 'string' ? err.message.trim() : '';
  const code = typeof err.code === 'string' ? err.code : typeof err.cause?.code === 'string' ? err.cause.code : '';
  const stdoutInfo = parseGraphqlStdoutErrors(readErrStream(err.stdout).trim());
  const messagePart = (stderr || stdoutInfo.errorText) && rawMessage.startsWith('Command failed:') ? '' : rawMessage;
  if (stdoutInfo.errors.some(isDeterministicGraphqlErrorEntry)) return false;
  const diagnosticText = [stderr, messagePart, code, stdoutInfo.errorText].filter(Boolean).join('\n');
  if (DETERMINISTIC_GQL_ERROR_RE.test(diagnosticText)) return false;
  if (stdoutInfo.errors.length > 0) {
    return areAllTransientGraphqlErrors(stdoutInfo.errors);
  }
  return TRANSIENT_GQL_ERROR_RE.test(diagnosticText);
}

function summarizeGqlError(err) {
  const stderr = readErrStream(err?.stderr).trim();
  const raw = stderr || String(err?.message ?? err ?? 'unknown error').trim() || 'unknown error';
  const compact = raw.replace(/\s+/g, ' ');
  return compact.length > 400 ? `${compact.slice(0, 400)}...` : compact;
}

function buildGraphqlErrorsError(errors) {
  const msg = errors
    .map((e) => {
      const type = typeof e?.type === 'string' && e.type.trim() ? e.type.trim() : '';
      const text = typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : String(e ?? 'GraphQL error');
      return type && !text.includes(type) ? `${type}: ${text}` : text;
    })
    .join('; ');
  return Object.assign(new Error(msg || 'GitHub GraphQL error'), { graphqlErrors: errors });
}

function runWithGqlRetry(
  label,
  fn,
  {
    sleepFn = sleepSync,
    retryDelaysMs = GQL_RETRY_DELAYS_MS,
    logFn = (msg) => process.stderr.write(`pm-triage: ${msg}\n`),
  } = {},
) {
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : GQL_RETRY_DELAYS_MS;
  const maxAttempts = delays.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return fn(attempt);
    } catch (err) {
      if (!isTransientGqlError(err)) throw err;
      const detail = summarizeGqlError(err);
      if (attempt < delays.length) {
        const delayMs = Math.max(0, Number(delays[attempt]) || 0);
        logFn(`${label} transient failure (attempt ${attempt + 1}/${maxAttempts}): ${detail}; retrying in ${delayMs}ms`);
        sleepFn(delayMs);
        continue;
      }
      throw new Error(
        `${label} failed after ${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'} (transient error exhausted): ${detail}`,
        { cause: err },
      );
    }
  }
  throw new Error(`${label} retry loop exhausted unexpectedly`);
}

export function ghGql(query, variables, opts = {}) {
  const runGh = opts.runGh ?? gh;
  const args = ['api', '-X', 'POST', 'graphql', '--input', '-'];
  const payload = JSON.stringify({ query, variables });
  return runWithGqlRetry(
    'ghGql',
    () => {
      const out = runGh(args, payload);
      if (typeof out !== 'string' || !out.trim()) {
        throw new SyntaxError('Unexpected end of JSON input (empty GraphQL response)');
      }
      const res = JSON.parse(out);
      if (res?.errors?.length) throw buildGraphqlErrorsError(res.errors);
      if (!res || typeof res !== 'object' || Array.isArray(res) || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
        const statusPart = res?.status != null ? `HTTP ${res.status} ` : '';
        const detail = typeof res?.message === 'string' && res.message.trim() ? res.message.trim() : 'response missing data';
        throw new Error(`GitHub GraphQL error: ${statusPart}${detail}`);
      }
      return res.data;
    },
    opts,
  );
}

export function ghGqlPaginate(query, variables = {}, opts = {}) {
  const runGh = opts.runGh ?? gh;
  const args = ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(variables)) {
    if (v === undefined || v === null) continue;
    args.push('-F', `${k}=${v}`);
  }
  return runWithGqlRetry(
    'ghGqlPaginate',
    () => {
      const out = runGh(args);
      if (typeof out !== 'string' || !out.trim()) {
        throw new SyntaxError('Unexpected end of JSON input (empty GraphQL response)');
      }
      const parsed = JSON.parse(out);
      const pages = Array.isArray(parsed) ? parsed : [parsed];
      if (pages.length === 0) {
        throw new SyntaxError('Unexpected end of JSON input (empty GraphQL page array)');
      }
      for (const page of pages) {
        if (page?.errors?.length) throw buildGraphqlErrorsError(page.errors);
        if (!page || typeof page !== 'object' || Array.isArray(page) || !page.data || typeof page.data !== 'object' || Array.isArray(page.data)) {
          const statusPart = page?.status != null ? `HTTP ${page.status} ` : '';
          const detail = typeof page?.message === 'string' && page.message.trim() ? page.message.trim() : 'page missing data';
          throw new Error(`GitHub GraphQL error: ${statusPart}${detail}`);
        }
      }
      return pages;
    },
    opts,
  );
}

export function mapOpenIssueNode(node) {
  const openBlockers = (node?.blockedBy?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const openBlocking = (node?.blocking?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const rawCount = Number(node?.comments?.totalCount ?? 0);
  const commentsCount = Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 0;
  const trustedAuthor = isTrustedIssueAuthor(normalizeGraphqlIssueAuthor(node?.author));
  const issueType =
    typeof node?.issueType?.name === 'string' && node.issueType.name.trim() ? node.issueType.name.trim() : null;
  const normalizedComments = (node?.comments?.nodes ?? []).map((c) => ({
    user: normalizeGraphqlIssueAuthor(c?.author),
    body: String(c?.body ?? ''),
  }));
  const decomposedPrereqs = extractPmDecomposedPrereqs(normalizedComments);
  // Windowed telemetry from GraphQL comments(last: 50) (zero REST pagination in collect-open;
  // applyPlan verifies exact full live comment history strictly on proposed split/unblock targets).
  const recentFailedWindowCount = countSubstantiveAttemptFailures(normalizedComments);
  const hasWindowReset = normalizedComments.some(isSubstantiveFailureResetComment);
  const commentsWindowTruncated = commentsCount > normalizedComments.length;
  const recentFailedWindowTruncated = commentsWindowTruncated && !hasWindowReset;
  const decomposedPrereqsTruncated = commentsWindowTruncated;
  return {
    number: Number(node?.number ?? 0),
    title: String(node?.title ?? ''),
    body: String(node?.body ?? ''),
    created_at: String(node?.createdAt ?? ''),
    trustedAuthor,
    issueType,
    commentsCount,
    recentFailedWindowCount,
    recentFailedWindowTruncated,
    decomposedPrereqs,
    decomposedPrereqsTruncated,
    openBlockers,
    openBlocking,
    blockedTruncated: Boolean(node?.blockedBy?.pageInfo?.hasNextPage),
    blockingTruncated: Boolean(node?.blocking?.pageInfo?.hasNextPage),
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
  const fetchPages =
    deps.fetchOpenIssuePages ?? ((o, n) => ghGqlPaginate(Q_OPEN_ISSUES, { owner: o, name: n }, deps.gqlOpts));
  return mapOpenIssuePages(fetchPages(owner, name));
}

export function mapOpenPrNode(node) {
  return {
    number: Number(node?.number ?? 0),
    title: String(node?.title ?? ''),
    body: String(node?.body ?? ''),
    headRefName: String(node?.headRefName ?? ''),
    headRefOid: String(node?.headRefOid ?? ''),
  };
}

export function mapOpenPrPages(pages) {
  const list = Array.isArray(pages) ? pages : pages ? [pages] : [];
  const out = [];
  for (const page of list) {
    for (const node of page?.data?.repository?.pullRequests?.nodes ?? []) {
      if (node) out.push(mapOpenPrNode(node));
    }
  }
  return out;
}

export function collectOpenPrs(repo, deps = {}) {
  const [owner, name] = String(repo ?? '').split('/');
  if (!owner || !name) {
    throw new Error(`invalid repo for collect-open-prs: ${repo}`);
  }
  const fetchPages =
    deps.fetchOpenPrPages ?? ((o, n) => ghGqlPaginate(Q_OPEN_PRS, { owner: o, name: n }, deps.gqlOpts));
  return mapOpenPrPages(fetchPages(owner, name));
}

export function collectClosedIssues(repo, deps = {}) {
  const [owner, name] = String(repo ?? '').split('/');
  if (!owner || !name) {
    throw new Error(`invalid repo for collect-closed: ${repo}`);
  }
  const fetchClosed =
    deps.fetchClosedQuery ??
    ((o, n) => ghGql(Q_CLOSED_ISSUES, { owner: o, name: n }, deps.gqlOpts)?.repository?.issues?.nodes ?? []);
  return (fetchClosed(owner, name) ?? []).slice(0, CLOSED_DEDUP_WINDOW).map((node) => ({
    number: Number(node?.number ?? 0),
    title: String(node?.title ?? ''),
    body: String(node?.body ?? ''),
    created_at: String(node?.createdAt ?? ''),
    closed_at: String(node?.closedAt ?? ''),
    stateReason: String(node?.stateReason ?? '').trim().toUpperCase() || null,
    trustedAuthor: isTrustedIssueAuthor(normalizeGraphqlIssueAuthor(node?.author)),
  }));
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
  const decomposeComment = evComment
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
    decomposeComment,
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

const COMPENSATE_CLOSE_MAX_ATTEMPTS = 3;

function isNotFoundError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  if (status === 404) return true;
  const text = [err?.message, err?.stderr, err?.stdout].filter((v) => v != null).map(String).join('\n');
  return /\b(?:HTTP\s*404|status(?:\s*code)?\s*["']?\s*[:=]?\s*["']?404)\b/i.test(text);
}

function buildSplitCompensationError(targetIssue, phase, err, { compensated = [], uncompensated = [] } = {}) {
  const origMsg = err?.message ? String(err.message) : String(err ?? 'unknown error');
  const compStr = compensated.map((n) => `#${n}`).join(', ');
  const uncompStr = uncompensated
    .map((u) => `${Number.isInteger(u.number) ? `#${u.number}` : String(u.number)}(${u.error})`)
    .join(', ');
  return new Error(
    `split #${targetIssue} ${phase} failed: ${origMsg} (compensated=[${compStr}], uncompensated=[${uncompStr}])`,
    { cause: err },
  );
}

function compensateCreatedReplacements(
  repo,
  targetNum,
  createdList,
  reason,
  { postIssueComment, closeIssue, addProjectItem, setProjectField, projectMeta, onCompensateRetry },
) {
  const compensated = [];
  const uncompensated = [];
  const doneOpt = projectMeta?.statusOpts?.get('Done');
  const abortedMarker = `${PM_SPLIT_ABORTED_MARKER_PREFIX} target=#${targetNum} -->`;
  for (const entry of createdList ?? []) {
    const repNum = Number(entry?.number);
    if (!Number.isInteger(repNum) || repNum <= 0) {
      uncompensated.push({ number: entry?.number ?? null, error: 'invalid replacement issue number' });
      continue;
    }
    const closedBody = appendSplitMarkerToBody(entry?.body ?? '', abortedMarker);
    let closed = false;
    let lastErrMsg = 'unknown closeIssue error';
    for (let attempt = 1; attempt <= COMPENSATE_CLOSE_MAX_ATTEMPTS; attempt++) {
      try {
        closeIssue(repo, repNum, {
          state: 'closed',
          state_reason: 'not_planned',
          body: closedBody,
        });
        closed = true;
        break;
      } catch (closeErr) {
        lastErrMsg = closeErr?.message ? String(closeErr.message) : String(closeErr ?? 'unknown closeIssue error');
        if (attempt < COMPENSATE_CLOSE_MAX_ATTEMPTS && typeof onCompensateRetry === 'function') {
          try {
            onCompensateRetry({ repo, targetNum, replacementNum: repNum, attempt, error: closeErr });
          } catch {
            // Best-effort retry hook
          }
        }
      }
    }
    if (!closed) {
      uncompensated.push({ number: repNum, error: lastErrMsg });
      continue;
    }
    compensated.push(repNum);
    try {
      postIssueComment(
        repo,
        repNum,
        `${abortedMarker}\nSplit of #${targetNum} aborted (${reason}); closing partial replacement #${repNum}.`,
      );
    } catch {
      // Best-effort abort audit comment
    }
    if (doneOpt && entry?.node_id && projectMeta?.proj?.id && projectMeta?.statusField?.id) {
      try {
        const itemId = addProjectItem(projectMeta.proj.id, entry.node_id);
        setProjectField(projectMeta.proj.id, itemId, projectMeta.statusField.id, doneOpt);
      } catch {
        // Best-effort Project #3 Done sync
      }
    }
  }
  return { compensated, uncompensated };
}

export function applyPlan(repo, plan, deps = {}) {
  const planIssues = Array.isArray(plan?.issues) ? plan.issues : [];
  const planUnblocks = Array.isArray(plan?.unblocks) ? plan.unblocks : [];
  const planSplits = Array.isArray(plan?.splits) ? plan.splits : [];
  if (plan?.action !== 'apply' || (planIssues.length === 0 && planUnblocks.length === 0 && planSplits.length === 0)) {
    return { applied: [], unblocked: [], splits: [], skipped: [], reason: plan?.reason };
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
    if (planUnblocks.length > 0 || planSplits.length > 0) {
      throw new Error('unblocks and splits are not permitted on decompose-request events');
    }
  }

  const repoRoot = deps.repoRoot ?? DEFAULT_REPO_ROOT;
  const fetchOpenIssues = deps.fetchOpenIssues ?? ((r) => collectOpenIssues(r));
  const fetchClosedIssues = deps.fetchClosedIssues ?? ((r) => collectClosedIssues(r));
  const fetchOpenPrs = deps.fetchOpenPrs ?? ((r) => collectOpenPrs(r));
  const fetchProject =
    deps.fetchProject ?? (() => ghGql(Q_PROJECT, { login: PROJECT_ORG, number: PROJECT_NUMBER }).organization?.projectV2);
  const createIssue =
    deps.createIssue ??
    ((r, payload) => ghApi('POST', `repos/${r}/issues`, payload));
  const closeIssue =
    deps.closeIssue ??
    ((r, issueNum, payload) => ghApi('PATCH', `repos/${r}/issues/${issueNum}`, payload));
  const onCompensateRetry =
    deps.onCompensateRetry ?? (!deps.closeIssue ? ({ attempt }) => sleepSync(attempt * 1000) : undefined);
  const fetchBlocker = deps.fetchBlocker ?? ((r, blockerNum) => ghApi('GET', `repos/${r}/issues/${blockerNum}`));
  const attachBlocker =
    deps.attachBlocker ??
    ((r, issueNum, blockerId) => ghApi('POST', `repos/${r}/issues/${issueNum}/dependencies/blocked_by`, { issue_id: blockerId }));
  const removeBlocker =
    deps.removeBlocker ??
    ((r, issueNum, blockerId) => ghApi('DELETE', `repos/${r}/issues/${issueNum}/dependencies/blocked_by/${blockerId}`));
  const fetchIssue = deps.fetchIssue ?? ((r, n) => ghApi('GET', `repos/${r}/issues/${n}`));
  const fetchIssueComments =
    deps.fetchIssueComments ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/comments?per_page=100`));
  const fetchIssueBlockers =
    deps.fetchIssueBlockers ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocked_by?per_page=100`));
  const fetchIssueBlocking =
    deps.fetchIssueBlocking ?? ((r, n) => ghApiPaginate(`repos/${r}/issues/${n}/dependencies/blocking?per_page=100`));
  const postIssueComment =
    deps.postIssueComment ?? ((r, n, body) => ghApi('POST', `repos/${r}/issues/${n}/comments`, { body }));
  const queryProjectItems = (nodeId) =>
    nodeId ? (ghGql(Q_ITEM_STATUS, { node: nodeId })?.node?.projectItems?.nodes ?? []) : [];
  const addProjectItem =
    deps.addProjectItem ??
    ((projectId, nodeId) =>
      addProjectItemIdempotent(projectId, nodeId, {
        mutateAdd: (pId, nId) => ghGql(M_ADD, { project: pId, content: nId })?.addProjectV2ItemById?.item?.id,
        queryProjectItems,
      }));
  const setProjectField =
    deps.setProjectField ?? ((projectId, itemId, fieldId, optionId) => ghGql(M_SET, { project: projectId, item: itemId, field: fieldId, option: optionId }));
  const fetchProjectItemStatus =
    deps.fetchProjectItemStatus ??
    ((projectId, nodeId) =>
      queryProjectItems(nodeId).find((i) => i?.project?.id === projectId)?.fieldValueByName?.name ?? null);

  let projectMeta = null;
  const ensureProject = () => {
    if (projectMeta) return projectMeta;
    const proj = fetchProject();
    if (!proj) throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} not accessible`);
    const statusField = proj.fields.nodes.find((f) => f?.name === 'Status' && f.options);
    const sizeField = proj.fields.nodes.find((f) => f?.name === 'Size' && f.options);
    const statusOpts = new Map((statusField?.options ?? []).map((o) => [o.name, o.id]));
    const sizeOpts = new Map((sizeField?.options ?? []).map((o) => [o.name, o.id]));
    if (!statusField || !statusOpts.get('Ready') || !statusOpts.get('Backlog')) {
      throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} Status field missing Ready/Backlog options`);
    }
    const missingSizes = VALID_SIZES.filter((s) => !sizeOpts.get(s));
    if (!sizeField || missingSizes.length > 0) {
      throw new Error(
        `Project ${PROJECT_ORG}/${PROJECT_NUMBER} Size field missing required options: ${missingSizes.join(', ') || 'field absent'}`,
      );
    }
    projectMeta = { proj, statusField, sizeField, statusOpts, sizeOpts };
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
  const createdAll = [];
  const createdByNum = new Map();
  const closedSplitTargetNums = new Set();
  const unblocked = [];
  const splits = [];
  const skipped = [];
  let totalCreated = 0;
  let decomposed = null;
  let replenished = null;

  const fetchOneBlocker = (blockerNum) => {
    if (!deps.fetchBlocker && createdByNum.has(blockerNum)) {
      return createdByNum.get(blockerNum);
    }
    const fetched = fetchBlocker(repo, blockerNum);
    if (fetched) return fetched;
    return createdByNum.get(blockerNum) ?? null;
  };

  const mergeUnblockedRecord = (entry) => {
    const existing = unblocked.find((u) => u.issue === entry.issue);
    if (existing) {
      existing.removed = [...new Set([...existing.removed, ...entry.removed])].sort((a, b) => a - b);
      existing.remainingOpenBlockers = entry.remainingOpenBlockers;
      existing.promotedToReady = existing.promotedToReady || entry.promotedToReady;
    } else {
      unblocked.push(entry);
    }
  };

  const executeUnblockRemoval = ({ issueNum, allowedNums, rationale, withheldReasons = [] }) => {
    if (hasDisallowedHarnessMarker(rationale)) {
      skipped.push({ issue: issueNum, reason: `unblock #${issueNum} rationale contains reserved harness marker` });
      return false;
    }
    const liveIssue = fetchIssue(repo, issueNum);
    if (!liveIssue || String(liveIssue.state ?? '').toLowerCase() !== 'open' || liveIssue.pull_request) {
      skipped.push({ issue: issueNum, reason: `live issue #${issueNum} is closed or not an issue` });
      return false;
    }
    if (!isTrustedIssueAuthor(liveIssue.user)) {
      skipped.push({ issue: issueNum, reason: `live issue #${issueNum} author is not trusted` });
      return false;
    }
    if ((liveIssue.type?.name ?? null) !== 'Task') {
      skipped.push({ issue: issueNum, reason: `live issue #${issueNum} type is not Task (${liveIssue.type?.name ?? 'none'})` });
      return false;
    }
    const liveComments = fetchIssueComments(repo, issueNum) ?? [];
    const protectedPrereqs = new Set(extractPmDecomposedPrereqs(liveComments));
    const withheldProtected = allowedNums.filter((n) => protectedPrereqs.has(n));
    const allowedRemoveSet = new Set(allowedNums.filter((n) => !protectedPrereqs.has(n)));
    if (allowedRemoveSet.size === 0) {
      const reasons = [...withheldReasons];
      if (withheldProtected.length > 0) {
        reasons.push(`protected pm-decomposed prerequisite(s) ${withheldProtected.map((n) => `#${n}`).join(', ')}`);
      }
      skipped.push({
        issue: issueNum,
        reason: `unblock skipped on #${issueNum}: ${reasons.join('; ') || 'no removable blockers'}`,
      });
      return false;
    }
    const liveBlockers = fetchIssueBlockers(repo, issueNum) ?? [];
    const toRemove = liveBlockers
      .filter((b) => allowedRemoveSet.has(Number(b?.number)) && b?.id != null)
      .sort((a, b) => Number(a.number) - Number(b.number));
    const removed = [];
    const alreadyGone = [];
    for (const blocker of toRemove) {
      try {
        removeBlocker(repo, issueNum, blocker.id);
        removed.push(Number(blocker.number));
      } catch (err) {
        if (isNotFoundError(err)) {
          alreadyGone.push(Number(blocker.number));
          continue;
        }
        if (removed.length > 0) {
          try {
            postIssueComment(
              repo,
              issueNum,
              `${PM_UNBLOCKED_MARKER_PREFIX} removed=${removed.map((n) => `#${n}`).join(',')} -->\nRemoved non-prerequisite \`blocked_by\` link(s) (${removed.map((n) => `#${n}`).join(', ')}) before error: ${rationale}`,
            );
          } catch {
            // Best-effort audit comment before rethrowing underlying API error
          }
        }
        throw err;
      }
    }
    if (removed.length > 0) {
      postIssueComment(
        repo,
        issueNum,
        `${PM_UNBLOCKED_MARKER_PREFIX} removed=${removed.map((n) => `#${n}`).join(',')} -->\nRemoved non-prerequisite \`blocked_by\` link(s) (${removed.map((n) => `#${n}`).join(', ')}): ${rationale}`,
      );
    }
    const remainingBlockers = toRemove.length > 0 ? (fetchIssueBlockers(repo, issueNum) ?? []) : liveBlockers;
    const remainingOpen = remainingBlockers
      .filter((b) => String(b?.state ?? 'open').toLowerCase() === 'open')
      .map((b) => Number(b.number))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
    let promotedToReady = false;
    if (remainingOpen.length === 0 && liveIssue.node_id) {
      const { proj, statusField, statusOpts } = ensureProject();
      const liveStatus = fetchProjectItemStatus(proj.id, liveIssue.node_id);
      if (liveStatus === 'Backlog') {
        const itemId = addProjectItem(proj.id, liveIssue.node_id);
        setProjectField(proj.id, itemId, statusField.id, statusOpts.get('Ready'));
        promotedToReady = true;
      }
    }
    if (removed.length === 0 && !promotedToReady) {
      skipped.push({
        issue: issueNum,
        reason:
          toRemove.length === 0
            ? `none of requested blockers remain attached to #${issueNum}`
            : `requested blocker(s) (${alreadyGone.map((n) => `#${n}`).join(', ')}) already removed concurrently and open blockers remain on #${issueNum}`,
      });
      return false;
    }
    mergeUnblockedRecord({
      issue: issueNum,
      removed,
      remainingOpenBlockers: remainingOpen,
      promotedToReady,
    });
    return true;
  };

  // Phase 0: read-only split preflight BEFORE ANY Phase A unblocks mutation (forbids cross-split edges, defers coupled unblocks to Phase B commit)
  const confirmedSplits = [];
  const rejectedSplitTargets = new Set();
  const eligibleUnblocks = planUnblocks.slice(0, MAX_UNBLOCKS_PER_RUN);
  const overflowUnblocks = planUnblocks.slice(MAX_UNBLOCKS_PER_RUN);
  if (planSplits.length > 0) {
    const allPlanSplitTargetNums = new Set(
      planSplits.map((s) => Number(s?.target_issue)).filter((n) => Number.isInteger(n) && n > 0),
    );
    const preflightOpenIssues = fetchOpenIssues(repo) ?? [];
    const preflightClosedWindow = (fetchClosedIssues(repo) ?? [])
      .filter((i) => !i?.pull_request)
      .slice(0, CLOSED_DEDUP_WINDOW);
    const preflightOpenPrs = fetchOpenPrs(repo) ?? [];
    const preflightPrEntries = preflightOpenPrs.map((p) => ({
      title: String(p?.title ?? ''),
      body: String(p?.body ?? ''),
    }));
    const tentativeSplits = [];
    const acceptedPreflightEntries = [];
    let preflightCreatedBudget = 0;

    for (const s of planSplits) {
      const targetNumSplit = Number(s?.target_issue);
      const rejectSplit = (reason) => {
        if (Number.isInteger(targetNumSplit) && targetNumSplit > 0) rejectedSplitTargets.add(targetNumSplit);
        skipped.push({ target_issue: s?.target_issue, reason });
      };
      if (tentativeSplits.length >= MAX_SPLITS_PER_RUN) {
        rejectSplit(`per-run split cap reached (${tentativeSplits.length}/${MAX_SPLITS_PER_RUN})`);
        continue;
      }
      if (hasDisallowedHarnessMarker(s?.rationale)) {
        rejectSplit(`live split #${s?.target_issue} rationale contains reserved harness marker`);
        continue;
      }
      const reps = Array.isArray(s?.replacements) ? s.replacements : [];
      if (reps.length < 2) {
        rejectSplit(`split #${s?.target_issue} requires >= 2 replacements`);
        continue;
      }
      const target = fetchIssue(repo, targetNumSplit);
      if (!target || String(target.state ?? '').toLowerCase() !== 'open' || target.pull_request) {
        rejectSplit(`live split target #${targetNumSplit} is closed or not an issue`);
        continue;
      }
      if (!isTrustedIssueAuthor(target.user)) {
        rejectSplit(`live split target #${targetNumSplit} author is not trusted`);
        continue;
      }
      if ((target.type?.name ?? null) !== 'Task') {
        rejectSplit(`live split target #${targetNumSplit} type is not Task (${target.type?.name ?? 'none'})`);
        continue;
      }
      if (!target.node_id) {
        rejectSplit(`live split target #${targetNumSplit} missing node_id (cannot verify Project #3 Status)`);
        continue;
      }
      const targetBranch = `agent/issue-${targetNumSplit}`;
      const targetPrs = preflightOpenPrs.filter((p) => String(p?.headRefName ?? '') === targetBranch);
      if (targetPrs.length > 0) {
        rejectSplit(
          `live open PR(s) exist on ${targetBranch} (${targetPrs.map((p) => `#${p.number}`).join(', ')})`,
        );
        continue;
      }
      const { proj, sizeOpts } = ensureProject();
      const liveStatus = fetchProjectItemStatus(proj.id, target.node_id) ?? null;
      if (liveStatus !== 'Backlog' && liveStatus !== 'Ready' && liveStatus !== 'In progress' && liveStatus !== null) {
        rejectSplit(
          `live split target #${targetNumSplit} Project #3 Status is "${liveStatus}" (only Backlog/Ready/unassigned or stalled NO_PR In progress monoliths may be split)`,
        );
        continue;
      }
      const liveTargetComments = fetchIssueComments(repo, targetNumSplit) ?? [];
      if (liveStatus === 'In progress') {
        const ipCheck = canSplitInProgressTarget(target, liveTargetComments, targetPrs);
        if (!ipCheck.ok) {
          rejectSplit(
            `live split target #${targetNumSplit} Project #3 Status is "${liveStatus}" (${ipCheck.reason}; only stalled NO_PR non-split-child In progress targets may be split)`,
          );
          continue;
        }
      }
      const dropTargetBlockers = Array.isArray(s?.drop_target_blockers)
        ? [...new Set(s.drop_target_blockers.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
        : [];
      const liveTargetProtectedPrereqs = new Set(extractPmDecomposedPrereqs(liveTargetComments));
      const forbiddenDrops = dropTargetBlockers.filter((n) => liveTargetProtectedPrereqs.has(n)).sort((a, b) => a - b);
      if (forbiddenDrops.length > 0) {
        rejectSplit(
          `live split #${targetNumSplit} drop_target_blockers cannot drop protected pm-decomposed prerequisite(s) (${forbiddenDrops.map((n) => `#${n}`).join(', ')})`,
        );
        continue;
      }
      const liveTargetBlockers = fetchIssueBlockers(repo, targetNumSplit) ?? [];
      const openTargetBlockers = liveTargetBlockers
        .filter((b) => String(b?.state ?? 'open').toLowerCase() === 'open')
        .map((b) => Number(b?.number))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== targetNumSplit);
      const crossSplitBlockers = [...new Set(openTargetBlockers.filter((n) => allPlanSplitTargetNums.has(n)))].sort((a, b) => a - b);
      if (crossSplitBlockers.length > 0) {
        rejectSplit(
          `live split target #${targetNumSplit} has cross-split open blocker(s) (${crossSplitBlockers.map((n) => `#${n}`).join(', ')}); split targets must be mutually independent`,
        );
        continue;
      }
      if (reps.length > maxPerRun - preflightCreatedBudget) {
        rejectSplit(
          `split #${targetNumSplit} requires ${reps.length} replacements, exceeding remaining per-run budget (${maxPerRun - preflightCreatedBudget})`,
        );
        continue;
      }
      for (const rep of reps) {
        if (!sizeOpts.get(rep.size)) {
          throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} Size field missing option "${rep.size}"`);
        }
      }
      const effectiveOpenMinusTarget = preflightOpenIssues.filter(
        (i) => !i?.pull_request && Number(i.number) !== targetNumSplit,
      );
      const splitClosedWindow = preflightClosedWindow.filter(
        (c) => extractAbortedSplitTarget(toIssueEntry(c)) !== targetNumSplit,
      );
      const livePool = [
        ...mergeByNumber(effectiveOpenMinusTarget, splitClosedWindow),
        ...preflightPrEntries,
        ...acceptedPreflightEntries,
      ];
      let precheckFailure = null;
      const splitBatchEntries = [];
      for (let idx = 0; idx < reps.length; idx++) {
        const rep = reps[idx];
        if (
          hasDisallowedHarnessMarker(rep.title) ||
          hasDisallowedHarnessMarker(rep.body, { allowPmMarker: true, allowSplitChildMarker: true })
        ) {
          precheckFailure = `live split #${targetNumSplit} replacement "${rep.title}" contains reserved harness marker`;
          break;
        }
        const pathCheck = validateReferencedRepoPaths(rep, repoRoot, { requireAtLeastOne: true });
        if (!pathCheck.ok) {
          precheckFailure = `live split #${targetNumSplit} replacement "${rep.title}" ${pathCheck.reason}`;
          break;
        }
        const localCheck = validateBlockedByLocalIndices(
          rep.blocked_by_local,
          idx,
          `live split #${targetNumSplit} replacement "${rep.title}"`,
        );
        if (!localCheck.ok) {
          precheckFailure = localCheck.error;
          break;
        }
        const liveDup = [...livePool, ...splitBatchEntries].find((existing) => issueSimilarity(rep, existing).isDuplicate);
        if (liveDup) {
          precheckFailure = `live split #${targetNumSplit} replacement "${rep.title}" duplicates "${liveDup.title}"`;
          break;
        }
        splitBatchEntries.push({ title: rep.title, body: rep.body });
      }
      if (precheckFailure) {
        rejectSplit(precheckFailure);
        continue;
      }
      const liveBlocking = fetchIssueBlocking(repo, targetNumSplit) ?? [];
      const openDependents = liveBlocking
        .filter((d) => String(d?.state ?? 'open').toLowerCase() === 'open')
        .map((d) => Number(d?.number))
        .filter((n) => Number.isInteger(n) && n > 0)
        .sort((a, b) => a - b);
      const crossSplitDependents = [
        ...new Set(openDependents.filter((n) => n !== targetNumSplit && allPlanSplitTargetNums.has(n))),
      ].sort((a, b) => a - b);
      if (crossSplitDependents.length > 0) {
        rejectSplit(
          `live split target #${targetNumSplit} has cross-split open blocking dependent(s) (${crossSplitDependents.map((n) => `#${n}`).join(', ')}); split targets must be mutually independent`,
        );
        continue;
      }
      tentativeSplits.push({ spec: s, target, reps, openDependents, dropTargetBlockers });
      acceptedPreflightEntries.push(...splitBatchEntries);
      preflightCreatedBudget += reps.length;
    }

    // Determine which (dependentIssue, blockerNum) edges eligible unblocks can legitimately detach when Phase B commits
    const tentativeTargetNums = new Set(tentativeSplits.map((x) => Number(x.spec.target_issue)));
    const plannedDetachSet = new Set();
    for (const u of eligibleUnblocks) {
      if (hasDisallowedHarnessMarker(u?.rationale)) continue;
      const relevantBlockers = (u?.remove_blockers ?? [])
        .map(Number)
        .filter((n) => Number.isInteger(n) && tentativeTargetNums.has(n));
      if (relevantBlockers.length === 0) continue;
      const liveDep = fetchIssue(repo, u.issue);
      if (
        !liveDep ||
        String(liveDep.state ?? '').toLowerCase() !== 'open' ||
        liveDep.pull_request ||
        !isTrustedIssueAuthor(liveDep.user) ||
        (liveDep.type?.name ?? null) !== 'Task'
      ) {
        continue;
      }
      const depComments = fetchIssueComments(repo, u.issue) ?? [];
      const protectedPrereqs = new Set(extractPmDecomposedPrereqs(depComments));
      for (const b of relevantBlockers) {
        if (!protectedPrereqs.has(b)) {
          plannedDetachSet.add(`${u.issue}:${b}`);
        }
      }
    }

    // Confirm mutually-independent splits whose open dependents are all covered by valid deferred coupled unblocks
    for (const cand of tentativeSplits) {
      const tNum = Number(cand.spec.target_issue);
      const unresolved = cand.openDependents.filter((depNum) => !plannedDetachSet.has(`${depNum}:${tNum}`));
      if (unresolved.length === 0) {
        confirmedSplits.push(cand);
      } else {
        rejectedSplitTargets.add(tNum);
        skipped.push({
          target_issue: tNum,
          reason: `live split target #${tNum} still blocks open dependent(s) (${unresolved.map((n) => `#${n}`).join(', ')})`,
        });
      }
    }
  }

  // Partition eligible unblocks into Phase A independent unblocks vs Phase B deferred split-coupled unblocks
  const confirmedSplitTargetNums = new Set(confirmedSplits.map((c) => Number(c.spec.target_issue)));
  const deferredUnblocksBySplitTarget = new Map();
  for (const u of eligibleUnblocks) {
    const requestedNums = [...new Set((u.remove_blockers ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const withheldSplitTargets = requestedNums.filter((n) => rejectedSplitTargets.has(n));
    const coupledSplitTargets = requestedNums.filter((n) => confirmedSplitTargetNums.has(n));
    const independentBlockers = requestedNums.filter(
      (n) => !rejectedSplitTargets.has(n) && !confirmedSplitTargetNums.has(n),
    );
    for (const tNum of coupledSplitTargets) {
      if (!deferredUnblocksBySplitTarget.has(tNum)) deferredUnblocksBySplitTarget.set(tNum, []);
      deferredUnblocksBySplitTarget.get(tNum).push({ issue: u.issue, rationale: u.rationale });
    }
    if (independentBlockers.length === 0) {
      if (coupledSplitTargets.length === 0) {
        const reasons = [];
        if (withheldSplitTargets.length > 0) {
          reasons.push(`split target(s) ${withheldSplitTargets.map((n) => `#${n}`).join(', ')} failed preflight`);
        }
        skipped.push({
          issue: u.issue,
          reason: `unblock skipped on #${u.issue}: ${reasons.join('; ') || 'no removable blockers'}`,
        });
      }
      continue;
    }
    // Phase A: execute independent (non-split-coupled) unblocks now
    executeUnblockRemoval({
      issueNum: u.issue,
      allowedNums: independentBlockers,
      rationale: u.rationale,
      withheldReasons:
        withheldSplitTargets.length > 0
          ? [`split target(s) ${withheldSplitTargets.map((n) => `#${n}`).join(', ')} failed preflight`]
          : [],
    });
  }
  for (const u of overflowUnblocks) {
    skipped.push({
      issue: u.issue,
      reason: `per-run unblock cap reached (${MAX_UNBLOCKS_PER_RUN}/${MAX_UNBLOCKS_PER_RUN})`,
    });
  }

  // Phase B: execute confirmed mutually-independent splits (pre-create live re-check -> create replacements with compensation -> late live re-check with compensation -> close target -> commit deferred coupled unblocks)
  let splitsDone = 0;
  for (const cand of confirmedSplits) {
    const { spec: s, target, reps, dropTargetBlockers } = cand;
    const deferredForTarget = deferredUnblocksBySplitTarget.get(s.target_issue) ?? [];
    const deferredDepNums = new Set(deferredForTarget.map((d) => d.issue));
    const skipSplitWithDeferred = (reason, compensation = undefined) => {
      skipped.push({
        target_issue: s.target_issue,
        reason,
        ...(Array.isArray(compensation?.compensated) ? { compensated: compensation.compensated } : {}),
      });
      for (const d of deferredForTarget) {
        skipped.push({
          issue: d.issue,
          reason: `coupled unblock #${d.issue} -> #${s.target_issue} withheld because split #${s.target_issue} did not commit (${reason})`,
        });
      }
    };

    if (splitsDone >= MAX_SPLITS_PER_RUN) {
      skipSplitWithDeferred(`per-run split cap reached (${splitsDone}/${MAX_SPLITS_PER_RUN})`);
      continue;
    }
    if (reps.length > maxPerRun - totalCreated) {
      skipSplitWithDeferred(
        `split #${s.target_issue} requires ${reps.length} replacements, exceeding remaining per-run budget (${maxPerRun - totalCreated})`,
      );
      continue;
    }

    const { proj, statusField, sizeField, statusOpts, sizeOpts } = ensureProject();
    const targetBranch = `agent/issue-${s.target_issue}`;

    // Step 1: pre-create live re-check (target state, Project #3 Status, open PRs, live dependents, protected prereqs)
    const preTarget = fetchIssue(repo, s.target_issue);
    const preStatus = preTarget?.node_id ? (fetchProjectItemStatus(proj.id, preTarget.node_id) ?? null) : null;
    const preOpenPrs = (fetchOpenPrs(repo) ?? []).filter((p) => String(p?.headRefName ?? '') === targetBranch);
    const preStatusAllowed =
      preStatus === 'Backlog' || preStatus === 'Ready' || preStatus === 'In progress' || preStatus === null;
    if (
      !preTarget ||
      String(preTarget.state ?? '').toLowerCase() !== 'open' ||
      preTarget.pull_request ||
      !isTrustedIssueAuthor(preTarget.user) ||
      (preTarget.type?.name ?? null) !== 'Task' ||
      !preTarget.node_id ||
      !preStatusAllowed ||
      preOpenPrs.length > 0
    ) {
      skipSplitWithDeferred(
        preOpenPrs.length > 0
          ? `live split target #${s.target_issue} gained open PR(s) (${preOpenPrs.map((p) => `#${p.number}`).join(', ')}) before replacement creation`
          : !preStatusAllowed
            ? `live split target #${s.target_issue} Project #3 Status changed to "${preStatus}" before replacement creation`
            : `live split target #${s.target_issue} is no longer eligible before replacement creation`,
      );
      continue;
    }
    const liveTargetCommentsPre = fetchIssueComments(repo, s.target_issue) ?? [];
    if (preStatus === 'In progress') {
      const preIpCheck = canSplitInProgressTarget(preTarget, liveTargetCommentsPre, preOpenPrs);
      if (!preIpCheck.ok) {
        skipSplitWithDeferred(
          `live split target #${s.target_issue} Project #3 Status changed to "${preStatus}" before replacement creation (${preIpCheck.reason})`,
        );
        continue;
      }
    }
    const preBlocking = fetchIssueBlocking(repo, s.target_issue) ?? [];
    const preUncoveredDeps = preBlocking
      .filter((d) => String(d?.state ?? 'open').toLowerCase() === 'open')
      .map((d) => Number(d?.number))
      .filter((n) => Number.isInteger(n) && n > 0 && !deferredDepNums.has(n))
      .sort((a, b) => a - b);
    if (preUncoveredDeps.length > 0) {
      skipSplitWithDeferred(
        `live split target #${s.target_issue} still blocks uncovered open dependent(s) before replacement creation (${preUncoveredDeps.map((n) => `#${n}`).join(', ')})`,
      );
      continue;
    }
    const liveTargetProtectedPre = new Set(extractPmDecomposedPrereqs(liveTargetCommentsPre));
    const dropSet = new Set(dropTargetBlockers ?? []);
    const forbiddenDropsPre = [...dropSet].filter((n) => liveTargetProtectedPre.has(n)).sort((a, b) => a - b);
    if (forbiddenDropsPre.length > 0) {
      skipSplitWithDeferred(
        `live split #${s.target_issue} drop_target_blockers cannot drop protected pm-decomposed prerequisite(s) (${forbiddenDropsPre.map((n) => `#${n}`).join(', ')})`,
      );
      continue;
    }
    const liveTargetBlockersPre = fetchIssueBlockers(repo, s.target_issue) ?? [];
    const liveInheritedBlockers = [
      ...new Set(
        liveTargetBlockersPre
          .filter((b) => String(b?.state ?? 'open').toLowerCase() === 'open')
          .map((b) => Number(b?.number))
          .filter(
            (n) =>
              Number.isInteger(n) &&
              n > 0 &&
              n !== s.target_issue &&
              !closedSplitTargetNums.has(n) &&
              !confirmedSplitTargetNums.has(n) &&
              (liveTargetProtectedPre.has(n) || !dropSet.has(n)),
          ),
      ),
    ].sort((a, b) => a - b);

    // Step 2: create all replacements sequentially (compensate partial replacements if any call throws)
    const splitCreated = [];
    const createdForCompensation = [];
    const rollbackSplitInMemory = (compensatedNums) => {
      const compSet = new Set(compensatedNums);
      for (let i = createdAll.length - 1; i >= 0; i--) {
        if (compSet.has(createdAll[i]?.number)) createdAll.splice(i, 1);
      }
      for (const n of compensatedNums) createdByNum.delete(n);
    };
    try {
      for (let idx = 0; idx < reps.length; idx++) {
        const rep = reps[idx];
        const extBlockers = (rep.blocked_by ?? [])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0 && n !== s.target_issue && !closedSplitTargetNums.has(n) && !confirmedSplitTargetNums.has(n));
        const localBlockers = (rep.blocked_by_local ?? [])
          .map((j) => splitCreated[j]?.number)
          .filter((n) => Number.isInteger(n) && n > 0);
        const requestedBlockers = [...new Set([...extBlockers, ...localBlockers, ...liveInheritedBlockers])].sort((a, b) => a - b);
        const issue = createIssue(repo, {
          title: rep.title,
          body: rep.body,
          type: rep.type ?? 'Task',
        });
        createdForCompensation.push({
          number: issue.number,
          node_id: issue.node_id,
          body: issue.body ?? rep.body ?? '',
        });
        const openBlockers = attachLiveOpenBlockers(
          requestedBlockers,
          fetchOneBlocker,
          (blockerId) => attachBlocker(repo, issue.number, blockerId),
        );
        const itemId = addProjectItem(proj.id, issue.node_id);
        setProjectField(proj.id, itemId, sizeField.id, sizeOpts.get(rep.size));
        let targetStatus = selectInitialProjectStatus({ blockedBy: openBlockers });
        setProjectField(proj.id, itemId, statusField.id, statusOpts.get(targetStatus));
        if (targetStatus === 'Backlog' && shouldPromoteAfterBacklogWrite(openBlockers, fetchOneBlocker)) {
          targetStatus = 'Ready';
          setProjectField(proj.id, itemId, statusField.id, statusOpts.get('Ready'));
        }
        const entry = {
          number: issue.number,
          id: issue.id,
          node_id: issue.node_id,
          title: rep.title,
          body: rep.body,
          created_at: issue.created_at ?? new Date().toISOString(),
          size: rep.size,
          status: targetStatus,
          openBlockers,
          blockedTruncated: false,
        };
        splitCreated.push(entry);
        createdAll.push(entry);
        createdByNum.set(issue.number, { number: issue.number, id: issue.id, state: 'open' });
        totalCreated++;
      }
    } catch (err) {
      const compensation = compensateCreatedReplacements(
        repo,
        s.target_issue,
        createdForCompensation,
        err?.message ? String(err.message) : 'replacement creation error',
        { postIssueComment, closeIssue, addProjectItem, setProjectField, projectMeta, onCompensateRetry },
      );
      rollbackSplitInMemory(compensation.compensated);
      throw buildSplitCompensationError(s.target_issue, 'replacement creation', err, compensation);
    }

    // Step 3: late live re-check right before closing target & committing coupled unblocks (compensates partial replacements on abort)
    const splitNums = splitCreated.map((c) => c.number);
    const splitMarker = `${PM_SPLIT_MARKER_PREFIX} superseded-by=${splitNums.map((n) => `#${n}`).join(',')} -->`;
    const freshTarget = fetchIssue(repo, s.target_issue);
    const freshStatus = freshTarget?.node_id ? (fetchProjectItemStatus(proj.id, freshTarget.node_id) ?? null) : null;
    const freshOpenPrs = (fetchOpenPrs(repo) ?? []).filter((p) => String(p?.headRefName ?? '') === targetBranch);
    const freshBlocking = fetchIssueBlocking(repo, s.target_issue) ?? [];
    const freshBlockedDeps = freshBlocking
      .filter((d) => String(d?.state ?? 'open').toLowerCase() === 'open')
      .map((d) => Number(d?.number))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
    const freshUncoveredDeps = freshBlockedDeps.filter((n) => !deferredDepNums.has(n));
    const freshProtectedCoupledDeps = freshBlockedDeps.filter((depNum) => {
      if (!deferredDepNums.has(depNum)) return false;
      const depComments = fetchIssueComments(repo, depNum) ?? [];
      return extractPmDecomposedPrereqs(depComments).includes(s.target_issue);
    });
    const freshStatusBasicAllowed =
      freshStatus === 'Backlog' || freshStatus === 'Ready' || freshStatus === 'In progress' || freshStatus === null;
    let freshIpCheck = { ok: true, reason: '' };
    if (freshStatus === 'In progress' && freshTarget && freshOpenPrs.length === 0) {
      const freshComments = fetchIssueComments(repo, s.target_issue) ?? [];
      freshIpCheck = canSplitInProgressTarget(freshTarget, freshComments, freshOpenPrs);
    }
    const freshStatusOk = freshStatusBasicAllowed && (freshStatus !== 'In progress' || freshIpCheck.ok);
    if (
      !freshTarget ||
      String(freshTarget.state ?? '').toLowerCase() !== 'open' ||
      freshTarget.pull_request ||
      !freshStatusOk ||
      freshOpenPrs.length > 0 ||
      freshUncoveredDeps.length > 0 ||
      freshProtectedCoupledDeps.length > 0
    ) {
      const lateAbortReason =
        freshOpenPrs.length > 0
          ? `live split target #${s.target_issue} gained open PR(s) (${freshOpenPrs.map((p) => `#${p.number}`).join(', ')}) before close; target left open`
          : !freshStatusOk
            ? `live split target #${s.target_issue} Project #3 Status changed to "${freshStatus}" before close${freshStatus === 'In progress' && freshIpCheck.reason ? ` (${freshIpCheck.reason})` : ''}; target left open`
            : freshProtectedCoupledDeps.length > 0
              ? `live split target #${s.target_issue} became a protected pm-decomposed prerequisite on dependent(s) (${freshProtectedCoupledDeps.map((n) => `#${n}`).join(', ')}) before close; target left open`
              : freshUncoveredDeps.length > 0
                ? `live split target #${s.target_issue} gained uncovered open dependent(s) (${freshUncoveredDeps.map((n) => `#${n}`).join(', ')}) before close; target left open`
                : `live split target #${s.target_issue} closed before closeIssue`;
      const compensation = compensateCreatedReplacements(
        repo,
        s.target_issue,
        createdForCompensation,
        lateAbortReason,
        { postIssueComment, closeIssue, addProjectItem, setProjectField, projectMeta, onCompensateRetry },
      );
      rollbackSplitInMemory(compensation.compensated);
      totalCreated = Math.max(0, totalCreated - compensation.compensated.length);
      if (compensation.uncompensated.length > 0) {
        throw buildSplitCompensationError(
          s.target_issue,
          'late abort compensation',
          new Error(lateAbortReason),
          compensation,
        );
      }
      skipSplitWithDeferred(lateAbortReason, compensation);
      continue;
    }

    // Step 4: close target FIRST (re-verifying target state if closeIssue throws so a post-commit transport error
    // never destroys replacements, while a verifiably-open target triggers compensation and an unverifiable state
    // fails closed without closing replacements), then post superseded audit comment & best-effort Done sync,
    // BEFORE committing deferred coupled unblocks
    try {
      closeIssue(repo, s.target_issue, {
        state: 'closed',
        state_reason: 'not_planned',
        body: appendSplitMarkerToBody(freshTarget.body ?? target.body, splitMarker),
      });
    } catch (closeErr) {
      let verifyTarget = null;
      let verifyErr = null;
      try {
        verifyTarget = fetchIssue(repo, s.target_issue);
      } catch (err) {
        verifyErr = err;
      }
      const verifiedState = String(verifyTarget?.state ?? '').toLowerCase();
      if (verifiedState === 'closed') {
        // Transport/timeout error occurred after server committed close; proceed without compensating replacements
      } else if (verifiedState === 'open') {
        const compensation = compensateCreatedReplacements(
          repo,
          s.target_issue,
          createdForCompensation,
          closeErr?.message ? String(closeErr.message) : 'target close error',
          { postIssueComment, closeIssue, addProjectItem, setProjectField, projectMeta, onCompensateRetry },
        );
        rollbackSplitInMemory(compensation.compensated);
        throw buildSplitCompensationError(s.target_issue, 'target close', closeErr, compensation);
      } else {
        const closeMsg = closeErr?.message ? String(closeErr.message) : String(closeErr ?? 'unknown closeIssue error');
        const verifyMsg = verifyErr
          ? (verifyErr?.message ? String(verifyErr.message) : String(verifyErr))
          : `unexpected state ${JSON.stringify(verifyTarget?.state ?? null)}`;
        const repList = splitNums.map((n) => `#${n}`).join(', ');
        throw new Error(
          `split #${s.target_issue} target close failed (${closeMsg}) and live target state verification failed (${verifyMsg}); leaving created replacement(s) [${repList}] open to prevent scope loss`,
          { cause: closeErr },
        );
      }
    }
    try {
      postIssueComment(
        repo,
        s.target_issue,
        `${splitMarker}\nSuperseded by right-sized Task(s): ${splitNums.map((n) => `#${n}`).join(', ')}\n\nRationale: ${s.rationale}`,
      );
    } catch {
      // Best-effort post-close superseded audit comment; target is already closed with splitMarker stamped in body
    }
    if (statusOpts.get('Done') && target.node_id) {
      try {
        const targetItemId = addProjectItem(proj.id, target.node_id);
        setProjectField(proj.id, targetItemId, statusField.id, statusOpts.get('Done'));
      } catch {
        // Best-effort post-close Project #3 Done sync; oc-bridge also moves closed issues to Done on issues:closed
      }
    }
    closedSplitTargetNums.add(s.target_issue);
    for (const d of deferredForTarget) {
      executeUnblockRemoval({
        issueNum: d.issue,
        allowedNums: [s.target_issue],
        rationale: d.rationale,
      });
    }
    splits.push({
      target_issue: s.target_issue,
      created: splitCreated.map(({ number, title, size, status, openBlockers }) => ({
        number,
        title,
        size,
        status,
        blocked_by: openBlockers,
      })),
      rationale: s.rationale,
    });
    splitsDone++;
  }

  // Phase C: top-level issues (explicit blocked_by + blocked_by_local ONLY; automatic hot-file blocking abolished per L-121)
  const issueIdxToCreatedNum = new Map();
  for (let idx = 0; idx < planIssues.length; idx++) {
    const item = planIssues[idx];
    if (totalCreated >= maxPerRun) {
      skipped.push({ title: item.title, reason: `per-run cap reached (${totalCreated}/${maxPerRun})` });
      break;
    }
    const missingLocalIdx = (item.blocked_by_local ?? []).find((j) => !issueIdxToCreatedNum.has(j));
    if (missingLocalIdx !== undefined) {
      skipped.push({
        title: item.title,
        reason: `local prerequisite index ${missingLocalIdx} was not created`,
      });
      continue;
    }
    const closedTargetHits = [
      ...new Set(
        (item.blocked_by ?? [])
          .map(Number)
          .filter((n) => Number.isInteger(n) && closedSplitTargetNums.has(n)),
      ),
    ].sort((a, b) => a - b);
    if (closedTargetHits.length > 0) {
      skipped.push({
        title: item.title,
        reason: `blocked_by references split target(s) closed in this run (${closedTargetHits.map((n) => `#${n}`).join(', ')})`,
      });
      continue;
    }

    const liveOpenIssues = fetchOpenIssues(repo) ?? [];
    const liveClosedIssues = fetchClosedIssues(repo) ?? [];
    const liveOpenPrs = fetchOpenPrs(repo) ?? [];
    const effectiveOpen = mergeByNumber(liveOpenIssues, createdAll).filter(
      (i) => !closedSplitTargetNums.has(Number(i.number)),
    );

    if (
      hasDisallowedHarnessMarker(item.title) ||
      hasDisallowedHarnessMarker(item.body, { allowPmMarker: true, allowSplitChildMarker: false })
    ) {
      skipped.push({ title: item.title, reason: 'live issue contains reserved harness marker' });
      continue;
    }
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
      decomposeTarget: liveDecomposeTarget,
    });
    if (!liveBudget.allow) {
      skipped.push({ title: item.title, reason: `live ${liveBudget.reason}` });
      break;
    }
    if (isDecompose && isReplenish) {
      if (!liveBudget.canReplenish) {
        skipped.push({
          title: item.title,
          reason: `live queue not confirmed starved (otherRunnable=${liveBudget.otherRunnableOpenCount})`,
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
    const liveClosedWindow = liveClosedIssues.filter((i) => !i?.pull_request).slice(0, CLOSED_DEDUP_WINDOW);
    const livePool = [
      ...mergeByNumber(effectiveOpen, liveClosedWindow),
      ...liveOpenPrs.map((p) => ({ title: String(p?.title ?? ''), body: String(p?.body ?? '') })),
    ];
    const liveDup = livePool.find((existing) => issueSimilarity(item, existing).isDuplicate);
    if (liveDup) {
      skipped.push({ title: item.title, reason: `live duplicate of "${liveDup.title}"` });
      continue;
    }

    const explicitBlockers = (item.blocked_by ?? [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0 && !excludedCycleNums.has(n) && !closedSplitTargetNums.has(n));
    const localBlockers = (item.blocked_by_local ?? [])
      .map((j) => issueIdxToCreatedNum.get(j))
      .filter((n) => Number.isInteger(n) && n > 0);
    const requestedBlockers = [...new Set([...explicitBlockers, ...localBlockers])].sort((a, b) => a - b);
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

    const { proj, statusField, sizeField, statusOpts, sizeOpts } = ensureProject();
    if (!sizeOpts.get(item.size)) {
      throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} Size field missing option "${item.size}"`);
    }
    const liveTargetStatus =
      isDecompose && !isReplenish && liveDecomposeTarget
        ? fetchProjectItemStatus(proj.id, liveDecomposeTarget.node_id)
        : null;
    const issue = createIssue(repo, {
      title: item.title,
      body: item.body,
      type: item.type ?? 'Task',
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
      const targetInProgress = liveTargetStatus === 'In progress';
      postIssueComment(
        repo,
        liveDecomposeTarget.number,
        targetInProgress
          ? `${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${issue.number} --> Prerequisite #${issue.number} filed and linked as blocked_by while keeping current In progress attempt running.`
          : `${PM_DECOMPOSED_MARKER_PREFIX} prereq=#${issue.number} --> Prerequisite #${issue.number} filed; moved to Backlog until #${issue.number} closes.`,
      );
      try {
        attachBlocker(repo, liveDecomposeTarget.number, issue.id);
        if (!targetInProgress && fetchProjectItemStatus(proj.id, liveDecomposeTarget.node_id) !== 'In progress') {
          const targetItemId = addProjectItem(proj.id, liveDecomposeTarget.node_id);
          setProjectField(proj.id, targetItemId, statusField.id, statusOpts.get('Backlog'));
        }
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
    setProjectField(proj.id, itemId, sizeField.id, sizeOpts.get(item.size));
    let targetStatus = selectInitialProjectStatus({ blockedBy: openBlockers });
    setProjectField(proj.id, itemId, statusField.id, statusOpts.get(targetStatus));
    if (targetStatus === 'Backlog' && shouldPromoteAfterBacklogWrite(openBlockers, fetchOneBlocker)) {
      targetStatus = 'Ready';
      setProjectField(proj.id, itemId, statusField.id, statusOpts.get('Ready'));
    }
    const entry = {
      number: issue.number,
      id: issue.id,
      title: item.title,
      body: item.body,
      created_at: issue.created_at ?? new Date().toISOString(),
      size: item.size,
      status: targetStatus,
      openBlockers,
      blockedTruncated: false,
    };
    created.push(entry);
    createdAll.push(entry);
    createdByNum.set(issue.number, { number: issue.number, id: issue.id, state: 'open' });
    issueIdxToCreatedNum.set(idx, issue.number);
    totalCreated++;
  }
  return {
    applied: created.map(({ number, title, size, status }) => ({ number, title, size, status })),
    unblocked,
    splits,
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
  if (cmd === 'collect-closed') {
    const [repo] = rest;
    if (!repo) {
      process.stderr.write('usage: pm-triage.mjs collect-closed REPO\n');
      return 2;
    }
    const issues = collectClosedIssues(repo);
    process.stdout.write(`${JSON.stringify(issues)}\n`);
    return 0;
  }
  if (cmd === 'collect-open-prs') {
    const [repo] = rest;
    if (!repo) {
      process.stderr.write('usage: pm-triage.mjs collect-open-prs REPO\n');
      return 2;
    }
    const prs = collectOpenPrs(repo);
    process.stdout.write(`${JSON.stringify(prs)}\n`);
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
  process.stderr.write('usage: pm-triage.mjs collect-open REPO | collect-closed REPO | collect-open-prs REPO | collect-decompose REPO ISSUE [EVENT] | precheck SNAP | build-prompt AGENTS PLAN INST SNAP | build-retry-prompt PROMPT RAW ERR | validate RAW SNAP | apply PLAN\n');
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
