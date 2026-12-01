// The measurement beacon (decision 0152): what the page sends to POST /__perf of its own origin, when, and how an answer is read.
//   sent: once when the real engine reaches its first idle ('first-idle'), then every 30 s while it runs ('periodic', at most 20), and once when it ends ('exit' or 'error': the first of the two).
//   Nothing else: no other origin (the CSP says connect-src 'self'), no cookie of the app's own (credentials: 'same-origin': the only cookie that can go with it is Cloudflare Access's CF_Authorization, which Access needs to let the POST through to the Worker; the Worker keeps neither it nor the identity, worker/perf-store.ts), no IP address, no field input.
import type { BrowserInfo, ClientInfo } from './browser-info.ts';
import type { DisplaySnapshot, HzInfo } from './display.ts';
import {
  RECENT_WINDOW_MS,
  TARGETS,
  WASM_MEMORY_LIMIT_BYTES,
  type InputLatencyStats,
  type IntervalStats,
} from './stats.ts';
import {
  PERF_PATH,
  PERF_MAX_BODY,
  PERF_STORED_HEADER,
  PERF_UI_CLASS_MAX,
  PERF_UI_WINDOWS_MAX,
  PERF_EXIT_EVIDENCE_MAX,
  PERF_EXIT_FACTS_MAX_BYTES,
  PERF_EXIT_KIND_MAX,
  PERF_EXIT_LAST_ENGINE_MAX,
  PERF_EXIT_STOP_LINE_MAX,
  utf8Length,
} from '../../shared/perf.ts';
import { sanitizeEngineText, type EngineStop } from './exit-message.ts';
import type { GuestScreenInfo } from '../ui/screen-fit.ts';
import type { FilesUsage } from '../files/usage.ts';
import type { AssetsReport } from '../bundle/assets-report.ts';
import type { EngineWindow } from '../engine/engine-log.ts';

export type BeaconReason = 'first-idle' | 'periodic' | 'exit' | 'error';
export const BEACON_PERIOD_MS = 30_000;
export const BEACON_MAX_PERIODIC = 20;
/**
 * 2 (decision 0192): adds `client`, `display` and `hz`; every field of version 1 is unchanged.
 * 3 (decision 0202): `input` measures from the DOM event's own timeStamp to the next animation frame after the answer was drawn (`input.eventToRaf`, the P2 number) and keeps version 2's definition under `input.listenerToPut`; the
 * flat `input.n / p50Ms / p95Ms / maxMs / lastMs` of versions 1 and 2 (listener -> putImageData) are gone from `input`, so that nothing reads the old definition as the new one. `input.stages` says where the time goes.
 * Still 3 (decision 0209): `engine.exit.message` is an OPTIONAL string added to the existing `engine.exit` object (the engine's last words, at most 400 characters, personal parts removed: exit-message.ts). A version 3 reader that
 * does not know it ignores it (the server stores the object as it is; shared/perf.ts beaconProblems checks the field only when it is there), and a record without it is a record of the engine before this change. * Still 3 (Issue #1364): `uiWindows` is an OPTIONAL array of the top-level windows of the engine's window table (class name and size, at most 8, the front first; no title, no position). The page works out no scale: the size of the FL window against the device pixel ratio is read from the records. Absent: the log has no window table yet (a record from before this change). * Decision 0205 (still version 3: it has not been deployed): the answer is the frame posted in the processing window; `input.answered / late / noAnswer` count the processed inputs by how they were answered, and an input with no answer is not in the percentiles.
 * Still 3 (Issue #1380): `engine.exit.stop` (the stop report's facts: lastEngine, stopLine, abortKind, memoryBytes) and `engine.exit.evidence` (the first non-background pixel line) are OPTIONAL, added to `engine.exit`; `files.engine` gets the
 * answers' kinds (`answeredUnderDemo`, `answeredFlp`, `answeredBytes`: counts only). A record without them is a record from before this change.
 * Still 3 (Issue #1398): `desk.recent10s` (the presents of the last 10 s and their rate), `input.inputToPresentMsP50` / `input.inputToPresentMsP95` (the same numbers as `input.eventToRaf`'s p50Ms / p95Ms) and the top-level `rafIntervalMsP95`
 * (the same number as `display.raf.recent10s.p95Ms`) are OPTIONAL: a record from before this change has none of them.
 * Still 3 (Issue #1418): `warns` (API name -> calls, the top 20: the calls the engine answered without a model, warns.ts) is present in every record of this change, `{}` when there were none; a record from before this change has no `warns`.
 */
