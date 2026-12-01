// The measurement beacons that real visitors' browsers sent (decision 0152, 0224), read from a directory of the objects the Worker stores (perf/<UTC date>/<sid>-<seq>.json:
// one line each, { t, remote, perf }). Prints Markdown: one row per bundle version (the engine's sha256 prefix) in two tables (identity; what the page told and what the engine ran),
// the sessions at a device pixel ratio of 1.7 (per day, or all), and the shapes of the records.
// usage: node tools/perf-beacons/summary.mjs [dir] [--day YYYY-MM-DD | --day all | --exits | --hangs | --stops]
//   dir: default lift/out-app/host-extra/perf (the work step puts the objects of the last three days there; nothing is committed)
//   --day: the sessions table is limited to this UTC date (default: today in UTC); all: every date
//   --exits: instead of the tables above, one row per session that ended or failed in the last 48 hours (UTC): an engine.exit, an engine.state other than engine-idle, an error or a failure report
//   --hangs: instead of the tables above, the sessions whose start did not reach the first idle (arrived / gone / suspect / unknown), by version and device pixel ratio (Issue #1399); the counts only
//   --stops: instead of the tables above, the sessions that stopped in the last 72 hours (UTC) (an engine.exit that says stopped or error, an error, or no first idle), one table per version by stop fingerprint (Issue #1404); the counts only
//   --func-names FILE (repeatable) and --func-names-dir DIR (repeatable), with --stops: the engine's function table of a version (lift/out-app/gen/wasm-func-names.tsv, or the .gz that deploy keeps as the artifact func-names-<版>).
//     A file is read from a folder named func-names-<版> (the version is that name); a DIR holds such folders. A trap's wasm-function[N] is named from the table of its record's version (see fnNoteOf).
//   --json: with --stops, the rows as JSON, with the full fingerprints (the table cuts them at 100 characters)
//   --now <ISO time>: with --exits or --stops, the end of the window (a test aid; default: the current time)
// Only counts and derived numbers are printed: no session id, no remote class, no user agent text, no address, no path or name of a visitor.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const DEFAULT_DIR = 'lift/out-app/host-extra/perf';
const USAGE = 'usage: node tools/perf-beacons/summary.mjs [dir] [--day YYYY-MM-DD | --day all | --exits [--now ISO time] | --hangs | --stops [--now ISO time] [--func-names FILE]... [--func-names-dir DIR]... [--json]]';
const EXITS_HOURS = 48;
const STOPS_HOURS = 72;

function fail(msg) {
  console.error(`summary: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  let dir = DEFAULT_DIR;
  let day = new Date().toISOString().slice(0, 10);
  let exits = false;
  let hangs = false;
  let stops = false;
  let json = false;
  let now = null;
  const funcNames = { files: [], dirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--day') {
      day = argv[++i];
      if (!day) fail('--day needs a value');
    } else if (a === '--exits') exits = true;
    else if (a === '--hangs') hangs = true;
    else if (a === '--stops') stops = true;
    else if (a === '--json') json = true;
    else if (a === '--func-names' || a === '--func-names-dir') {
      const v = argv[++i];
      if (!v) fail(`${a} needs a value`);
      (a === '--func-names' ? funcNames.files : funcNames.dirs).push(v);
    } else if (a === '--now') now = argv[++i] ?? '';
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else dir = a;
  }
  if (now !== null && (Number.isNaN(Date.parse(now)) || (!exits && !stops))) fail('--now needs an ISO time (e.g. 2026-11-24T08:00:00Z) and --exits or --stops');
  if ([exits, hangs, stops].filter(Boolean).length > 1) fail('--exits, --hangs and --stops cannot be used together');
  if (json && !stops) fail('--json needs --stops');
  if ((funcNames.files.length || funcNames.dirs.length) && !stops) fail('--func-names and --func-names-dir need --stops');
  return { dir, day, exits, hangs, stops, json, funcNames, nowMs: now === null ? Date.now() : Date.parse(now) };
}

function jsonFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.json')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

// a file that does not parse to a stored beacon is only counted
function readRecords(dir) {
  const recs = [];
  let unreadable = 0;
  for (const f of jsonFiles(dir)) {
    let r = null;
    try { r = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { r = null; }
    if (r && typeof r === 'object' && typeof r.t === 'string' && r.perf && typeof r.perf === 'object') recs.push({ t: r.t, p: r.perf });
    else unreadable++;
  }
  recs.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return { recs, unreadable };
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const str = (x) => (typeof x === 'string' && x !== '' ? x : null);
const median = (a) => {
  const v = a.filter((x) => x !== null).sort((x, y) => x - y);
  if (v.length === 0) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const maxOf = (a) => { const v = a.filter((x) => x !== null); return v.length ? Math.max(...v) : null; };
const f1 = (x) => (x === null ? '-' : x < 10 ? x.toFixed(1) : x.toFixed(0));
/** a median and the number of records it is over (a record without the item is not counted) */
const med = (m) => (m.n ? `${f1(m.median)} (${m.n} 記録)` : '-');
const when = (t) => `${t.slice(0, 16).replace('T', ' ')}Z`;
const counted = (items) => {
  const m = new Map();
  for (const k of items) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
};
const listOf = (items, top = 6) => {
  const c = counted(items);
  if (c.length === 0) return '-';
  const shown = c.slice(0, top).map(([k, n]) => `${k} ×${n}`);
  return shown.join(', ') + (c.length > top ? `, 他 ${c.length - top} 種` : '');
};

/** the scale the page's ratio gives Windows: round(ratio × 100) percent, and DPI = MulDiv(96, percent, 100) (rounded to the nearest, halves up) */
export function dpiOf(dpr) {
  const pct = Math.round(dpr * 100);
  return Math.floor((2 * 96 * pct + 100) / 200);
}
const dpiClass = (dpi) => (dpi === 96 ? '96 相当' : dpi >= 160 && dpi < 180 ? '169 相当' : 'その他');

/** the browser's name and major version: the page's own parse when there is one (client.browser), else the user agent's words (not printed) */
function browserOf(p) {
  const c = p.client?.browser;
  if (c && str(c.name)) {
    const major = num(c.major) ?? (str(c.version) ? Number(String(c.version).split('.')[0]) : null);
    return major !== null ? `${c.name} ${major}` : c.name;
  }
  const ua = str(p.browser?.userAgent) ?? '';
  const m = /Edg(?:e|A|iOS)?\/(\d+)/.exec(ua) ?? /OPR\/(\d+)/.exec(ua) ?? /Firefox\/(\d+)/.exec(ua) ?? /(?:HeadlessChrome|Chrome|CriOS)\/(\d+)/.exec(ua) ?? /Version\/(\d+).*Safari\//.exec(ua);
  const name = /Edg(?:e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /(?:HeadlessChrome|Chrome|CriOS)\//.test(ua) ? 'Chrome' : /Version\/.*Safari\//.test(ua) ? 'Safari' : '不明';
  return m ? `${name} ${m[1]}` : name;
}

const dprOf = (p) => num(p.guestScreen?.dpr);
const guestOf = (p) => (num(p.guestScreen?.width) !== null && num(p.guestScreen?.height) !== null ? { w: p.guestScreen.width, h: p.guestScreen.height } : null);
const roomOf = (p) => (num(p.guestScreen?.roomWidth) !== null && num(p.guestScreen?.roomHeight) !== null ? { w: p.guestScreen.roomWidth, h: p.guestScreen.roomHeight } : null);
const firstIdleOf = (p) => num(p.startup?.firstIdleSeconds);
const underrunsOf = (p) => num(p.audio?.underruns);
// Issue #1398: the input numbers read the items the page writes (input.inputToPresentMsP50 / P95), else eventToRaf's (the same numbers in an older record)
const p50Of = (p) => num(p.input?.inputToPresentMsP50) ?? num(p.input?.eventToRaf?.p50Ms);
const p95Of = (p) => num(p.input?.inputToPresentMsP95) ?? num(p.input?.eventToRaf?.p95Ms);
const fpsOf = (p) => num(p.desk?.recent10s?.presentsPerSec);
const rafP95Of = (p) => num(p.rafIntervalMsP95);

// the sessions of a list of records (in time order): one list per page load, grouped by its random token (never printed)
function sessionsOf(recs) {
  const by = new Map();
  recs.forEach((r, i) => {
    const key = str(r.p.sid) ?? `(無し)#${i}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(r);
  });
  return [...by.values()];
}

