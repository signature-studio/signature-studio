// tools/harness/pm/client-error.mjs
// Harness V3 client-error triage parser, strict canonical camelCase verdict validator (zero alias fallbacks per L-103/L-108),
// L-129 deterministic not_planned evidence gates (real hyphenated client-error kinds), promoted task body builder,
// and redrive/rearm helper.
import { execFileSync } from 'node:child_process';
import { BRIDGE_BOT_LOGIN, WORKER_BOT_LOGIN } from '../constants.mjs';
import { LEGACY_FL_NAME_RE } from '../diff-review.mjs';
import { parseAndValidateTaskAccept, validateAcceptCommand } from '../task-accept.mjs';

export const CLIENT_ERROR_TRIAGE_MARKER = '<!-- harness-v3:client-error-triage -->';
export const CLIENT_ERROR_VERDICT_MARKER_PREFIX = '<!-- harness-v3:client-error:verdict=';
export const CLIENT_ERROR_LINKED_MARKER_PREFIX = '<!-- harness-v3:client-error:linked';
export const CLIENT_ERROR_PROMOTED_FROM_PREFIX = '<!-- harness-v3:client-error:promoted-from=';
export const CLIENT_ERROR_HANDOFF_MARKER = '<!-- harness-v3:client-error:handoff=harness -->';
export const CLIENT_ERROR_DRAIN_MARKER = '<!-- harness-v3:client-error-drain -->';
export const CLIENT_ERROR_REARM_MARKER = '<!-- harness-v3:client-error-drain rearm -->';
export const CLIENT_ERROR_STATS_START = '<!-- project-bridge:client-error-stats:start -->';
export const CLIENT_ERROR_STATS_END = '<!-- project-bridge:client-error-stats:end -->';
export const CLIENT_ERROR_BATCH_SIZE = 10;

export const CLIENT_ERROR_VERDICT_RE =
  /<!--\s*harness-v3:client-error:verdict=(not_planned|will_fix_at_other_issues|ready_for_fix)\b[^>]*-->/;
export const CLIENT_ERROR_FINGERPRINT_RE = /^<!--\s*project-bridge:client-error\s+fingerprint=([0-9a-f]{24})\s*-->/im;
const RATIONALE_RESERVED_MARKER_RE = /<!--\s*(?:harness-v[23]|project-bridge):/i;
const VERDICT_PROMOTED_RE = /\bpromoted=#([1-9][0-9]*)\b/i;

export const VALID_CLIENT_ERROR_VERDICTS = Object.freeze(['not_planned', 'will_fix_at_other_issues', 'ready_for_fix']);

// L-129: Strictly bounded deterministic not_planned categories (zero transient/race/stale-cache escape hatches).
export const VALID_NOT_PLANNED_CATEGORIES = Object.freeze([
  'browser_extension',
  'unsupported_browser_diagnosed',
  'invalid_probe',
]);

// L-129: Real hyphenated client-error kinds emitted by app/shared/client-error.ts & failure-beacon.ts
// that indicate engine/worker/audio/asset/COOP-COEP failures and can NEVER be dismissed as not_planned.
export const NEVER_NOT_PLANNED_KINDS = new Set([
  'engine-trap',
  'engine-error',
  'load-failed',
  'boot-exception',
  'no-first-idle',
  'no-shared-memory',
]);

const UNSUPPORTED_BROWSER_KINDS = new Set(['feature-missing']);
const INVALID_PROBE_ALLOWED_KINDS = new Set(['page-error']);
const INVALID_PROBE_CONCRETE_MSG_RE = /^script\s+error\.?$/i;
const NOT_PLANNED_FORBIDDEN_RATIONALE_RE =
  /(?:一時的(?:な|に|事象|エラー|問題)?|ダウンロード完了前|タイミング(?:の)?問題|読み込み完了前|読込み完了前|レースコンディション|\btransient\b|accessed\s+before\s+download|before\s+download\s+complet|timing\s+issue|temporary\s+(?:glitch|error|issue|failure)|race\s+condition)/i;
const CLIENT_ERROR_EXTENSION_FRAME_RE =
  /^(?:(?:at\s+(?:(?:async|new)\s+)?[^\s()@]+\s+\((?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):\/\/[^\s()]+\))|(?:(?:at\s+|[^\s()@]*@)?(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):\/\/[^\s()]+))$/i;