export const BEACON_VERSION = 3;

export interface BeaconPayload {
  v: typeof BEACON_VERSION;
  seq: number;
  /** decision 0192: a random token made when this page was loaded and sent with every beacon of it (never stored in the browser): the log can tell which records are one page load. Not an identifier of a person or a machine. */
  sid: string;
  reason: BeaconReason;
  /** performance.now() of the page when the beacon was made */
  pageMs: number;
  visibility: string | null;
  browser: BrowserInfo;
  bundle: { name: string | null; version: string | null; engineKind: string | null };
  engine: {
    present: 'D';
    updatesObservable: true;
    state: string;
    exit: {
      reason: string;
      code: number;
      presents: number;
      /** decision 0209: the engine's last words (at most 400 characters, no paths or names); absent: none printed, or a record from before this field */ message?: string;
      /** Issue #1380: the stop report's facts (exit-message.ts engineStopFacts); absent: the log has no stop line */ stop?: EngineStop;
      /** Issue #1380: the first non-background pixel line (decision 0126); absent: none printed */ evidence?: string;
    } | null;
  };
  error: { what: string; where: string } | null;
  /** instants of the start-up in ms since the navigation started (window.__app.timeline) */
  timeline: Record<string, number>;
  startup: { firstIdleSeconds: number | null; targetSeconds: number };
  ui: {
    updates: { total: number; recent10s: IntervalStats } | null;
    engineIdles: { total: number; recent10s: IntervalStats };
    targetUpdatesPerSecond: number;
  };
  /** Issue #1398: inputToPresentMsP50 / P95 are input.eventToRaf's p50Ms / p95Ms of the last 20 inputs, read as the page reads them; absent: a record from before this field */
  input: InputLatencyStats & {
    targetP95Ms: number;
    inputToPresentMsP50?: number | null;
    inputToPresentMsP95?: number | null;
  };
  /** AudioWorklet under-runs; null: nothing is measured (no AudioWorklet, or the audio output has not run yet) */
  audio: {
    underruns: number | null;
    /** decision 0175/0211: present when the page has an audio output (everywhere but a browser without AudioWorklet): status, ctxState, sampleRate, baseLatencyMs, outputLatencyMs, autoplayPolicy, gestures, lastResume, fillFrames, underruns ... (PageAudio.detail()) */ detail?: Record<
      string,
      unknown
    >;
  };
  /** decision 0170: the size of the engine's wasm memory at the last idle report, the limit of its memory section, and the fraction (null: no engine memory yet) */
  memory: { wasmBytes: number | null; wasmLimitBytes: number; wasmFraction: number | null };
  /** decision 0192: the browser/OS name, viewport, colour depth, how the page was reached, and why there is no physical core count; null when the page did not collect it */
  client: ClientInfo | null;
  /** decision 0192: what the page saw of the screen — requestAnimationFrame, canvas updates, long tasks, slow input events, visibility; null when the display meter was not running (with the panel never opened) */
  display: DisplaySnapshot | null;
  /** decision 0192: the engine's rate against the screen's rAF rate; null when the display meter was not running */
  hz: HzInfo | null;
  /** decision 0212 (additive, still version 3): which display the page asked for and what the engine uses (fit / fit-device / fixed / legacy, the guest's screen, the DPI told, the room, the device pixel ratio); null when the page has not decided yet */
  guestScreen: GuestScreenInfo | null;
  /** decision 0216: what the page counted about its file manager and the engine's file dialogs (counts and failure codes only, no names); absent until Files was used. Still beacon version 3: optional block, like engine.exit.message */
  files?: FilesUsage;
  /** Issue #1418: the calls the engine answered without a model, by API name (warns.ts warnsOf: the top 20, most calls first); `{}` when none; absent: a record from before this field */
  warns?: Record<string, number>;
  /** decision 0220: where the four start-up assets came from (network / HTTP cache / the page's own stored copy) and where the time went; absent: a page from before this change. Still beacon version 3: optional block, like `files` */
  assets?: AssetsReport;
  /** decision 0240: what the desktop presenter did - the way the desktop is shown ('gl': WebGL2 from the runtime's scene description, '2d': putImageData of the composed picture), the Worker's counters since the page loaded and since the previous beacon (the previous one that was SENT); absent: the stand-in or a page from before this change. Still beacon version 3: optional block, like `assets` */
  desk?: DeskBeacon;
  /** decision 0240: how the engine itself ran in the last (at most) 10 s before this beacon, from its idle reports: the share of the wall time it was running (busyFraction = sum of the 'ran since it was last resumed' times / the wall time), those times' median and p95, and the virtual clock's advance per wall ms (1: real time; below 1: the guest cannot keep up); absent: fewer than 2 idles in the window */
  engineRun?: EngineRunBeacon;
  /** Issue #1364: the top-level windows of the engine's window table (uiWindowsOf): class name and size, at most 8, the front first; absent: no window table in the log yet, or a record from before this field */
  uiWindows?: UiWindow[];
  /** Issue #1398: the p95 of the rAF intervals of the display meter's recent window (display.raf.recent10s.p95Ms, the same number: the last 10 s, or in burst mode the latest burst); null: no display meter (or no interval yet); absent: a record from before this field */
  rafIntervalMsP95?: number | null;
}