// a window size would be a key that names a window and its width, height or size (engineRun.windowSeconds is a time span; the page's client.viewport is the browser's, not the engine's window)
const WINDOW_SIZE_KEY = /window.*(width|height|size)|(width|height|size).*window|^uiWindows$/i;
function hasWindowSizeKey(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return false;
  return Object.entries(o).some(([k, v]) => WINDOW_SIZE_KEY.test(k) || hasWindowSizeKey(v, depth + 1));
}

function versionRow(version, recs) {
  const sess = sessionsOf(recs);
  const firstIdles = sess.map((rs) => rs.map((r) => firstIdleOf(r.p)).find((x) => x !== null) ?? null).filter((x) => x !== null);
  const underruns = sess.map((rs) => rs.map((r) => underrunsOf(r.p)).filter((x) => x !== null).pop() ?? null).filter((x) => x !== null);
  const p50 = recs.map((r) => p50Of(r.p));
  const p95 = recs.map((r) => p95Of(r.p));
  const fps = recs.map((r) => fpsOf(r.p));
  const rafP95 = recs.map((r) => rafP95Of(r.p));
  const exits = recs.filter((r) => r.p.engine && r.p.engine.exit && typeof r.p.engine.exit === 'object');
  return {
    version,
    records: recs.length,
    sessions: sess.length,
    first: when(recs[0].t),
    last: when(recs[recs.length - 1].t),
    browsers: listOf(recs.map((r) => browserOf(r.p)), 4),
    failures: recs.filter((r) => r.p.failure).length,
    dpr: listOf(recs.map((r) => (dprOf(r.p) === null ? '(無し)' : String(dprOf(r.p)))), 4),
    dpi: listOf(recs.filter((r) => dprOf(r.p) !== null).map((r) => String(dpiOf(dprOf(r.p)))), 4),
    dpiField: listOf(recs.map((r) => (r.p.guestScreen ? (num(r.p.guestScreen.dpi) !== null ? String(r.p.guestScreen.dpi) : 'null') : '(無し)')), 4),
    guest: listOf(recs.filter((r) => guestOf(r.p)).map((r) => `${guestOf(r.p).w}×${guestOf(r.p).h}`), 4),
    room: listOf(recs.filter((r) => roomOf(r.p)).map((r) => `${roomOf(r.p).w}×${roomOf(r.p).h}`), 4),
    firstIdle: { median: median(firstIdles), max: maxOf(firstIdles), n: firstIdles.length, over10: firstIdles.filter((x) => x > 10).length },
    underruns: { max: maxOf(underruns), n: underruns.length },
    input: { median: median(p95), n: p95.filter((x) => x !== null).length },
    inputP50: { median: median(p50), n: p50.filter((x) => x !== null).length },
    fps: { median: median(fps), n: fps.filter((x) => x !== null).length },
    rafP95: { median: median(rafP95), n: rafP95.filter((x) => x !== null).length },
    states: listOf(recs.map((r) => str(r.p.engine?.state) ?? '(無し)'), 6),
    exits: exits.length ? listOf(exits.map((r) => `${str(r.p.engine.exit.reason) ?? '(無し)'} (code ${num(r.p.engine.exit.code) ?? '-'})`), 4) : '-',
  };
}