const INVALID_PROBE_FORBIDDEN_MSG_RE =
  /(?:\b(?:engine|asset|assets|wasm|webassembly|plugin|plugins|enoent|eio|eacces|fetch|download|opfs|audioworklet|worklet|webgl|webgl2|trap|crash|crashed|abort|aborted|xmod|ss_stop|ss-engine|load|loading|failed\s+to\s+load|out\s+of\s+memory|oom|unreachable|memory\s+access|sharedarraybuffer|worker|dll|flp|mixer|playlist|piano\s+roll|channel\s+rack)\b|プラグイン|クラッシュ|読み込み|読込み|ダウンロード|エンジン|音声|描画)/i;
const UNSUPPORTED_BROWSER_FORBIDDEN_MSG_RE =
  /(?:\b(?:plugin|plugins|vst|vst3|enoent|eio|eacces|opfs|audioworklet|worklet|trap|crash|crashed|abort|aborted|segfault|panic|xmod|ss_stop|ss_vfs|ss-engine|engineStop|lazy-asset|asset-stream|chunk-io|failed\s+to\s+load|out\s+of\s+memory|oom|unreachable|memory\s+access|dll|flp|mixer|playlist|piano\s+roll|channel\s+rack)\b|\[import\s|プラグイン|クラッシュ|ダウンロード完了前|ダウンロード失敗)/i;
const REQUIRED_BROWSER_CAPABILITY_KEYS = Object.freeze([
  'secureContext',
  'webgl2',
  'offscreenWebgl2',
  'opfs',
  'jspi',
  'wasmStreaming',
  'wasmExceptions',
  'worker',
  'offscreenCanvas',
]);

const FORBIDDEN_VERDICT_ALIAS_KEYS = ['issue', 'title', 'body', 'reason'];
const FORBIDDEN_HANDOFF_ALIAS_KEYS = ['issue', 'reason'];

function checkForbiddenAliasKeys(obj, forbidden, label) {
  for (const key of forbidden) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      return `${label} uses disallowed alias key "${key}" (canonical camelCase schema only)`;
    }
  }
  return '';
}

export function hasClientErrorTriageMarker(body = '') {
  return String(body ?? '').includes(CLIENT_ERROR_TRIAGE_MARKER);
}

function extractMarkdownField(lines, label) {
  const prefixRe = new RegExp(`^[-*\\s]*\\*{0,2}${label}\\*{0,2}\\s*:\\s*(.*)$`, 'i');
  for (const line of lines) {
    const m = prefixRe.exec(line);
    if (!m) continue;
    const rawVal = m[1].trim();
    const unwrapped =
      rawVal.startsWith('`') && rawVal.endsWith('`') && rawVal.length >= 2 ? rawVal.slice(1, -1) : rawVal;
    return { matched: true, value: unwrapped.trim() };
  }
  return { matched: false, value: '' };
}

function extractReportJson(raw) {
  const payloadSectionIdx = raw.indexOf('## Sanitized Error Payload');
  const searchArea = payloadSectionIdx >= 0 ? raw.slice(payloadSectionIdx) : raw;
  const lines = searchArea.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^```json[ \t]*$/i.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !/^```[ \t]*$/.test(lines[j])) j += 1;
    if (j >= lines.length) break;
    const jsonText = lines.slice(i + 1, j).join('\n');
    try {
      const parsed = JSON.parse(jsonText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.kind === 'string') {
        return parsed;
      }
    } catch {
      /* ignore malformed JSON block and continue */
    }
    i = j;
  }
  return null;
}

export function parseClientErrorIssueBody(body = '') {
  const raw = String(body ?? '');
  const fpMatch = CLIENT_ERROR_FINGERPRINT_RE.exec(raw.slice(0, 256));
  const fingerprint = fpMatch ? fpMatch[1].toLowerCase() : null;
  const hasTriageMarker = hasClientErrorTriageMarker(raw);
  const startIdx = raw.indexOf(CLIENT_ERROR_STATS_START);
  const endIdx = raw.indexOf(CLIENT_ERROR_STATS_END);
  const statsBlock =
    startIdx >= 0 && endIdx > startIdx ? raw.slice(startIdx, endIdx + CLIENT_ERROR_STATS_END.length) : null;
  const report = extractReportJson(raw);
  const lines = raw.replace(/\r/g, '').split('\n');
  const bodyKindField = extractMarkdownField(lines, 'kind');
  const bodyMsgField = extractMarkdownField(lines, 'message');
  const urlField = extractMarkdownField(lines, 'url');
  const releaseField = extractMarkdownField(lines, 'release');
  const reportKind = typeof report?.kind === 'string' ? report.kind.trim() : '';
  return {
    fingerprint,
    hasMarker: hasTriageMarker,
    hasTriageMarker,
    statsBlock,
    report,
    kind: reportKind || bodyKindField.value,
    bodyKind: bodyKindField.value,
    message: typeof report?.message === 'string' ? report.message.trim() : bodyMsgField.value,
    bodyMessage: bodyMsgField.value,
    bodyMessageMatched: bodyMsgField.matched,
    url: urlField.value,
    release: releaseField.value,
  };
}