/** Issue #1364: one top-level window of the engine's window table: its class name and its size in guest pixels (no title, no position) */
export interface UiWindow {
  cls: string;
  w: number;
  h: number;
}

/**
 * Issue #1364: the top-level windows of the engine's window table, the front first (the smallest z), at most PERF_UI_WINDOWS_MAX. The log says `parent <handle>` for a child window and `owner <handle>` for every other one (`owner 0` when it has no
 * owner: lift/runtime/fle_win.c table_line), so a top-level window is one that is not a child, not one with an empty relation. Null: no window table in the log (none, or no window in it).
 */
export function uiWindowsOf(windows: readonly EngineWindow[] | null | undefined): UiWindow[] | null {
  if (!windows || windows.length === 0) return null;
  return windows
    .filter((w) => !w.relation.startsWith('parent '))
    .sort((a, b) => a.z - b.z)
    .slice(0, PERF_UI_WINDOWS_MAX)
    .map((w) => ({ cls: sanitizeEngineText(w.className, PERF_UI_CLASS_MAX), w: w.width, h: w.height }));
}

export interface DeskCounters {
  presents: number;
  rects: number;
  mpx: number;
  composeMs: number;
  putMs: number;
  drawMs: number;
  uploads: number;
  draws: number;
  whole: number;
  ticks: number;
  idleTicks: number;
  wakes: number;
  sleeps: number;
}
export interface DeskBeacon extends DeskCounters {
  mode: 'gl' | '2d';
  since: (DeskCounters & { seconds: number }) | null;
  /** Issue #1398: the presents of the last 10 s (deskRecent) */ recent10s: DeskRecent;
}
/** Issue #1398: one report of the presenter's cumulative count, at the page's clock (when the page received the Worker's report) */
export interface DeskSample {
  at: number;
  presents: number;
}
/** Issue #1398: the presents of the last 10 s: the count in the window, the seconds the window covers, and the rate (null: under one second, or no report yet) */
export interface DeskRecent {
  seconds: number;
  presents: number;
  presentsPerSec: number | null;
}
/** Issue #1398: the most reports the page keeps (a report comes at most every 100 ms while the presenter presents: about 100 in 10 s) */
export const DESK_HISTORY_MAX = 512;
export interface EngineRunBeacon {
  windowSeconds: number;
  idles: number;
  busyFraction: number;
  busyMsMedian: number;
  busyMsP95: number;
  virtualPerWall: number;
}