function sessionRow(i, rs) {
  const withGs = rs.filter((r) => r.p.guestScreen);
  const last = withGs[withGs.length - 1] ?? null;
  const dpr = last ? dprOf(last.p) : null;
  const dpi = dpr !== null ? dpiOf(dpr) : null;
  const g = last ? guestOf(last.p) : null;
  const room = last ? roomOf(last.p) : null;
  const phys = g && room && dpr !== null ? (Math.abs(g.w - Math.round(room.w * dpr)) <= 1 && Math.abs(g.h - Math.round(room.h * dpr)) <= 1 ? 'はい' : 'いいえ') : '-';
  const reported = withGs.filter((r) => r.p.guestScreen.reported === true).length;
  const firstIdle = rs.map((r) => firstIdleOf(r.p)).find((x) => x !== null) ?? null;
  const under = rs.map((r) => underrunsOf(r.p)).filter((x) => x !== null).pop() ?? null;
  return [
    `#${i + 1}`, when(rs[0].t), when(rs[rs.length - 1].t), rs.length, rs[rs.length - 1].p.bundle?.version ?? '(無し)', browserOf(rs[rs.length - 1].p),
    dpr === null ? '-' : String(dpr), dpi === null ? '-' : String(dpi), dpi === null ? '-' : dpiClass(dpi),
    g ? `${g.w}×${g.h}` : '-', room ? `${room.w}×${room.h}` : '-', room && dpr !== null ? `${Math.round(room.w * dpr)}×${Math.round(room.h * dpr)}` : '-', phys,
    `${reported}/${withGs.length}`, f1(firstIdle), under === null ? '-' : String(under),
  ];
}

