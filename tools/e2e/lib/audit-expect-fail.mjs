#!/usr/bin/env node
// tools/e2e/lib/audit-expect-fail.mjs [--json] [--gh] [--fail-on-closed] [--fail-on-unknown]
// Audits expectFail / expectStop marks across BOTH tools/e2e/scenarios/** AND tools/e2e/features/*.tsv (E2E-04; ADR-013; C-03 locked under tools/e2e/lib/).
// Default mode is 100% offline/deterministic (used by unit tests and local audits); pass `--gh --fail-on-closed --fail-on-unknown` for live GitHub Issue audits
// (rejecting ANY closed Issue regardless of stateReason: COMPLETED, NOT_PLANNED, DUPLICATE, etc.).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOSED_ISSUES } from '../scenarios/plugins/_generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultScenariosDir = path.resolve(here, '..', 'scenarios');
const defaultFeaturesDir = path.resolve(here, '..', 'features');
const GRAPHQL_CHUNK_SIZE = 50;
const TRANSIENT_GH_RE =
  /502|503|504|429|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|TLS|EOF|HTTP 5\d\d|Bad Gateway|Service Unavailable|rate limit/i;

function walkScenarioFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkScenarioFiles(p));
    else if (entry.name.endsWith('.mjs') && entry.name !== '_generate.mjs') out.push(p);
  }
  return out;
}

function listFeatureTsvFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFeatureTsvFiles(p));
    else if (entry.isFile() && entry.name.endsWith('.tsv')) out.push(p);
  }
  return out;
}

function addMark(byMark, mark, area, ref) {
  let row = byMark.get(mark);
  if (!row) {
    row = { mark, count: 0, areas: new Set(), files: [] };
    byMark.set(mark, row);
  }
  row.count++;
  row.areas.add(area);
  row.files.push(ref);
}

function finalizeEntries(byMark) {
  return [...byMark.values()]
    .map((r) => ({ mark: r.mark, count: r.count, areas: [...r.areas].sort(), files: r.files.sort() }))
    .sort((a, b) => b.count - a.count || a.mark.localeCompare(b.mark));
}