/** the presenter's counters as the Worker reports them (engine/protocol.ts 'desk' message; the GL presenter adds drawMs, uploads, draws) in the beacon's units */
export function deskCounters(s: Record<string, unknown> | null | undefined): DeskCounters | null {
  if (!s) return null;
  const n = (k: string): number => (typeof s[k] === 'number' && Number.isFinite(s[k] as number) ? (s[k] as number) : 0);
  const r = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;
  return {
    presents: n('presents'),
    rects: n('rects'),
    mpx: r(n('pixels') / 1e6, 3),
    composeMs: r(n('composeMs'), 1),
    putMs: r(n('putMs'), 1),
    drawMs: r(n('drawMs'), 1),
    uploads: n('uploads'),
    draws: n('draws'),
    whole: n('whole'),
    ticks: n('ticks'),
    idleTicks: n('idleTicks'),
    wakes: n('wakes'),
    sleeps: n('sleeps'),
  };
}
/** Issue #1398: the page's history of the presenter's count: each report the page receives (`add`), kept for the last 10 s and at most DESK_HISTORY_MAX. A count that goes down is a new presenter: the history starts again. */
export class DeskHistory {
  private readonly list: DeskSample[] = [];
  add(at: number, presents: number): void {
    if (!Number.isFinite(presents)) return;
    const last = this.list[this.list.length - 1];
    if (last && presents < last.presents) this.list.length = 0;
    this.list.push({ at, presents });
    // the newest report at or before the window's start stays (the base of the window); the older ones go
    while (this.list.length > 1 && (this.list[1] as DeskSample).at <= at - RECENT_WINDOW_MS) this.list.shift();
    if (this.list.length > DESK_HISTORY_MAX) this.list.splice(0, this.list.length - DESK_HISTORY_MAX);
  }
  get samples(): readonly DeskSample[] {
    return this.list;
  }
}

/**
 * Issue #1398: the presents of the last `windowMs` before `now`, from the reports (the count is a step: it holds from one report to the next). The window starts at the newest report at or before `now - windowMs`;
 * a history that does not reach back that far starts at its first report (the presents before it are not known). presentsPerSec = presents / seconds, rounded to 2 decimals; null under one second (too short for a rate) and when there is no report.
 */
export function deskRecent(samples: readonly DeskSample[], now: number, windowMs = RECENT_WINDOW_MS): DeskRecent {
  const seen = samples.filter((s) => s.at <= now);
  const latest = seen[seen.length - 1];
  if (!latest) return { seconds: 0, presents: 0, presentsPerSec: null };
  const from = now - windowMs;
  const before = seen.filter((s) => s.at <= from).pop();
  const start = before ?? (seen[0] as DeskSample);
  const seconds = Math.round(now - (before ? from : start.at)) / 1000;
  const presents = latest.presents - start.presents;
  return { seconds, presents, presentsPerSec: seconds >= 1 ? Math.round((presents / seconds) * 100) / 100 : null };
}

/** `history`: the page's reports of the presenter's count (DeskHistory.samples); the presents of the last 10 s come from them */
export function deskBeacon(
  now: Record<string, unknown> | null | undefined,
  prev: { stats: Record<string, unknown>; atMs: number } | null,
  atMs: number,
  history: readonly DeskSample[] = [],
): DeskBeacon | null {
  const c = deskCounters(now);
  if (!c) return null;
  const p = prev ? deskCounters(prev.stats) : null;
  const since =
    p && prev
      ? {
          seconds: Math.round((atMs - prev.atMs) / 100) / 10,
          presents: c.presents - p.presents,
          rects: c.rects - p.rects,
          mpx: Math.round((c.mpx - p.mpx) * 1000) / 1000,
          composeMs: Math.round((c.composeMs - p.composeMs) * 10) / 10,
          putMs: Math.round((c.putMs - p.putMs) * 10) / 10,
          drawMs: Math.round((c.drawMs - p.drawMs) * 10) / 10,
          uploads: c.uploads - p.uploads,
          draws: c.draws - p.draws,
          whole: c.whole - p.whole,
          ticks: c.ticks - p.ticks,
          idleTicks: c.idleTicks - p.idleTicks,
          wakes: c.wakes - p.wakes,
          sleeps: c.sleeps - p.sleeps,
        }
      : null;
  return {
    mode: typeof (now as Record<string, unknown>).draws === 'number' ? 'gl' : '2d',
    ...c,
    since,
    recent10s: deskRecent(history, atMs),
  };
}
/** the idle reports of the last `windowMs` before `atMs` (wall ms, performance.timeOrigin based like `at`); `now` is the virtual clock in 100 ns ticks (10,000 per ms) */
export function engineRunBeacon(
  idles: readonly { at: number; busyMs: number | null; now: number }[],
  atMs: number,
  windowMs = 10_000,
): EngineRunBeacon | null {
  const w = idles.filter((x) => x.at >= atMs - windowMs && x.at <= atMs);
  if (w.length < 2) return null;
  const first = w[0] as { at: number; now: number },
    last = w[w.length - 1] as { at: number; now: number };
  const wall = last.at - first.at;
  if (!(wall > 0)) return null;
  const busy = w
    .slice(1)
    .map((x) => x.busyMs)
    .filter((x): x is number => typeof x === 'number' && x >= 0)
    .sort((a, b) => a - b);
  const sum = busy.reduce((a, b) => a + b, 0);
  const q = (f: number): number =>
    busy.length ? (busy[Math.min(busy.length - 1, Math.floor(f * busy.length))] as number) : 0;
  return {
    windowSeconds: Math.round(wall / 100) / 10,
    idles: w.length,
    busyFraction: Math.round((sum / wall) * 1000) / 1000,
    busyMsMedian: Math.round(q(0.5) * 100) / 100,
    busyMsP95: Math.round(q(0.95) * 100) / 100,
    virtualPerWall: Math.round(((last.now - first.now) / 10_000 / wall) * 1000) / 1000,
  };
}