function table(head, rows) {
  const line = (cells) => `| ${cells.map((c) => String(c)).join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

function shapeOf(p) {
  const on = (k) => (p[k] ? '有' : '無');
  return `desk ${on('desk')} / engineRun ${on('engineRun')} / files ${on('files')} / assets ${on('assets')}`;
}

/** a record that says how the engine ended or failed: an engine.exit, an engine.state other than engine-idle (a failure report has no engine block, so no state: it counts too), an error or a failure */
export function isExitRecord(p) {
  return !!(p.engine?.exit && typeof p.engine.exit === 'object') || str(p.engine?.state) !== 'engine-idle' || !!p.error || !!p.failure;
}

/** the page's words as the table prints them: the page has removed the personal parts already; this takes out what could still name a person (an address, a mail address, a path under a user's folder) and what breaks a table. The engine's own paths (C:\Windows, C:\Program Files) stay. */
const VM_PATH = /^[A-Za-z]:\\(?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:\\|$)/i;
const WIN_PATH = /(?:[A-Za-z]:\\|\\\\[^\s\\/:]+\\)(?:[^\\"'<>|*?;:,]+\\)*[^\s\\"'<>|*?;:,]*/g;
const POSIX_PATH = /(?<![\w.:\\<])\/(?:[^\s/"'<>|*?;,:]+\/)+[^\s/"'<>|*?;,:]*/g;
export function scrubWords(text) {
  return String(text)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '<email>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(WIN_PATH, (p) => (VM_PATH.test(p) && !/^[A-Za-z]:\\Users(?:\\|$)/i.test(p) ? p : '<path>'))
    .replace(POSIX_PATH, (p) => (/^\/(?:proc|dev|sys)(?:\/|$)/.test(p) ? p : '<path>'))
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 400);
}

/** the last value that `pick` gives for the records of a session, in time order (null: none of them has it) */
const lastWith = (rs, pick) => {
  for (let i = rs.length - 1; i >= 0; i--) {
    const v = pick(rs[i].p);
    if (v !== undefined && v !== null) return v;
  }
  return null;
};
const objOf = (x) => (x && typeof x === 'object' ? x : null);

/** the first `n` characters of a text, then the scrub (the table's words are short; the scrub takes out what could name a person) */
const briefOf = (x, n = 160) => scrubWords(String(x).slice(0, n));
const textOf = (x) => (str(x) ? briefOf(x) : '-');

/** Issue #1380: the answers of the engine's file dialogs (files.engine, counts only): how many, and the Demo / .flp / size counts; a record from before them has no such counts ('-') */
function answersOf(e) {
  if (e === null) return '-';
  const b = objOf(e.answeredBytes) ?? {};
  const n = (x) => num(x) ?? '-';
  return `答え ${n(e.answered)}(Demo ${n(e.answeredUnderDemo)}、.flp ${n(e.answeredFlp)}、64 KB 以下 ${n(b.k64)}、1 MB 以下 ${n(b.m1)}、16 MB 以下 ${n(b.m16)}、それより大きい ${n(b.more)})`;
}

/** one row per session: the first and the last instant, the version and the device pixel ratio (the last one that has it), the count of records, and the last value of each field the table shows */
function exitRow(rs) {
  const last = rs[rs.length - 1];
  const dpr = lastWith(rs, (p) => dprOf(p));
  const exit = lastWith(rs, (p) => objOf(p.engine?.exit));
  const err = lastWith(rs, (p) => objOf(p.error));
  const fail = lastWith(rs, (p) => objOf(p.failure));
  const state = lastWith(rs, (p) => str(p.engine?.state));
  const files = lastWith(rs, (p) => objOf(p.files?.engine));
  const top = Object.entries(objOf(last.p.timeline) ?? {}).filter(([, ms]) => num(ms) !== null).sort((a, b) => b[1] - a[1])[0];
  // Issue #1380: the stop report's facts (engine.exit.stop) and the evidence line (engine.exit.evidence), as the record carries them
  const stop = exit ? objOf(exit.stop) : null;
  return [
    when(rs[0].t), when(last.t), last.p.bundle?.version ?? '(無し)',
    dpr === null ? '-' : `${dpr} (${dpiClass(dpiOf(dpr))})`,
    rs.length,
    state ?? '(無し)',
    exit ? str(exit.reason) ?? '-' : '-',
    exit ? num(exit.code) ?? '-' : '-',
    exit && str(exit.message) ? scrubWords(exit.message) : '-',
    err ? scrubWords(str(err.what) ?? '-') : fail ? `failure: ${str(fail.kind) ?? '-'}` : '-',
    err ? scrubWords(str(err.where) ?? '-') : fail && str(fail.where) ? scrubWords(fail.where) : '-',
    num(last.p.pageMs) === null ? '-' : f1(last.p.pageMs / 1000),
    top ? `${top[0]} (${f1(top[1] / 1000)} s)` : '-',
    stop ? textOf(stop.lastEngine) : '-',
    stop ? textOf(stop.stopLine) : '-',
    stop ? textOf(stop.abortKind) : '-',
    stop && num(stop.memoryBytes) !== null ? String(stop.memoryBytes) : '-',
    exit ? textOf(exit.evidence) : '-',
    answersOf(files),
  ];
}

/** the sessions that ended or failed in the `EXITS_HOURS` before `nowMs` (UTC): a count line, the kinds of the engine's exits, and one row per session (the sid is never printed) */
export function exitsReport(recs, nowMs = Date.now()) {
  const since = nowMs - EXITS_HOURS * 3_600_000;
  const win = recs.filter((r) => Date.parse(r.t) >= since);
  const flagged = win.filter((r) => isExitRecord(r.p));
  const sessions = sessionsOf(win).filter((rs) => rs.some((r) => isExitRecord(r.p)));
  const kinds = counted(flagged.filter((r) => objOf(r.p.engine?.exit)).map((r) => `${str(r.p.engine.exit.reason) ?? '(無し)'} (code ${num(r.p.engine.exit.code) ?? '-'})`));
  const out = [];
  out.push(`# 実機のビーコン: 終了と失敗(直近 ${EXITS_HOURS} 時間、UTC)`);
  out.push('');
  out.push(`- 期間(UTC): ${when(new Date(since).toISOString())} から ${when(new Date(nowMs).toISOString())} まで(直近 ${EXITS_HOURS} 時間)。記録: ${win.length} 件`);
  out.push(`- 終了・失敗の記録: ${flagged.length} 件(engine.exit が在る記録、engine.state が engine-idle でない記録、error か failure が在る記録)、セッション: ${sessions.length}`);
  out.push(`- engine.exit の内訳(記録ごと): ${kinds.length ? kinds.map(([k, n]) => `${k} ×${n}`).join(', ') : '-'}`);
  out.push(`- error の記録: ${flagged.filter((r) => r.p.error).length} 件、failure の記録: ${flagged.filter((r) => r.p.failure).length} 件`);
  out.push('');
  out.push('1 行が 1 セッション(読み込みごとの乱数で束ねた。乱数は出さない)。各項目は、そのセッションの最後の記録の値(項目ごとに、値の在る最後の記録)。pageMs は最後の記録の、起動からの時間(秒)。timeline の最後の印は、最後の記録で最も遅い印。');
  out.push('停止の列(lastEngine・stopLine・abortKind・wasm メモリ)は engine.exit.stop、証拠の列は engine.exit.evidence(Issue #1380。古い記録には無いので -)。答えの列は files.engine の答えの種類(名前・パスは無い。数だけ)。');
  out.push('');
  out.push(table(['最初 (UTC)', '最後 (UTC)', '版 (bundle.version)', 'DPR の区分', '記録数', 'engine.state', 'engine.exit.reason', 'engine.exit.code', 'engine.exit.message', 'error.what', 'error.where', 'pageMs (秒)', 'timeline の最後の印',
    '停止: 最後の fle: 行', '停止: == stop: 行', '停止: abort kind', '停止: wasm メモリ (bytes)', '証拠: first non-background pixel', '開く窓の答え (files.engine)'],
    sessions.map(exitRow)));
  return out.join('\n');
}

const HANG_PAGE_MS = 20_000;
const DPR_ORDER = ['1 未満', '1', '1 超 2 未満', '2 以上 3 未満', '3 以上', '(無し)'];
const DPR_ALWAYS = ['1', '1 超 2 未満', '2 以上 3 未満', '3 以上'];

/** the device pixel ratio's class of the hangs table (Issue #1399); below 1 and no ratio have classes of their own */
export function dprClassOf(dpr) {
  if (dpr === null) return '(無し)';
  if (dpr < 1) return '1 未満';
  if (dpr === 1) return '1';
  if (dpr < 2) return '1 超 2 未満';
  if (dpr < 3) return '2 以上 3 未満';
  return '3 以上';
}

/** the ratio of a session: the last one it has (the guest screen's, else the browser's own: a failure report has no guest screen) */
const dprOfSession = (rs) => lastWith(rs, (p) => dprOf(p) ?? num(p.browser?.devicePixelRatio));

/**
 * one session's start (Issue #1399): `arrived` (the first idle's mark: an engine-idle state or a first-idle record); otherwise `gone` (a left-before-first-idle report, or the last record at 20 s or more),
 * `suspect` (gone, and the last record at 20 s or more), `unknown` (under 20 s with no leave: not judged)
 */
