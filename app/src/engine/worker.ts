// The engine Worker (module worker). Owns the engine instance. The lifted FL engine runs in Module(). The runtime composes the windows into one picture of the screen (decision 0223). Since C-2 this Worker only
// composes: it says to the render Worker (render-worker.ts, over a MessagePort) that the picture changed, and that Worker draws it from the engine's shared memory (desk-link.ts is the handshake). The page gets no pixel and knows no window.
// Input arrives through a SharedArrayBuffer ring (input/ring.ts), the cursor and the title as small messages.
import type { StoredPackLocation } from '../bundle/loader.ts';
import { classifyEngineError, SigEngine, type EngineExit, type EngineHost } from './sig-engine.ts';
import { hostPackOf, openStoredPack, type ByteSource } from './hostfiles.ts';
import { parseOpenUrl } from './open-url.ts';
import { parseDwmLatch } from './hz.ts';
import { webView2Message } from './webview2-log.ts';
import { LazyByteClient, LazyFileSource } from './lazy-file.ts';
import { makeChunkIoShared, SabChunkClient } from './chunk-io.ts';
import type { ChunkIoReply, ChunkIoStart } from './chunk-io-worker.ts';
import type { LazyTreeSync } from './lazy-tree.ts';
import { parseIndex } from './vfs-index.ts';
import { IdleDriver, newDriverStats, type Injected } from './idle-driver.ts';
import { cancelDeadlineWait, deadlineWait, type DeadlineWait } from './deadline-wait.ts';
import { IdleTrace } from './idle-trace.ts';
import { ReportThrottle } from './report-throttle.ts';
import { TaskbarReport } from './taskbar-report.ts';
import { DetachedReport } from './detached-report.ts';
import { StorageNotice } from './storage-notice.ts';
import type {
  EngineToRender,
  FromWorker,
  InterpStats,
  InterpStatsEntry,
  RenderToEngine,
  ToWorker,
} from './protocol.ts';
import type { CursorPicturePost } from './cursor-picture.ts';
import { EngineLogQueue } from './engine-log.ts';
import type { FileDlgAnswer, FileDlgRequest } from './filedlg.ts';
import { OsStateSync } from './os-state.ts';
import { deskGen, readDeskState, type DeskApi, type DeskState } from './desk.ts';
import { sceneGen, sceneLayoutLids } from './desk-gl.ts';
import { DeskGate, PRESENTER_NONE, PRESENTER_SCENE } from './desk-link.ts';
import { RingReader } from '../input/ring.ts';
import { IN, SC, isPointerMove, type RawInput } from '../input/events.ts';
import {
  EarlyInputs,
  giveToDriver,
  injectionsOf,
  InlineAnswers,
  MergedMoves,
  MoveMerger,
  mayTakeAtPoll,
  submitAfterRing,
  takeAtPoll,
  type Taken,
} from './input-order.ts';
import { openRegState, type RegState } from './regstore.ts';
import { offerSavedFile } from './saved-file.ts';
import { countRecords } from './reg-journal.ts';
import { reloadStopNote } from './stop-note.ts';
import { MidiDevices } from './midi-devices.ts';
import { recentAfterOpen, recentListOf } from './recent.ts';
import { readGuestText } from './guest-text.ts';
import { frameRateLabel, putGuestFrameRate, readFrameRateCaption, readFrameRateView } from './guest-frame-rate.ts';
import { cpuLoadCaption, readCpuLoadHistory } from './guest-cpu-load.ts';
import { setAsioStatsReader, stopAudioReport, type AsioStatsSnapshot } from '../audio/worker-hook.ts'; // decision 0175: listens for { cmd: 'audio-init' } (the page sends it)

declare const self: DedicatedWorkerGlobalScope;

// decision 0182: the time origin is constant; reading it at every call was one more property get per timestamp (there are three or four per idle)
const TIME_ORIGIN = performance.timeOrigin;
const nowAbs = (): number => TIME_ORIGIN + performance.now();
const post = (m: FromWorker, transfer: Transferable[] = []): void => self.postMessage(m, transfer);
const log = (level: 'info' | 'warn' | 'error', text: string): void => post({ t: 'log', level, text });
const mark = (name: string, detail?: Record<string, unknown>): void =>
  post({ t: 'mark', name, abs: nowAbs(), ...(detail ? { detail } : {}) });
/** WEB-07: a registry or host-file write the engine could not keep is told to the page; not fatal (the engine goes on, and the change is not kept). It is queued for the engine's MessageBoxW notice (storage-notice.ts) */
const storageNotice = new StorageNotice((message) => post({ t: 'error', phase: 'storage', message, fatal: false }));
const storageFault = (message: string): void => storageNotice.fault(message);

/** Issue #1314: how long a read of a lazy file waits for its bytes before it fails (lazy-file.ts) */
const LAZY_TIMEOUT_MS = 120000;
/** Issue #1341: the engine's line for the read of a real module's image (harness/two/main_two.c): the file name and whether the guest asked for it */
const IMAGE_READ = /^image-read: (.+) requested=([01]) /;
let fruity: SigEngine | null = null;
let driver: IdleDriver | null = null;
/** Issue #1383: the saved HKCU tree of the virtual registry (regstore.ts); null when the browser keeps none */
let regState: RegState | null = null;
/** Issue #3100: the HKCU records the start-up restore replayed (counted when the saved records are handed over; null until then) */
let restoredRecords: number | null = null;
/** Issue #3100: the lazy files' client (its shared block keeps the last read of every engine thread, lazy-file.ts) and the lazy files' paths by slot */
let lazyClient: LazyByteClient | null = null;
let lazyPaths: string[] = [];
/** Decision 0314: the lazy install tree's I/O Worker (chunk-io-worker.ts), started with the tree and ended with the engine */
let vfsIo: Worker | null = null;
/** Issue #1502: FL's Recent list (the MRU values, newest first) as the journal holds it (recent.ts) */
let recentList: string[] = [];
const reports = new ReportThrottle();
const trace = new IdleTrace();
const checkpoints: { n: number; hash: number }[] = [];
// decision 0223: the input ring. The desktop: the picture is composed here and drawn by the render Worker (C-2): `port` carries the messages, `gate` the handshake. Nothing below knows about windows.
let ring: RingReader | null = null;
let port: MessagePort | null = null;
let gate: DeskGate | null = null;
// AUD-01: the MIDI ports the page has connected, and the tokens that the guest's handles keep (midi-devices.ts)
const midiDevices = new MidiDevices();
const deskCounters = { ringReads: 0, wakes: 0 };
/** C-2: the compositor's API, once the wasm is instantiated; `deskReady`: the render Worker has been told that there is one */
let deskApi: DeskApi | null = null;
let deskReady = false;
let deskMissingLogged = false;
/** the scene mode (decision 0240) is on: the description is composed with scene() and drawn by the render Worker with WebGL2 */
let deskScene = false;
/** the address of the compositor's state (or of the scene) at the last compose, and the composes' time not yet told to the render Worker */
let deskPtr = 0;
let pendingComposeMs = 0;
let framesSent = 0;
let pendingDump: string | null = null;
let sharedWarned = false;
let lastSentSharedBuf: SharedArrayBuffer | null = null;
/** Issue #1376 / Multi-WebView2 isolation: track active WebView2 controller ids and last-sent front-rect keys per id */
const FRONT_MAX = 64;
let frontDirty = true;
const activeWebView2Ids = new Set<number>();
const frontSentById = new Map<number, string>();

const curMemory = (): WebAssembly.Memory | null => fruity?.memory ?? null;

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  void handle(m).catch((e: unknown) =>
    post({ t: 'error', phase: m.cmd, message: String((e as Error)?.stack ?? e), fatal: true }),
  );
};