export interface BeaconInput {
  seq: number;
  sid?: string;
  reason: BeaconReason;
  pageMs: number;
  visibility: string | null;
  browser: BrowserInfo;
  bundle: { name: string | null; version: string | null; engineKind: string | null };
  state: string;
  exit: {
    reason: string;
    code: number;
    presents: number;
    message?: string | null;
    /** Issue #1380 */ stop?: EngineStop | null;
    evidence?: string | null;
  } | null;
  error: { what: string; where: string } | null;
  timeline: Record<string, number>;
  updates: { total: number; recent: IntervalStats };
  idles: { total: number; recent: IntervalStats };
  input: InputLatencyStats;
  underruns: number | null;
  /** decision 0175/0211: the audio output's detail (PageAudio.detail()); absent without an audio output */
  audioDetail?: Record<string, unknown> | null;
  /** the engine's wasm memory in bytes as of the last idle report (window.__app.engineMemoryBytes); absent or null before the first idle */
  wasmMemoryBytes?: number | null;
  /** decision 0192 */
  client?: ClientInfo | null;
  display?: DisplaySnapshot | null;
  hz?: HzInfo | null;
  /** decision 0212 */
  guestScreen?: GuestScreenInfo | null;
  /** decision 0216 */
  files?: FilesUsage | null;
  /** Issue #1418 (warns.ts): the engine's counts of the calls answered without a model; absent or null: none */
  warns?: Record<string, number> | null;
  /** decision 0220 */
  assets?: AssetsReport | null;
  /** decision 0240 */
  desk?: DeskBeacon | null;
  engineRun?: EngineRunBeacon | null;
  /** Issue #1364 (uiWindowsOf): absent or null: no window table in the log yet */
  uiWindows?: UiWindow[] | null;
}

/** the `engine.exit` object: the message goes through the same cleaning as when the page chose it (idempotent), so that no caller can send a path or a name by passing a raw string; the stop facts likewise (exitFacts) */
function exitBlock(e: NonNullable<BeaconInput['exit']>): NonNullable<BeaconPayload['engine']['exit']> {
  const message = typeof e.message === 'string' ? sanitizeEngineText(e.message) : '';
  const facts = exitFacts(e.stop ?? null, typeof e.evidence === 'string' ? e.evidence : null);
  return {
    reason: e.reason,
    code: e.code,
    presents: e.presents,
    ...(message !== '' ? { message } : {}),
    ...(facts.stop ? { stop: facts.stop } : {}),
    ...(facts.evidence ? { evidence: facts.evidence } : {}),
  };
}

/**
 * Issue #1380: the stop facts as the beacon carries them. Every text is cleaned here, each at its own length. Together, as JSON, they take at most PERF_EXIT_FACTS_MAX_BYTES bytes: over that, the last "fle: " line goes first, then the
 * evidence (the stop line, the kind and the memory are short; they stay).
 */
export function exitFacts(
  stop: EngineStop | null,
  evidence: string | null,
): { stop: EngineStop | null; evidence: string | null } {
  let s: EngineStop | null =
    stop === null
      ? null
      : {
          lastEngine: stop.lastEngine === null ? null : sanitizeEngineText(stop.lastEngine, PERF_EXIT_LAST_ENGINE_MAX),
          stopLine: sanitizeEngineText(stop.stopLine, PERF_EXIT_STOP_LINE_MAX),
          abortKind: stop.abortKind === null ? null : sanitizeEngineText(stop.abortKind, PERF_EXIT_KIND_MAX),
          memoryBytes: stop.memoryBytes,
        };
  let ev: string | null = evidence === null ? null : sanitizeEngineText(evidence, PERF_EXIT_EVIDENCE_MAX);
  const over = (): boolean => utf8Length(JSON.stringify({ stop: s, evidence: ev })) > PERF_EXIT_FACTS_MAX_BYTES;
  if (over() && s) s = { ...s, lastEngine: null };
  if (over()) ev = null;
  return { stop: s, evidence: ev || null };
}