/** Scans scenario .mjs files for literal expectFail/expectStop marks (quoted, backtick, or bracketed literals; offline). */
export function scanExpectFailMarks(scenariosDir = defaultScenariosDir) {
  const files = walkScenarioFiles(scenariosDir);
  const byMark = new Map();
  let markedFiles = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(scenariosDir, f).split(path.sep).join('/');
    const area = rel.split('/')[0];
    const marks = new Set();
    for (const m of src.matchAll(/\b(?:expectFail|expectStop)\s*:\s*(\[[^\]]*\]|['"`](?:#\d+|new)['"`])/g)) {
      for (const tok of m[1].matchAll(/['"`](#\d+|new)['"`]/g)) marks.add(tok[1]);
    }
    if (marks.size === 0) continue;
    markedFiles++;
    for (const mark of marks) addMark(byMark, mark, area, rel);
  }
  const entries = finalizeEntries(byMark);
  return { totalFiles: files.length, markedFiles, uniqueMarks: entries.length, entries };
}

/** Scans tools/e2e/features/*.tsv for expectFail/expectStop columns, inline expectFail/expectStop marks, quoted '#<N>' marks, and unimplemented 'not [kept] in this build (#<N>)' marks (offline). */
export function scanFeatureTsvMarks(featuresDir = defaultFeaturesDir) {
  const files = listFeatureTsvFiles(featuresDir);
  const byMark = new Map();
  let markedRows = 0;
  for (const f of files) {
    const rel = `features/${path.basename(f)}`;
    const area = path.basename(f, '.tsv');
    const lines = fs.readFileSync(f, 'utf8').replace(/\r/g, '').split('\n');
    let markColIndices = [];
    let sawHeader = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!line.trim() || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (!sawHeader) {
        sawHeader = true;
        markColIndices = cols.map((c, i) => (/^expect(?:fail|stop)$/i.test(c.trim()) ? i : -1)).filter((i) => i >= 0);
        continue;
      }
      const marks = new Set();
      for (const colIdx of markColIndices) {
        const cell = cols[colIdx] ?? '';
        for (const tok of cell.matchAll(/(#\d+|\bnew\b)/g)) marks.add(tok[1]);
      }
      for (const m of line.matchAll(
        /\b(?:expectFail|expectStop)\s*(?:[:=]\s*|\s+)(\[[^\]]*\]|(?:['"`]?(?:#\d+|new)['"`]?(?:[\s,]+['"`]?(?:#\d+|new)['"`]?)*))/gi,
      )) {
        for (const tok of m[1].matchAll(/(#\d+|\bnew\b)/g)) marks.add(tok[1]);
      }
      for (const m of line.matchAll(/['"`](#\d+)['"`]/g)) marks.add(m[1]);
      for (const m of line.matchAll(/not (?:kept )?in this build\s*\((#\d+)\)/gi)) marks.add(m[1]);
      if (marks.size === 0) continue;
      markedRows++;
      for (const mark of marks) addMark(byMark, mark, area, `${rel}:${idx + 1}`);
    }
  }
  const entries = finalizeEntries(byMark);
  return { totalFiles: files.length, markedRows, uniqueMarks: entries.length, entries };
}

/** Scans BOTH tools/e2e/scenarios/** and tools/e2e/features/*.tsv and merges mark totals cleanly. */
export function scanAllExpectFailMarks({ scenariosDir = defaultScenariosDir, featuresDir = defaultFeaturesDir } = {}) {
  const scen = scanExpectFailMarks(scenariosDir);
  const feat = scanFeatureTsvMarks(featuresDir);
  const byMark = new Map();
  for (const src of [scen, feat]) {
    for (const e of src.entries) {
      let row = byMark.get(e.mark);
      if (!row) {
        row = { mark: e.mark, count: 0, areas: new Set(), files: [] };
        byMark.set(e.mark, row);
      }
      row.count += e.count;
      for (const a of e.areas) row.areas.add(a);
      row.files.push(...e.files);
    }
  }
  const entries = finalizeEntries(byMark);
  return {
    totalFiles: scen.totalFiles,
    markedFiles: scen.markedFiles,
    totalFeatureFiles: feat.totalFiles,
    markedFeatureRows: feat.markedRows,
    uniqueMarks: entries.length,
    entries,
  };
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
    totalFeatureFiles: scan.totalFeatureFiles ?? 0,
    markedFeatureRows: scan.markedFeatureRows ?? 0,
    closedGuardViolations,
    issueMarks,
    newScenarios,
  };
}

function defaultSleepMs(ms) {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/** Queries live GitHub open/closed states for `#<N>` marks (chunked + bounded transient retry); maps unresolved issues cleanly to UNKNOWN. */
export function queryGithubIssueStates(
  issueMarks,
  {
    repoSlug = process.env.GH_REPO || 'signature-studio/signature-studio',
    runGh = (args) => execFileSync('gh', args, { encoding: 'utf8' }),
    onWarn = (msg) => process.stderr.write(`${msg}\n`),
    sleepMs = defaultSleepMs,
    maxAttempts = 3,
  } = {},
) {
  const [owner, name] = String(repoSlug).split('/');
  const nums = [
    ...new Set(
      issueMarks.map((m) => Number(/^#(\d+)$/.exec(m)?.[1] ?? NaN)).filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
  const map = new Map(nums.map((n) => [`#${n}`, { state: 'UNKNOWN', stateReason: null }]));
  if (nums.length === 0 || !owner || !name) return map;

  for (let start = 0; start < nums.length; start += GRAPHQL_CHUNK_SIZE) {
    const chunk = nums.slice(start, start + GRAPHQL_CHUNK_SIZE);
    const fields = chunk.map((n) => `i${n}: issue(number: ${n}) { number state stateReason }`).join('\n');
    const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} } }`;

    let rawText = '';
    for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
      try {
        rawText = runGh(['api', 'graphql', '-f', `query=${query}`]);
        break;
      } catch (err) {
        const msg = String(err?.stderr ?? err?.message ?? err).split('\n')[0];
        const partial = typeof err?.stdout === 'string' ? err.stdout : '';
        if (partial) {
          rawText = partial;
          onWarn(`audit-expect-fail: gh graphql error (${msg}); mapping unresolved issues to UNKNOWN`);
          break;
        }
        if (attempt < maxAttempts && TRANSIENT_GH_RE.test(msg)) {
          onWarn(`audit-expect-fail: transient gh error on attempt ${attempt}/${maxAttempts} (${msg}); retrying`);
          sleepMs(attempt * 1000);
          continue;
        }
        onWarn(`audit-expect-fail: gh graphql error (${msg}); mapping unresolved issues to UNKNOWN`);
        break;
      }
    }
    if (!rawText) continue;
    try {
      const raw = JSON.parse(rawText);
      for (const n of chunk) {
        const it = raw?.data?.repository?.[`i${n}`];
        if (it?.state) map.set(`#${n}`, { state: String(it.state).toUpperCase(), stateReason: it.stateReason ?? null });
      }
    } catch (err) {
      onWarn(
        `audit-expect-fail: invalid gh graphql JSON (${String(err?.message ?? err).split('\n')[0]}); mapping unresolved issues to UNKNOWN`,
      );
    }
  }
  return map;
}

/** Evaluates live GitHub states for all `#<N>` entries: ANY state === 'CLOSED' (COMPLETED, NOT_PLANNED, DUPLICATE, etc.) is classified closed. */
export function classifyLiveStates(entries, states) {
  const open = [];
  const closed = [];
  const unknown = [];
  for (const e of entries) {
    if (!e.mark.startsWith('#')) continue;
    const st = states.get(e.mark) ?? { state: 'UNKNOWN', stateReason: null };
    const item = { mark: e.mark, count: e.count, areas: e.areas, ...st };
    if (st.state === 'OPEN') open.push(item);
    else if (st.state === 'CLOSED') closed.push(item);
    else unknown.push(item);
  }
  return {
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

function main(argv) {
  const asJson = argv.includes('--json');
  const useGh = argv.includes('--gh');
  const failOnClosed = argv.includes('--fail-on-closed');
  const failOnUnknown = argv.includes('--fail-on-unknown');
  const scan = scanAllExpectFailMarks();
  const summary = summarizeExpectFailMarks(scan);
  let live = null;
  if (useGh) {
    const states = queryGithubIssueStates(scan.entries.map((e) => e.mark).filter((m) => m.startsWith('#')));
    live = classifyLiveStates(scan.entries, states);
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ...summary, live }, null, 2)}\n`);
  } else {
    process.stdout.write(
      `scenarios: ${scan.totalFiles} total, ${scan.markedFiles} marked; features: ${scan.totalFeatureFiles} files, ${scan.markedFeatureRows} marked rows; ${scan.uniqueMarks} unique marks\n`,
    );
    for (const e of scan.entries) {
      let ghTag = '';
      if (live) {
        const closedHit = live.closed.find((x) => x.mark === e.mark);
        if (live.open.find((x) => x.mark === e.mark)) ghTag = ' [OPEN]';
        else if (closedHit) ghTag = closedHit.stateReason ? ` [CLOSED:${closedHit.stateReason}]` : ' [CLOSED]';
        else if (live.unknown.find((x) => x.mark === e.mark)) ghTag = ' [UNKNOWN]';
      }
      process.stdout.write(
        `  ${e.mark.padEnd(7)} ${String(e.count).padStart(4)}  areas=[${e.areas.join(',')}]${ghTag}\n`,
      );
    }
    if (live) {
      process.stdout.write(
        `live GitHub: open=${live.openIssues} issues (${live.openScenarios} refs), closed=${live.closedIssues} issues (${live.closedScenarios} refs), unknown=${live.unknownIssues} issues (${live.unknownScenarios} refs)\n`,
      );
    }
  }
  if (summary.closedGuardViolations.length > 0) return 1;
  if (failOnClosed && live && live.closedIssues > 0) return 1;
  if (failOnUnknown && live && live.unknownIssues > 0) return 1;
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