async function handle(m: ToWorker): Promise<void> {
  switch (m.cmd) {
    case 'init':
      await init(m);
      break;
    case 'start':
      void start();
      break;
    case 'end-idle':
      if (fruity && !(driver ? driver.end() : fruity.endIdle())) log('warn', 'the engine is not idle: nothing to end');
      break;
    case 'input':
      onInput(m.seq, m.tPage, m.ev);
      break;
    case 'filedlg-answer':
      onFileDlgAnswer(m.id, m.answer);
      break;
    case 'desk-dump':
      deskDump(false);
      break;
    case 'desk-peek':
      deskDump(true);
      break;
    case 'guest-text':
      guestText(m.markers, m.radius, m.minRun);
      break;
    case 'window-api-trace':
      fruity?.windowApiTrace(m.on);
      break;
    case 'hz':
      hzWanted = m.hz;
      activeHz = m.hz;
      ensureDriver()?.setHz(m.hz);
      break; // Issue #1402: the engine is paced at the page's rate from its next idle
    case 'frame-rate':
      if (fpsLabel && Number.isInteger(m.fps) && m.fps >= 0 && m.fps <= 9999) measuredFps = m.fps;
      break;
    case 'pack-stored':
      await packStored(m.which, m.location);
      break;
    case 'webview2-loaded':
      onWebView2Loaded(m.id);
      break;
    case 'webview2-message':
      fruity?.runtime.deliverWebView2Reply({ id: 0, kind: 'message', seq: 0, payload: m.json });
      driver?.wake();
      break;
    case 'webview2-reply':
      fruity?.runtime.deliverWebView2Reply(m);
      driver?.wake();
      break;
    case 'interp-stats':
      post({ t: 'interp-stats', stats: readInterpStats() });
      break;
    case 'clipboard-text':
      fruity?.answerClipRead(m.id, m.text);
      break; // #1389: the engine waits for this answer (its JSPI import)
    case 'exit-request':
      onExitRequest();
      break;
    case 'clipboard-probe-answer':
      fruity?.answerClipProbe(m.id, m.has);
      break; // #1406: the engine waits for this answer (a question about the formats)
    case 'clipboard-png-answer':
      fruity?.answerClipReadPng(m.id, m.png);
      break; // the engine waits for this answer (its Paste of a bitmap)
    case 'midi-ports':
      midiDevices.setPorts(m.inputs, m.outputs);
      break; // AUD-01: the guest's MIDI devices from now on (midiPortCount, midiPort, midiSend)
    case 'midi-in':
      midiDevices.input(m.id, m.bytes);
      driver?.wake(); // AUD-01: an idle engine takes the message at its next scheduler point (midiTake); a running one takes it there anyway
      break;
    case 'drop-files':
      fruity?.dropFiles(m.x, m.y, m.names);
      driver?.wake(); // Issue #2252 (prerequisite): the engine takes WM_DROPFILES at its next idle
      break;
    case 'ping':
      post({ t: 'pong', id: m.id });
      break;
  }
}

// Issue #1362 / Multi-WebView2 isolation: the page's face for controller `id` loaded its document; wake the engine so ss_wv2_pump fires navigation events for that view
function onWebView2Loaded(id: number): void {
  if (!fruity) return;
  if (!fruity.wv2Loaded(id)) {
    log('warn', 'this engine build has no WebView2 page export (ss_g3_wv2_loaded_id): the navigation is not completed');
    return;
  }
  driver?.wake();
}

async function init(m: Extract<ToWorker, { cmd: 'init' }>): Promise<void> {
  ring = new RingReader(m.desk.ring);
  port = m.desk.port;
  port.onmessage = (ev: MessageEvent<RenderToEngine>) => onRender(ev.data);
  gate = new DeskGate(m.desk.ctl);
  const envHz = Number(m.manifest.engine.env?.SS_DWM_HZ);
  if (Number.isFinite(envHz) && envHz >= 24 && envHz <= 1000) activeHz = envHz;
  if (!m.assets.dll || !m.assets.seed) throw new Error('the engine needs the seed pack and the DLL pack');
  regState = await openRegState(log, storageFault);
  mark('reg_state', { saved: regState.saved.length, bytes: regState.bytes });
  recentList = recentListOf(regState.registry);
  const host: EngineHost = {
    regSaved: () => regState?.saved ?? null,
    userFiles: regState.userFiles,
    storageFault,
    fileDlgOpened(path) {
      if (!path.toLowerCase().endsWith('.flp')) return;
      if (!regState) return;
      const next = recentAfterOpen(recentList, path);
      recentList = next.list;
      for (const record of next.records) regState.put(record);
    },
    // WEB-05: the engine has read the project (not the answer alone): a read that fails before it leaves the page's unsaved state as it was
    projectLoaded(dialogId) {
      post({ t: 'project-loaded', dialogId });
    },
    regSavedDone: () => {
      restoredRecords ??= regState ? countRecords(regState.registry) : null;
      regState?.releaseSaved();
    },
    regPut: (record) => {
      regState?.put(record);
    },
    mark,
    threadFailed: (tid, message) => post({ t: 'thread-error', tid, message }),
    stdout: (line) => pushLog('out', line),
    stderr: (line) => {
      pushLog('err', line);
      if (line.trim() === 'ss: restart-requested') restartRequested = true;
      const r = IMAGE_READ.exec(line); // Issue #1341: the read of a real module's image, with the page's time (the line's own clock is the engine's)
      if (r) mark('image_read', { name: r[1], requested: r[2] === '1' });
      const openUrl = parseOpenUrl(line);
      if (openUrl !== null) post({ t: 'open-url', url: openUrl });
      const latched = parseDwmLatch(line); // Issue #1848: the rate the guest took for its DwmFlush pace (ss_thread.c), which the page then reports as the engine's rate
      if (latched !== null) post({ t: 'dwm-latched', hz: latched });
      const w = webView2Message(line); // Issue #1362 / Multi-WebView2 isolation: per-controller WebView2 messages
      if (w) {
        if (w.op === 'close') {
          activeWebView2Ids.delete(w.id);
          frontSentById.delete(w.id);
        } else {
          activeWebView2Ids.add(w.id);
          if (w.op === 'bounds' || w.op === 'visible') frontDirty = true;
        }
        post(w);
      }
    },
    log,
    idle: onEngineIdle,
    fileDlg: (id, request) => {
      mark('filedlg_request', { id });
      post({ t: 'filedlg-request', id, request: request as FileDlgRequest });
    },
    clipWrite: (text) => post({ t: 'clipboard-write', text }), // #1389: the engine's Copy goes to the page
    clipWritePng: (png) => post({ t: 'clipboard-write-png', png }, [png.buffer]), // the engine's Copy of a bitmap (CF_DIB), as the PNG the engine made, goes to the page
    clipRead: (id) => post({ t: 'clipboard-read', id }), // #1389: the engine's Paste asks the page for the clipboard text
    clipProbe: (id) => post({ t: 'clipboard-probe', id }), // #1406: the engine's question about the formats asks the page whether there is text
    clipReadPng: (id) => post({ t: 'clipboard-read-png', id }), // the engine's Paste of a bitmap asks the page for the operating system's image (a PNG)
    clipProbePng: (id) => post({ t: 'clipboard-probe-png', id }), // the engine's question about the formats asks the page whether there is an image
    midiPortCount: (dir) => midiDevices.count(dir), // AUD-01: the MIDI devices of the guest
    midiPort: (dir, index) => midiDevices.port(dir, index),
    midiPortName: (dir, index) => midiDevices.name(dir, index), // the port's name from the page (ss_midi_host_name, "Web MIDI n" when it is empty)
    midiSend: (token, bytes) => {
      const id = midiDevices.idOf(token);
      if (id === undefined) return;
      post({ t: 'midi-out', id, bytes });
    },
    midiTake: (max) => midiDevices.take(max),
    midiTable: midiDevices.table, // AUD-01: the same ports for the OS pthreads (pthread-worker.ts)
    inputPoll,
    inputDone,
    onOsWake: () => {
      driver?.wake();
    },
    deskPoll: deskNotify,
  };
  // the engine reads its packs (decision 0221: the libc file calls are answered from them): a stored pack from the OPFS, read in parts straight into the engine's memory (Issue #1816); only its index is read here
  // both are settled first: a pack that did open is given back when the other one fails, so that no access handle stays held
  const [dllRes, seedRes] = await Promise.allSettled([hostPackOf(m.assets.dll), hostPackOf(m.assets.seed)]);
  if (dllRes.status === 'rejected') {
    if (seedRes.status === 'fulfilled') seedRes.value.source.close?.();
    throw dllRes.reason;
  }
  if (seedRes.status === 'rejected') {
    dllRes.value.source.close?.();
    throw seedRes.reason;
  }
  const dllPack = dllRes.value,
    seedPack = seedRes.value;
  mark('pack_source_dll', { how: m.assets.dll.kind });
  mark('pack_source_seed', { how: m.assets.seed.kind });
  // Issue #1314: the lazy files are in the host files from the start; a read that comes before their bytes signals 'lazy-need' immediately and waits for delivery (lazy-file.ts)
  const client = new LazyByteClient(m.assets.lazyShared);
  lazyClient = client;
  lazyPaths = m.assets.lazy.map((l) => l.path);
  const lazy = m.assets.lazy.map(
    (l) =>
      new LazyFileSource(l, client, {
        timeoutMs: LAZY_TIMEOUT_MS,
        onNeed: (path) => post({ t: 'lazy-need', path }),
        onWait: (path, ms) => mark('lazy_wait', { path, ms: Math.round(ms) }),
      }),
  );
  const vfs = m.assets.vfsTree ? startLazyTreeIo(m.assets.vfsTree) : null;
  try {
    fruity = await SigEngine.create(
      m.manifest,
      { module: m.assets.module, seed: seedPack, dll: dllPack, lazy, vfs },
      host,
    );
  } catch (e) {
    stopLazyTreeIo();
    throw e;
  }
  fruity.runtime.setWebView2Handler((ev: Omit<Extract<FromWorker, { t: 'webview2-op' }>, 't'>) => {
    activeWebView2Ids.add(ev.id);
    post({ t: 'webview2-op', ...ev });
  });
  setAsioStatsReader(readAsioStats);
  log(
    'info',
    `engine ${m.manifest.bundle.name} ${m.manifest.bundle.version} ready; stack switching ${fruity.canSuspend ? 'JSPI' : 'unavailable'}`,
  );
  post({ t: 'ready', kind: m.manifest.engine.kind });
}