export function buildBeacon(i: BeaconInput): BeaconPayload {
  const idleMs = i.timeline.idle;
  return {
    v: BEACON_VERSION,
    seq: i.seq,
    sid: i.sid ?? '',
    reason: i.reason,
    pageMs: i.pageMs,
    visibility: i.visibility,
    browser: i.browser,
    bundle: i.bundle,
    engine: { present: 'D', updatesObservable: true, state: i.state, exit: i.exit ? exitBlock(i.exit) : null },
    error: i.error ? { what: i.error.what.slice(0, 400), where: i.error.where.slice(0, 200) } : null,
    timeline: i.timeline,
    startup: {
      firstIdleSeconds: typeof idleMs === 'number' ? idleMs / 1000 : null,
      targetSeconds: TARGETS.startupSeconds,
    },
    ui: {
      updates: { total: i.updates.total, recent10s: i.updates.recent },
      engineIdles: { total: i.idles.total, recent10s: i.idles.recent },
      targetUpdatesPerSecond: TARGETS.updatesPerSecond,
    },
    input: {
      ...i.input,
      targetP95Ms: TARGETS.inputToUpdateP95Ms,
      inputToPresentMsP50: i.input?.eventToRaf?.p50Ms ?? null,
      inputToPresentMsP95: i.input?.eventToRaf?.p95Ms ?? null,
    },
    audio: { underruns: i.underruns, ...(i.audioDetail ? { detail: i.audioDetail } : {}) },
    memory: {
      wasmBytes: i.wasmMemoryBytes ?? null,
      wasmLimitBytes: WASM_MEMORY_LIMIT_BYTES,
      wasmFraction: i.wasmMemoryBytes ? i.wasmMemoryBytes / WASM_MEMORY_LIMIT_BYTES : null,
    },
    client: i.client ?? null,
    display: i.display ?? null,
    hz: i.hz ?? null,
    rafIntervalMsP95: i.display ? i.display.raf.recent10s.p95Ms : null,
    guestScreen: i.guestScreen ?? null,
    ...(i.files ? { files: i.files } : {}),
    warns: i.warns ?? {},
    ...(i.assets ? { assets: i.assets } : {}),
    ...(i.desk ? { desk: i.desk } : {}),
    ...(i.engineRun ? { engineRun: i.engineRun } : {}),
    ...(i.uiWindows ? { uiWindows: i.uiWindows } : {}),
  };
}

/** the JSON text of a beacon, under the server's limit: long strings are cut first, then the measurement of the screen is thinned out (its histograms and the second windows), and as a last resort the timeline's details and the user agent are dropped */
export function beaconText(p: BeaconPayload, max = PERF_MAX_BODY - 512): string {
  let s = JSON.stringify(p);
  if (s.length <= max) return s;
  s = JSON.stringify({
    ...p,
    browser: {
      ...p.browser,
      userAgent: p.browser.userAgent.slice(0, 80),
      webglRenderer: p.browser.webglRenderer?.slice(0, 60) ?? null,
    },
    error: p.error ? { what: p.error.what.slice(0, 100), where: p.error.where.slice(0, 60) } : null,
  });
  if (s.length <= max) return s;
  const thin = p.display
    ? {
        ...p.display,
        raf: {
          ...p.display.raf,
          sinceIdle: null,
          total: { ...p.display.raf.total, bins: [] },
          recent10s: { ...p.display.raf.recent10s, bins: [] },
        },
        canvas: p.display.canvas ? { ...p.display.canvas, sinceIdle: null } : null,
      }
    : null;
  s = JSON.stringify({
    ...p,
    display: thin,
    browser: {
      ...p.browser,
      userAgent: p.browser.userAgent.slice(0, 80),
      webglRenderer: p.browser.webglRenderer?.slice(0, 60) ?? null,
    },
    error: p.error ? { what: p.error.what.slice(0, 100), where: p.error.where.slice(0, 60) } : null,
  });
  if (s.length <= max) return s;
  const lean = {
    ...p,
    display: thin,
    timeline: {},
    input: {
      ...p.input,
      eventToRaf: { ...p.input.eventToRaf, lastMs: p.input.eventToRaf.lastMs.slice(-5) },
      listenerToPut: { ...p.input.listenerToPut, lastMs: p.input.listenerToPut.lastMs.slice(-5) },
      lateVisible: p.input.lateVisible
        ? { ...p.input.lateVisible, lastMs: p.input.lateVisible.lastMs.slice(-5) }
        : null,
      eventToRafWithLate: p.input.eventToRafWithLate
        ? { ...p.input.eventToRafWithLate, lastMs: p.input.eventToRafWithLate.lastMs.slice(-5) }
        : null,
    },
    error: null,
  };
  s = JSON.stringify(lean);
  if (s.length <= max) return s;
  // Issue #1380: the last stage: the engine's stop facts (engine.exit.stop, engine.exit.evidence, about 1.2 KB at most) go, so that the record stays under the server's limit
  return JSON.stringify({ ...lean, engine: { ...p.engine, exit: exitWithoutFacts(p.engine.exit) } });
}

