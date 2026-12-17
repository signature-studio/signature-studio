// tools/harness/pm/client-error.mjs
// Harness V3 client-error triage parser, strict canonical camelCase verdict validator (zero alias fallbacks per L-103/L-108),
// promoted task body builder, and redrive/rearm helper (L-129).
import { execFileSync } from 'node:child_process';
import { BRIDGE_BOT_LOGIN, WORKER_BOT_LOGIN } from '../constants.mjs';
import { parseAndValidateTaskAccept, validateAcceptCommand } from '../task-accept.mjs';

export const CLIENT_ERROR_TRIAGE_MARKER = '<!-- harness-v3:client-error-triage -->';
export const CLIENT_ERROR_VERDICT_MARKER_PREFIX = '<!-- harness-v3:client-error:verdict=';
export const CLIENT_ERROR_LINKED_MARKER_PREFIX = '<!-- harness-v3:client-error:linked';
export const CLIENT_ERROR_PROMOTED_FROM_PREFIX = '<!-- harness-v3:client-error:promoted-from=';
export const CLIENT_ERROR_HANDOFF_MARKER = '<!-- harness-v3:client-error:handoff=harness -->';
export const CLIENT_ERROR_DRAIN_MARKER = '<!-- harness-v3:client-error-drain -->';
export const CLIENT_ERROR_REARM_MARKER = '<!-- harness-v3:client-error-drain rearm -->';
export const CLIENT_ERROR_BATCH_SIZE = 10;

export const CLIENT_ERROR_VERDICT_RE =
  /<!--\s*harness-v3:client-error:verdict=(not_planned|will_fix_at_other_issues|ready_for_fix)\b[^>]*-->/;
export const CLIENT_ERROR_FINGERPRINT_RE = /<!--\s*project-bridge:client-error\s+fp=([0-9a-f]{16,64})\s*-->/i;

export const VALID_CLIENT_ERROR_VERDICTS = Object.freeze(['not_planned', 'will_fix_at_other_issues', 'ready_for_fix']);

export const VALID_NOT_PLANNED_CATEGORIES = Object.freeze([
  'browser_extension_or_injected_script',
  'transient_client_network_or_offline',
  'unsupported_browser_or_missing_platform_api',
  'user_cancelled_or_denied_permission',
  'stale_cached_client_after_deploy',
  'noise_or_benign_third_party',
]);

export const NEVER_NOT_PLANNED_KINDS = new Set([
  'engine_abort',
  'engine_trap',
  'wasm_trap',
  'unhandled_engine_error',
  'opfs_corruption',
  'boot_failure',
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

export function parseClientErrorIssueBody(body = '') {
  const text = String(body ?? '');
  const fpMatch = CLIENT_ERROR_FINGERPRINT_RE.exec(text);
  const extractField = (label) => {
    const m = new RegExp(`(?:^|\\n)[-*\\s]*\\*{0,2}${label}\\*{0,2}\\s*:\\s*\`?([^\\n\`]+)\`?`, 'i').exec(text);
    return m ? m[1].trim() : '';
  };
  return {
    fingerprint: fpMatch ? fpMatch[1].toLowerCase() : null,
    kind: extractField('kind'),
    message: extractField('message'),
    url: extractField('url'),
    release: extractField('release'),
    hasMarker: hasClientErrorTriageMarker(text),
  };
}

export function findExistingClientErrorVerdict(comments = []) {
  for (let i = (comments ?? []).length - 1; i >= 0; i -= 1) {
    const c = comments[i];
    if (String(c?.user?.login ?? '') !== WORKER_BOT_LOGIN) continue;
    const m = CLIENT_ERROR_VERDICT_RE.exec(String(c?.body ?? ''));
    if (m) return { verdict: m[1], comment: c };
  }
  return null;
}

export function hasExistingClientErrorVerdict(comments = []) {
  return findExistingClientErrorVerdict(comments) !== null;
}

export function buildPromotedClientErrorTaskBody({ sourceIssue, fingerprint = null, taskBody = '' } = {}) {
  const srcNum = Number(sourceIssue);
  const fpPart = fingerprint ? ` fp=${fingerprint}` : '';
  const marker = `${CLIENT_ERROR_PROMOTED_FROM_PREFIX}#${srcNum}${fpPart} -->`;
  const cleanBody = String(taskBody ?? '').trim();
  return `${marker}\n${cleanBody}\n\nSource client-error report: #${srcNum}`;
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
    const rationale = String(v.rationale ?? '').trim();
    if (!rationale) {
      return { ok: false, error: `client-error verdict for #${issueNum} requires rationale` };
    }
    const target = targetMap.get(issueNum);
    const parsedBody = parseClientErrorIssueBody(target?.body ?? '');
    if (verdict === 'not_planned') {
      const category = String(v.category ?? '').trim();
      if (!VALID_NOT_PLANNED_CATEGORIES.includes(category)) {
        return { ok: false, error: `not_planned verdict for #${issueNum} requires valid category (got '${category}')` };
      }
      if (NEVER_NOT_PLANNED_KINDS.has(parsedBody.kind.toLowerCase())) {
        return {
          ok: false,
          error: `client-error #${issueNum} kind '${parsedBody.kind}' cannot be dismissed as not_planned`,
        };
      }
      validatedVerdicts.push({ issueNumber: issueNum, verdict, category, rationale });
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
    const rationale = String(h.rationale ?? '').trim();
    if (!rationale) return { ok: false, error: `clientErrorHandoff for #${issueNum} requires rationale` };
    validatedHandoffs.push({ issueNumber: issueNum, rationale });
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
    const comments = JSON.parse(execGh(['api', `repos/${repo}/issues/${issue.number}/comments?per_page=100`]));
    if (hasExistingClientErrorVerdict(comments)) continue;
    const marker = rearm ? CLIENT_ERROR_REARM_MARKER : CLIENT_ERROR_DRAIN_MARKER;
    const detail = reason ? ` (${String(reason).trim().slice(0, 200)})` : '';
    const body = `${marker} Scheduling client-error triage ${rearm ? 're-arm' : 'redrive'}${detail}.`;
    execGh(['api', '-X', 'POST', `repos/${repo}/issues/${issue.number}/comments`, '-f', `body=${body}`]);
    return { redriven: true, issueNumber: issue.number, mode: rearm ? 'rearm' : 'redrive' };
  }
  return { redriven: false, issueNumber: null, mode: rearm ? 'rearm' : 'redrive', reason: 'no-eligible-target' };
}