/** Decision 0314: the lazy install tree of the bundle. The I/O Worker serves the chunks to the engine's threads (chunk-io.ts); this thread's client and the shared block go to the engine (sig-engine.ts) and to its pthreads (xmod.ts). */
function startLazyTreeIo(t: { index: Uint8Array; chunkPrefix: string }): LazyTreeSync & { client: SabChunkClient } {
  const streams = parseIndex(t.index).streams;
  const shared = makeChunkIoShared(Math.max(1, ...streams.map((s) => s.chunkSize)));
  // NOTE (decision 0189): keep `new Worker(new URL(…), …)` as ONE expression
  const io = new Worker(new URL('./chunk-io-worker.ts', import.meta.url), { type: 'module', name: 'ss-chunk-io' });
  io.onmessage = (e: MessageEvent<ChunkIoReply>) => {
    if (e.data.type === 'error') log('error', `the lazy install tree's I/O Worker stopped: ${e.data.message}`);
  };
  io.onerror = (e) => log('error', `the lazy install tree's I/O Worker raised an error: ${e.message}`);
  io.postMessage({ type: 'start', shared, streams, chunkPrefix: t.chunkPrefix } satisfies ChunkIoStart);
  vfsIo = io;
  return { index: t.index, shared, client: new SabChunkClient(shared, { beforeWait: sendBeforeChunkWait }) };
}

function stopLazyTreeIo(): void {
  vfsIo?.terminate();
  vfsIo = null;
}

/** Issue #2021: the engine Worker blocks for a chunk it does not hold (no loading UI, L-106). The logs not sent yet go out first: their timer cannot fire while the thread is blocked. No compose here: the block is inside a guest host call (a file read), and the libc's mutexes are not recursive (lift/runtime/ss_thread.c), so a compose could take one that the reading thread holds. */
function sendBeforeChunkWait(): void {
  flushLogs();
}

/** Issue #1816: a pack the engine started from as bytes is in the OPFS now: the engine reads the stored copy from here on (the files mounted from the bytes and the mount at its start), and the bytes are let go.
 * The engine cannot read its packs without a copy that opens, so a copy that does not open is an engine error: it is reported, and the Worker stops with the bytes (no resident copy is kept, L-103 / L-108). */
