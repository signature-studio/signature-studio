#!/usr/bin/env node
// tools/e2e/lib/audit-expect-fail.mjs [--json] [--gh] [--fail-on-closed]
// Audits expectFail / expectStop marks across tools/e2e/scenarios/ (E2E-04; C-03 locked under tools/e2e/lib/).
// Default mode is 100% offline/deterministic (safe for Tier-0 CI); pass --gh to query live GitHub open/closed state.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOSED_ISSUES } from '../scenarios/plugins/_generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultScenariosDir = path.resolve(here, '..', 'scenarios');

function walkScenarioFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkScenarioFiles(p));
    else if (entry.name.endsWith('.mjs') && !entry.name.startsWith('_')) out.push(p);
  }
  return out;
}

/** Scans scenario .mjs files and returns mark counts by mark token and area (offline). */
export function scanExpectFailMarks(scenariosDir = defaultScenariosDir) {
  const files = walkScenarioFiles(scenariosDir);
  const byMark = new Map();
  let markedFiles = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(scenariosDir, f).split(path.sep).join('/');
    const area = rel.split('/')[0];
    const marks = new Set();
    for (const m of src.matchAll(/\b(?:expectFail|expectStop)\s*:\s*(\[[^\]]*\]|['"](?:#\d+|new)['"])/g)) {
      for (const tok of m[1].matchAll(/['"](#\d+|new)['"]/g)) marks.add(tok[1]);
    }
    if (marks.size === 0) continue;
    markedFiles++;
    for (const mark of marks) {
      let row = byMark.get(mark);
      if (!row) {
        row = { mark, count: 0, areas: new Set(), files: [] };
        byMark.set(mark, row);
      }
      row.count++;
      row.areas.add(area);
      row.files.push(rel);
    }
  }
  const entries = [...byMark.values()]
    .map((r) => ({ mark: r.mark, count: r.count, areas: [...r.areas].sort(), files: r.files.sort() }))
    .sort((a, b) => b.count - a.count || a.mark.localeCompare(b.mark));
  return { totalFiles: files.length, markedFiles, uniqueMarks: entries.length, entries };
}

/** Classifies scanned marks offline against CLOSED_ISSUES (zero allowlisting of closed Issues). */
export function summarizeExpectFailMarks(scan, { closedIssues = CLOSED_ISSUES } = {}) {
  const closedSet = new Set(closedIssues);
  const closedGuardViolations = [];
  const issueMarks = [];
  let newScenarios = 0;
  for (const e of scan.entries) {
    if (e.mark === 'new') newScenarios += e.count;
    else if (closedSet.has(e.mark)) closedGuardViolations.push(e);
    else issueMarks.push(e);
  }
  return {
    totalFiles: scan.totalFiles,
    markedFiles: scan.markedFiles,
    closedGuardViolations,
    issueMarks,
    newScenarios,
  };
}

/** Queries live GitHub open/closed states for `#<N>` marks; maps missing issues or GraphQL errors cleanly to UNKNOWN. */
export function queryGithubIssueStates(
  issueMarks,
  {
    repoSlug = 'signature-studio/signature-studio',
    runGh = (args) => execFileSync('gh', args, { encoding: 'utf8' }),
    onWarn = (msg) => process.stderr.write(`${msg}\n`),
  } = {},
) {
  const [owner, name] = repoSlug.split('/');
  const nums = issueMarks
    .map((m) => Number(/^#(\d+)$/.exec(m)?.[1] ?? NaN))
    .filter((n) => Number.isInteger(n) && n > 0);
  const map = new Map(nums.map((n) => [`#${n}`, { state: 'UNKNOWN', stateReason: null }]));
  if (nums.length === 0) return map;
  const fields = nums.map((n) => `i${n}: issue(number: ${n}) { number state stateReason }`).join('\n');
  const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} } }`;
  let rawText = '';
  try {
    rawText = runGh(['api', 'graphql', '-f', `query=${query}`]);
  } catch (err) {
    rawText = typeof err?.stdout === 'string' ? err.stdout : '';
    onWarn(`audit-expect-fail: gh graphql error (${String(err?.message ?? err).split('\n')[0]}); mapping unresolved issues to UNKNOWN`);
  }
  if (!rawText) return map;
  try {
    const raw = JSON.parse(rawText);
    for (const n of nums) {
      const it = raw?.data?.repository?.[`i${n}`];
      if (it?.state) map.set(`#${n}`, { state: it.state, stateReason: it.stateReason ?? null });
    }
  } catch (err) {
    onWarn(`audit-expect-fail: invalid gh graphql JSON (${String(err?.message ?? err).split('\n')[0]}); mapping unresolved issues to UNKNOWN`);
  }
  return map;
}

function main(argv) {
  const asJson = argv.includes('--json');
  const useGh = argv.includes('--gh');
  const failOnClosed = argv.includes('--fail-on-closed');
  const scan = scanExpectFailMarks();
  const summary = summarizeExpectFailMarks(scan);
  let live = null;
  if (useGh) {
    const states = queryGithubIssueStates(scan.entries.map((e) => e.mark).filter((m) => m.startsWith('#')));
    const open = [];
    const closed = [];
    const unknown = [];
    for (const e of scan.entries) {
      if (!e.mark.startsWith('#')) continue;
      const st = states.get(e.mark) ?? { state: 'UNKNOWN', stateReason: null };
      const item = { mark: e.mark, count: e.count, areas: e.areas, ...st };
      if (st.state === 'OPEN') open.push(item);
      else if (st.state === 'CLOSED') closed.push(item);
      else unknown.push(item);
    }
    live = {
      openIssues: open.length,
      openScenarios: open.reduce((a, b) => a + b.count, 0),
      closedIssues: closed.length,
      closedScenarios: closed.reduce((a, b) => a + b.count, 0),
      unknownIssues: unknown.length,
      unknownScenarios: unknown.reduce((a, b) => a + b.count, 0),
      open,
      closed,
      unknown,
    };
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ...summary, live }, null, 2)}\n`);
  } else {
    process.stdout.write(`scenarios: ${scan.totalFiles} total, ${scan.markedFiles} marked, ${scan.uniqueMarks} unique marks\n`);
    for (const e of scan.entries) {
      const ghTag = live
        ? (live.open.find((x) => x.mark === e.mark)
          ? ' [OPEN]'
          : live.closed.find((x) => x.mark === e.mark)
            ? ' [CLOSED]'
            : live.unknown.find((x) => x.mark === e.mark)
              ? ' [UNKNOWN]'
              : '')
        : '';
      process.stdout.write(`  ${e.mark.padEnd(7)} ${String(e.count).padStart(4)}  areas=[${e.areas.join(',')}]${ghTag}\n`);
    }
    if (live) {
      process.stdout.write(`live GitHub: open=${live.openIssues} issues (${live.openScenarios} scenarios), closed=${live.closedIssues} issues (${live.closedScenarios} scenarios), unknown=${live.unknownIssues} issues (${live.unknownScenarios} scenarios)\n`);
    }
  }
  if (summary.closedGuardViolations.length > 0) return 1;
  if (failOnClosed && live && live.closedIssues > 0) return 1;
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
