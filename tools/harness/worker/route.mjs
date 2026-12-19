#!/usr/bin/env node
// tools/harness/worker/route.mjs [ISSUE_JSON_FILE] [--github-output]
// Harness V3 worker metadata helper: detects task layer & external-extra cache groups
// (ported from tools/harness-v2/model-router.mjs) and validates bridge-supplied tier/attempt.
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NON_GOALS_HEADING_RE =
  /^(?:\d+[.)]\s*)?(?:non[- ]?goals?|out[- ]?of[- ]?scope|not[- ]?in[- ]?scope|invariants?|対象外|非対象|非目標|スコープ外|やらないこと|不変条件|制約)(?:$|\s*(?:[/&・、,+|(:（—–-]|\band\b|と|および|及び))/i;

export function stripNonGoalsSections(body = '') {
  const lines = String(body ?? '').split(/\r?\n/);
  const kept = [];
  let fenceChar = '';
  let fenceLen = 0;
  let skipLevel = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^`+\s*$/ : /^~+\s*$/;
      if (trimmed.startsWith(fenceChar) && closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      if (!skipLevel) kept.push(line);
      continue;
    }
    const openFence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      if (!skipLevel) kept.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(\S.*)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      let title = heading[2].trimEnd();
      let hashEnd = title.length;
      while (hashEnd > 0 && title[hashEnd - 1] === '#') hashEnd--;
      if (hashEnd === 0 || title[hashEnd - 1] === ' ' || title[hashEnd - 1] === '\t') {
        title = title.slice(0, hashEnd).trimEnd();
      }
      if (skipLevel && level <= skipLevel) {
        skipLevel = 0;
      }
      if (!skipLevel && NON_GOALS_HEADING_RE.test(title)) {
        skipLevel = level;
        continue;
      }
    }
    if (!skipLevel) kept.push(line);
  }
  return kept.join('\n');
}

export const EXTERNAL_EXTRA_GROUPS = Object.freeze(['small', 'massive-xl', 'kilohearts', 'bundles', 'softube']);

const EXTERNAL_EXTRA_GROUP_MATCHERS = [
  [
    'small',
    /\b(?:fresh\s*air|gclip|maim|valhalla\s*(?:room|freq\s*echo|space\s*modulator|supermassive)|sylenth1?|sublab\s*xl)\b|\bxynth[\s_-]+(?:audio[\s_-]+)?chroma\b|(?<!razer[\s_-])\bchroma(?:\.vst3(?:\.zip)?|[\s_-]+(?:vst[23]?|plugin|installer|プラグイン|外部|統合))|external-extra\/small/i,
  ],
  ['massive-xl', /\bmassive\s*xl\b|external-extra\/massive-xl/i],
  [
    'kilohearts',
    /\bkilohearts\b|\bheartcore\b|\bkhs(?:[\s_-]|$)|\b(?:carve\s*eq|disperser|faturator|multipass|phase\s*plant|slice\s*eq|snap\s*heap)\b|external-extra\/kilohearts/i,
  ],
  [
    'bundles',
    /\b(?:fab\s*filter|pro-(?:q\s*\d+|l\s*2|c\s*2|mb|r\s*2|ds)|kickstart\s*2|u-?he[\s_-]*(?:(?:all\s*)?effects|satin|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|bundle|installer|plugin|vst[23]?|プラグイン|バンドル|外部|統合)|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|aom\s+(?:total\s+bundle|invisible\s+limiter|tranquilizr|stereo\s+imager|cyclic\s+panner|sakura\s+dither|wave\s+shredder|nu\s+compressor|koko\s+filter))\b|(?<![a-z0-9])a\.o\.m\.?(?![a-z0-9])|external-extra\/bundles/i,
  ],
  [
    'softube',
    /\b(?:softube|amp\s*room(?:\s*cab\s*loader)?|amproomcabloader|flow\s*mixing\s*suite|loadir|saturation\s*knob|volume\s*pan\s*utility)\b|external-extra\/softube/i,
  ],
];

export function detectExternalGroups(issue = {}) {
  const text = `${issue?.title ?? ''}\n${stripNonGoalsSections(issue?.body ?? '')}`;
  const groups = [];
  for (const [group, re] of EXTERNAL_EXTRA_GROUP_MATCHERS) {
    if (re.test(text)) groups.push(group);
  }
  return groups;
}

export function detectLayer(issue = {}) {
  const labels = new Set((issue?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  const text = `${issue?.title ?? ''}\n${stripNonGoalsSections(issue?.body ?? '')}`;
  const touchesLift =
    labels.has('lift') ||
    labels.has('runtime') ||
    labels.has('plugin-builtin') ||
    labels.has('plugin-external') ||
    labels.has('audio') ||
    /\blift\/|ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust|ci\/external-extra\.tsv|inputs\/external-plugins\.tsv/.test(
      text,
    );
  const touchesApp = labels.has('ui') || labels.has('app') || /\bapp\/(src|index\.html|worker)/.test(text);
  if (touchesLift) return 'engine';
  if (touchesApp) return 'app';
  return 'harness';
}

export function buildBudgetNote(tier, reason = '') {
  if (tier === 'slow') {
    return 'LAST-RESORT OPENCODE_MODEL_SLOW single-shot (read .handoff.md first, resolve exact root cause in minimal turns)';
  }
  if (String(reason ?? '').trim() === 'merge-conflict') {
    return 'OPENCODE_MODEL merge-conflict resolution (rebase/resolve conflicts cleanly without escalating)';
  }
  return 'OPENCODE_MODEL primary budget (scoped diff, verify empirically on current HEAD)';
}

export function buildWorkerRoute({ issue = {}, tier = 'primary', attempt = 1, reason = '' } = {}) {
  const cleanTier = String(tier ?? '').trim();
  if (cleanTier !== 'primary' && cleanTier !== 'slow') {
    throw new Error(`route: invalid model_tier ${JSON.stringify(tier)} (expected "primary" or "slow")`);
  }
  const attemptNum = Number(attempt);
  if (!Number.isSafeInteger(attemptNum) || attemptNum < 1 || attemptNum > 99) {
    throw new Error(`route: invalid attempt ${JSON.stringify(attempt)} (expected integer 1..99)`);
  }
  const cleanReason = String(reason ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const layer = detectLayer(issue);
  const externalGroups = detectExternalGroups(issue);
  return {
    tier: cleanTier,
    attempt: attemptNum,
    failedAttempts: attemptNum - 1,
    layer,
    externalGroups,
    budgetNote: buildBudgetNote(cleanTier, cleanReason),
    reason: cleanReason,
  };
}

function main(argv) {
  let issueFile = '';
  let writeGhOut = false;
  for (const arg of argv) {
    if (arg === '--github-output') writeGhOut = true;
    else if (!issueFile) issueFile = arg;
    else {
      process.stderr.write('usage: route.mjs [ISSUE_JSON_FILE] [--github-output]\n');
      return 2;
    }
  }
  const raw = !issueFile || issueFile === '-' ? readFileSync(0, 'utf8') : readFileSync(issueFile, 'utf8');
  const issue = JSON.parse(raw);
  const route = buildWorkerRoute({
    issue,
    tier: process.env.MODEL_TIER ?? 'primary',
    attempt: process.env.ATTEMPT ?? '1',
    reason: process.env.DISPATCH_REASON ?? '',
  });
  if (writeGhOut) {
    const outPath = process.env.GITHUB_OUTPUT || '';
    if (!outPath) {
      process.stderr.write('route: GITHUB_OUTPUT is required with --github-output\n');
      return 2;
    }
    const lines = [
      `tier=${route.tier}`,
      `attempt=${route.attempt}`,
      `failed_attempts=${route.failedAttempts}`,
      `layer=${route.layer}`,
      `external_groups=${route.externalGroups.join(',')}`,
      `budget=${route.budgetNote}`,
    ];
    appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  }
  process.stdout.write(`${JSON.stringify(route)}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
