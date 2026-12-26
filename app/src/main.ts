// Page entry: loads the bundle (/assets/manifest.json), shows the start-up stages, progress and errors, starts the engine Worker and shows the engine's desktop on its one canvas. The page has no URL parameters (decision 0243).
import './style.css';
import { attachDesktopInput } from './input/pointer.ts';
import { attachDesktopDrop } from './input/drop.ts';
import { DetachedDesktop } from './engine/detached-window.ts';
import type { DetachedWindowInfo } from './engine/detached-report.ts';
import { suppressContextMenu } from './input/context-menu.ts';
import { describeRaw, IN, type RawInput } from './input/events.ts';
import { createLazyTaskbarButton, TaskbarRestore } from './ui/taskbar.ts';
import {
  fetchAsset,
  fetchManifest,
  hashModeOfThisBrowser,
  loadPack,
  loadWasm,
  LoadError,
  type LoadedPack,
  type Progress,
  type StoredFile,
} from './bundle/loader.ts';
import { hashLazyStoredCopy } from './bundle/lazy-cache-hash.ts';
import { sha256Hex } from './bundle/sha256.ts';
import type { EngineOptions, Manifest } from './bundle/manifest.ts';
import { EngineClient, engineFaultPlan, type ExitInfo } from './engine/client.ts';
import {
  asksBeforeLeaving,
  leaveGuard,
  ProjectEdits,
  projectWritten,
  stateAfterFirstPixel,
  takeSessionLock,
} from './engine/start-state.ts';
import {
  applyHz,
  HZ_DEFAULT,
  hzEnv,
  hzUpdate,
  measureFrameRate,
  measureStartHz,
  type FrameHost,
  type HzMeasurement,
  type StartPage,
} from './engine/hz.ts';
import {
  blockingMissing,
  describeMissing,
  detectFeatures,
  SHARED_MEMORY_FEATURE,
  type FeatureReport,
} from './engine/features.ts';
import { engineLogSince, matchStopNotes, summarizeEngineLog, type EngineLogSummary } from './engine/engine-log.ts';
import type { AppView } from './engine/appview.ts';
import type { HostFileStats } from './engine/hostfiles.ts';
import { idleRecord, type IdleRecord } from './engine/idle-record.ts';
import type { FromWorker, GuestTextBest, GuestTextNear } from './engine/protocol.ts';
import { type CursorChoice, type CursorPictureState, cursorCss, receiveCursorPicture } from './ui/cursor.ts';
import { base64Of, pngDataUrl } from './ui/png.ts';
import { DesktopView } from './ui/desktop.ts';
import { engineState, type EngineClockState } from './ui/engine-status.ts';
import { LatencyTracker, type InputMeta } from './ui/latency.ts';
import { stopLines } from './ui/stop-message.ts';
import { Timeline, type StageId } from './ui/phases.ts';
import { ProgressView } from './ui/progress.ts';
import { LoadingModal } from './ui/loading-modal.ts';
import {
  chooseGuestScreen,
  drawScale,
  guestDisplayScale,
  restartNeeded,
  RoomDebouncer,
  screenEnv,
  SCREEN_DEFAULT,
  type GuestScreenInfo,
  type Room,
} from './ui/screen-fit.ts';
import { collectBrowserInfo, collectClientInfo, webglRenderer, type BrowserInfo } from './perf/browser-info.ts';
import {
  ClientErrorReporter,
  installPageErrorReports,
  isUnexpectedEngineStop,
  postClientError,
  WHERE_ENGINE_STOP_UNEXPECTED,
} from './perf/client-error-reporter.ts';
import type { ClientErrorBrowser, ClientErrorEngineStop } from '../shared/client-error.ts';
import {
  FailureReporter,
  detectCapabilities,
  installFailureWatch,
  postFailure,
  type FailureKind,
} from './perf/failure-beacon.ts';
import {
  BeaconScheduler,
  beaconText,
  buildBeacon,
  deskBeacon,
  DeskHistory,
  engineRunBeacon,
  postBeacon,
  uiWindowsOf,
  type BeaconPayload,
  type BeaconReason,
  type SendResult,
} from './perf/beacon.ts';
import { BURST_PERIOD_MS, DisplayMonitor, hzFit, type DisplaySnapshot, type HzInfo } from './perf/display.ts';
import { FPS_SAMPLE_MS, sampledFrameRate } from './engine/raf-frame-rate.ts';
import { browserDisplayHost } from './perf/display-host.ts';
import { engineExitMessage, engineStopFacts, type EngineStop } from './perf/exit-message.ts';
import { warnsOf } from './perf/warns.ts';
import { inputLatencyStats, PerfRecorder } from './perf/stats.ts';
import { installAudio } from './audio/install.ts';
import { FileDialogView, SavedFilesView } from './ui/filedlg.ts';
import { PageClipboard, type ClipboardState } from './engine/clipboard.ts';
import { WebMidi, type MidiNavigatorLike } from './audio/web-midi.ts';
import type { FileDlgRequest } from './engine/filedlg.ts';
import { filesUsage } from './files/usage.ts';
import { EngineFiles } from './files/engine-dialog.ts';
import { checkPersistentStorage, type StorageGateResult } from './engine/persist-check.ts';
import { AssetStore, entryName } from './bundle/assetstore.ts';
import { isSafeExternalUrl } from './engine/open-url.ts';
import {
  AssetsRecorder,
  assetLines,
  resourceLookupFromPerformance,
  type AssetsReport,
} from './bundle/assets-report.ts';
import type { AssetRef, LazyRef } from './bundle/manifest.ts';
import { downloadLazy, downloadOneLazy, type LazyDownload, type LazyResult } from './bundle/lazy.ts';
import { startEngineWithLazy } from './bundle/lazy-start.ts';
import {
  LAZY_FAILED,
  LAZY_READY,
  LazyFileFeed,
  lazyStateOf,
  makeLazyShared,
  rearmLazySlot,
  type LazyFileMeta,
  type LazyShared,
} from './engine/lazy-file.ts';
import type { LazyByteReply, LazyByteRequest } from './engine/worker-lazy-bytes.ts';
import { WebView2Face } from './ui/webview2-surface.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const manifestUrl = '/assets/manifest.json';
const hzFrames: FrameHost = {
  frame: (cb) => {
    requestAnimationFrame(cb);
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
const startPage: StartPage = {
  hidden: () => document.hidden,
  whenVisible: () =>
    new Promise((resolve) => {
      const shown = (): void => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', shown);
        resolve();
      };
      document.addEventListener('visibilitychange', shown);
    }),
};
// decision 0175/0211: the AudioWorklet output is always on; it wraps the Worker constructor, so it must run before the engine client makes the Worker.
const audio = installAudio();

type AppState = 'idle' | 'loading' | 'loaded' | 'running' | 'engine-idle' | 'restarting' | 'exited' | 'error';
interface AppApi {
  state: AppState;
  statusText: string;
  manifest: Manifest | null;
  /** the manifest's engine.kind once it is loaded, else null */
  engineKind: string | null;
  exit: ExitInfo | null;
  error: { what: string; where: string } | null;
  /** instants of the start-up in ms since the navigation started (performance.now() of the page): manifest_loaded, download_start, download_done, compile_done, worker_ready, engine_start, main_start, first_pixel, exit ... */
  timeline: Record<string, number>;
  /** what the Worker attached to its marks (wasm_instantiated: memoryBytes, files_ready: file counts and bytes, worker_done: memoryBytes ...) */
  details: Record<string, Record<string, unknown>>;
  features: FeatureReport | null;
  /** Result of the pre-boot persistent OPFS storage gate (null until checked) */
  storageGate: StorageGateResult | null;
  /** decision 0220: where the start-up assets came from and where the time went, as the beacon carries it; null before the downloads began */
  assetsReport(): AssetsReport | null;
  /** Issue #1314: the lazy files (manifest.lazy) as their downloads ended, in the order they ended: verified or failed (empty until the first one ends) */
  lazy: LazyResult[];
  /** Issue #1341: the engine's reads of a real module's image (its line image-read: on the engine's stderr), in the order they happened: the file name, whether the guest asked for it, and the time (ms since the navigation) */
  imageReads: { name: string; requested: boolean; atMs: number }[];
  /** what the engine's printed lines say (stop message, windows, threads, surface reports); filled when the engine has exited */
  summary: EngineLogSummary | null;
  engineLog(): string[];
  /** the number of engine lines printed so far (positions for engineLogSince) */
  engineCount(): number;
  /** the engine's lines from position `from` on, and how many lines before `from` engineLog() no longer keeps (lost) */
  engineLogSince(from: number): { lines: string[]; lost: number };
  pageLog(): string[];
  /** decision 0199 / 0223: what document.title says and where it comes from (the title of the foreground window as the Worker reports it, else the page's own title) */
  pageTitle(): PageTitle;
  whenExited(): Promise<ExitInfo>;
  /** how many input events the page has sent to the engine Worker (decision 0141) */
  inputEvents: number;
  /** last guest screen coordinate sent for pointer input, or null */
  pointer: { x: number; y: number } | null;
  /** description of the most recent user input sent to the engine, or null */
  lastInputDesc: string | null;
  /** the input events with their latencies (page -> engine injection -> engine idle again -> frame drawn) */
  latency: LatencyTracker;
  /** the CSS cursor the desktop shows and why */
  cursor: CursorChoice;
  /** #1390: the cursors the engine reported that the page could not show as they are: the standard cursors with no CSS equivalent (name, value, how many times it was reported), the cursors the guest made itself (how many times) and the handles with no identity (how many times) */
  cursorRecord: { unmapped: { name: string; value: number; count: number }[]; made: number; unresolved: number };
  /** what the status line says now */
  engineStatus(): ReturnType<typeof engineState>;
  /** what the engine did with the input (the Worker's counters of the last idle) */
  driverStats: unknown;
  /** the last time the picture changed (for the stop message) */
  lastChanged: { at: number } | null;
  /** every idle the engine reported: when (ms, performance.timeOrigin based), how long it had computed since it was last resumed, its virtual clock and next deadline in ticks, and (with guest memory) the View FPS and CPU Load values (idle-record.ts) */
  idles: IdleRecord[];
  /** decision 0170: the size of the engine's wasm memory (bytes) as of the last idle report; null before the first. It only grows: a steady climb during playback is the engine's own allocation */
  engineMemoryBytes: number | null;
  /** decision 0221: what the engine has asked of its host files (open / stat / read counts and bytes; null: an old-format bundle) */
  hostFiles: HostFileStats | null;
  /** decision 0170: the running hash of every idle's (number, virtual clock, next deadline) at every 500th idle, by idle number */
  idleTrace: Record<number, number>;
  /** decision 0175/0211: the audio output, null when the browser lacks it */
  audio: typeof audio;
  /** decision 0182: the refresh rate the page measured and put into the engine's environment (`hz`; null: nothing, the engine runs at its own 60 Hz) */
  hz: { hz: number | null; measurement: HzMeasurement | null; warning: string | null };
  /** decision 0212: the guest's screen. `asked` is what the page put into the engine's environment (null: nothing, the engine's own 1920x1080); `reported` is what the engine says it uses (ss_av_poll: screen_w, screen_h; null until the first
   *  report, {0,0} from a build that does not report it); `guest` is what the desktop is drawn for now; `room` the room measured at the last layout */
  screen: {
    engineFollows: boolean | null;
    resizes: { room: Room; guest: { width: number; height: number }; sent: boolean; at: number }[];
    asked: { width: number; height: number; env: Record<string, string> } | null;
    reported: { width: number; height: number } | null;
    guest: { width: number; height: number };
    room: Room | null;
    scale: number | null;
    dpr: number;
    notes: string[];
  };
  /** decision 0193: the page's answers to the engine's file dialogs (no file names) and the files the engine wrote (Save dialog targets) */
  fileDlg: {
    readonly open: boolean;
    readonly history: FileDialogView['history'];
    /** for the record of decision 0193: whether the page had a transient user activation (navigator.userActivation.isActive) and how long ago the page's last trusted pointer or key event was, when each engine request arrived */ readonly requests: {
      id: number;
      save: boolean;
      at: number;
      activationActive: boolean | null;
      msSinceInput: number | null;
      /** what the engine asked (its own strings: types, title, folder, suggested name) */ request: FileDlgRequest;
    }[];
  };
  saved: SavedFilesView['files'];
  /** the bytes of a file the engine wrote and the person placed in the file window (its `opfsPath` in `saved`); a test aid: the list keeps no bytes */
  readSaved(opfsPath: string): Promise<ArrayBuffer>;
  /** #1389: the page's clipboard (the engine's Copy and Paste with the operating system's clipboard): the browser's permission states, the calls and the reason last shown */
  clipboard: ClipboardState;
  /** decision 0223: the desktop presenter's counters (as of its last report), and the SHA-256 of the desktop canvas read back in the Worker */
  deskStats: unknown;
  displayFrameTimes: number[];
  readbackDesk(): Promise<{ width: number; height: number; sha256: string }>;
  /** a test aid (any display method): the compositor's whole picture as the window table is now, as a SHA-256 / as base64 of its R, G, B, A bytes */
  deskDumpHash(): Promise<{ width: number; height: number; sha256: string }>;
  deskDumpBase64(peek?: boolean): Promise<{ windows: string; width: number; height: number; base64: string }>;
  /** Issue #1376 (a test aid): the windows painted over the WebView2 face, l, t, r, b each, in the guest's pixels on the guest's screen (the face's bounds' space); [] when none */
  webview2Front(): number[];
  /** Issue #1597 (a test aid): the guest windows taken off their parent, as the engine last reported them (guest pixels; a detached window is not in the desktop's window table) */
  detachedWindows(): DetachedWindowInfo[];
  /** ss-interp fallback telemetry snapshot from the engine worker */
  interpStats(): Promise<{ calls: number; insns: number; top: { va: string; calls: number; insns: number }[] } | null>;
  /** UTF-16 caption read from the guest's View FPS control, or null when it is not showing FPS. */
  guestFrameRate: string | null;
  /** the top bar's CPU Load caption ("N%", the gauge's ValueText from the CPU Load History's newest sample), or null when the field shows none */
  guestCpuLoad: string | null;
  /** #1358 (a test aid, the measurement only calls it): the text the engine's memory holds for the markers, read without writing it (ASCII and UTF-16LE); radius > 0 also lists the printable runs near each place (of at least minRun characters, 2 by default) */
  guestText(
    markers: string[],
    radius?: number,
    minRun?: number,
  ): Promise<{ memBytes: number; best: GuestTextBest | null; near: GuestTextNear[] }>;
  /** C-6 (#1310, a test aid): the engine's window-API trace (window-api: lines in engineLog()) on or off; off at the start */
  windowApiTrace(on: boolean): void;
  /** a test aid (tools/e2e r24): the refresh rate put into the engine now, as a screen change puts it (the engine's next idle; once the guest has taken its rate the pace stays as it was given) */
  setHz(hz: number): void;
  /** decision 0272: the restore button of a minimized window (the Worker reports the window; a build without the engine's taskbar entry never does) */
  taskbar: TaskbarRestore;
  stop(): void;
  /** Issue #1385: the engine is asked to close the FL main window now (the page's pagehide does this too; a test aid calls it to time the exit) */
  exitRequest(): void;
  /** the measurement beacon (decision 0152): what the page measures about its own speed and sends to POST /__perf of this origin */
  perf: {
    recorder: PerfRecorder;
    /** the beacon as it would be made now (does not send it, does not use up a sequence number) */
    snapshot(reason?: BeaconReason): BeaconPayload;
    /** sends a beacon now (the scheduled ones go out by themselves); resolves with the server's answer */
    sendNow(reason: BeaconReason): Promise<SendResult>;
    sent: number;
    accepted: number;
    stored: number;
    /** after the first HTTP refusal (4xx / 5xx) no more beacons are sent: the reason (null: sending) */
    disabled: string | null;
    /** decision 0192: the screen meter (requestAnimationFrame, canvas draws, long tasks, event timing) */
    display: DisplayMonitor;
    /** the screen measurement as the beacon would carry it now (does not send anything) */
    displaySnapshot(): DisplaySnapshot;
    /** the engine's rate against the screen's rAF rate, as the beacon would carry it now */
    hzInfo(): HzInfo;
    history: { seq: number; reason: BeaconReason; bytes: number; result: SendResult }[];
  };
}
declare global {
  interface Window {
    __app?: AppApi;
  }
}

const view = new DesktopView($('desktop'));
// decision 0193 / 0216 (opfs1) / Issue #1519: the engine's Open, Save and folder dialogs are answered by the person in the page's file manager window (OPFS, files/engine-dialog.ts), never by the browser's own chooser; the answer goes to the Worker, never to a server
const engineFiles = new EngineFiles((kind, text) => addLog(kind, text));
const fileDlgView = new FileDialogView($('filedlg'), {
  answer: (id, answer) => client.answerFileDlg(id, answer),
  closed: () => $('desktop').focus({ preventScroll: true }),
  log: (kind, text) => addLog(kind, text),
  select: engineFiles.select,
});
const savedView = new SavedFilesView();
const pageLogLines: string[] = [];
const PAGE_LOG_LIMIT = 5000;
const addLog = (level: string, text: string): void => {
  pageLogLines.push(`[${level}] ${text}`);
  if (pageLogLines.length > PAGE_LOG_LIMIT) pageLogLines.splice(0, pageLogLines.length - PAGE_LOG_LIMIT);
};
const timeline = new Timeline();
// Issue #1520 / Crucible M2: start-up downloads in the modal removed just before the engine starts
const START_ASSETS = ['engine wasm', 'seed pack', 'DLL pack'];
const loading = new LoadingModal($('loading-modal'), new ProgressView($('progress'), START_ASSETS));
const engineLogLines: string[] = [];
/** every engine line the page has received, including the ones engineLogLines no longer keeps */
let engineLogTotal = 0;
const ENGINE_LOG_LIMIT = 50000;
const addEngineLog = (stream: 'out' | 'err', lines: readonly string[]): void => {
  for (const l of lines) engineLogLines.push(stream === 'err' ? `[err] ${l}` : l);
  engineLogTotal += lines.length;
  if (engineLogLines.length > ENGINE_LOG_LIMIT) engineLogLines.splice(0, engineLogLines.length - ENGINE_LOG_LIMIT);
};
let failedStage: StageId | null = null;
let cycleLast: number | null = null;
let cycleLastN = 0;
let endRequested = false;
/** the page ended the engine after a fatal error it reported (WEB-10): its stop is the page's own, but the run is shown as failed, not as ended from the page */
let faultEnded = false;
/** the page asked the engine to exit (window.__app.exitRequest): the stop that follows is the page's own, not an error (L-129) */
let exitRequested = false;
/** Cancels the current navigation's graceful reload state, if any. */
let cancelPendingReload: (() => void) | null = null;
/** the page is being left (pagehide): the engine's stop that follows is the page's own, not an error (L-129) */
let pageLeft = false;
let errorEl: HTMLDivElement | null = null;
let exitEl: HTMLDivElement | null = null;

/** C-6 (#1310) / #1347: the window-API trace asked for (on, or off); the engine's start takes it, so the trace covers the start-up too */
let apiTraceWanted = false;
// #1389: the engine's Copy and Paste reach the operating system's clipboard through the page (clipboard.ts); #1482: through the Clipboard API only
const pageClipboard = new PageClipboard();
pageClipboard.attach(window);
void pageClipboard.start();
// #1482: the browser's own context menu never shows on the page (context-menu.ts)
suppressContextMenu(document);
const app: AppApi = {
  assetsReport: () => assetsNow(),
  state: 'idle',
  statusText: 'starting',
  manifest: null,
  engineKind: null,
  exit: null,
  error: null,
  timeline: {},
  details: {},
  features: null,
  storageGate: null,
  summary: null,
  lazy: [],
  imageReads: [],
  inputEvents: 0,
  pointer: null,
  lastInputDesc: null,
  latency: new LatencyTracker(400, { framesAreChanges: false }),
  cursor: { css: 'default', why: 'not asked yet' },
  cursorRecord: { unmapped: [], made: 0, unresolved: 0 },
  driverStats: null,
  engineMemoryBytes: null,
  hostFiles: null,
  idleTrace: {},
  idles: [],
  lastChanged: null,
  hz: { hz: null, measurement: null, warning: null },
  screen: {
    engineFollows: null,
    resizes: [],
    asked: null,
    reported: null,
    guest: { width: SCREEN_DEFAULT.width, height: SCREEN_DEFAULT.height },
    room: null,
    scale: null,
    dpr: window.devicePixelRatio || 1,
    notes: [],
  },
  engineLog: () => engineLogLines,
  engineCount: () => engineLogTotal,
  engineLogSince: (from) => engineLogSince(engineLogLines, engineLogTotal, from),
  pageLog: () => pageLogLines,
  webview2Front: () => face.frontRects(),
  detachedWindows: () => detachedDesktop.windows(),
  interpStats: () => client.interpStats(),
  engineStatus: () => engineState(clock, performance.timeOrigin + performance.now()),
  audio,
  fileDlg: {
    get open() {
      return fileDlgView.open;
    },
    history: fileDlgView.history,
    requests: [],
  },
  saved: savedView.files,
  readSaved: (opfsPath) => engineFiles.readCopy(opfsPath),
  clipboard: pageClipboard.state,
  taskbar: null as unknown as TaskbarRestore,
  deskStats: null,
  displayFrameTimes: [],
  readbackDesk: () => client.readback('desk'),
  deskDumpHash: async () => {
    const d = await client.deskDump();
    return { width: d.width, height: d.height, sha256: await sha256Hex(new Uint8Array(d.data)) };
  },
  guestFrameRate: null,
  guestCpuLoad: null,
  guestText: (markers, radius = 0, minRun) => client.guestText(markers, radius, minRun),
  deskDumpBase64: async (peek = false) => {
    const d = await client.deskDump(peek);
    let s = '';
    const u = new Uint8Array(d.data);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return { windows: d.windows, width: d.width, height: d.height, base64: btoa(s) };
  },
  windowApiTrace: (on) => {
    apiTraceWanted = on;
    client.windowApiTrace(on);
  },
  setHz: (hz) => client.setHz(hz),
  perf: null as unknown as AppApi['perf'],
  pageTitle: () => deskTitle(baseTitle),
  whenExited: () => client.whenExited(),
  stop: () => {
    endRequested = true;
    syncLeaveGuard();
    client.stop();
  },
  exitRequest: () => {
    exitRequested = true;
    syncLeaveGuard();
    client.exitRequest();
  },
};
// WEB-18: the descriptor is fixed, so no script on the page can replace or redefine the telemetry object
Object.defineProperty(window, '__app', { value: app, writable: false, configurable: false, enumerable: false });
// Issue #1385: a page that is left (a reload, a close) asks FL to close, so that the files FL keeps open (a saved project) are closed and kept. pagehide only: visibilitychange also fires when the
// person switches to another tab, and FL must not close then.
window.addEventListener('pagehide', () => {
  pageLeft = true;
  detachedDesktop.close();
  client.exitRequest();
});
// WEB-05: a person who leaves the page with unsaved changes in the running engine is asked first (the browser's own question). The listener exists only while that holds (leaveGuard).
// The page's own stop (stop, exitRequest) and a restart lift it, so a reload of a test or a close that the page asked for is not held back.
const setLeaveGuard = leaveGuard(window);
function syncLeaveGuard(): void {
  const running = clock.startedAt !== null && clock.ended === null && app.error === null;
  setLeaveGuard(
    asksBeforeLeaving({
      running,
      unsaved: projectEdits.unsaved,
      ending: endRequested || exitRequested || cancelPendingReload !== null,
    }),
  );
}
/** WEB-05: only a save of a project file (a .flp, not a template) can clear the edits it covers */
function projectSaved(guestPath: string, revision: number): void {
  projectWritten(projectEdits, guestPath, revision);
  syncLeaveGuard();
}

// decision 0223: the title of the foreground window as the Worker reported it (the page knows no window); the page's own title until there is one
let osTitle = '';
/** the one picture the Worker shows is the only 'window' the latency tracker is told about */
const DESKTOP = 0;
interface PageTitle {
  title: string;
  source: 'engine' | 'base';
  why: string;
  lid: number | null;
}
function deskTitle(base: string): PageTitle {
  if (osTitle === '')
    return { title: base, source: 'base', why: 'the engine has reported no foreground window title yet', lid: null };
  return { title: osTitle, source: 'engine', why: 'the title of the foreground window', lid: null };
}
// decision 0199: the page's own title until the real engine has a visible main window; from then on document.title is that window's title (written only when it changed)
let baseTitle = document.title;
function syncPageTitle(): void {
  const t = app.pageTitle().title;
  if (document.title !== t) document.title = t;
}

function setState(s: AppState, text: string): void {
  app.state = s;
  app.statusText = text;
}

// decision 0220: the loader's per-asset facts (recorder), the browser's resource timing for the network-path assets, and the stored copy (OPFS) with its clean-up
let assetsRecorder: AssetsRecorder | null = null;
const resourceLookup = resourceLookupFromPerformance();
function assetsNow(): AssetsReport | null {
  return assetsRecorder ? assetsRecorder.report(resourceLookup) : null;
}

function stamp(name: string, at = performance.now()): void {
  timeline.mark(name, at);
  app.timeline = timeline.toJSON();
}

/** the page stops and says why in its error note; nothing is reported (showError does that for a failure) */
function showStopNote(what: string, where: string, stage: StageId | null): void {
  app.error = { what, where };
  clock.error = true;
  syncLeaveGuard();
  failedStage = stage ?? failedStage ?? 'download';
  stamp('error');
  setState('error', 'failed');
  loading.close(); // the error note is the one to see: the modal of the downloads does not cover it
  if (exitEl) {
    exitEl.remove();
    exitEl = null;
  }
  if (!errorEl) {
    errorEl = document.createElement('div');
    errorEl.id = 'error';
    errorEl.setAttribute('role', 'alert');
    $('stage').prepend(errorEl);
  }
  errorEl.replaceChildren();
  const w = document.createElement('div');
  w.textContent = what;
  const wh = document.createElement('span');
  wh.className = 'where';
  wh.textContent = `where: ${where}`;
  errorEl.append(w, wh);
  addLog('error', `${what} [${where}]`);
}
function showError(
  what: string,
  where: string,
  stage: StageId | null = null,
  kind: FailureKind = 'boot-exception',
  extra: { stack?: string; engineStop?: ClientErrorEngineStop | null; plugin?: string | null } = {},
): void {
  showStopNote(what, where, stage);
  beacons.end('error');
  void failures.report(kind, { stage: stage ?? failedStage, where, message: what }); // decision 0257: the small report of the failure, apart from the big beacon
  clientErrors.report({
    kind,
    message: what,
    where,
    stage: stage ?? failedStage,
    stack: extra.stack ?? null,
    engineStop: extra.engineStop ?? null,
    plugin: extra.plugin ?? null,
  }); // L-129: the same failure for the bridge, with its stack and the engine's stop facts
}

// ---- display: CSS size of the desktop (the room); the engine's clock state; the input ----
/** decision 0212: the room for the screen, in CSS pixels: the stage */
function measureRoom(): Room {
  const r = $('stage').getBoundingClientRect();
  return { width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 };
}
function applyDisplay(): void {
  const dpr = window.devicePixelRatio || 1;
  // the desktop fills the stage: the scale is the room over the guest's screen (1 / device pixel ratio when the guest has exactly the device pixels of the room, C-1)
  const room = measureRoom(),
    g = app.screen.guest;
  app.screen.room = room;
  // when the engine uses the size the page asked for, a guest pixel is exactly one device pixel; else the screen is fitted into the room
  const asked = app.screen.asked,
    honoured = asked !== null && asked.width === g.width && asked.height === g.height;
  const d = drawScale(g, room, honoured);
  const scale = Math.max(0.05, d.scale);
  app.screen.scale = scale;
  app.screen.dpr = dpr;
  view.setScreen(g.width, g.height);
  view.setScale(scale);
}
// Issue #1481: the page is the guest's screen and nothing else (the header, the monitor panel and the notes are hidden in index.html; the stage fills the window)
document.body.classList.add('screen-fit');
// Issue #1362: the Browser panel's WebView2 face (ui/webview2-surface.ts). Its document is the bundle's lazy file that Navigate names: the bytes come once the download has arrived
// the lazy documents by path: their slot in the shared state table, and the stored copy they are read from (set at boot). Read on demand from OPFS, nothing is kept
const lazyDocs = new Map<string, { slot: number; file: () => Promise<StoredFile | null> }>();
let lazyDocStates: Int32Array | null = null;
// the byte server's Worker (Issue #1815): kept referenced for the life of the page
let lazyByteWorker: Worker | null = null;
let lazyFetchOne: ((path: string) => Promise<LazyResult> | null) | null = null;
let pendingFirstIdle: (() => void) | null = null;
// the requests the page makes of the byte server (Issue #2160: a hand-over of memory bytes, a read of a file that has no stored copy); each is answered by its id
const lazyByteReplies = new Map<number, (r: LazyByteReply) => void>();
let lazyByteSeq = 0;
function askLazyByteWorker(
  req: (id: number) => LazyByteRequest,
  transfer: Transferable[] = [],
): Promise<LazyByteReply> {
  const w = lazyByteWorker;
  if (!w) return Promise.reject(new Error('the lazy byte server is not running'));
  const id = ++lazyByteSeq;
  return new Promise((resolve) => {
    lazyByteReplies.set(id, resolve);
    w.postMessage(req(id), transfer);
  });
}
/** A-04: the engine has ended (or never started): the audio output (its AudioContext and timers) and the lazy byte server are let go */
function releaseEngineResources(): void {
  audio?.close();
  lazyByteWorker?.terminate();
  lazyByteWorker = null;
  // a request the byte server will not answer is failed now (its caller would otherwise wait for it for ever)
  for (const [id, resolve] of lazyByteReplies) resolve({ type: 'read-failed', id });
  lazyByteReplies.clear();
}
function runPendingFirstIdle(): void {
  const fn = pendingFirstIdle;
  pendingFirstIdle = null;
  fn?.();
}
async function lazyResource(path: string): Promise<Uint8Array | null> {
  const d = lazyDocs.get(path);
  if (!d || !lazyDocStates) return null;
  rearmLazySlot(lazyDocStates, d.slot); // a download that failed is asked for again (Issue #2160)
  void lazyFetchOne?.(path);
  for (let i = 0; i < 600; i++) {
    const v = lazyStateOf(Atomics.load(lazyDocStates, d.slot));
    if (v === LAZY_READY) {
      try {
        const f = await d.file();
        if (f) return new Uint8Array(await f.arrayBuffer());
        // no stored copy (its bytes were kept by the byte server, Issue #2160): the byte server answers with them
        const r = await askLazyByteWorker((id) => ({ type: 'read', id, slot: d.slot }));
        return r.type === 'read-ok' ? new Uint8Array(r.bytes) : null;
      } catch {
        return null;
      }
    }
    if (v === LAZY_FAILED) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}
// External browser bridge: opens a validated http(s):// URL in a new tab (L-106: zero custom UI / zero fallback banner).
function openExternalUrl(raw: string): void {
  const safe = isSafeExternalUrl(raw);
  if (safe === null) {
    addLog('warn', `blocked unsafe external URL request: ${raw.slice(0, 120)}`);
    return;
  }
  const popup = window.open(safe, '_blank');
  if (popup) {
    try {
      popup.opener = null;
    } catch {
      /* cross-origin opener isolation already active */
    }
    addLog('info', `opened external URL in browser: ${safe}`);
    return;
  }
  addLog('warn', `popup blocked when opening external URL: ${safe}`);
}

const face = new WebView2Face(view.root, {
  scale: () => view.currentScale,
  resource: lazyResource,
  loaded: (id) => client.webview2Loaded(id),
  posted: (json) => client.webview2Message(json),
  reply: (id, kind, seq, payload) => client.webview2Reply(id, kind, seq, payload),
  openExternal: (url) => openExternalUrl(url),
  log: addLog,
});
view.onLayoutChange(() => {
  applyDisplay();
  face.relayout();
});
window.addEventListener('resize', applyDisplay);
// decision 0212: the room changes with the browser window and with the panel; the picture is rescaled at once, and what the engine is told waits until the room has been still for a moment (RoomDebouncer)
const roomTimers = {
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>),
};
const roomFollower = new RoomDebouncer((room) => followRoom(room), roomTimers);
if (typeof ResizeObserver !== 'undefined')
  new ResizeObserver(() => {
    applyDisplay();
    roomFollower.push(measureRoom());
  }).observe($('stage'));
// #1348: the ratio the engine started with (FL takes its scale and DPI at its start); null before the start
let bootDpr: number | null = null;
/** #1348: the ratio now differs in percent from the one FL started with: the page's log says so once (Issue #1481: no notice is shown) */
let restartNoted = false;
function renderRestartNotice(): void {
  if (restartNoted || bootDpr === null || !restartNeeded(bootDpr, window.devicePixelRatio || 1)) return;
  restartNoted = true;
  addLog(
    'warn',
    'the browser zoom changed after Signature Studio started: Signature Studio keeps the scale of its start until it is restarted',
  );
}
// #1348: the ratio changes (a browser zoom, a move to another monitor): the room is measured again, so that the guest's screen follows it (the engine is told the new size),
// and the restart notice is shown or hidden. The ratio is read again on each of three signals: the query for the ratio the page has (kept, and made again after each change: a
// query is for one ratio), the window's resize, and a timer (250 ms) that reads the ratio itself, since a change of the ratio does not always reach the query.
// #1480: the guest's cursor is given again for the new ratio here too (its image-set's resolution is the ratio), so all three signals do it.
let lastDpr = window.devicePixelRatio || 1;
function onDevicePixelRatio(): void {
  const dpr = window.devicePixelRatio || 1;
  if (dpr === lastDpr) return;
  lastDpr = dpr;
  applyDisplay();
  applyGuestCursor();
  roomFollower.push(measureRoom());
  renderRestartNotice();
  scheduleHzRecheck();
}
let dprQuery: MediaQueryList | null = null;
function watchDevicePixelRatio(): void {
  dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`) ?? null;
  dprQuery?.addEventListener?.(
    'change',
    () => {
      onDevicePixelRatio();
      watchDevicePixelRatio();
    },
    { once: true },
  );
}
watchDevicePixelRatio();
window.addEventListener('resize', onDevicePixelRatio);
setInterval(onDevicePixelRatio, 250);

/** decision 0212: what the engine says about its screen (ss_av_poll); the desktop is drawn for what the engine uses, whatever the page asked for */
function syncGuestScreen(v: Pick<AppView, 'screenW' | 'screenH'>): void {
  const rep = { width: v.screenW ?? 0, height: v.screenH ?? 0 };
  const prev = app.screen.reported;
  if (prev && prev.width === rep.width && prev.height === rep.height) return;
  app.screen.reported = rep;
  const known = rep.width > 0 && rep.height > 0;
  const g = known ? rep : { width: SCREEN_DEFAULT.width, height: SCREEN_DEFAULT.height };
  if (!known && app.screen.asked) {
    const n = `this engine build does not report its screen size, so it did not take the ${app.screen.asked.width}x${app.screen.asked.height} that was asked: the page takes ${g.width}x${g.height}`;
    app.screen.notes.push(n);
    addLog('warn', n);
  } else if (
    known &&
    app.screen.asked &&
    (rep.width !== app.screen.asked.width || rep.height !== app.screen.asked.height)
  ) {
    const n = `the engine reports a screen of ${rep.width}x${rep.height}; the page asked for ${app.screen.asked.width}x${app.screen.asked.height}`;
    app.screen.notes.push(n);
    addLog('warn', n);
  } else if (known) addLog('info', `the engine reports its screen as ${rep.width}x${rep.height}`);
  if (g.width !== app.screen.guest.width || g.height !== app.screen.guest.height) {
    app.screen.guest = { width: g.width, height: g.height };
    applyDisplay();
  }
}

/** decision 0212: the room settled at a size for which the guest's screen would be another: the engine is told (a display change: WM_DISPLAYCHANGE and WM_SETTINGCHANGE to the guest's windows; the runtime then resizes the maximized windows
 *  by the change: ss_win_input_remaximize, S-remaximize, an inference that decision 0322 lists as unverified). */
function followRoom(room: Room): void {
  const g = chooseGuestScreen(room);
  if (!app.screen.asked) return;
  if (g.width === app.screen.asked.width && g.height === app.screen.asked.height) return;
  const rec = { room, guest: { width: g.width, height: g.height }, sent: false, at: nowAbs() };
  app.screen.resizes.push(rec);
  if (app.screen.resizes.length > 50) app.screen.resizes.shift();
  if (app.screen.engineFollows === false) {
    const n =
      'this engine build has no display-change entry (ss_g3_display): the screen keeps the size it started with';
    if (app.screen.notes[app.screen.notes.length - 1] !== n) {
      app.screen.notes.push(n);
      addLog('warn', n);
    }
    return;
  }
  if (clock.firstIdleAt === null || !inputEnabled()) return; // before the first idle: followRoom runs again at the first idle (inputEnabled: the engine has ended, failed, or takes no input)
  sendRaw({ k: 'display', kind: IN.DISPLAY, width: g.width, height: g.height }, 'room', undefined, false);
  rec.sent = true;
  app.screen.asked = { width: g.width, height: g.height, env: screenEnv(g.width, g.height, room.dpr) };
  addLog(
    'info',
    `the room is now ${room.width.toFixed(0)}x${room.height.toFixed(0)} CSS px: the engine is told its display is now ${g.width}x${g.height}`,
  );
}

/** decision 0212: measures the room just before the engine is given its environment and asks for a screen of that size (SS_MONITOR_W / SS_MONITOR_H) */
function applyScreenParam(manifest: Manifest): void {
  const room = measureRoom();
  const g = chooseGuestScreen(room);
  const env = screenEnv(g.width, g.height, room.dpr);
  Object.assign(manifest.engine.env, env);
  app.screen.asked = { width: g.width, height: g.height, env };
  app.screen.guest = { width: g.width, height: g.height };
  app.screen.room = room;
  bootDpr = room.dpr;
  renderRestartNotice();
  applyDisplay();
  addLog(
    'info',
    `guest screen ${g.width}x${g.height} device px for a room of ${room.width.toFixed(1)}x${room.height.toFixed(1)} CSS px at device pixel ratio ${room.dpr} (${Object.entries(
      env,
    )
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')})`,
  );
  if (g.clamped)
    addLog(
      'warn',
      `the room is outside what the engine accepts (${640}x${480}..${7680}x${4320}): the size was pulled inside it`,
    );
}

// the engine's state as the page sees it (src/ui/engine-status.ts)
const clock: EngineClockState = {
  startedAt: null,
  firstIdleAt: null,
  lastIdleAt: null,
  lastResumeAt: null,
  ended: null,
  error: false,
  cycles: [],
};
// whether the engine build takes input: known at its first idle (caps.input). Until then the input is sent on: the engine Worker keeps it for the engine (worker.ts EarlyInputs, idle-driver.ts)
let engineHasInput = true;
/** WEB-05: a key, a button or typed text in the engine is treated as a possible project edit */
const projectEdits = new ProjectEdits();
const TIME_ORIGIN = performance.timeOrigin; // constant for the document: read once (see input/pointer.ts)
const nowAbs = (): number => TIME_ORIGIN + performance.now();
const inputEnabled = (): boolean =>
  clock.startedAt !== null && engineHasInput && clock.ended === null && app.error === null;

let inputSeq = 0;
let lastInput: { desc: string; at: number; screen: { x: number; y: number } | null } | null = null;
function sendRaw(ev: RawInput, from: string, meta?: InputMeta, user = true): void {
  // a DOM input is sent from its listener, so the listener's start is the instant it was handled (one clock read per input, not two)
  const tPage = meta ? meta.tListener : nowAbs();
  const seq = ++inputSeq;
  if (!user) {
    client.sendInput(seq, tPage, ev);
    return;
  } // decision 0212: a display change is not a person's input: it is not counted and its answer is not a latency sample
  app.inputEvents++;
  if ((ev.k === 'key' && ev.kind === IN.KDOWN) || (ev.k === 'mouse' && ev.kind === IN.BDOWN) || ev.k === 'text') {
    projectEdits.edited();
    syncLeaveGuard();
  }
  app.latency.sent(seq, tPage, ev, from, meta ?? null);
  lastInput = {
    desc: `${describeRaw(ev)} (${from})`,
    at: tPage,
    screen: ev.k === 'mouse' ? { x: ev.x, y: ev.y } : (lastInput?.screen ?? null),
  };
  app.lastInputDesc = lastInput.desc;
  if (ev.k === 'mouse') app.pointer = { x: ev.x, y: ev.y };
  client.sendInput(seq, tPage, ev);
}
// decision 0272: lazily mounted button that restores a minimized window; shown only while the engine reports one
app.taskbar = new TaskbarRestore(createLazyTaskbarButton($('stage')), {
  send: (ev) => sendRaw(ev, 'taskbar'),
  focusDesktop: () => $('desktop').focus({ preventScroll: true }),
});
attachDesktopInput($('desktop'), {
  enabled: inputEnabled,
  sendTab: () => false,
  onRaw: sendRaw,
  rect: () => view.rect(),
  screen: () => view.screenSize,
});
attachDesktopDrop($('desktop'), {
  enabled: inputEnabled,
  dropFiles: (x, y, names) => {
    // a dropped file can change the open project (a sample into the channel rack), so it is a possible edit, as a press in the engine is (WEB-05)
    projectEdits.edited();
    syncLeaveGuard();
    client.dropFiles(x, y, names);
  },
  rect: () => view.rect(),
  screen: () => view.screenSize,
});

function renderStatus(): void {
  syncPageTitle();
  const inputState = inputEnabled() ? 'on' : 'off',
    desktop = $('desktop');
  if (desktop.dataset.input !== inputState) desktop.dataset.input = inputState;
}
setInterval(renderStatus, 250);

function refreshPanels(): void {
  app.summary = summarizeEngineLog(engineLogLines);
}

function describeExit(
  info: ExitInfo,
  manifest: Manifest | null,
): { text: string; notes: string[]; kind: 'stopped' | 'finished' | 'trap' } {
  const s = app.summary as EngineLogSummary;
  const opts = manifest?.engine.options as unknown as EngineOptions | undefined;
  const notes = matchStopNotes(s.runtimeMessage, opts?.stopNotes);
  if (info.reason === 'trap') return { text: `The engine crashed: ${info.message}`, notes: [], kind: 'trap' };
  const lines = stopLines({
    info,
    runtimeMessage: s.runtimeMessage,
    stopLine: s.stopLine,
    endedFromPage: endRequested,
    now: nowAbs(),
    lastInput: lastInput ? { desc: lastInput.desc, at: lastInput.at } : null,
    pendingInput: app.latency.pending,
    lastPictureChange: app.lastChanged ? { at: app.lastChanged.at } : null,
  });
  return { text: lines.join('\n'), notes, kind: info.reason === 'finished' ? 'finished' : 'stopped' };
}

function showExitNotice(info: ExitInfo): void {
  const d = describeExit(info, app.manifest);
  setState(
    'exited',
    `engine ${info.reason === 'finished' ? 'finished' : info.reason === 'trap' ? 'crashed' : 'stopped'}`,
  );
  if (!exitEl) {
    exitEl = document.createElement('div');
    exitEl.id = 'exit';
    $('stage').prepend(exitEl);
  }
  exitEl.dataset.kind = d.kind;
  exitEl.replaceChildren(document.createTextNode(d.text));
  for (const n of d.notes) {
    const s = document.createElement('span');
    s.className = 'note';
    s.textContent = n;
    exitEl.append(s);
  }
}

// ---- the measurement beacon and the Performance panel (decision 0152; targets P1-P3: docs/milestones/performance-targets.md) ----
const perfRecorder = new PerfRecorder();
// decision 0209: the engine's last words (its own message, personal parts removed), made once when the engine ends; carried by the beacon as engine.exit.message and shown in the Performance panel
let exitMessage: string | null = null;
// Issue #1380: the stop report's facts (engine.exit.stop) and the first non-background pixel line (engine.exit.evidence), made with the message
let exitStop: EngineStop | null = null;
let exitEvidence: string | null = null;
// decision 0175 (S-ur-window): the P3 row counts the underrun quanta since the engine's first idle (the start-up before it is not listened to)
const audioMeasured = (): boolean => (audio?.detail().quantaWhilePlaying ?? 0) > 0;
const audioP3 = (): number => {
  const d = audio?.detail();
  return d ? (d.underrunQuantaSinceFirstIdle ?? d.underrunQuanta) : 0;
};
let glRenderer: string | null | undefined;
let beaconSeq = 0;
// decision 0192: one random token per page load, so that the log can group the beacons of one load (12 hex digits; not kept anywhere in the browser)
const beaconSid = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join(
  '',
);
function browserNow(): BrowserInfo {
  if (glRenderer === undefined) glRenderer = webglRenderer(document);
  return {
    ...collectBrowserInfo({
      navigator,
      screen,
      devicePixelRatio: window.devicePixelRatio,
      crossOriginIsolated: window.crossOriginIsolated,
      isSecureContext: window.isSecureContext,
      performance: performance as unknown as {
        memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number };
      },
    }),
    webglRenderer: glRenderer,
  };
}
// decision 0192: the screen meter. Started at once. It only reads clocks and counts; it never touches the engine, the Worker or a canvas.
const displayMonitor = new DisplayMonitor(browserDisplayHost());
displayMonitor.start();
const clientNow = (): ReturnType<typeof collectClientInfo> =>
  collectClientInfo({
    navigator,
    screen,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    isSecureContext: window.isSecureContext,
    location,
  });
function displaySnapshot(): DisplaySnapshot {
  return displayMonitor.snapshot(false, app.latency.sentTotal, { sent: null, omitted: null });
}
/** decision 0212: what the beacon says about the display (additive block `guestScreen` of version 3) */
function guestScreenInfo(): GuestScreenInfo {
  const sc = app.screen;
  const r1 = (v: number): number => Math.round(v * 10) / 10;
  // the engine reads its device pixel ratio once, at its start (bootDpr); before that, the ratio the page has now
  const dpi = guestDisplayScale(bootDpr ?? (window.devicePixelRatio || 1)).dpi;
  return {
    mode: 'fit',
    source: 'default',
    width: sc.guest.width,
    height: sc.guest.height,
    reported: sc.reported !== null && sc.reported.width > 0,
    dpi: dpi >= 96 && dpi <= 384 ? dpi : null, // the range that app/shared/perf.ts accepts (guestScreen.dpi)
    roomWidth: sc.room ? r1(sc.room.width) : null,
    roomHeight: sc.room ? r1(sc.room.height) : null,
    dpr: Math.round((window.devicePixelRatio || 1) * 10000) / 10000,
    follow: 'live',
  };
}
function hzInfo(): HzInfo {
  const env = app.hz.hz;
  return hzFit(
    { engineEnvHz: env, engineHz: env ?? HZ_DEFAULT, autoMeasuredHz: app.hz.measurement?.measuredHz ?? null },
    displaySnapshot().raf,
  );
}
/** decision 0240: the presenter's counters as of the previous beacon that was sent (the next beacon reports the difference) */
let prevDeskBeacon: { stats: Record<string, unknown>; atMs: number } | null = null;
/** Issue #1398: the presenter's count as the page received each report, for the presents of the last 10 s */
const deskHistory = new DeskHistory();
function makeBeacon(reason: BeaconReason, seq: number): BeaconPayload {
  const snap = perfRecorder.snapshot(nowAbs());
  const lat = app.latency;
  return buildBeacon({
    seq,
    sid: beaconSid,
    reason,
    pageMs: performance.now(),
    visibility: document.visibilityState,
    browser: browserNow(),
    bundle: {
      name: app.manifest?.bundle.name ?? null,
      version: app.manifest?.bundle.version ?? null,
      engineKind: app.engineKind,
    },
    state: app.state,
    exit: app.exit
      ? {
          reason: app.exit.reason,
          code: app.exit.code,
          presents: app.exit.presents,
          message: exitMessage,
          stop: exitStop,
          evidence: exitEvidence,
        }
      : null,
    error: app.error,
    timeline: app.timeline,
    updates: snap.updates,
    idles: snap.idles,
    input: inputLatencyStats(lat.records, lat.totals(), undefined, lat.framesAreChanges),
    underruns: audioMeasured() ? audioP3() : null, // null: nothing measured (no AudioWorklet, or the audio output has not run yet: the browser starts it at the first gesture)
    audioDetail: audio ? { ...audio.detail() } : null,
    wasmMemoryBytes: app.engineMemoryBytes,
    client: clientNow(),
    display: displayMonitor.isRunning ? displaySnapshot() : null,
    hz: displayMonitor.isRunning ? hzInfo() : null,
    guestScreen: guestScreenInfo(),
    files: filesUsage.snapshot(),
    warns: warnsOf(engineLogLines), // Issue #1418: the calls the engine answered without a model (its last counts line)
    assets: assetsNow(),
    desk:
      app.engineKind === 'signature-studio-v1'
        ? deskBeacon(app.deskStats as Record<string, unknown> | null, prevDeskBeacon, nowAbs(), deskHistory.samples)
        : null,
    engineRun: engineRunBeacon(app.idles, nowAbs()),
    uiWindows: uiWindowsOf(app.summary?.windows), // Issue #1364: the window table the page already reads for its panel (refreshPanels); none before the first idle
  });
}
const perfState = {
  sent: 0,
  accepted: 0,
  stored: 0,
  lastNote: null as string | null,
  disabled: null as string | null,
  history: [] as AppApi['perf']['history'],
};
async function sendBeacon(reason: BeaconReason): Promise<SendResult> {
  if (perfState.disabled !== null)
    return { ok: false, status: null, stored: null, note: `not sent: ${perfState.disabled}` };
  const seq = beaconSeq++;
  const text = beaconText(makeBeacon(reason, seq));
  if (app.deskStats) prevDeskBeacon = { stats: { ...(app.deskStats as Record<string, unknown>) }, atMs: nowAbs() };
  perfState.sent++;
  const result = await postBeacon(text);
  if (result.ok) {
    perfState.accepted++;
    if (result.stored) perfState.stored++;
  } else if (result.status !== null) {
    perfState.disabled = `the server answered HTTP ${result.status} to a beacon; no more are sent`;
    addLog('warn', `measurement beacon refused: HTTP ${result.status}; no more beacons are sent from this page`);
  }
  perfState.lastNote = `#${seq} ${reason}: ${result.note}`;
  perfState.history.push({ seq, reason, bytes: text.length, result });
  if (perfState.history.length > 40) perfState.history.shift();
  return result;
}
const beacons = new BeaconScheduler({
  send: (r) => {
    void sendBeacon(r);
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});
// decision 0257 (beacon2): the small report of a failure, and the three triggers the big beacon does not have (stuck before the first idle, left before the first idle, the page's uncaught errors); once per kind, silent on failure, no option
const failures = new FailureReporter({
  facts: () => ({
    seq: beaconSeq++,
    sid: beaconSid,
    pageMs: performance.now(),
    visibility: document.visibilityState,
    browser: browserNow(),
    client: clientNow(),
    bundle: {
      name: app.manifest?.bundle.name ?? null,
      version: app.manifest?.bundle.version ?? null,
      engineKind: app.engineKind,
    },
    timeline: app.timeline,
    state: app.state,
  }),
  capabilities: () => detectCapabilities(),
  post: postFailure,
});
installFailureWatch(
  {
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    listen: (type, fn) => window.addEventListener(type, fn),
  },
  {
    report: (kind, detail) => {
      // L-129: the stall before the first idle and the leaving before it reach the bridge too (the page's own errors are reported with their stack below)
      if (kind === 'no-first-idle' || kind === 'left-before-first-idle')
        clientErrors.report({ kind, message: detail?.message ?? kind, where: kind });
      return failures.report(kind, detail);
    },
  },
  {
    reachedIdle: () => app.timeline.idle !== undefined,
    failed: () => app.error !== null,
    ended: () => app.exit !== null,
  },
);
// L-129 (Phase 2): the page's error report to the bridge (POST /api/client-error). Every failure above is reported with its stack; the page's own uncaught errors and rejections too. Silent on failure, no option.
function browserForReport(): ClientErrorBrowser | null {
  const c = clientNow();
  const uad = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  return {
    name: c?.browser.name ?? null,
    version: c?.browser.version ?? null,
    os: c?.browser.os ?? null,
    arch: null,
    mobile: typeof uad?.mobile === 'boolean' ? uad.mobile : null,
  };
}
let reportCapabilities: ReturnType<typeof detectCapabilities> | null = null;
const clientErrors = new ClientErrorReporter({
  facts: () => ({
    bundle: app.manifest
      ? {
          version: app.manifest.bundle.version,
          sha: app.manifest.engine.wasm.sha256 ? app.manifest.engine.wasm.sha256.slice(0, 12) : null,
        }
      : null,
    browser: browserForReport(),
    capabilities: (reportCapabilities ??= detectCapabilities()), // probed once per page: it creates WebGL2 contexts
    pagePath: location.pathname,
    pageMs: performance.now(),
  }),
  post: postClientError,
  now: () => performance.now(),
});
installPageErrorReports(window, clientErrors);
audio?.onChange(() => {
  if (audio.state !== 'error') return;
  clientErrors.report({
    kind: 'engine-error',
    message: audio.error?.split('\n')[0] ?? 'the audio output failed',
    where: 'audio-worklet',
    stage: 'audio',
  });
});
let loggedMicError: string | null = null;
audio?.onChange(() => {
  if (!audio.micError || audio.micError === loggedMicError) return;
  loggedMicError = audio.micError;
  addLog('warn', `microphone input: ${audio.micError}; the guest's input stays silent`);
});
app.perf = {
  recorder: perfRecorder,
  snapshot: (reason = 'periodic') => makeBeacon(reason, beaconSeq),
  sendNow: sendBeacon,
  get sent() {
    return perfState.sent;
  },
  get accepted() {
    return perfState.accepted;
  },
  get stored() {
    return perfState.stored;
  },
  get disabled() {
    return perfState.disabled;
  },
  display: displayMonitor,
  displaySnapshot,
  hzInfo,
  history: perfState.history,
};

/** #1392: guest cursor pictures by handle, received before the matching osstate or updated independently. */
const cursorPictures = new Map<number, CursorPictureState>();
/** #1392: the engine's picture of a cursor as the page shows it: the PNG of the engine's pixels (not scaled; the size is checked against the browser's limit where it is shown, cursorCss) */
const pictureLogged = new Map<number, string>();
const cursorPictureCache = new Map<string, CursorPictureState>();
function rgbaHashHex(u8: Uint8Array): string {
  const words = new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >> 2);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as number;
    h1 = Math.imul(h1 ^ w, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((w << 13) | (w >>> 19)), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}`;
}
function pictureState(m: Extract<FromWorker, { t: 'cursorpic' }>): CursorPictureState {
  if (m.picture === null) return { ok: false, why: m.why };
  const p = m.picture;
  const source = p.made ? 'made by CreateIconIndirect' : p.named ? p.name : `ordinal ${p.ordinal}`;
  const rgba = new Uint8Array(p.rgba);
  const what = `the guest's cursor ${source}${p.made ? '' : `: RT_CURSOR ${p.cursorId}`}, ${p.width} x ${p.height}, hot spot ${p.hotX}, ${p.hotY}; ${p.alpha ? `drawn with the alpha bytes (${p.transparent} transparent, ${p.opaque} opaque pixels)` : `${p.invert} pixels drawn black (AND 1, XOR not 0)`}`;
  if (pictureLogged.get(m.handle) !== what) {
    pictureLogged.set(m.handle, what);
    addLog('info', what);
  }
  const cacheKey = `${p.width}x${p.height}:${p.hotX},${p.hotY}:${p.alpha ? 1 : 0}:${p.invert}:${p.transparent}:${p.opaque}:${p.raw !== null ? 1 : 0}:${rgbaHashHex(rgba)}`;
  const cached = cursorPictureCache.get(cacheKey);
  if (cached) return cached;
  const state: CursorPictureState = {
    ok: true,
    url: pngDataUrl(p.width, p.height, rgba),
    hotX: p.hotX,
    hotY: p.hotY,
    source,
    cursorId: p.cursorId,
    width: p.width,
    height: p.height,
    invert: p.invert,
    alpha: p.alpha,
    ...(p.raw !== null ? { raw: base64Of(new Uint8Array(p.raw)) } : {}),
  };
  if (cursorPictureCache.size >= 128) cursorPictureCache.clear();
  cursorPictureCache.set(cacheKey, state);
  return state;
}

/** #1390: what the engine's cursor reports were that the page could not show as they are (a count per report of a state, not per pointer move) */
function recordCursor(c: CursorChoice): void {
  if (c.unmapped) {
    const seen = app.cursorRecord.unmapped.find((u) => u.value === c.unmapped?.value);
    if (seen) seen.count++;
    else app.cursorRecord.unmapped.push({ ...c.unmapped, count: 1 });
  }
  if (c.made) app.cursorRecord.made++;
  if (c.unresolved) app.cursorRecord.unresolved++;
}

/** the guest's cursor as the last osstate named it (applied again when the device pixel ratio changes: the image-set's resolution is the ratio, #1480) */
let guestCursor: Pick<AppView, 'cursor' | 'cursorIdc' | 'cursorShared' | 'cursorMade'> | null = null;
/** Issue #1481: the CSS of a cursor picture is a data: URL (the picture's PNG in Base64). The desktop gets the CSS; the page's state, its text and the tests' JSON name only its kind and length */
function applyGuestCursor(): CursorChoice {
  const c = cursorCss(
    guestCursor,
    window.devicePixelRatio,
    guestCursor ? cursorPictures.get(guestCursor.cursor) : undefined,
  );
  app.cursor = { ...c, css: c.css.includes('data:') ? `a picture (${c.css.length} characters of CSS)` : c.css };
  view.setCursor(c.css);
  detachedDesktop.updateCursor();
  return c;
}

// AUD-01: the browser's MIDI ports are the guest's MIDI devices. Without Web MIDI, or when the person refuses it, there are zero devices (WebMidi never throws).
let webMidi: WebMidi | null = null;

// Like DisplayMonitor (decision 0202), sample in short bursts so pointer
// delivery is not tied to rAF between samples. Hold the last 3 s reading.
let viewFps = false;
let fpsRequest: number | null = null;
let fpsTimer: ReturnType<typeof setTimeout> | null = null;
let fpsBurstStart: number | null = null;
let fpsBurstFrames = 0;
function startFpsBurst(): void {
  fpsTimer = null;
  fpsBurstStart = null;
  fpsBurstFrames = 0;
  if (viewFps && !document.hidden) fpsRequest = requestAnimationFrame(countFrame);
}
function countFrame(at: number): void {
  fpsRequest = null;
  if (!viewFps || document.hidden) return;
  if (fpsBurstStart === null) fpsBurstStart = at;
  else fpsBurstFrames++;
  const elapsed = at - fpsBurstStart;
  if (elapsed < FPS_SAMPLE_MS) {
    fpsRequest = requestAnimationFrame(countFrame);
  } else {
    const fps = sampledFrameRate(fpsBurstFrames, elapsed);
    if (fps !== null) client.setFrameRate(fps);
    fpsTimer = setTimeout(startFpsBurst, Math.max(0, BURST_PERIOD_MS - elapsed));
  }
}
function resetFrameRate(): void {
  if (fpsRequest !== null) cancelAnimationFrame(fpsRequest);
  if (fpsTimer !== null) clearTimeout(fpsTimer);
  fpsRequest = null;
  startFpsBurst();
}
document.addEventListener('visibilitychange', resetFrameRate);

const client = new EngineClient({
  deskCanvas: () => view.deskCanvas(),
  cursorPicture(m) {
    receiveCursorPicture(cursorPictures, m.handle, pictureState(m), guestCursor?.cursor, () => {
      applyGuestCursor();
    });
  },
  osstate(m) {
    guestCursor = { cursor: m.cursor, cursorIdc: m.cursorIdc, cursorShared: m.cursorShared, cursorMade: m.cursorMade };
    recordCursor(applyGuestCursor());
    osTitle = m.title;
    syncPageTitle();
    syncGuestScreen({ screenW: m.screenW, screenH: m.screenH });
  },
  taskbar(m) {
    app.taskbar.update(m.lid);
  },
  webview2(m) {
    face.handle(m);
  },
  webview2Op(m) {
    face.handleOp(m);
  },
  openUrl(url) {
    openExternalUrl(url);
  },
  frameRateLabel(enabled, caption) {
    app.guestFrameRate = caption;
    if (viewFps === enabled) return;
    viewFps = enabled;
    resetFrameRate();
  },
  cpuLoadLabel(caption) {
    app.guestCpuLoad = caption;
  },
  dwmLatched(hz) {
    addLog(
      'info',
      `the guest took ${hz} Hz for its animation pace (DwmGetCompositionTimingInfo): DwmFlush keeps that pace from now on, a later change of the screen's rate does not change it (Issue #1848)`,
    );
    hzLatched = hz;
    if (app.hz.hz !== hz) {
      app.hz.hz = hz;
      if (app.manifest) Object.assign(app.manifest.engine.env, hzEnv(hz));
    }
  },
  clipboardWrite(text) {
    addLog('info', `the engine's Copy: ${text.length} characters for the clipboard`);
    void pageClipboard.write(text);
  },
  clipboardWritePng(png) {
    addLog('info', `the engine's Copy: a bitmap as a PNG of ${png.byteLength} bytes for the clipboard`);
    void pageClipboard.writePng(png);
  },
  clipboardRead(id) {
    addLog('info', `the engine's Paste asks for the clipboard text (request ${id})`);
    pageClipboard
      .read()
      .then((text) => client.clipboardAnswer(id, text))
      .catch(() => client.clipboardAnswer(id, null));
  },
  clipboardProbe(id) {
    pageClipboard
      .probe()
      .then((has) => client.clipboardProbeAnswer(id, has))
      .catch(() => client.clipboardProbeAnswer(id, false));
  },
  clipboardReadPng(id) {
    addLog('info', `the engine's Paste asks for the clipboard image (request ${id})`);
    pageClipboard
      .readPng()
      .then((png) => client.clipboardPngAnswer(id, png))
      .catch(() => client.clipboardPngAnswer(id, null));
  },
  clipboardProbePng(id) {
    pageClipboard
      .probePng()
      .then((has) => client.clipboardProbeAnswer(id, has))
      .catch(() => client.clipboardProbeAnswer(id, false));
  },
  midiOut(portId, bytes) {
    webMidi?.send(portId, bytes);
  },
  lazyNeed(path) {
    void lazyFetchOne?.(path);
  },
  desk(m) {
    app.deskStats = m.stats;
    if (m.displayAt?.length) {
      app.displayFrameTimes.push(...m.displayAt);
      if (app.displayFrameTimes.length > 8000) app.displayFrameTimes.splice(0, app.displayFrameTimes.length - 8000);
    }
    deskHistory.add(nowAbs(), m.stats.presents);
    if (m.answers && m.at.length > 0) app.latency.answer(m.answers, DESKTOP, m.at[m.at.length - 1] as number);
    for (const t of m.at) {
      app.latency.frame(DESKTOP, t, t, t);
      app.lastChanged = { at: t };
      perfRecorder.update(t);
    }
  },
  log: addLog,
  mark(name, at, detail) {
    if (name === 'image_read') {
      app.imageReads.push({ name: String(detail?.name), requested: detail?.requested === true, atMs: at });
      return;
    } // Issue #1341
    stamp(name, at);
    if (detail) app.details[name] = detail;
    if (name === 'first_pixel') {
      if (stateAfterFirstPixel(app.state) === 'running') setState('running', 'running · first pixel');
      addLog('info', `first pixel at ${(at / 1000).toFixed(1)} s`);
    }
  },
  engineLog(stream, lines) {
    addEngineLog(stream, lines);
  },
  idle(m) {
    const at = m.abs;
    clock.lastIdleAt = at;
    const sinceN = m.n - cycleLastN;
    perfRecorder.idle(at, Math.max(1, sinceN));
    if (clock.firstIdleAt === null) {
      clock.firstIdleAt = at;
      engineHasInput = m.caps.input;
      app.screen.engineFollows = m.caps.display ?? false;
      stamp('idle');
      refreshPanels();
      setState('engine-idle', 'engine idle (waiting for input)');
      addLog(
        'info',
        `engine idle (${m.n}) at virtual clock ${(m.now / 10000).toFixed(0)} ms; input ${m.caps.input ? 'is accepted from now on' : 'is NOT supported by this build'}; window list ${m.caps.appview ? 'is read from the engine' : 'is not available (no ss_av_poll)'}`,
      );
      if (m.caps.input && document.activeElement === document.body) $('desktop').focus({ preventScroll: true });
      displayMonitor.markIdle(); // the "since the first idle" windows of the screen meter start here, before the beacon that reports them
      beacons.firstIdle(); // after the state is "engine-idle": the beacon carries it
      runPendingFirstIdle(); // the OPFS clean-up and its asset report wait for the first idle; the lazy downloads began at the engine's start (Issue #2501)
      if (app.screen.asked) followRoom(measureRoom()); // decision 0212: the room may have changed while the engine started
      // the guest may not have taken its rate yet: a re-check once idle settles can still put the screen's rate in (until the guest takes it, Issue #1848)
      scheduleHzRecheck(150);
    }
    app.idles.push(idleRecord(m, at));
    if (app.idles.length > 5000) app.idles.shift();
    const prev = cycleLast;
    if (prev !== null) {
      (clock.cycles as number[]).push((at - prev) / Math.max(1, sinceN));
      if (clock.cycles.length > 100) (clock.cycles as number[]).shift();
    }
    cycleLast = at;
    cycleLastN = m.n;
    app.driverStats = m.stats;
    if (m.trace) for (const c of m.trace) app.idleTrace[c.n] = c.hash;
    if (m.memBytes !== undefined) app.engineMemoryBytes = m.memBytes;
    if (m.hostFiles) app.hostFiles = m.hostFiles;
  },
  resume(m) {
    clock.lastResumeAt = m.abs;
  },
  fileDlg(id, request) {
    addLog(
      'info',
      `the engine opened its ${request.save ? 'Save' : 'Open'} dialog: it is waiting for the person at the page (dialog ${id})`,
    );
    app.fileDlg.requests.push({
      id,
      save: request.save,
      at: nowAbs(),
      activationActive: navigator.userActivation ? navigator.userActivation.isActive : null,
      msSinceInput: lastInput ? nowAbs() - lastInput.at : null,
      request,
    });
    fileDlgView.show(id, request);
  },
  savedFile(f) {
    const revision = projectEdits.revision;
    // OPFS Save targets are already written in place by the engine.
    const target = engineFiles.takePendingSave(f.guestPath);
    addLog(
      'info',
      target !== null
        ? `the engine finished writing a file (${f.size} bytes) to the place the person chose in the file window`
        : `the engine finished writing a file it was asked to save (${f.size} bytes); it is listed under "Files the engine wrote"`,
    );
    if (target === null) {
      projectSaved(f.guestPath, revision);
      void engineFiles.readSaved(f.opfsPath).then(
        (file) => savedView.addDownload(f, file),
        (e: unknown) => addLog('warn', `The saved file could not be downloaded: ${String(e)}`),
      );
      return;
    }
    engineFiles.recordSaved(f);
    projectSaved(f.guestPath, revision);
    savedView.addPlaced(f, f.opfsPath);
  },
  inputDone: (items) => app.latency.done(items),
  inputDropped: (seq, reason) => app.latency.dropped(seq, reason),
  detached: (m) => detachedDesktop.report(m.windows),
  detachedCanvas: (m) => detachedDesktop.canvasStatus(m.lid, m.id, m.ready),
  exit(info) {
    viewFps = false;
    app.guestFrameRate = null;
    app.guestCpuLoad = null;
    resetFrameRate();
    detachedDesktop.close();
    if (info.restart && cancelPendingReload === null) {
      endRequested = true; // WEB-05: the page reloads the engine itself; the person is not asked about leaving a restart
      syncLeaveGuard();
      window.location.reload();
      return;
    }
    releaseEngineResources();
    fileDlgView.hide(); // decision 0193: nobody is left to answer a box the ended engine asked
    engineFiles.forgetPendingSaves(); // nor to write a file into the place the person chose for it
    app.taskbar.clear(); // decision 0272: nor to restore a window
    app.exit = info;
    exitMessage = engineExitMessage(engineLogLines, info);
    const facts = engineStopFacts(engineLogLines);
    exitStop = facts.stop;
    exitEvidence = facts.evidence;
    clock.ended = { reason: info.reason, code: info.code };
    syncLeaveGuard();
    stamp('exit');
    refreshPanels();
    if (info.reason === 'trap') failedStage = 'end';
    // WEB-10: a run that already shows its error keeps it; the stop that follows a fatal error (an idle engine ends later) does not replace it with the exit
    // A clean exit during a reload is part of the restart, not a standalone engine stop.
    if (cancelPendingReload !== null && info.reason === 'finished' && app.error === null) {
      setState('restarting', 'reloading after engine exit');
    } else if (app.error === null) {
      showExitNotice(info);
    }
    addLog(info.reason === 'trap' ? 'error' : 'info', `exit ${info.reason} code ${info.code}: ${info.message}`);
    // a crash of the engine (including running out of memory while it starts) is also an error of the page: what and where
    if (info.reason === 'trap')
      showError(
        info.message.split('\n')[0] ?? info.message,
        'engine worker, running (the engine trapped before it could stop by itself)',
        'end',
        'engine-trap',
        { engineStop: exitStop, plugin: app.imageReads.at(-1)?.name ?? null },
      );
    // L-129: an engine that stopped by itself while the page did not end it (not the page's own stop, its exit request, or the stop after the page was left; the engine's finish and a restart are not stops)
    if (
      isUnexpectedEngineStop(info.reason, {
        endRequested: endRequested || faultEnded,
        exitRequested: client.exitWasRequested,
        pageLeft,
      })
    )
      clientErrors.report({
        kind: 'engine-error',
        message: info.message.split('\n')[0] || 'the engine stopped on its own, before the page ended it',
        where: WHERE_ENGINE_STOP_UNEXPECTED,
        stage: 'end',
        engineStop: exitStop,
        plugin: app.imageReads.at(-1)?.name ?? null,
      });
    beacons.end('exit');
  },
  error: (phase, message, fatal, stack) => {
    const plan = engineFaultPlan(fatal, clock.startedAt !== null);
    // WEB-10: a failure the engine goes on past (a write to the storage that did not happen) is recorded only: app.error stays unset, so the input stays on
    if (!plan.showsError) {
      addLog('warn', `${phase}: ${message}`);
      return;
    }
    detachedDesktop.close();
    // the error is shown before the engine is stopped: the exit that the stop brings then keeps the error on screen. A start that has not begun ends in boot's catch
    showError(message, `engine worker, ${phase}`, 'end', 'engine-error', { stack });
    // the stop the page makes after its error is its own (not an unexpected stop, L-129)
    if (plan.endsEngine) {
      faultEnded = true;
      client.stop();
    }
  },
  threadError: (tid, message) =>
    clientErrors.report({
      kind: 'engine-error',
      message: `guest thread ${tid}: ${message}`,
      where: 'os-pthread',
      plugin: app.imageReads.at(-1)?.name ?? null,
    }),
  renderError: (where, message) => clientErrors.report({ kind: 'engine-error', message, where, stage: 'render' }),
});

// pagehide cannot wait for the engine Worker. On a reload, finish the normal FL exit and OPFS
// flush before the service worker lets the browser replace the document. DPI is still set at boot.
const serviceWorker = navigator.serviceWorker;
if (serviceWorker) {
  // Chromium can abort the page's navigation without aborting the service worker's fetch.
  window.navigation?.addEventListener('navigate', (event) => {
    if (event.navigationType === 'reload') {
      event.signal.addEventListener('abort', () => cancelPendingReload?.(), { once: true });
    }
  });
  serviceWorker.addEventListener('message', (event) => {
    const port = event.ports[0];
    if (event.source !== serviceWorker.controller || event.data !== 'prepare-reload' || !port) return;
    const done = (): void => {
      port.postMessage(null);
      port.close();
    };
    if (clock.firstIdleAt === null || clock.ended !== null || app.error !== null) {
      done();
      return;
    }
    cancelPendingReload?.();
    // If neither side observes the abort (including after acknowledgment), the
    // old page must still recover. The worker holds the response for at most 8 s.
    const cancel = (): void => {
      if (cancelPendingReload !== cancel) return;
      clearTimeout(timer);
      port.postMessage('abort-reload');
      port.close();
      cancelPendingReload = null;
      syncLeaveGuard();
      if (app.exit && app.state === 'restarting' && app.error === null) showExitNotice(app.exit);
    };
    const timer = window.setTimeout(cancel, 10_000);
    cancelPendingReload = cancel;
    syncLeaveGuard();
    port.onmessage = (message) => {
      if (message.data === 'abort-reload') cancel();
    };
    client.exitRequest();
    void client.whenExited().then((info) => {
      if (cancelPendingReload !== cancel) return;
      port.postMessage({ type: 'reload-exit', reason: info.reason, code: info.code });
    });
  });
  void serviceWorker.register('/reload-worker.js').catch((error: unknown) => {
    addLog('warn', `could not enable graceful reload: ${String(error)}`);
  });
}

void WebMidi.open(navigator as unknown as MidiNavigatorLike, {
  onPorts: (ports) =>
    client.midiPorts(
      ports.inputs.map((p) => ({ id: p.id, name: p.name })),
      ports.outputs.map((p) => ({ id: p.id, name: p.name })),
    ),
  onInput: (portId, bytes) => client.midiIn(portId, bytes), // AUD-01: the input's messages reach the guest's MIM_DATA (ss_winmm.c)
}).then((midi) => {
  webMidi = midi;
});

const detachedDesktop = new DetachedDesktop(window, {
  enabled: inputEnabled,
  attach: (lid, id, canvas) => client.attachDetached(lid, id, canvas),
  remove: (lid, id) => client.removeDetached(lid, id),
  send: sendRaw,
  cursor: (dpr) => cursorCss(guestCursor, dpr, guestCursor ? cursorPictures.get(guestCursor.cursor) : undefined).css,
  warn: (e) => addLog('warn', `detached browser window: ${String(e)}`),
});
for (const type of ['pointerdown', 'pointerup', 'keydown'])
  $('desktop').addEventListener(type, (e) => detachedDesktop.gesture(e), { capture: true });
document.addEventListener('visibilitychange', () => client.openerVisibility(document.hidden));

// decision 0182: the refresh rate goes into the engine's environment before the Worker is given the manifest. The page measures its frame rate after the downloads and the compile
// (during them the page's frames are late: a 120-240 Hz screen read 60 Hz, Issue #1848). This short, bounded measurement is on the startup critical path; a hidden page waits to be shown first.
function applyHzParam(manifest: Manifest, measured: HzMeasurement | null): void {
  const r = applyHz(measured, manifest.engine.env);
  app.hz.measurement = measured;
  app.hz.hz = r.hz;
  app.hz.warning = r.warning;
  for (const l of r.lines) addLog(l.level, l.text);
}

// Event-driven refresh rate re-check: re-measure ONLY on monitor/DPR/resize/visibility changes (eliminates continuous main-thread rAF polling which coalesced pointermove events
// and added 10-20 ms input latency). Until the guest takes its rate (dwmLatched) a new rate is put into the engine; after that it is not (Issue #1848).
const HZ_RECHECK_WINDOW_MS = 350;
let hzTrackEnabled = false;
let hzRechecking = false;
let hzRecheckTimer: ReturnType<typeof setTimeout> | null = null;
let pointerHzMeasured = false;
let hzLatched: number | null = null;
function recheckHz(): void {
  if (!hzTrackEnabled || hzRechecking || document.visibilityState === 'hidden') return;
  hzRechecking = true;
  void measureFrameRate(hzFrames, {
    skipIntervals: 3,
    windowMs: HZ_RECHECK_WINDOW_MS,
    minIntervals: 12,
    giveUpMs: 1000,
  })
    .then((m) => {
      if (m.measuredHz === null) return;
      pointerHzMeasured = true;
      app.hz.measurement = m;
      const hz = hzUpdate(app.hz.hz, m, hzLatched);
      if (hz === null) return;
      addLog(
        'info',
        `display refresh rate ${hz} Hz for the engine (the page's requestAnimationFrame measures ${m.measuredHz.toFixed(1)} Hz now)`,
      );
      app.hz.hz = hz;
      if (app.manifest) Object.assign(app.manifest.engine.env, hzEnv(hz));
      client.setHz(hz);
    })
    .finally(() => {
      hzRechecking = false;
    });
}
function scheduleHzRecheck(delayMs = 400): void {
  if (!hzTrackEnabled) return;
  if (hzRecheckTimer !== null) clearTimeout(hzRecheckTimer);
  hzRecheckTimer = setTimeout(() => {
    hzRecheckTimer = null;
    recheckHz();
  }, delayMs);
}
function installHzTracking(): void {
  if (hzTrackEnabled) return;
  hzTrackEnabled = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleHzRecheck();
  });
  window.addEventListener('resize', () => scheduleHzRecheck());
  window.addEventListener('focus', () => scheduleHzRecheck());
  window.addEventListener(
    'pointerdown',
    () => {
      if (!pointerHzMeasured && !hzRechecking && hzRecheckTimer === null) {
        scheduleHzRecheck();
      }
    },
    { passive: true },
  );
}