export function startOf(rs) {
  const page = num(rs[rs.length - 1].p.pageMs);
  const long = page !== null && page >= HANG_PAGE_MS;
  const arrived = rs.some((r) => str(r.p.engine?.state) === 'engine-idle' || r.p.reason === 'first-idle');
  const left = rs.some((r) => r.p.failure?.kind === 'left-before-first-idle');
  const gone = !arrived && (left || long);
  return { arrived, gone, suspect: gone && long, unknown: !arrived && !gone };
}

const tallyOf = (xs) => ({
  n: xs.length,
  arrived: xs.filter((x) => x.s.arrived).length,
  gone: xs.filter((x) => x.s.gone).length,
  suspect: xs.filter((x) => x.s.suspect).length,
  unknown: xs.filter((x) => x.s.unknown).length,
});
const rateOf = (t) => (t.arrived + t.gone === 0 ? '-' : ((100 * t.gone) / (t.arrived + t.gone)).toFixed(1));

/** the sessions that did or did not reach the first idle (Issue #1399), by version and device pixel ratio class: counts and the share of the gone (the unknown ones are left out of the share); a zero class is still a row */
export function hangsReport(recs) {
  const sess = sessionsOf(recs).map((rs) => ({
    version: rs[rs.length - 1].p.bundle?.version ?? '(無し)',
    cls: dprClassOf(dprOfSession(rs)),
    s: startOf(rs),
    ended: rs.some((r) => objOf(r.p.engine?.exit) !== null || objOf(r.p.error) !== null),
  }));
  const versions = [...new Set(sess.map((x) => x.version))];
  const classes = DPR_ORDER.filter((c) => DPR_ALWAYS.includes(c) || sess.some((x) => x.cls === c));
  const out = [];
  out.push('# 実機のビーコン: 起動が first idle に届かない(セッションの数)');
  out.push('');
  out.push(`- 期間(UTC、取り出した記録の最初と最後の時刻): ${recs.length ? `${when(recs[0].t)} から ${when(recs[recs.length - 1].t)} まで` : '記録なし'}`);
  out.push(`- 記録: ${recs.length} 件、セッション(読み込み): ${sess.length}`);
  out.push(`- 届いた: first idle の印(engine.state が engine-idle、または理由 first-idle の記録)が在る。届かず離脱: 印が無く、left-before-first-idle の記録が在るか、最後の記録の pageMs が 20 秒以上。うち停滞の疑い: 届かず離脱のうち、最後の記録の pageMs が 20 秒以上。判定できない: 印が無く、20 秒未満で記録が終わり、離脱の記録も無い。`);
  out.push('- 割合 = 届かず離脱 ÷ (届いた + 届かず離脱)。判定できないは分母に入れない。版と DPR の区分は、セッションの最後の DPR(guest 画面の dpr。無ければ browser の devicePixelRatio)。');
  out.push(`- 判定できない のうち、engine.exit か error の記録が在るもの: ${sess.filter((x) => x.s.unknown && x.ended).length} 件`);
  out.push('');
  const rows = [];
  const line = (version, cls, t) => [version, cls, t.n, t.arrived, t.gone, t.suspect, t.unknown, rateOf(t)];
  for (const v of versions.length ? versions : ['(記録なし)']) {
    const vs = sess.filter((x) => x.version === v);
    for (const c of classes) rows.push(line(v, c, tallyOf(vs.filter((x) => x.cls === c))));
    rows.push(line(v, '合計', tallyOf(vs)));
  }
  rows.push(line('全部の版', '合計', tallyOf(sess)));
  out.push(table(['版 (bundle.version)', 'DPR の区分', 'セッション', '届いた', '届かず離脱', 'うち停滞の疑い', '判定できない', '届かず離脱の割合 (%)'], rows));
  return out.join('\n');
}

const STOP_FP_LAST_ENGINE = 200;
const STOP_FP_MAX = 600;
const FP_CELL = 100;
const STOP_KINDS = ['停止', 'エラー', '届かず離脱'];

const FUNC_NAMES_HEADER = 'index\tkind\tva\tname';
const FUNC_NAMES_FILES = ['wasm-func-names.tsv.gz', 'wasm-func-names.tsv'];
const FUNC_NAMES_DIR = /^func-names-(.+)$/;
const WASM_FN = /wasm-function\[(\d+)\]/;

/** the engine's function table (Issue #1404: lift/out-app/gen/wasm-func-names.tsv, written by ss-wasmgen): a header line, then index, kind, va, name per function. Returns index → { kind, va, name } */
export function parseFuncNames(text) {
  const lines = String(text).split('\n');
  if (lines[0].replace(/\r$/, '') !== FUNC_NAMES_HEADER) throw new Error('the function table has no header line (index, kind, va, name)');
  const table = new Map();
  for (const line of lines.slice(1)) {
    if (line === '') continue;
    const [index, kind, va, name] = line.split('\t');
    if (!/^\d+$/.test(index ?? '') || kind === undefined || va === undefined || name === undefined) throw new Error('a row of the function table has no index, kind, va and name');
    table.set(Number(index), { kind, va, name });
  }
  return table;
}

/** the tables of the versions: a file of a folder func-names-<版> (the version is the folder's name), and each folder func-names-<版> of a directory (its wasm-func-names.tsv.gz or .tsv). Returns version → table */
export function loadFuncNames({ files = [], dirs = [] }) {
  const tables = new Map();
  const add = (version, file) => {
    if (tables.has(version)) throw new Error(`two function tables of the version ${version}`);
    const buf = fs.readFileSync(file);
    tables.set(version, parseFuncNames(file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8')));
  };
  for (const f of files) {
    const m = FUNC_NAMES_DIR.exec(path.basename(path.dirname(path.resolve(f))));
    if (!m) throw new Error('--func-names: the file must be in a folder named func-names-<版> (the version of its bundle)');
    add(m[1], f);
  }
  for (const d of dirs) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const m = e.isDirectory() ? FUNC_NAMES_DIR.exec(e.name) : null;
      if (!m) continue;
      const f = FUNC_NAMES_FILES.map((n) => path.join(d, e.name, n)).find((p) => fs.existsSync(p));
      if (!f) throw new Error(`${e.name}: no wasm-func-names.tsv.gz or wasm-func-names.tsv in the folder`);
      add(m[1], f);
    }
  }
  return tables;
}