async function packStored(which: 'seed' | 'dll', location: StoredPackLocation): Promise<void> {
  const f = fruity;
  if (!f) {
    log('warn', `the ${which} pack was stored before the engine was up: it stays in memory for this session`);
    return;
  }
  let next: ByteSource;
  try {
    next = await openStoredPack(location);
  } catch (e) {
    // A-03: the Worker stops here, so the page is told that the engine has ended (an exit ends the page's wait for it)
    post({
      t: 'exit',
      reason: 'trap',
      code: -1,
      message: `the stored ${which} pack could not be opened: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
      presents: framesSent,
    });
    self.close();
    return;
  }
  if (runEnded) {
    next.close?.();
    return;
  }
  f.replacePackSource(which, next);
  mark('pack_stored', { which });
}

function readAsioStats(): AsioStatsSnapshot | null {
  if (runEnded) return null;
  const fn = (fruity?.instance?.exports as Record<string, unknown> | undefined)?.ss_asio_stats;
  const mem = fruity?.memory;
  if (typeof fn !== 'function' || !mem) return null;
  const ptr = (fn as () => number)() >>> 0;
  if (!ptr || ptr + 64 > mem.buffer.byteLength) return null;
  const dv = new DataView(mem.buffer, ptr, 64);
  return {
    quanta: dv.getFloat64(0, true),
    avgPct: dv.getFloat64(8, true),
    p95Pct: dv.getFloat64(16, true),
    maxPct: dv.getFloat64(24, true),
    over50: dv.getFloat64(32, true),
    over80: dv.getFloat64(40, true),
    over100: dv.getFloat64(48, true),
    quantumMs: dv.getFloat64(56, true),
  };
}

function readInterpStats(): InterpStats | null {
  if (runEnded) return null;
  const ex = fruity?.instance?.exports as Record<string, unknown> | undefined;
  const mem = fruity?.memory;
  if (!ex || !mem || typeof ex.ss_interp_stats_snapshot !== 'function') return null;
  const ptr = (ex.ss_interp_stats_snapshot as () => number)() >>> 0;
  const bytes = 51 * 8;
  if (!ptr || ptr + bytes > mem.buffer.byteLength) return null;
  const dv = new DataView(mem.buffer, ptr, bytes);
  const calls = Number(dv.getBigUint64(0, true));
  const insns = Number(dv.getBigUint64(8, true));
  const count = Math.min(Number(dv.getBigUint64(16, true)), 16);
  const top: InterpStatsEntry[] = [];
  for (let i = 0; i < count; i++) {
    const off = (3 + 3 * i) * 8;
    const va = dv.getBigUint64(off, true);
    const c = Number(dv.getBigUint64(off + 8, true));
    const n = Number(dv.getBigUint64(off + 16, true));
    top.push({ va: `0x${va.toString(16)}`, calls: c, insns: n });
  }
  return { calls, insns, top };
}

// ---- input (decision 0141): the page's raw events reach the IdleDriver; the engine takes them at its idle ----
let lagCutTicks = 0;
let lastLagLog = -1e9;

/** Issue #1402: the page's last rate of requestAnimationFrame (cmd 'hz'), kept until the driver exists to take it */
let hzWanted: number | null = null;
let activeHz = 60;
const movePaceMs = (): number => Math.max(2, Math.min(8, Math.floor(1000 / Math.max(60, activeHz))));
const NO_INPUT_EXPORTS = 'this engine build has no input exports (it was built before decision 0136)';
// the engine instance exists only once run() has instantiated the wasm, and the driver is made with it: the input the page sends before that waits in `early` (onInput), and the driver takes it when it is made
const early = new EarlyInputs((seq, reason) => post({ t: 'input-dropped', seq, reason }));
function ensureDriver(): IdleDriver | null {
  if (driver || !fruity) return driver;
  const input = fruity.inputApi;
  if (!input) {
    if (fruity.instance)
      for (const x of early.take()) post({ t: 'input-dropped', seq: x.seq, reason: NO_INPUT_EXPORTS });
    return null;
  }
  // a MessageChannel turn has no nested-timer clamp (setTimeout nested more than 5 deep waits at least 4 ms); one bounce is pending at a time
  const turns = new MessageChannel();
  let bounce: (() => void) | null = null;
  turns.port1.onmessage = () => {
    const f = bounce;
    bounce = null;
    f?.();
  };
  driver = new IdleDriver(
    input,
    {
      deliver: (code) => {
        // Refresh the sample before each resume while View FPS is enabled:
        // the guest's paint callback can replace the counter during its turn.
        if (fpsLabel && measuredFps !== null) {
          const memory = frameRateMemory();
          if (memory && frameRateLabel(memory)) putGuestFrameRate(memory, measuredFps);
        }
        return fruity?.deliver(code) ?? false;
      },
      now: () => nowAbs(),
      setTimer: (fn, ms) => deadlineWait(fn, ms),
      clearTimer: (h) => cancelDeadlineWait(h as DeadlineWait),
      yieldTurn: (fn) => {
        bounce = fn;
        turns.port2.postMessage(0);
      },
    },
    {
      processed: (list, tIdle) => {
        inlineAnswers.reset();
        flushLogs();
        const expanded = mergedMoves.expand(list, (s, x) => ({
          seq: s.seq,
          tPage: s.tPage,
          tInject: x.tInject,
          tIdle,
        }));
        post({ t: 'input-done', items: expanded });
        // decision 0223: what the engine drew in answer to the input is shown now only when the render Worker wants a frame (at most once per display rAF vsync); otherwise attach seqs to the next rAF present to avoid mid-vsync duplicate draws
        if (deskReady) {
          const seqs = expanded.map((x) => x.seq);
          try {
            const now = performance.now();
            if (!gate?.busy && (gate?.want || (!driver?.ready && now - lastWantAt >= 12))) deskTick(false, seqs);
            else pushDeferredAnswers(seqs);
          } catch (e) {
            log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
          }
        }
      },
      dropped: (seq, reason) => {
        for (const m of mergedMoves.take(seq)) post({ t: 'input-dropped', seq: m.seq, reason });
        post({ t: 'input-dropped', seq, reason });
      },
      resumed: (_code, abs, why) => {
        if (reports.resume(why)) post({ t: 'resume', abs, why });
      },
      // reported here, before the driver decides what the engine does next: the page must see this idle before the resume that may follow it at once (decision 0170: the next deadline is often already due)
      idle: (n, now, next, busyMs, at) => {
        reportIdle(n, now, next, busyMs, at);
      },
      lagCut: (ticks) => {
        lagCutTicks += ticks;
        const at = performance.now();
        if (at - lastLagLog > 5000) {
          lastLagLog = at;
          log(
            'warn',
            `the virtual clock fell ${(lagCutTicks / 10000).toFixed(0)} ms further behind the wall clock than the cap allows (S-clk-maxlag); it stays behind (no virtual time is skipped)`,
          );
          lagCutTicks = 0;
        }
      },
    },
    { maxLeadMs: 1, maxLagMs: 50 },
  );
  if (hzWanted !== null) driver.setHz(hzWanted);
  for (const x of early.take()) submitInOrder(driver, x.ev, x.seq, x.tPage, x.seq);
  return driver;
}

function onInput(seq: number, tPage: number, ev: import('../input/events.ts').RawInput): void {
  // counted first: the page takes the ring again once this is handled (RingWriter.push). A record it writes meanwhile is newer and stays behind in the ring (giveToDriver stops at it)
  ring?.messageHandled();
  const d = ensureDriver();
  if (d) {
    submitInOrder(d, ev, seq, tPage, seq);
    return;
  }
  if (fruity?.instance) post({ t: 'input-dropped', seq, reason: NO_INPUT_EXPORTS });
  else early.hold(ev, seq, tPage);
}
// an input the Worker queues itself (a message: the ring refused the event when the page sent it; the exit request): the ring's records the page wrote before it are given to the driver first, those
// below `below`. The page writes no record after a message until the Worker has handled it (RingWriter.push), so the ring holds none newer than it: no scheduler point or idle takes one ahead of it (#2040)
function submitInOrder(d: IdleDriver, ev: RawInput, seq: number, tPage: number, below: number): void {
  if (ring) submitAfterRing(ring, moves, mergedMoves, d, ev, seq, tPage, below);
  else d.submit(ev, seq, tPage);
}

// ---- decision 0280 (PROVISIONAL): the engine's scheduler reads the input ring itself (lift/harness/sigengine_idle.c ss_input_ring_poll; the import is called at every scheduler point, about 2,000 times a second while the engine runs) ----
// Before: an input waited in the ring until the engine reached an idle (the Worker's event loop ran only then), 133 ms (median, a click during playback) when the mixer is behind real time. Now the runtime takes the records at its next
// scheduler point and queues them with the functions the exports use; this file stages the records into the runtime's buffer and keeps the books; the answer (a present that changed a pixel) is tried every INLINE_TRY_MS from here
// too, since the Worker's own turn comes only at the idle. Nothing here calls a wasm export except deskTick (the present), which the idle path calls as well.
const RING_REC = 8,
  INLINE_TRY_MS = 4,
  INLINE_GIVEUP_MS = 150,
  MID_PAINT_DEFER_MS = 64;
let midPaintSince = 0;
function sceneReadyToPresent(api: DeskApi | null): boolean {
  if (!deskScene || !api?.sceneDirty) return true;
  const d = api.sceneDirty();
  if (d === 0) {
    midPaintSince = 0;
    return false;
  }
  if (d === 2) {
    const now = performance.now();
    if (midPaintSince === 0) midPaintSince = now;
    if (now - midPaintSince < MID_PAINT_DEFER_MS) return false;
  }
  midPaintSince = 0;
  return true;
}
// the order of the page's records (input-order.ts): the moves of one target wait in `moves`, the numbers merged into a move the driver has are in `mergedMoves`
const moves = new MoveMerger();
const mergedMoves = new MergedMoves();
let lastMoveInjectAt = 0;
const inlineStaged: Taken[] = [];
let inlineTryAt = 0;
const inlineAnswers = new InlineAnswers();
let lastWantAt = 0;
let deferredSince = 0;
const deferredAnswerSeqs: number[] = [];
function pushDeferredAnswers(seqs: number[]): void {
  if (seqs.length === 0) return;
  const now = performance.now();
  if (deferredAnswerSeqs.length > 512 || (deferredAnswerSeqs.length > 0 && now - deferredSince >= 150)) {
    deferredAnswerSeqs.length = 0;
  }
  if (deferredAnswerSeqs.length === 0) deferredSince = now;
  deferredAnswerSeqs.push(...seqs);
}
function takeDeferredAnswers(now: number): number[] | undefined {
  if (deferredAnswerSeqs.length === 0) return undefined;
  const fresh = now - deferredSince < 150 ? deferredAnswerSeqs.slice() : undefined;
  deferredAnswerSeqs.length = 0;
  return fresh;
}
// decision 0280, L1c (PROVISIONAL): which present may answer an inline input. The runtime writes ss_input_settled() into the word after the records (sigengine_idle.c): 1 = the guest has taken every event the page sent out of its queue, has retrieved every message made of
// them, and the thread that did waits in its message loop again. An input is answered only by a present that was started after a scheduler point that reported 1 (the picture then holds what the guest drew for it); a present before that, which shows
// only another change (the playhead), does not answer. No class name, no window kind.
let memI32Buf: ArrayBuffer | null = null,
  memI32View: Int32Array | null = null;
function ensureMemI32(mem: WebAssembly.Memory): Int32Array {
  if (memI32Buf !== mem.buffer) {
    memI32Buf = mem.buffer;
    memI32View = new Int32Array(memI32Buf);
  }
  return memI32View as Int32Array;
}
function readSettled(ptr: number, max: number): number {
  const mem = fruity?.memory;
  if (!mem) return 0;
  return ensureMemI32(mem)[(ptr >>> 2) + max * RING_REC] ?? 0;
}
function serviceRenderWant(): void {
  if (!deskReady || !gate || !gate.want || gate.busy) return;
  const mode = gate.presenter;
  if (mode === PRESENTER_NONE) return;
  if (mode === PRESENTER_SCENE) sceneOn();
  const api = compositor();
  if (!sceneReadyToPresent(api)) return;
  try {
    deskTick(false);
  } catch (e) {
    log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
  }
}
function inputPoll(ptr: number, max: number): number {
  noteSwitch(true);
  sendDeskReady();
  serviceRenderWant(); // honour render-worker rAF wants during startup (splash) as well as steady state
  deskPoll(); // fallback during long non-idle runs when rAF want hasn't arrived yet
  const d = driver,
    mem = fruity?.memory;
  if (!ring || !d || !d.ready || !mem) return 0;
  const settled = readSettled(ptr, max) === 1;
  inlineAnswers.noteSettled(d, settled);
  // an input the driver has queued (onInput's overflow, the exit request) is older than the ring's records: the engine gets it first, at its idle, so the ring waits for it
  if (!mayTakeAtPoll(d.queued, ring.pending, moves)) {
    if (d.awaitingCount > 0) answerInline();
    return 0;
  }
  const i32 = ensureMemI32(mem),
    base = ptr >>> 2;
  inlineStaged.length = 0;
  const stage = (t: Taken): void => {
    const o = base + inlineStaged.length * RING_REC,
      ev = t.ev;
    d.noteMerged(t.seqs.length - 1);
    i32[o + 6] = 0;
    if (ev.k === 'detached') {
      i32[o] = 4;
      i32[o + 1] = ev.kind;
      i32[o + 2] = ev.hwnd;
      i32[o + 3] = ev.a;
      i32[o + 4] = ev.b;
      i32[o + 6] = ev.c;
    } else if (ev.k === 'mouse') {
      i32[o] = 1;
      i32[o + 1] = ev.kind;
      i32[o + 2] = ev.x;
      i32[o + 3] = ev.y;
      i32[o + 4] = ev.data;
    } else if (ev.k === 'key') {
      i32[o] = 2;
      i32[o + 1] = ev.kind;
      i32[o + 2] = ev.vk;
      i32[o + 3] = ev.scan;
      i32[o + 4] = ev.ext;
    } else if (ev.k === 'text') {
      i32[o] = 5;
      i32[o + 1] = ev.op;
      i32[o + 2] = ev.unit;
      i32[o + 3] = ev.first ? 1 : 0;
      i32[o + 4] = 0;
    } else if (ev.k === 'display') {
      i32[o] = 3;
      i32[o + 1] = ev.kind;
      i32[o + 2] = ev.width;
      i32[o + 3] = ev.height;
      i32[o + 4] = 0;
    } else {
      // a kind the runtime does not take (takeAtPoll takes no syscmd): type 0 is refused by the runtime (sigengine_idle.c), so the input is reported dropped, not written as a stale word
      i32[o] = 0;
    }
    i32[o + 5] = t.seqs[t.seqs.length - 1]!.seq;
    i32[o + 7] = 0;
    if (isPointerMove(ev)) lastMoveInjectAt = performance.now();
    inlineStaged.push(t);
  };
  // syscmd and any later kind stay in the ring (with what follows them) for the idle: takeAtPoll stops there
  const taken = takeAtPoll(ring, moves, max, () => inlineStaged.length, stage);
  if (moves.waiting && inlineStaged.length < max) {
    const now = performance.now();
    const api = compositor();
    const paintingUnc = deskScene && api?.sceneDirty ? api.sceneDirty() === 2 : false;
    const elapsed = now - lastMoveInjectAt;
    if ((!paintingUnc && (settled || elapsed >= movePaceMs())) || elapsed >= MID_PAINT_DEFER_MS) moves.flush(stage);
  }
  if (taken) deskCounters.ringReads++;
  if (inlineStaged.length === 0 && d.awaitingCount > 0) answerInline(); // a record that stays in the ring (a syscmd waiting for the idle) must not stop the answers of the inputs taken before it
  return inlineStaged.length;
}
function inputDone(ptr: number, n: number): void {
  const d = driver,
    mem = fruity?.memory;
  if (!d || !mem) {
    inlineStaged.length = 0;
    return;
  }
  const i32 = ensureMemI32(mem),
    base = ptr >>> 2,
    at = nowAbs();
  const done: Injected[] = [];
  for (let i = 0; i < n; i++) {
    const st = inlineStaged[i];
    if (!st) continue;
    if (i32[base + i * RING_REC + 6] === 1) done.push(...injectionsOf(st, at));
    else
      for (const s of st.seqs)
        post({ t: 'input-dropped', seq: s.seq, reason: 'the engine refused the event (its input queue is full)' });
  }
  inlineStaged.length = 0;
  if (done.length > 0) inlineAnswers.inject(d, done, performance.now());
}
// the answer to the inputs the runtime took inline: the first compose that changed a pixel after the injection, by whichever path made it (this function, the render Worker's question: deskTick calls completeInline when it changes
// something and inputs await); this function tries a compose every INLINE_TRY_MS, and after INLINE_GIVEUP_MS without a change the inputs are finished without an answer (an input that changes no pixel)
/** the inputs the runtime took inline are done; `shown`: the present that answers them showed a change (their sequence numbers are returned, for the render Worker's latency report) */
function completeInline(shown: boolean, count?: number): number[] | undefined {
  const d = driver;
  if (!d) return undefined;
  const list = inlineAnswers.take(d, performance.now(), count);
  if (list.length === 0) return undefined;
  const at = nowAbs();
  const items = list.map((x) => ({ seq: x.seq, tPage: x.tPage, tInject: x.tInject, tIdle: at }));
  post({ t: 'input-done', items });
  return shown ? items.map((x) => x.seq) : undefined;
}
function answerInline(): void {
  const d = driver;
  if (!d || d.awaitingCount === 0 || !deskReady || inlineAnswers.since === 0) return;
  const t = performance.now();
  if (inlineAnswers.settledCount === 0) {
    if (t - inlineAnswers.since >= INLINE_GIVEUP_MS) completeInline(false);
    return;
  }
  if (!gate?.busy && sceneReadyToPresent(compositor())) {
    if (gate?.want) {
      inlineTryAt = t;
      try {
        deskTick(false);
      } catch (e) {
        log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
      }
    } else if (!driver?.ready && t - inlineTryAt >= INLINE_TRY_MS && t - lastWantAt >= 12) {
      inlineTryAt = t;
      try {
        deskTick(false);
      } catch (e) {
        log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
      }
    }
  }
  if (d.awaitingCount > 0 && performance.now() - inlineAnswers.since >= INLINE_GIVEUP_MS) completeInline(false);
}

// what the page is told about an idle (ReportThrottle: the first, then one per 40 ms; decision 0170)
function reportIdle(n: number, nowTicks: number, nextTicks: number, busyMs: number | null, abs: number): void {
  if (!reports.idle(n, abs)) return;
  const caps = { input: driver !== null, appview: fruity?.hasAppView ?? false, display: fruity?.hasDisplay ?? false };
  const memory = frameRateMemory();
  post({
    t: 'idle',
    n,
    now: nowTicks,
    next: nextTicks,
    busyMs,
    abs,
    caps,
    stats: driver?.stats ?? { ...newDriverStats(), idleCount: n },
    queued: driver?.queued ?? 0,
    ...(checkpoints.length ? { trace: checkpoints.splice(0) } : {}),
    memBytes: curMemory()?.buffer.byteLength,
    dwm: fruity?.dwmFlushes() ?? null,
    ...(fruity?.hostFileStats ? { hostFiles: fruity.hostFileStats } : {}),
    ...(memory ? { view: { frameRate: readFrameRateView(memory), cpuLoad: readCpuLoadHistory(memory) } } : {}),
  });
}

let fpsMemory: DataView | null = null;
let fpsLabel = 0;
let fpsCaption: string | null = null;
let measuredFps: number | null = null;

function frameRateMemory(): DataView | null {
  const buf = curMemory()?.buffer;
  if (!buf) return null;
  if (fpsMemory?.buffer !== buf) fpsMemory = new DataView(buf);
  return fpsMemory;
}

function pollFrameRateLabel(): void {
  const memory = frameRateMemory();
  if (!memory) return;
  const label = frameRateLabel(memory);
  const caption = readFrameRateCaption(memory, label);
  if (Boolean(label) !== Boolean(fpsLabel) || caption !== fpsCaption) {
    post({ t: 'frame-rate-label', enabled: label !== 0, caption });
  }
  if (!label) measuredFps = null;
  fpsLabel = label;
  fpsCaption = caption;
}

let cpuCaption: string | null = null;

function pollCpuLoadLabel(): void {
  const memory = frameRateMemory();
  if (!memory) return;
  const caption = cpuLoadCaption(memory);
  if (caption !== cpuCaption) post({ t: 'cpu-load-label', caption });
  cpuCaption = caption;
}

// the engine is waiting: then let the driver decide (give queued input, or wait for the engine's next deadline). The picture is not composed here (C-2): the render Worker asks for it (onRender 'want'), and its own frame loop
// is not held back by the engine's business, which is what the idle used to do with a compose every 20 ms while nothing moved
function onEngineIdle(n: number, nowTicks: number, nextTicks: number): void {
  idleAt = performance.now();
  if (!startMarked) {
    startMarked = true;
    mark('start_counts', {
      ...startCounts,
      writes: fruity?.deskWrites() ?? null,
      sites: fruity?.deskWriteSites() ?? null,
    });
  }
  const ck = trace.push(n, nowTicks, nextTicks);
  if (ck) checkpoints.push(ck);
  flushLogs();
  sendDeskReady();
  serviceRenderWant();
  pollSavedFiles();
  pollFrameRateLabel();
  pollCpuLoadLabel();
  storageNotice.deliver(() => fruity?.storageNotice() ?? false);
  ensureDriver();
  drainRing(); // the page's input waits in the ring: it is queued now, in order, and given to the engine by onIdle below
  if (driver) driver.onIdle(n, nowTicks, nextTicks);
  else reportIdle(n, nowTicks, nextTicks, null, nowAbs());
  armInputWait();
}

// the page writes a record and wakes this Worker with Atomics.notify on the ring (RingWriter.notify), not with a message. The wait is for the engine's idle only: while the engine runs, its scheduler
// points take the records (inputPoll), in order; a wait armed then would return at once for the records it sees. Armed again when the engine idles, so a record written while it runs is taken at the next idle.
let inputWaiting = false;
function armInputWait(): void {
  if (inputWaiting || !ring || !driver?.isIdle) return;
  inputWaiting = true;
  void ring.waitForWrite().then(() => {
    inputWaiting = false;
    deskCounters.wakes++;
    if (!driver?.isIdle) return;
    drainRing();
    armInputWait();
  });
}

// The engine is suspended in Show() while the page asks the person; only OPFS metadata is passed back to the guest.
function onFileDlgAnswer(id: number, answer: FileDlgAnswer): void {
  if (!fruity) return;
  // WEB-07: a write the browser refused while the page answered is the person's notice too (the engine shows it at its next idle); the engine gets the cancel either way
  if (!answer.ok && answer.storage) storageFault(answer.reason ?? 'the browser refused a write');
  const taken = fruity.answerFileDlg(id, answer);
  mark('filedlg_answer', { id, taken, ok: answer.ok });
  if (!taken) log('warn', `the page answered file dialog ${id}, which the engine is not waiting for`);
}

// at the engine's idle: a watched file (a Save target, or a .flp the engine wrote without a dialog: ss_filedlg.c) whose write the engine has finished goes to the page as a copy (never to a server; the page offers it as a download).
// The engine keeps the watch list and answers NULL when it is empty, so the poll needs no flag from the dialogs.
function pollSavedFiles(): void {
  for (let k = 0; k < 8 && fruity; k++) {
    const f = fruity.pollSaved();
    if (!f) return;
    offerSavedFile(regState?.userFiles, f, post, log);
  }
}

// ---- the engine's stdout / stderr, batched (the engine prints about 1,600 lines; a message per line would be noise) ----
// A-21: the queue is bounded (engine-log.ts): a run that prints without a pause keeps its first lines and its most recent ones (where the engine says why it stopped) and counts the rest
const engineLog = new EngineLogQueue();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
function pushLog(stream: 'out' | 'err', line: string): void {
  engineLog.push(stream, line);
  if (flushTimer === null) flushTimer = setTimeout(flushLogs, 100);
}
function flushLogs(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  for (const b of engineLog.take()) post({ t: 'engine-log', stream: b.stream, lines: b.lines });
}

async function start(): Promise<void> {
  if (!fruity) throw new Error('start before init');
  await startFruity(fruity);
}

/** Issue #1383: drain queued OPFS profile writes and close the saved registry cleanly when the run ends; never auto-wipe user state on crash */
async function closeRegState(): Promise<void> {
  const s = regState;
  regState = null;
  if (!s) return;
  s.releaseSaved();
  try {
    await s.flush();
  } finally {
    s.close();
  }
}

/** Issue #1385: the page is left (pagehide: a reload or a close). The FL main window is sent SC_CLOSE on the road the task bar's button takes (the IdleDriver, at the engine's idle), so FL
 * does what it does when the person closes its window: it closes the files it keeps open (a saved project is written at its close, and each write reaches the page's journal then).
 * Once; nothing when the engine has ended or has no such window. EXIT_SEQ is no input of the page's: the latency tracker takes no sample of it. */
const EXIT_SEQ = -1;
let runEnded = false;
let exitSent = false;
let restartRequested = false;
function onExitRequest(): void {
  if (exitSent || runEnded || !fruity) return;
  const lid = fruity.mainWindow();
  const d = ensureDriver();
  if (!lid || !d) {
    log('info', 'the page is left: the engine has no FL main window to close');
    return;
  }
  exitSent = true;
  // the exit request is the page's last event: every record in the ring was written before it
  submitInOrder(d, { k: 'syscmd', kind: IN.SYSCMD, lid, cmd: SC.CLOSE }, EXIT_SEQ, nowAbs(), Infinity);
  mark('exit_request', { lid });
}

// Issue #3100: a stop is an end the page did not ask for (exitSent: the page is left, a reload included) that is not the guest's clean exit with code 0. The kind of the stop after a reload is not known
// yet (settings.tsv: "the engine stops"), so a trap, a return without an exit code and a non-zero exit all get the stop note
function reportStop(result: EngineExit): void {
  if (exitSent || (result.kind === 'exit' && result.code === 0)) return;
  const last = lazyClient?.lastRead() ?? null;
  const lazyPath = last ? (lazyPaths[last.slot] ?? null) : null;
  log('warn', reloadStopNote({ lazyPath, lazyWaitMs: last?.waitMs ?? null, restoredRecords }));
}

async function startFruity(f: SigEngine): Promise<void> {
  mark('engine_start');
  const result = await f.run();
  runEnded = true;
  stopLazyTreeIo();
  await closeRegState();
  stopAudioReport();
  flushLogs();
  try {
    deskTick(false);
  } catch (e) {
    log('error', `final desktop present failed: ${String((e as Error)?.stack ?? e)}`);
  }
  const drawn = framesSent;
  mark('worker_done', { memoryBytes: curMemory()?.buffer.byteLength ?? null, drawn, hostFiles: f.hostFileStats });
  reportStop(result);
  if (result.kind === 'trap') {
    const c = classifyEngineError(result.message);
    post({
      t: 'exit',
      reason: 'trap',
      code: -1,
      message: `${c.what} (${c.kind})\n${result.message.slice(0, 1200)}`,
      presents: drawn,
    });
  } else if (result.kind === 'exit' && result.code !== 0) {
    post({
      t: 'exit',
      reason: 'stopped',
      code: result.code,
      message: `the engine exited with code ${result.code}`,
      presents: drawn,
    });
  } else {
    post({
      t: 'exit',
      reason: 'finished',
      code: result.code ?? 0,
      message: result.kind === 'returned' ? 'Module() returned without an exit code' : 'the engine exited with code 0',
      presents: drawn,
      ...(restartRequested ? { restart: true } : {}),
    });
  }
  // A-04: the engine has ended: its OS threads were ended by the runtime's dispose (wasm-runtime.ts), its timers are cleared above; this Worker's event loop (the input turns, the ring wait) goes with it
  self.close();
}

// ---- decision 0223: the desktop (the picture is drawn by the render Worker, render-worker.ts; C-2) ----
// The input: the page writes raw events into the ring (input/ring.ts). While the engine runs, its scheduler points take them (inputPoll); at its idle the rest is taken here, in order, and given to the
// engine as one batch (the IdleDriver). The ring is the only queue, so no input of the page can overtake another one.
function drainRing(): void {
  if (!ring) return;
  ensureDriver();
  const d = driver;
  if (!d) return;
  const n = giveToDriver(ring, moves, mergedMoves, d);
  if (n) deskCounters.ringReads++;
}

// The picture (C-2): the compositor of the runtime is asked to bring the picture up to date when the render Worker asks (onRender 'want'), and when an input is answered (answerInline, the processed inputs).
// A compose changes the picture in the engine's memory and the render Worker reads what changed from there (render-worker.ts). Nothing is composed while the render Worker has not read the last picture (gate.busy).
// The operating system's state that is not a picture (the cursor, the title of the foreground window, the taskbar) is read at each compose, as before.
const taskbarReport = new TaskbarReport();
const detachedReport = new DetachedReport();

function renderPost(m: EngineToRender, transfer: Transferable[] = []): void {
  port?.postMessage(m, transfer);
}

/** the compositor's API (decision 0223; scene: decision 0240), once the wasm is instantiated */
function compositor(): DeskApi | null {
  if (deskApi) return deskApi;
  deskApi = fruity?.deskApi ?? null;
  if (!deskApi && fruity?.instance && !deskMissingLogged) {
    deskMissingLogged = true;
    log('error', 'display method D: this engine build has no desktop compositor');
  }
  return deskApi;
}

/** tells the render Worker once that there is a compositor, and whether its description is to be drawn with WebGL (the scene exports exist) */
function sendDeskReady(): void {
  if (deskReady || !port) return;
  const api = compositor();
  if (!api) return;
  deskReady = true;
  const glQueue = fruity?.runtime.glQueue();
  renderPost({ t: 'desk-ready', scene: !!(api.scene && api.sceneMode), ...(glQueue ? { glQueue } : {}) });
}

/** the render Worker's messages: its question (compose now), the resync, the scene mode, and the answer to a test aid's read-pixels */
function onRender(m: RenderToEngine): void {
  switch (m.cmd) {
    case 'want':
      sendDeskReady();
      if (gate && !gate.want) break;
      if (!sceneReadyToPresent(compositor())) {
        if (frontDirty) syncFront();
        syncAppView();
        renderNoChange();
        break;
      }
      deskTick(true);
      break;
    case 'resync':
      compositor()?.resync();
      break;
    case 'scene-mode':
      sceneOn();
      break;
    case 'pixels': {
      const d = pendingDump;
      pendingDump = null;
      if (d !== null) post({ t: 'desk-dump', width: m.width, height: m.height, data: m.data, windows: d }, [m.data]);
      break;
    }
    case 'pixels-error':
      pendingDump = null;
      post({ t: 'desk-dump-error', message: m.message });
      break;
  }
}

/** Issue #1376 / Multi-WebView2 isolation: per-controller occlusion rects (and destroyed-HWND auto-close sentinel -1), sent only when changed */
function syncFront(): void {
  const api = compositor(),
    mem = fruity?.memory;
  frontDirty = false;
  if (!api?.frontOf || !mem) return;
  for (const id of activeWebView2Ids) {
    const p = api.frontOf(id) >>> 0;
    const words = new Int32Array(mem.buffer, p, 1 + 4 * FRONT_MAX);
    const rawCount = words[0] ?? 0;
    if (rawCount < 0) {
      activeWebView2Ids.delete(id);
      frontSentById.delete(id);
      post({ t: 'webview2', id, op: 'close' });
      continue;
    }
    const n = Math.min(rawCount, FRONT_MAX);
    const rects = Array.from(words.subarray(1, 1 + 4 * n));
    const key = rects.join(',');
    if (key === frontSentById.get(id)) continue;
    frontSentById.set(id, key);
    post({ t: 'webview2', id, op: 'front', rects });
  }
}

let frameLayout = '';
let contrastFrameLids: number[] = [];

/** Identify Settings by its native window class, not its title, position or active page.
 * The scene only has numeric LIDs; read the native window description when membership changes, not on paint or drag frames. */
function updateContrastFrames(api: DeskApi, buffer: ArrayBufferLike, ptr: number): number[] | undefined {
  const lids = sceneLayoutLids(buffer, ptr);
  if (!lids) return;
  const layout = lids.sort((a, b) => a - b).join(',');
  if (layout === frameLayout) return;
  const settings = Array.from(api.describe().matchAll(/^lid (\d+) [^"\n]* class "TMIDIForm" title /gm), (m) =>
    Number(m[1]),
  );
  frameLayout = layout;
  if (settings.length === contrastFrameLids.length && settings.every((lid) => contrastFrameLids.includes(lid))) return;
  contrastFrameLids = settings;
  return settings;
}

/** one compose (the picture brought up to date) and the hand-over to the render Worker: when the picture changed, it is told, with the inputs this change answers (`seqs`, and the inline ones); `reply`: the render Worker asked, so it is answered even when nothing changed. True when the picture changed */
function deskTick(reply: boolean, seqs?: number[]): boolean {
  const api = compositor(),
    mem = fruity?.memory;
  if (!api || !mem || !gate) {
    if (reply) renderNoChange();
    return false;
  }
  if (gate.busy || deskDumpWaiting > 0) {
    if (reply) renderNoChange();
    return false;
  }
  const settledN = inlineAnswers.settledCount; // decision 0280, L1c: read before the compose: the picture of this compose is composed after it
  const t0 = performance.now();
  const ptr = deskScene && api.scene ? api.scene() : api.compose();
  pendingComposeMs += performance.now() - t0;
  deskPtr = ptr;
  const buf = mem.buffer; // after the compose: it can grow the memory
  const gen = ptr === 0 ? gate.published : deskScene ? sceneGen(buf, ptr) : deskGen(buf, ptr);
  const changed = ptr !== 0 && gen !== gate.published;
  startCounts.composes++;
  if (changed) startCounts.changes++;
  if (changed || frontDirty) syncFront();
  const frameLids = changed && deskScene ? updateContrastFrames(api, buf, ptr) : undefined;
  let answers: number[] | undefined;
  if (changed) {
    const now = performance.now();
    gate.clearWant();
    lastWantAt = now;
    gate.publish(gen);
    framesSent++;
    if (settledN > 0) answers = completeInline(true, settledN); // decision 0280: the inputs the runtime took inline are answered by the first change that shows something
    const deferred = takeDeferredAnswers(now);
    if (deferred) answers = answers ? [...answers, ...deferred] : deferred;
    if (seqs) answers = answers ? [...answers, ...seqs] : seqs;
  } else if (seqs) {
    pushDeferredAnswers(seqs);
  }
  if (changed || reply) {
    const shared = buf instanceof SharedArrayBuffer ? buf : null;
    if (!shared && !sharedWarned) {
      sharedWarned = true;
      log('error', 'the engine memory is not shared: the render Worker cannot read the picture from it');
    }
    const sendBuf = shared !== null && shared !== lastSentSharedBuf ? shared : null;
    if (sendBuf) lastSentSharedBuf = sendBuf;
    renderPost({
      t: 'frame',
      changed,
      gen: gate.published,
      ptr,
      ...(sendBuf ? { buffer: sendBuf } : {}),
      ...(frameLids ? { contrastFrameLids: frameLids } : {}),
      composeMs: pendingComposeMs,
      ringReads: deskCounters.ringReads,
      wakes: deskCounters.wakes,
      ...(answers && answers.length > 0 ? { answers } : {}),
    });
    pendingComposeMs = 0;
  }
  syncAppView();
  return changed;
}

function syncAppView(): void {
  if (!fruity) return;
  const f = fruity;
  const r = osSync.sync(
    (sinceSeq) => f.readAppView(sinceSeq),
    performance.now(),
    (h) => f.cursorPicture(h),
  );
  if (r !== null) {
    // the picture goes before the osstate that names its handle (a handle number can be made again for another cursor)
    if (r.picture !== null) sendCursorPicture(r.picture);
    if (r.os !== null) post({ t: 'osstate', ...r.os, abs: nowAbs() });
  }
  // decision 0272: a minimized window with a taskbar button, as the engine says it (null: this build has no such export; nothing is posted)
  const tb = taskbarReport.next(fruity.taskbarIconic());
  if (tb !== null) post({ t: 'taskbar', lid: tb });
  // Issue #1597: the guest windows taken off their parent, as the engine says them (posted when the list changed)
  const det = detachedReport.next(fruity.detachedWindows());
  if (det !== null) post({ t: 'detached', windows: det });
}

// the operating-system state the page has, and the pictures of the shared and the made cursor it has (A-14): see OsStateSync
const osSync = new OsStateSync();

/** decision 0240: the scene mode is on, once (the render Worker's WebGL2 presenter reads the description, not the picture) */
function sceneOn(): void {
  const api = compositor();
  if (api && api.scene && api.sceneMode && !deskScene) {
    api.sceneMode(1);
    deskScene = true;
  }
}

// Issue #1520: the picture is shown while the engine runs without an idle (a start-up, a long run). The render Worker's question is answered only at the engine's idle, so the scheduler's points
// (inputPoll) bring the picture up to date too: at most every DESK_POLL_MS, and only when no idle came for that long (at an idle the render Worker's own question does it). A compose waits for a presenter
// to exist (the shared block says which): the first one must show the whole picture, and nothing composed before it would be shown.
// Issue #1548: kept at 50 ms. At 8 ms the picture's rate in the start did not move (4 a second both ways, far under the 20 of this cap), and it would add composes while the engine runs without an idle
const DESK_POLL_MS = 8;
let deskPollAt = -Infinity;
let idleAt = -Infinity;

// Issue #1578: the offers of a compose are the scheduler's points and the slice ends inside a callback (deskNotify). gapMaxMs is the longest stretch between two offers of either kind; schedGapMaxMs is the
// Issue #1548 definition (between two scheduler points only), kept so that the two can be read side by side; offers counts the slice ends that offered.
const startCounts = { switches: 0, gapMaxMs: 0, schedGapMaxMs: 0, offers: 0, composes: 0, changes: 0 };
let lastSwitchAt = -Infinity,
  lastSchedAt = -Infinity;
let startMarked = false;
function noteSwitch(sched: boolean): void {
  if (driver?.ready) return;
  const w = performance.now();
  if (lastSwitchAt > -Infinity) startCounts.gapMaxMs = Math.max(startCounts.gapMaxMs, w - lastSwitchAt);
  lastSwitchAt = w;
  if (!sched) {
    startCounts.offers++;
    return;
  }
  if (lastSchedAt > -Infinity) startCounts.schedGapMaxMs = Math.max(startCounts.schedGapMaxMs, w - lastSchedAt);
  lastSchedAt = w;
  startCounts.switches++;
}
/** Issue #1578: a slice end of the engine inside a callback (lift/runtime/ss_thread.c, only while no window table is being written): offers a compose/present without reading input ring. */
function deskNotify(): void {
  noteSwitch(false);
  sendDeskReady();
  serviceRenderWant();
  deskPoll();
}
function deskPoll(): void {
  const t = performance.now();
  if (t - deskPollAt < DESK_POLL_MS || t - idleAt < DESK_POLL_MS) return;
  deskPollAt = t;
  if (!port || !gate || !fruity || gate.busy) return;
  if (driver?.ready && !gate.want) return;
  sendDeskReady();
  const mode = gate.presenter;
  if (!deskReady || mode === PRESENTER_NONE) return;
  if (mode === PRESENTER_SCENE) sceneOn();
  const api = compositor();
  if (!sceneReadyToPresent(api)) return;
  try {
    deskTick(false);
  } catch (e) {
    log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
  }
}

/** #1392: the picture of a cursor the guest loaded from one of its modules or made with CreateIconIndirect, as the page is to have it (CursorPictureSync decides; its buffers are transferred, not copied again) */
function sendCursorPicture(cp: CursorPicturePost): void {
  const p = cp.picture;
  post(
    { t: 'cursorpic', handle: cp.handle, why: cp.why, picture: p },
    p === null ? [] : p.raw ? [p.rgba, p.raw] : [p.rgba],
  );
}

/** the answer to a question that found the picture busy: nothing changed (the render Worker's last picture is the one it has) */
function renderNoChange(): void {
  if (port && gate)
    renderPost({
      t: 'frame',
      changed: false,
      gen: gate.published,
      ptr: deskPtr,
      composeMs: 0,
      ringReads: deskCounters.ringReads,
      wakes: deskCounters.wakes,
    });
}

// A test aid (any display method): the compositor is asked for the whole desktop as the window table is now, and the picture is copied out. With display method D the next present shows everything again as well.
const DESK_DUMP_BUSY_RETRIES = 25;
const DESK_DUMP_RETRY_MS = 16;
let deskDumpWaiting = 0;
function deskDump(peek: boolean, retries = 0): void {
  const api = compositor(),
    mem = fruity?.memory;
  if (!api || !mem) {
    post({ t: 'desk-dump-error', message: 'this engine build has no desktop compositor' });
    return;
  }
  // peek: the picture as it is (what the render Worker last read), no compose; dump: the whole picture drawn again from the window table (the next present then shows everything)
  if (peek && deskScene) {
    // decision 0240: with WebGL the picture 'as it is' is the scene drawn again from the textures the browser holds: the render Worker reads it back, the answer comes as 'pixels'
    pendingDump = api.describe();
    renderPost({ t: 'read-pixels' });
    return;
  }
  if (!peek && gate?.busy) {
    if (retries < DESK_DUMP_BUSY_RETRIES) {
      deskDumpWaiting++;
      setTimeout(() => {
        deskDumpWaiting--;
        deskDump(false, retries + 1);
      }, DESK_DUMP_RETRY_MS);
      return;
    }
    post({ t: 'desk-dump-error', message: 'the picture is being shown: ask again' });
    return;
  }
  let st: DeskState | null = null;
  if (peek) st = deskPtr ? readDeskState(mem.buffer, deskPtr) : null;
  else {
    api.resync();
    deskPtr = api.compose();
    st = readDeskState(mem.buffer, deskPtr);
  } // the buffer after compose: it can grow the memory
  if (!st) {
    post({ t: 'desk-dump-error', message: 'the compositor has no picture yet' });
    return;
  }
  const data = new Uint8Array(mem.buffer, st.pixels >>> 0, st.height * st.stride).slice().buffer as ArrayBuffer; // decision 0271: a SharedArrayBuffer's slice() is a SharedArrayBuffer, which cannot be in the transfer list (DataCloneError in Firefox without WebGL); a Uint8Array's slice() copies into a plain ArrayBuffer
  if (!peek) api.resync();
  post({ t: 'desk-dump', width: st.width, height: st.height, data, windows: api.describe() }, [data]);
}

function guestText(markers: string[], radius: number, minRun: number): void {
  const mem = fruity?.memory;
  if (!mem) {
    post({ t: 'desk-dump-error', message: 'the engine has no memory to read yet' });
    return;
  }
  const { best, near } = readGuestText(new Uint8Array(mem.buffer), markers, radius, minRun);
  post({ t: 'guest-text', memBytes: mem.buffer.byteLength, best, near });
}