export function findExistingClientErrorVerdict(comments = []) {
  for (let i = (comments ?? []).length - 1; i >= 0; i -= 1) {
    const c = comments[i];
    if (String(c?.user?.login ?? '') !== WORKER_BOT_LOGIN) continue;
    const body = String(c?.body ?? '');
    const m = CLIENT_ERROR_VERDICT_RE.exec(body);
    if (m) {
      const pm = VERDICT_PROMOTED_RE.exec(m[0]);
      const createdAt = typeof c?.created_at === 'string' && c.created_at.trim() ? c.created_at.trim() : null;
      return {
        verdict: m[1],
        promotedIssue: pm ? Number(pm[1]) : null,
        createdAt,
        comment: c,
      };
    }
  }
  return null;
}

export function validateRationaleText(rawRationale, contextLabel = 'rationale') {
  if (typeof rawRationale !== 'string') {
    return { ok: false, error: `${contextLabel} rationale must be a string` };
  }
  const rationale = rawRationale.trim();
  if (rationale.length < 10 || rationale.length > 1000) {
    return { ok: false, error: `${contextLabel} rationale length out of bounds (10..1000)` };
  }
  if (RATIONALE_RESERVED_MARKER_RE.test(rationale)) {
    return {
      ok: false,
      error: `${contextLabel} rationale contains reserved harness/bridge comment marker`,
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

export function hasExistingClientErrorVerdict(comments = []) {
  return findExistingClientErrorVerdict(comments) !== null;
}

export function analyzeClientErrorStack(stack) {
  if (stack !== undefined && stack !== null && !Array.isArray(stack)) {
    return {
      invalidStack: true,
      frameCount: 0,
      extensionFrameCount: 0,
      appFrameCount: 0,
      allExtensionFrames: false,
      hasAppFrames: true,
    };
  }
  const rawList = Array.isArray(stack) ? stack : [];
  if (rawList.some((f) => typeof f !== 'string')) {
    return {
      invalidStack: true,
      frameCount: 0,
      extensionFrameCount: 0,
      appFrameCount: 0,
      allExtensionFrames: false,
      hasAppFrames: true,
    };
  }
  const frames = rawList.map((f) => f.trim()).filter(Boolean);
  let extensionFrameCount = 0;
  let appFrameCount = 0;
  for (const frame of frames) {
    if (CLIENT_ERROR_EXTENSION_FRAME_RE.test(frame)) extensionFrameCount += 1;
    else appFrameCount += 1;
  }
  return {
    invalidStack: false,
    frameCount: frames.length,
    extensionFrameCount,
    appFrameCount,
    allExtensionFrames: frames.length > 0 && appFrameCount === 0,
    hasAppFrames: appFrameCount > 0,
  };
}

export function validateNotPlannedClientError({ verdictObj, target }) {
  const category = String(verdictObj?.category ?? '').trim();
  if (!VALID_NOT_PLANNED_CATEGORIES.includes(category)) {
    return {
      ok: false,
      error: `not_planned verdict category must be one of ${VALID_NOT_PLANNED_CATEGORIES.join(', ')} (got ${JSON.stringify(verdictObj?.category ?? null)})`,
    };
  }
  const rationale = String(verdictObj?.rationale ?? '').trim();
  if (NOT_PLANNED_FORBIDDEN_RATIONALE_RE.test(rationale)) {
    return {
      ok: false,
      error:
        'L-129: not_planned cannot dismiss a user-visible crash/race as transient, timing issue, or accessed before download completed; reclassify as ready_for_fix or will_fix_at_other_issues',
    };
  }
  const rawBody = String(target?.body ?? '');
  const parsed = parseClientErrorIssueBody(rawBody);
  const report = target?.report && typeof target.report === 'object' ? target.report : parsed.report;
  const kind = typeof report?.kind === 'string' ? report.kind.trim().toLowerCase() : '';
  const bodyKind = parsed.bodyKind.toLowerCase();
  if (kind && bodyKind && kind !== bodyKind) {
    return {
      ok: false,
      error: `L-129: client-error report kind mismatch between parsed JSON ("${kind}") and rendered body ("${bodyKind}"); fail-closed against not_planned`,
    };
  }
  const effectiveKind = kind || bodyKind;
  if (NEVER_NOT_PLANNED_KINDS.has(effectiveKind)) {
    return {
      ok: false,
      error: `L-129: client-error report kind "${effectiveKind}" indicates an engine/worker/audio/asset/COOP-COEP failure and cannot be dismissed as not_planned`,
    };
  }
  if (report?.engineStop != null || rawBody.includes('### Engine Stop')) {
    return {
      ok: false,
      error: 'L-129: client-error report contains engineStop diagnostics and cannot be dismissed as not_planned',
    };
  }
  const stackInfo = analyzeClientErrorStack(report?.stack);
  if (stackInfo.invalidStack) {
    return {
      ok: false,
      error:
        'L-129: client-error report stack is malformed (non-array or non-string frames) and cannot be dismissed as not_planned',
    };
  }
  if (stackInfo.hasAppFrames) {
    return {
      ok: false,
      error: 'L-129: client-error report stack contains app/worker frames and cannot be dismissed as not_planned',
    };
  }
  const bodyHasPlugin = /^-\s*\*{0,2}Plugin\*{0,2}:\s*`[^`]+`/im.test(rawBody);
  const reportMsg = typeof report?.message === 'string' ? report.message.trim() : '';
  const bodyMsg = parsed.bodyMessage;
  const targetTitle = String(target?.title ?? '').trim();
  const hasForbiddenSignature = [reportMsg, bodyMsg, targetTitle].some(
    (text) => text && INVALID_PROBE_FORBIDDEN_MSG_RE.test(text),
  );
  const hasUnsupportedBrowserForbiddenSignature = [reportMsg, bodyMsg, targetTitle].some(
    (text) => text && UNSUPPORTED_BROWSER_FORBIDDEN_MSG_RE.test(text),
  );

  if (category === 'browser_extension') {
    if (
      report == null ||
      !stackInfo.allExtensionFrames ||
      report?.plugin != null ||
      bodyHasPlugin ||
      hasForbiddenSignature
    ) {
      return {
        ok: false,
        error:
          'L-129: category="browser_extension" requires >=1 parsed browser extension stack frame with zero app/engine frames, null engineStop, no plugin metadata, and no engine/asset/crash signatures',
      };
    }
  } else if (category === 'unsupported_browser_diagnosed') {
    const caps = report?.capabilities && typeof report.capabilities === 'object' ? report.capabilities : null;
    const hasMissingCap = caps != null && REQUIRED_BROWSER_CAPABILITY_KEYS.some((k) => caps[k] === false);
    if (
      !UNSUPPORTED_BROWSER_KINDS.has(effectiveKind) ||
      !hasMissingCap ||
      report?.plugin != null ||
      bodyHasPlugin ||
      hasUnsupportedBrowserForbiddenSignature
    ) {
      return {
        ok: false,
        error:
          'L-129: category="unsupported_browser_diagnosed" requires kind="feature-missing" with at least one false required browser-feature capability boolean, no plugin metadata, and no engine/asset/crash signatures',
      };
    }
  } else if (category === 'invalid_probe') {
    const bodyHasStackSection = rawBody.includes('### Stack Trace');
    const hasVerifiedMessageSource =
      (report != null && typeof report.message === 'string') || parsed.bodyMessageMatched;
    const isConcreteProbeMsg = (m) => m === '' || INVALID_PROBE_CONCRETE_MSG_RE.test(m);
    const hasConcreteProbeSignal =
      hasVerifiedMessageSource && isConcreteProbeMsg(reportMsg) && isConcreteProbeMsg(bodyMsg);
    if (
      !effectiveKind ||
      !INVALID_PROBE_ALLOWED_KINDS.has(effectiveKind) ||
      report?.plugin != null ||
      bodyHasPlugin ||
      stackInfo.frameCount > 0 ||
      bodyHasStackSection ||
      hasForbiddenSignature ||
      !hasConcreteProbeSignal
    ) {
      return {
        ok: false,
        error:
          'L-129: category="invalid_probe" requires page-error with empty message or opaque cross-origin "Script error." and zero plugin, engineStop, stack frames, or crash/engine/asset signatures',
      };
    }
  }
  return { ok: true, category };
}

export function buildPromotedClientErrorTaskBody({ sourceIssue, fingerprint = null, taskBody = '' } = {}) {
  const srcNum = Number(sourceIssue);
  const fpPart = fingerprint ? ` fp=${fingerprint}` : '';
  const marker = `${CLIENT_ERROR_PROMOTED_FROM_PREFIX}#${srcNum}${fpPart} -->`;
  const cleanBody = String(taskBody ?? '').trim();
  const refParts = [`Source client-error report: #${srcNum}`];
  if (fingerprint) refParts.push(`Fingerprint: \`${fingerprint}\``);
  return `${marker}\n${refParts.join(' · ')}\n\n${cleanBody}`;
}

export function validateClientErrorActions({
  verdicts = [],
  handoffs = [],
  targets = [],
  openIssueNumbers = new Set(),
} = {}) {
  const targetMap = new Map();
  for (const t of targets ?? []) {
    const n = Number(t?.number);
    if (Number.isInteger(n) && n > 0) targetMap.set(n, t);
  }
  const seen = new Set();
  const validatedVerdicts = [];
  const validatedHandoffs = [];

  for (let idx = 0; idx < (verdicts ?? []).length; idx += 1) {
    const v = verdicts[idx];
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { ok: false, error: 'clientErrorVerdicts entry must be an object' };
    }
    const aliasErr = checkForbiddenAliasKeys(v, FORBIDDEN_VERDICT_ALIAS_KEYS, `clientErrorVerdicts[${idx}]`);
    if (aliasErr) return { ok: false, error: aliasErr };
    const issueNum = Number(v.issueNumber);
    if (!targetMap.has(issueNum)) {
      return { ok: false, error: `clientErrorVerdict references unknown/non-target issue #${issueNum}` };
    }
    if (seen.has(issueNum)) {
      return { ok: false, error: `duplicate client-error action for issue #${issueNum}` };
    }
    seen.add(issueNum);
    const verdict = String(v.verdict ?? '').trim();
    if (!VALID_CLIENT_ERROR_VERDICTS.includes(verdict)) {
      return { ok: false, error: `invalid client-error verdict '${verdict}' for #${issueNum}` };
    }
    const rationaleCheck = validateRationaleText(v.rationale, `client-error verdict #${issueNum}`);
    if (!rationaleCheck.ok) {
      return { ok: false, error: rationaleCheck.error };
    }
    const { rationale } = rationaleCheck;
    const target = targetMap.get(issueNum);
    const parsedBody = parseClientErrorIssueBody(target?.body ?? '');
    if (verdict === 'not_planned') {
      const npCheck = validateNotPlannedClientError({ verdictObj: v, target });
      if (!npCheck.ok) {
        return { ok: false, error: `client-error #${issueNum}: ${npCheck.error}` };
      }
      validatedVerdicts.push({ issueNumber: issueNum, verdict, category: npCheck.category, rationale });
    } else if (verdict === 'will_fix_at_other_issues') {
      const linked = [...new Set((v.linkedIssues ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      if (linked.length === 0 || linked.some((n) => !openIssueNumbers.has(n))) {
        return { ok: false, error: `will_fix_at_other_issues for #${issueNum} must reference open issue(s)` };
      }
      if (linked.some((n) => n === issueNum || targetMap.has(n))) {
        return {
          ok: false,
          error: `will_fix_at_other_issues for #${issueNum} cannot reference itself or another untriaged client-error batch target`,
        };
      }
      validatedVerdicts.push({ issueNumber: issueNum, verdict, linkedIssues: linked, rationale });
    } else if (verdict === 'ready_for_fix') {
      const taskTitle = String(v.taskTitle ?? '').trim();
      const taskBody = String(v.taskBody ?? '').trim();
      const acceptCmd = String(v.accept ?? '').trim();
      if (!taskTitle || !taskBody) {
        return { ok: false, error: `ready_for_fix for #${issueNum} requires taskTitle and taskBody` };
      }
      const acceptCheck = validateAcceptCommand(acceptCmd, { source: 'client-error' });
      if (!acceptCheck.ok) {
        return { ok: false, error: `ready_for_fix for #${issueNum} accept rejected: ${acceptCheck.reason}` };
      }
      let finalTaskBody = taskBody;
      if (/^```accept[ \t]*$/m.test(taskBody) || taskBody.includes('```accept')) {
        const embedded = parseAndValidateTaskAccept(taskBody, { source: 'client-error' });
        if (!embedded.ok) {
          return {
            ok: false,
            error: `ready_for_fix for #${issueNum} embedded taskBody accept rejected: ${embedded.reason}`,
          };
        }
        if (embedded.cmd !== acceptCmd) {
          return {
            ok: false,
            error: `ready_for_fix for #${issueNum} taskBody accept block does not match validated accept field`,
          };
        }
      } else {
        finalTaskBody = `${taskBody}\n\n\`\`\`accept\n${acceptCmd}\n\`\`\``;
      }
      const sizeRaw = String(v.size ?? 'M')
        .trim()
        .toUpperCase();
      const size = ['S', 'M', 'L', 'XL'].includes(sizeRaw) ? sizeRaw : 'M';
      validatedVerdicts.push({
        issueNumber: issueNum,
        verdict,
        rationale,
        taskTitle,
        taskBody: finalTaskBody,
        accept: acceptCmd,
        size,
        fingerprint: parsedBody.fingerprint,
      });
    }
  }

  for (let idx = 0; idx < (handoffs ?? []).length; idx += 1) {
    const h = handoffs[idx];
    if (!h || typeof h !== 'object' || Array.isArray(h)) {
      return { ok: false, error: 'clientErrorHandoffs entry must be an object' };
    }
    const aliasErr = checkForbiddenAliasKeys(h, FORBIDDEN_HANDOFF_ALIAS_KEYS, `clientErrorHandoffs[${idx}]`);
    if (aliasErr) return { ok: false, error: aliasErr };
    const issueNum = Number(h.issueNumber);
    if (!targetMap.has(issueNum)) {
      return { ok: false, error: `clientErrorHandoff references unknown target #${issueNum}` };
    }
    if (seen.has(issueNum)) {
      return { ok: false, error: `duplicate client-error action for issue #${issueNum}` };
    }
    seen.add(issueNum);
    const rationaleCheck = validateRationaleText(h.rationale, `client-error handoff #${issueNum}`);
    if (!rationaleCheck.ok) {
      return { ok: false, error: rationaleCheck.error };
    }
    validatedHandoffs.push({ issueNumber: issueNum, rationale: rationaleCheck.rationale });
  }

  return { ok: true, verdicts: validatedVerdicts, handoffs: validatedHandoffs };
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}

export function redriveClientErrorReports(
  repo,
  { rearm = false, reason = '', triggerIssueNum = '', execGh = defaultGh } = {},
) {
  const openRaw = JSON.parse(
    execGh(['api', `repos/${repo}/issues?state=open&creator=${encodeURIComponent(BRIDGE_BOT_LOGIN)}&per_page=50`]),
  );
  const candidates = (Array.isArray(openRaw) ? openRaw : []).filter(
    (i) => !i.pull_request && hasClientErrorTriageMarker(i.body ?? ''),
  );
  const targetNum = Number(triggerIssueNum);
  const sorted = candidates.sort((a, b) => {
    if (Number.isInteger(targetNum) && targetNum > 0) {
      if (a.number === targetNum) return -1;
      if (b.number === targetNum) return 1;
    }
    return a.number - b.number;
  });

  for (const issue of sorted) {
    // Open client-error issues remain redrivable even if a prior verdict comment was recorded before
    // closeIssue failed transiently (crash-recovery resumability per L-129).
    const marker = rearm ? CLIENT_ERROR_REARM_MARKER : CLIENT_ERROR_DRAIN_MARKER;
    const detail = reason ? ` (${String(reason).trim().slice(0, 200)})` : '';
    const body = `${marker} Scheduling client-error triage ${rearm ? 're-arm' : 'redrive'}${detail}.`;
    execGh(['api', '-X', 'POST', `repos/${repo}/issues/${issue.number}/comments`, '-f', `body=${body}`]);
    return { redriven: true, issueNumber: issue.number, mode: rearm ? 'rearm' : 'redrive' };
  }
  return { redriven: false, issueNumber: null, mode: rearm ? 'rearm' : 'redrive', reason: 'no-eligible-target' };
}