/** the function a trap names (Issue #1404): " [fn=<name>]" when the table of the version has its index; " [fn=? 表が無い版]" when the version has no table, " [fn=? 表に無い番号]" when the table has no such index; "" when the error names no wasm function */
export function fnNoteOf(what, version, tables) {
  const m = WASM_FN.exec(String(what));
  if (!m) return '';
  if (!tables || !tables.has(version)) return ' [fn=? 表が無い版]';
  const row = tables.get(version).get(Number(m[1]));
  return row ? ` [fn=${fingerprintPart(row.name)}]` : ' [fn=? 表に無い番号]';
}
const ANSWER_KINDS = ['あり', 'なし', '記録無し'];
const PAGE_CLASSES = ['10 秒未満', '10 秒以上 60 秒未満', '60 秒以上', '(無し)'];
const STOP_PATH = /[A-Za-z]:\\(?:[^\\"'<>|*?;:,]+\\)*[^\s\\"'<>|*?;:,]*/g;

/** one part of a stop fingerprint (Issue #1404): control characters go; a URL, an e-mail address, an IPv4 address and every path (a drive letter "X:\" or a POSIX path) become <url>, <email>, <ip>, <path>; a hex address (0x...) and a number become #; a "|" becomes "/" (the separator of the fingerprint is " | ") */
export function fingerprintPart(x) {
  return String(x)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '<email>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(STOP_PATH, '<path>')
    .replace(POSIX_PATH, '<path>')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '#')
    .replace(/\b\d+\b/g, '#')
    .replace(/\|/g, '/')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** a session's stop fingerprint (Issue #1404): five parts in this order, joined by " | " and cut to 600 characters: the engine's last "fle: " line (its first 200 characters), the stop line, the abort kind (engine.exit.stop), and the error's what (with the function it names, see fnNoteOf) and where; "-" for a part the session does not have */
export function stopFingerprint(rs, tables = null) {
  const stop = lastWith(rs, (p) => objOf(p.engine?.exit?.stop));
  const err = lastWith(rs, (p) => objOf(p.error));
  const version = lastWith(rs, (p) => str(p.bundle?.version));
  const part = (x, n = Infinity) => (str(x) ? fingerprintPart(x.slice(0, n)) : '-');
  const what = part(err?.what) + (str(err?.what) ? fnNoteOf(err.what, version, tables) : '');
  return [part(stop?.lastEngine, STOP_FP_LAST_ENGINE), part(stop?.stopLine), part(stop?.abortKind), what, part(err?.where)].join(' | ').slice(0, STOP_FP_MAX);
}

/** the fingerprint as a table cell (Issue #1404): at most FP_CELL characters, the last one "…" when it is cut; "|" is escaped by the caller */
const cellOf = (fp) => (fp.length > FP_CELL ? `${fp.slice(0, FP_CELL - 1)}…` : fp);

const pageClassOf = (ms) => (ms === null ? '(無し)' : ms < 10_000 ? '10 秒未満' : ms < 60_000 ? '10 秒以上 60 秒未満' : '60 秒以上');
/** the answers of the engine's file dialogs (files.engine, Issue #1380): 'あり' when the count is above 0, 'なし' when it is 0, '記録無し' when the record has no count */
const answerOf = (files, key) => {
  const n = num(files?.[key]);
  return n === null ? '記録無し' : n > 0 ? 'あり' : 'なし';
};

/** the stop of one session, or null: it stopped when an engine.exit says stopped or error, when an error is recorded, or when it did not reach the first idle (the same test as --hangs: gone) */
function stopInfoOf(rs, tables) {
  const s = startOf(rs);
  const stopped = rs.some((r) => str(r.p.engine?.exit?.reason) === 'stopped');
  const errored = rs.some((r) => str(r.p.engine?.exit?.reason) === 'error' || objOf(r.p.error) !== null);
  if (!stopped && !errored && !s.gone) return null;
  const files = lastWith(rs, (p) => objOf(p.files?.engine));
  return {
    version: lastWith(rs, (p) => str(p.bundle?.version)) ?? '(無し)',
    fp: stopFingerprint(rs, tables),
    records: rs.length,
    first: rs[0].t,
    last: rs[rs.length - 1].t,
    dpr: dprClassOf(dprOfSession(rs)),
    kinds: [stopped && '停止', errored && 'エラー', s.gone && '届かず離脱'].filter(Boolean),
    demo: answerOf(files, 'answeredUnderDemo'),
    flp: answerOf(files, 'answeredFlp'),
    page: pageClassOf(lastWith(rs, (p) => num(p.pageMs))),
  };
}

/** the counts of the items that are in `order`, in that order ("k ×n"); "-" when there are none */
const fixedCounts = (items, order) => {
  const parts = order.map((k) => [k, items.filter((x) => x === k).length]).filter(([, n]) => n > 0).map(([k, n]) => `${k} ×${n}`);
  return parts.length ? parts.join(', ') : '-';
};

/** the rows of one version's stops: one per stop fingerprint (the most records first) */
function stopRowsOf(xs) {
  return [...new Set(xs.map((x) => x.fp))].map((fp) => {
    const g = xs.filter((x) => x.fp === fp);
    return {
      fingerprint: fp,
      records: g.reduce((a, x) => a + x.records, 0),
      sessions: g.length,
      kinds: fixedCounts(g.flatMap((x) => x.kinds), STOP_KINDS),
      first: g.map((x) => x.first).sort()[0],
      last: g.map((x) => x.last).sort().reverse()[0],
      dpr: fixedCounts(g.map((x) => x.dpr), DPR_ORDER),
      demo: fixedCounts(g.map((x) => x.demo), ANSWER_KINDS),
      flp: fixedCounts(g.map((x) => x.flp), ANSWER_KINDS),
      page: fixedCounts(g.map((x) => x.page), PAGE_CLASSES),
    };
  }).sort((a, b) => b.records - a.records || b.sessions - a.sessions || (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0));
}

/** the sessions that stopped in the `STOPS_HOURS` before `nowMs` (UTC) (Issue #1404): a count line, then one table per version, one row per stop fingerprint (the most records first); no session id, no address. `tables`: the function tables of the versions (loadFuncNames); `json`: the rows as JSON, with the full fingerprints */
export function stopsReport(recs, nowMs = Date.now(), { tables = null, json = false } = {}) {
  const since = nowMs - STOPS_HOURS * 3_600_000;
  const win = recs.filter((r) => Date.parse(r.t) >= since && Date.parse(r.t) <= nowMs);
  const sess = sessionsOf(win);
  const stops = sess.map((rs) => stopInfoOf(rs, tables)).filter((x) => x !== null);
  const versions = [...new Set(stops.map((x) => x.version))];
  if (json) {
    const rows = versions.flatMap((v) => stopRowsOf(stops.filter((x) => x.version === v)).map((x) => ({ version: v, ...x })));
    return JSON.stringify({ window: { from: new Date(since).toISOString(), to: new Date(nowMs).toISOString(), hours: STOPS_HOURS }, records: win.length, sessions: sess.length, stops: stops.length, rows }, null, 2);
  }
  const out = [];
  out.push(`# 実機のビーコン: 停止したセッション(直近 ${STOPS_HOURS} 時間、UTC)`);
  out.push('');
  out.push(`- 期間(UTC): ${when(new Date(since).toISOString())} から ${when(new Date(nowMs).toISOString())} まで(直近 ${STOPS_HOURS} 時間)。記録: ${win.length} 件、セッション: ${sess.length}`);
  out.push(`- 停止したセッション: ${stops.length} 件(記録 ${stops.reduce((a, x) => a + x.records, 0)} 件)。内訳: ${STOP_KINDS.map((k) => `${k} ${stops.filter((x) => x.kinds.includes(k)).length} 件`).join('、')}(1 つのセッションが複数に入ることがある)`);
  out.push(`- 版ごと(停止したセッション数): ${versions.length ? versions.map((v) => `${v} ${stops.filter((x) => x.version === v).length} 件`).join(', ') : '-'}`);
  out.push('- 停止したセッションは、engine.exit.reason が stopped か error の記録が在るもの、error の記録が在るもの、最初の idle に届かなかったもの(--hangs と同じ定義)。');
  out.push('- 指紋は、engine.exit.stop の lastEngine(先頭 200 字)・stopLine・abortKind と、error の what・where を ` | ` でつないだもの(先頭 600 字)。数字と 16 進の番地は #、X:\\ で始まるパスは <path>。what に wasm-function[N] が在れば、その版の関数名の表で名前を引き、` [fn=名前]` を足す(引けない時は ` [fn=? 表が無い版]` か ` [fn=? 表に無い番号]`)。表の列は 100 字で切る(全文は --json)。件数(記録)は、その指紋のセッションの記録の数(全部)。並びは件数の多い順。');
  out.push('');
  if (stops.length === 0) {
    out.push('停止したセッションは無い。版ごとの表は出さない。');
    return out.join('\n');
  }
  for (const v of versions) {
    const xs = stops.filter((x) => x.version === v);
    const rows = stopRowsOf(xs);
    out.push(`## 版 ${v}(停止したセッション ${xs.length} 件)`);
    out.push('');
    out.push(table(['指紋 (lastEngine・stopLine・abortKind・error.what・error.where の順)', '件数 (記録)', 'セッション', '終わり方', '最初 (UTC)', '最後 (UTC)', 'DPR の区分', '開く窓の答え: Demo の下 (files.engine)', '開く窓の答え: .flp (files.engine)', '起動からの時間 (pageMs)'],
      rows.map((x) => [cellOf(x.fingerprint).replace(/\\/g, '\\\\').replace(/\|/g, '\\|'), x.records, x.sessions, x.kinds, when(x.first), when(x.last), x.dpr, x.demo, x.flp, x.page])));
    out.push('');
  }
  return out.join('\n');
}

function main() {
  const { dir, day, exits, hangs, stops, json, funcNames, nowMs } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`not a directory: ${dir}`);
  const { recs, unreadable } = readRecords(dir);
  if (exits) {
    console.log(exitsReport(recs, nowMs));
    return;
  }
  if (hangs) {
    console.log(hangsReport(recs));
    return;
  }
  if (stops) {
    let tables;
    try {
      tables = loadFuncNames(funcNames);
    } catch (e) {
      fail(e.message);
    }
    console.log(stopsReport(recs, nowMs, { tables, json }));
    return;
  }
  const out = [];
  const sessionCount = new Set(recs.map((r, i) => str(r.p.sid) ?? `(無し)#${i}`)).size;
  const headless = recs.filter((r) => r.p.client?.browser?.headless === true).length;
  const byDay = counted(recs.map((r) => r.t.slice(0, 10)));
  out.push('# 実機のビーコン: 集計');
  out.push('');
  out.push(`- 記録: ${recs.length} 件、セッション(読み込み): ${sessionCount}、読めなかった: ${unreadable} 件(件数だけ)、ヘッドレスの記録: ${headless} 件`);
  out.push(`- 期間(UTC): ${recs.length ? `${when(recs[0].t)} から ${when(recs[recs.length - 1].t)} まで` : '記録なし'}`);
  out.push(`- 日ごとの記録: ${byDay.length ? byDay.map(([d, n]) => `${d} ${n} 件`).join(', ') : '-'}`);
  out.push(`- FL の窓の大きさ(キー名に window と width・height・size を含む項目、または uiWindows(Issue #1364)のある記録): ${recs.filter((r) => hasWindowSizeKey(r.p)).length} 件(ブラウザの表示域 client.viewport は、窓の大きさではない)`);
  out.push('');

  const versions = [...new Map(recs.map((r) => [r.p.bundle?.version ?? '(無し)', true])).keys()];
  const rows = versions.map((v) => versionRow(v, recs.filter((r) => (r.p.bundle?.version ?? '(無し)') === v)));

  out.push('## 版ごと: 記録・セッション・時刻・ブラウザ');
  out.push('');
  out.push(table(['版 (bundle.version)', '記録', 'セッション', '最初 (UTC)', '最後 (UTC)', 'ブラウザ', '失敗の記録'],
    rows.map((x) => [x.version, x.records, x.sessions, x.first, x.last, x.browsers, x.failures])));
  out.push('');
  out.push('## 版ごと: DPR・DPI・画面・起動・途切れ・入力・engine の状態');
  out.push('');
  out.push('DPI は DPR から MulDiv(96, round(DPR × 100), 100) で求めた値。起動は、セッションごとの最初の first-idle の値。途切れは、セッションごとの最後の値の最大。');
  out.push('提示 fps は、記録ごとの desk.recent10s.presentsPerSec(直近 10 秒の提示の回数 ÷ 秒数。1 秒未満は無し)の中央値。入力 p50・p95 は、記録ごとの入力から提示までの中央値(eventToRaf の直近 20 回の p50・p95)。rAF 間隔 p95 は、記録ごとの rafIntervalMsP95(display.raf.recent10s.p95Ms と同じ値。バースト方式では最後のバースト(約 2 秒)の分)の中央値。');
  out.push('各値の (n 記録) は、その項目を持つ記録の数。項目の無い古い記録は数えない。実機の値は、依頼者の実機の利用者の記録による。');
  out.push('');
  out.push(table(['版', 'DPR (記録数)', 'DPI (DPR から)', 'dpi の項目', 'guest 画面 (記録数)', '部屋 (CSS)', '起動 中央値 / 最大 (s)', '途切れ 最大', '提示 fps 中央値 (直近 10 秒)', '入力 p50 中央値 (ms)', '入力 p95 中央値 (ms)', 'rAF 間隔 p95 中央値 (ms)', 'engine.state (記録数)', 'engine.exit (記録数)'],
    rows.map((x) => [x.version, x.dpr, x.dpi, x.dpiField, x.guest, x.room,
      `${f1(x.firstIdle.median)} / ${f1(x.firstIdle.max)} (${x.firstIdle.n} セッション、10 秒超 ${x.firstIdle.over10})`,
      x.underruns.n ? `${x.underruns.max} (${x.underruns.n} セッション)` : '計測なし',
      med(x.fps), med(x.inputP50), med(x.input), med(x.rafP95), x.states, x.exits])));
  out.push('');

  const low = recs.filter((r) => dprOf(r.p) !== null && dprOf(r.p) >= 1.7 && dprOf(r.p) < 1.8);
  const lowSess = sessionsOf(low).filter((rs) => rs.some((r) => r.p.guestScreen));
  const scope = day === 'all' ? '全部の日' : `UTC ${day}`;
  const today = lowSess.filter((rs) => day === 'all' || rs[0].t.slice(0, 10) === day);
  out.push(`## DPR 1.7 台のセッション(${scope}。${today.length} セッション)`);
  out.push('');
  out.push('(b) DPI の区分: 96 相当は DPI 96(100%)、169 相当は DPI 160〜179。(c) 物理画素か: guest の画面が、部屋 × DPR の四捨五入に、縦横とも 1 画素以内で近いか。reported は、engine が画面の大きさを返した記録の数。');
  out.push('');
  if (today.length === 0) out.push('該当する記録が無い。');
  else out.push(table(['#', '最初 (UTC)', '最後 (UTC)', '記録', '版', 'ブラウザ', 'DPR', 'DPI (DPR から)', 'DPI の区分', 'guest 画面', '部屋 (CSS)', '部屋 × DPR', '物理画素か', 'reported', '起動 (s)', '途切れ'],
    today.map((rs, i) => sessionRow(i, rs))));
  out.push('');

  out.push('## 記録の形(項目の有無だけ。desk は engine の応答、files は利用の有無で変わるので、版の判定には使わない)');
  out.push('');
  const shapes = counted(recs.map((r) => `${shapeOf(r.p)}${r.p.failure ? ' / failure' : ''}`));
  out.push(table(['項目の有無', '記録', '版', '最初 (UTC)', '最後 (UTC)'], shapes.map(([k, n]) => {
    const rs = recs.filter((r) => `${shapeOf(r.p)}${r.p.failure ? ' / failure' : ''}` === k);
    return [k, n, [...new Set(rs.map((r) => r.p.bundle?.version ?? '(無し)'))].join(', '), when(rs[0].t), when(rs[rs.length - 1].t)];
  })));
  out.push('');
  out.push('注: 版(bundle.version)は engine の web/engine.wasm の sha256 の先頭 12 桁。app だけを変えた版では変わらない(記録の形の違いは、app の版の手がかり)。');
  console.log(out.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