/** Issue #1380: the `engine.exit` block without its stop facts (the last stage of beaconText) */
function exitWithoutFacts(e: BeaconPayload['engine']['exit']): BeaconPayload['engine']['exit'] {
  if (!e) return e;
  return {
    reason: e.reason,
    code: e.code,
    presents: e.presents,
    ...(e.message !== undefined ? { message: e.message } : {}),
  };
}

export interface SendResult {
  ok: boolean;
  status: number | null;
  stored: boolean | null;
  note: string;
}

/** POST the beacon to this origin. Never throws: a server that refuses it, or none, is a result. */
export async function postBeacon(text: string, fetchImpl: typeof fetch = fetch): Promise<SendResult> {
  try {
    const res = await fetchImpl(PERF_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: text.length < 60_000,
    });
    const stored = res.headers.get(PERF_STORED_HEADER);
    return {
      ok: res.ok,
      status: res.status,
      stored: stored === 'yes' ? true : stored === 'no' ? false : null,
      note: res.ok
        ? stored === 'yes'
          ? 'stored by the server'
          : 'accepted, not stored by this server'
        : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { ok: false, status: null, stored: null, note: `request failed: ${String((e as Error)?.message ?? e)}` };
  }
}

export interface SchedulerDeps {
  send(reason: BeaconReason): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  periodMs?: number;
  maxPeriodic?: number;
}

/** when beacons go out: the first at the first idle, then every period while the engine runs (up to maxPeriodic), and one when it ends */
export class BeaconScheduler {
  private handle: unknown = null;
  private firstSent = false;
  private terminalSent = false;
  private periodic = 0;
  private readonly period: number;
  private readonly maxPeriodic: number;
  private readonly deps: SchedulerDeps;
  constructor(deps: SchedulerDeps) {
    this.deps = deps;
    this.period = deps.periodMs ?? BEACON_PERIOD_MS;
    this.maxPeriodic = deps.maxPeriodic ?? BEACON_MAX_PERIODIC;
  }
  get sentPeriodic(): number {
    return this.periodic;
  }
  get running(): boolean {
    return this.handle !== null;
  }

  firstIdle(): void {
    if (this.firstSent || this.terminalSent) return;
    this.firstSent = true;
    this.deps.send('first-idle');
    this.arm();
  }

  /** the engine ended or the page failed: one last beacon (the first of 'exit' / 'error'), and no more periodic ones */
  end(reason: 'exit' | 'error'): void {
    this.stop();
    if (this.terminalSent) return;
    this.terminalSent = true;
    this.firstSent = true;
    this.deps.send(reason);
  }

  stop(): void {
    if (this.handle !== null) {
      this.deps.clearTimer(this.handle);
      this.handle = null;
    }
  }

  private arm(): void {
    if (this.periodic >= this.maxPeriodic) return;
    this.handle = this.deps.setTimer(() => {
      this.handle = null;
      if (this.terminalSent || this.periodic >= this.maxPeriodic) return;
      this.periodic++;
      this.deps.send('periodic');
      this.arm();
    }, this.period);
  }
}