// decision 0220: after the downloads: the browser's storage state, and the removal of the stored copies of older versions (the ones the manifest no longer names and no other page holds)
// `keep` names every asset of the bundle that is still wanted: the clean-up runs only when all of them are stored (so the lazy files, which come later, are not removed by the start-up's clean-up)
async function finishAssets(
  store: AssetStore,
  recorder: AssetsRecorder,
  keep: AssetRef[],
  lines = true,
): Promise<void> {
  try {
    recorder.setStorage(await store.estimate());
    await recorder.writesSettled();
    if (keep.every((r) => recorder.stored(r))) recorder.setClean(await store.clean(keep));
    recorder.setStorage(await store.estimate());
  } catch (e) {
    addLog('warn', `stored copies: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  if (!lines) return;
  const r = recorder.report(resourceLookup);
  for (const line of assetLines(r)) addLog('info', `asset: ${line}`);
}

// Issue #1314: one feed per lazy file and on-demand downloads for engine reads.
// Issue #2501: the background downloads begin with the engine's start; the OPFS clean-up stays at first idle, and runs again after the queue.
// Kept outside boot(): the closures it makes live as long as the page does and must not hold boot's locals (the compiled engine module).
function wireLazyDownloads(
  refs: readonly LazyRef[],
  shared: LazyShared,
  store: AssetStore,
  recorder: AssetsRecorder,
  keep: AssetRef[],
): (startEngine: () => void) => void {
  const lazyItems: LazyDownload[] = refs.map((ref, i) => ({ ref, feed: new LazyFileFeed(shared, i) }));
  const lazyItemByPath = new Map<string, LazyDownload>(lazyItems.map((it) => [it.ref.path, it]));
  const lazyInFlight = new Map<string, Promise<LazyResult>>();
  const opts = { store, onTrace: recorder.trace, hashStored: hashLazyStoredCopy };
  const onLazyResult = (r: LazyResult): void => {
    app.lazy.push(r);
    if (r.quota) {
      addLog(
        'warn',
        `the browser storage quota is full: the background downloads stop at ${r.name}; a file is fetched when the engine reads it`,
      );
      return;
    }
    addLog(
      r.ok ? 'info' : 'error',
      r.ok ? `lazy file ${r.name} is here (after the engine started)` : `lazy file ${r.name} failed: ${r.message}`,
    );
    if (!r.ok) {
      console.error(`lazy file ${r.name} failed: ${r.message}`);
      clientErrors.report({
        kind: 'load-failed',
        message: `lazy file ${r.name} failed: ${r.message}`,
        where: 'lazy-asset',
        stage: 'lazy',
        plugin: r.name,
      });
    }
  };
  // the bytes of a file whose stored copy cannot be written: the byte server holds them before the file is set READY (its reply comes first)
  const memoryDelivery = {
    memory: async (path: string, bytes: Uint8Array): Promise<void> => {
      const slot = lazyItems.findIndex((it) => it.ref.path === path);
      const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
      const r = await askLazyByteWorker(
        (id) => ({ type: 'memory', id, slot, bytes: whole.buffer as ArrayBuffer }),
        [whole.buffer as ArrayBuffer],
      );
      if (r.type !== 'memory-ok') throw new Error(`the byte server did not take ${path}`);
    },
  };
  lazyFetchOne = (path: string): Promise<LazyResult> | null => {
    const existing = lazyInFlight.get(path);
    if (existing) {
      // a background download that the full storage quota stopped leaves the file WAITING: the read that asked for it then fetches it on demand
      void existing.then((r) => {
        if (r.quota) void lazyFetchOne?.(path);
      });
      return existing;
    }
    const item = lazyItemByPath.get(path);
    if (!item) return null;
    const p = downloadOneLazy(item, opts, onLazyResult, memoryDelivery);
    lazyInFlight.set(path, p);
    // a failed download is not kept: a later read of the file starts it again (Issue #2160)
    void p.then((r) => {
      if (!r.ok) lazyInFlight.delete(path);
    });
    return p;
  };
  return (startEngine) => {
    let markFirstIdle!: () => void;
    const firstIdle = new Promise<void>((resolve) => {
      markFirstIdle = () => resolve();
    });
    pendingFirstIdle = () => {
      markFirstIdle();
      void finishAssets(store, recorder, keep);
    };
    void startEngineWithLazy(startEngine, firstIdle, lazyItems, async (items, waitForTurn) => {
      stamp('lazy_start');
      await downloadLazy(items, opts, onLazyResult, lazyInFlight, waitForTurn);
      stamp('lazy_done');
      await finishAssets(store, recorder, keep, false);
    });
  };
}

async function boot(): Promise<void> {
  stamp('page_script');
  try {
    // Check browser capabilities and persistent OPFS storage BEFORE any download or Worker startup (zero ramfs fallback).
    const features = detectFeatures();
    app.features = features;
    const blocking = blockingMissing(features);
    if (blocking.length > 0) {
      const d = describeMissing(blocking);
      showError(
        d.what,
        d.where,
        'download',
        blocking.some((f) => f.name === SHARED_MEMORY_FEATURE) ? 'no-shared-memory' : 'feature-missing',
      );
      return;
    }
    // WEB-06: the tab that holds the session lock runs the engine; another tab stops here, before the storage is touched and before any download
    // a second tab is not a failure: it is shown in the error note and reported to nobody (L-129 files the reports as issues)
    if (!(await takeSessionLock(navigator.locks))) {
      showStopNote(
        'Signature Studio is already open in another tab of this browser. This tab stops here and downloads nothing: use that tab, or close it and reload this one.',
        'session lock (navigator.locks, before any download)',
        'download',
      );
      return;
    }

    const gateResult = await checkPersistentStorage();
    app.storageGate = gateResult;
    if (!gateResult.ok) {
      showError(
        gateResult.detail ?? 'OPFS persistent storage is required to start the engine',
        `persistent storage check (${gateResult.status}, before any download)`,
        'download',
        'feature-missing',
      );
      return;
    }
    // WEB-03: OPFS works and only the persistence was refused: the engine starts, and the page's log says that its files are not persisted
    if (gateResult.status === 'best-effort') addLog('warn', gateResult.detail ?? 'persistent storage was not granted');
    // WEB-07: a probe file the check could not remove stays in the OPFS root; the storage works, so the start goes on and the page's log names the file
    if (gateResult.leftover !== undefined) addLog('warn', `storage check: ${gateResult.leftover}`);
    stamp('storage_ready');

    setState('loading', 'loading manifest');
    addLog('info', `bundle ${manifestUrl}`);
    const manifest = await fetchManifest(manifestUrl);
    app.manifest = manifest;
    app.engineKind = manifest.engine.kind;
    stamp('manifest_loaded');
    baseTitle = `${manifest.bundle.name} · Signature Studio`;
    syncPageTitle();
    app.latency.framesAreChanges = true; // the desktop is presented only when a pixel changed (the compositor reports what differs), so a frame is a change
    addLog(
      'info',
      'the runtime composes the windows into one picture of the screen, the engine Worker shows it on one canvas',
    );

    setState('loading', 'downloading engine and data');
    const expected = START_ASSETS;
    const assetsDone = new Set<string>();
    const onProgress = (p: Progress): void => {
      stamp('download_start', p.at);
      loading.update(p, p.label === 'engine wasm' && !p.done ? ' · compiling as it arrives' : '');
      if (p.done) {
        assetsDone.add(p.label);
        if (expected.every((l) => assetsDone.has(l))) stamp('download_done', p.at);
      }
    };
    const store = AssetStore.open();
    const recorder = new AssetsRecorder('on', hashModeOfThisBrowser());
    const base = location.href;
    assetsRecorder = recorder;
    const refs: [string, AssetRef][] = [
      ['engine wasm', manifest.engine.wasm],
      ['seed pack', manifest.seedPack],
      ['DLL pack', manifest.dllPack],
    ];
    // Issue #1314: the lazy files are not part of the start-up downloads above. Their state words are in one shared block that exists before the Worker does; their bytes are
    // written to the stored copies as they arrive and read back from there on demand by the byte server (its own Worker, Issue #1815), so no file is held in memory
    const lazyRefs = manifest.lazy ?? [];
    const lazyShared: LazyShared = makeLazyShared(lazyRefs.length);
    const lazyMeta: LazyFileMeta[] = lazyRefs.map((r, slot) => ({ name: r.name, path: r.path, size: r.size, slot }));
    lazyRefs.forEach((r, slot) => lazyDocs.set(r.path, { slot, file: () => store.get(r as AssetRef) })); // Issue #1362: the face finds its document by the path
    lazyDocStates = new Int32Array(lazyShared.states);
    lazyByteWorker = new Worker(new URL('./engine/worker-lazy-bytes.ts', import.meta.url), {
      type: 'module',
      name: 'ss-lazy-bytes',
    });
    lazyByteWorker.onerror = (e) => {
      addLog('warn', `the lazy byte server stopped: ${e.message}`);
      clientErrors.report({
        kind: 'engine-error',
        message: `the lazy byte server stopped: ${e.message}`,
        where: 'lazy-byte-worker',
        stage: 'lazy',
        location: `${e.filename}:${e.lineno}:${e.colno}`,
      });
    };
    lazyByteWorker.onmessage = (e: MessageEvent<LazyByteReply>) => {
      lazyByteReplies.get(e.data.id)?.(e.data);
      lazyByteReplies.delete(e.data.id);
    };
    lazyByteWorker.postMessage({
      type: 'start',
      shared: lazyShared,
      entries: lazyRefs.map((r) => ({ entry: entryName(r as AssetRef), size: r.size })),
    } satisfies LazyByteRequest);
    // Decision 0314: the lazy install tree's index is verified here (its SHA-256 is in the manifest); the chunks are fetched by the engine's I/O Worker when a file of the tree is read. The index is kept
    // with the start-up files: the clean-up at the start keeps every name in `keep`, and the index must not be downloaded again on every start
    const vfsRef = manifest.vfsTree;
    if (vfsRef) refs.push(['vfs index', vfsRef.index]);
    for (const [label, r] of refs) recorder.expect(label, r, base);
    for (const r of lazyRefs) recorder.expect(r.path, r, base);
    const keep: AssetRef[] = [...refs.map(([, r]) => r), ...lazyRefs];
    const opts = { onProgress, store, onTrace: recorder.trace, hashStored: hashLazyStoredCopy };
    const [module, seed, dll, vfsIndex]: [WebAssembly.Module, LoadedPack, LoadedPack, Uint8Array | null] =
      await Promise.all([
        loadWasm(manifest.engine.wasm, 'engine wasm', opts).then((m) => {
          stamp('compile_done');
          return m;
        }),
        loadPack(manifest.seedPack, 'seed pack', opts),
        loadPack(manifest.dllPack, 'DLL pack', opts),
        vfsRef ? fetchAsset(vfsRef.index, 'vfs index', opts) : Promise.resolve(null),
      ]);
    stamp('download_done');
    if (startPage.hidden())
      addLog(
        'info',
        'the page is hidden: the engine starts once it is visible and its refresh rate is measured (Issue #1848)',
      );
    applyHzParam(manifest, await measureStartHz(hzFrames, startPage));
    applyScreenParam(manifest);
    setState('loaded', 'starting engine');
    loading.close(); // start workers immediately without an artificial 2-rAF modal stall
    stamp('modal_removed');
    // the chunk prefix is resolved here, against the page: the I/O Worker fetches `${chunkPrefix}<sha>.chk` as it is given
    const vfsTree =
      vfsRef && vfsIndex ? { index: vfsIndex, chunkPrefix: new URL(vfsRef.chunkPrefix, base).href } : null;
    await client.init(manifest, {
      module,
      seed: seed.location,
      dll: dll.location,
      lazy: lazyMeta,
      lazyShared,
      vfsTree,
    });
    // Issue #1816: the packs started as bytes; once each one is stored, the engine reads the stored copy and the bytes are let go
    void seed.stored?.then((loc) => {
      if (loc) client.packStored('seed', loc);
    });
    void dll.stored?.then((loc) => {
      if (loc) client.packStored('dll', loc);
    });
    stamp('worker_ready');
    setState('running', 'engine starting');
    stamp('engine_start');
    clock.startedAt = nowAbs();
    syncLeaveGuard();
    perfRecorder.start(clock.startedAt);
    if (apiTraceWanted) client.windowApiTrace(true); // #1347: on before the engine's first instruction, so the start-up's DPI answers are traced
    const startEngineWithDownloads = wireLazyDownloads(lazyRefs, lazyShared, store, recorder, keep);
    startEngineWithDownloads(() => client.start()); // Issue #2501 (L-035): the background downloads begin with the engine's start, before its first idle
    installHzTracking();
  } catch (e) {
    releaseEngineResources(); // the start failed: nothing of the engine's runs on (no exit is told for a start that did not begin)
    if (e instanceof LoadError) {
      const d = e.describe();
      showError(d.what, d.where, e.stage === 'compile' ? 'compile' : 'download', 'load-failed');
    } else showError(String((e as Error)?.message ?? e), 'app');
  }
}

void boot();
