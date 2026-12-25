// Page side of the engine Worker: spawns it and the render Worker (C-2), sends the loaded bundle, hands the engine the input ring and the link to the render Worker, and hands the render Worker the one desktop canvas (decision 0223).
import type { Manifest } from '../bundle/manifest.ts';
import type { StoredPackLocation } from '../bundle/loader.ts';
import { IN, type RawInput } from '../input/events.ts';
import { browserWorkerDiagHost, diagnoseWorkerStart, isPlainWorkerStartEvent } from './worker-diag.ts';
import { parseRequest, type FileDlgAnswer, type FileDlgRequest } from './filedlg.ts';
import type {
  BundleAssets,
  DeskHandover,
  FromWorker,
  GuestTextBest,
  GuestTextNear,
  InterpStats,
  RenderHandover,
  ToRender,
  ToWorker,
} from './protocol.ts';
import { newRingBuffer, RingWriter } from '../input/ring.ts';
import { EarlyInputs } from './input-order.ts';
import { newDeskControl } from './desk-link.ts';
import type { MidiPortName } from './midi-ports.ts';

/** the stack of a browser error, when it has one (the event's `error` is any: only a string `stack` is taken) */
const stackOf = (e: unknown): string | undefined => {
  const s = (e as { stack?: unknown } | null | undefined)?.stack;
  return typeof s === 'string' ? s : undefined;
};

export interface ExitInfo {
  reason: 'finished' | 'stopped' | 'trap';
  code: number;
  message: string;
  presents: number;
  restart?: boolean;
}

/** Issue #1502: the time the engine has, after the page is left, to close FL and run FL's shutdown (a frame: the engine is ended when it is longer) */
export const EXIT_FRAME_MS = 4000;
/** A-03: the time an idle engine has, after the page asked it to end, to end (close its files and say so) before its Workers are terminated */
export const STOP_GRACE_MS = 3000;

/** WEB-10: what the page does with an error the engine reports. Fatal (the run cannot go on): the error is shown, and after the start the page ends the engine too, so that no engine runs behind it. Not fatal: the engine goes on, and the page only records the error */
export function engineFaultPlan(fatal: boolean, started: boolean): { showsError: boolean; endsEngine: boolean } {
  return { showsError: fatal, endsEngine: fatal && started };
}

export interface ClientEvents {
  log(level: 'info' | 'warn' | 'error', text: string): void;
  exit(info: ExitInfo): void;
  /** `fatal`: the run cannot go on (a Worker failed, the engine trapped). Not fatal: the engine goes on past it (WEB-07: a write to the storage that did not happen). `stack` is the stack of the error when the browser gives one (L-129: the error report keeps its frames) */
  error(phase: string, message: string, fatal: boolean, stack?: string): void;
  /** L-129: a guest thread (an operating system pthread Worker) failed; the engine goes on without it */
  threadError?(tid: number, message: string): void;
  /** L-129: the desktop's WebGL context was lost again, or not restored in time (render Worker) */
  renderError?(where: string, message: string): void;
  /** a named instant reported by the Worker; `at` is milliseconds since the page's navigation started (performance.now() of the page) */
  mark?(name: string, at: number, detail?: Record<string, unknown>): void;
  /** lines the engine printed (stdout 'out', stderr 'err') */
  engineLog?(stream: 'out' | 'err', lines: string[]): void;
  /** the engine entered an idle (decision 0136); the whole message of the Worker */
  idle?(m: Extract<FromWorker, { t: 'idle' }>): void;
  resume?(m: Extract<FromWorker, { t: 'resume' }>): void;
  inputDone?(items: Extract<FromWorker, { t: 'input-done' }>['items']): void;
  inputDropped?(seq: number, reason: string): void;
  /** decision 0193: the engine is suspended in a file dialog and asks the person; answer with EngineClient.answerFileDlg */
  fileDlg?(id: number, request: FileDlgRequest): void;
  /** decision 0193: a file the engine saved is complete (a copy of its bytes) */
  savedFile?(file: { guestPath: string; name: string; size: number; opfsPath: string }): void;
  /** decision 0223: the page's one canvas for the desktop; it is handed to the Worker (transferControlToOffscreen), after which the page draws nothing on it */
  deskCanvas(): HTMLCanvasElement;
  /** decision 0223: the cursor and the title of the foreground window, when they changed */
  osstate?(m: Extract<FromWorker, { t: 'osstate' }>): void;
  /** #1392: the picture of a cursor the guest loaded from one of its modules (sent before the osstate that names its handle) */
  cursorPicture?(m: Extract<FromWorker, { t: 'cursorpic' }>): void;
  /** decision 0223: the desktop presenter's counters and the instants of its presents (at most every 100 ms) */
  desk?(m: Extract<FromWorker, { t: 'desk' }>): void;
  /** decision 0272: the engine's first minimized window with a taskbar button changed (0: none) */
  taskbar?(m: Extract<FromWorker, { t: 'taskbar' }>): void;
  /** Issue #1597: the guest windows taken off their parent changed (the list; empty: none is detached any more) */
  detached?(m: Extract<FromWorker, { t: 'detached' }>): void;
  detachedCanvas?(m: Extract<FromWorker, { t: 'detached-canvas' }>): void;
  /** Issue #1362 / Multi-WebView2 isolation: what the engine's WebView2 model was asked */
  webview2?(m: Extract<FromWorker, { t: 'webview2' }>): void;
  /** Untruncated WebView2 host operation delivered via WasmRuntime handler */
  webview2Op?(m: Extract<FromWorker, { t: 'webview2-op' }>): void;
  /** External browser bridge: ShellExecuteW/A/ExW requested opening a validated http(s):// URL */
  openUrl?(url: string): void;
  /** Issue #1848: the guest took this refresh rate for its DwmFlush pace; it does not change after this */
  dwmLatched?(hz: number): void;
  frameRateLabel?(enabled: boolean, caption: string | null): void;
  /** the CPU Load field's caption (the gauge's ValueText), null when the field shows none */
  cpuLoadLabel?(caption: string | null): void;
  /** #1389: the engine's Copy: the text to write to the operating system's clipboard */
  clipboardWrite?(text: string): void;
  /** the engine's Copy of a bitmap (CF_DIB): the PNG the engine made of it, for the operating system's clipboard */
  clipboardWritePng?(png: Uint8Array): void;
  /** #1389: the engine's Paste asks for the operating system's clipboard text; answer with EngineClient.clipboardAnswer(id, text | null) */
  clipboardRead?(id: number): void;
  /** the engine's Paste of a bitmap asks for the operating system's image; answer with EngineClient.clipboardPngAnswer(id, png | null) */
  clipboardReadPng?(id: number): void;
  /** the engine asks whether the operating system's clipboard holds an image; answer with EngineClient.clipboardProbeAnswer(id, has) */
  clipboardProbePng?(id: number): void;
  /** #1406: a question about the formats asks whether the operating system's clipboard holds text; answer with EngineClient.clipboardProbeAnswer(id, has) */
  clipboardProbe?(id: number): void;
  /** AUD-01: the guest sent a short message to the MIDI output port with this id (the first bytes.length bytes of it are sent) */
  midiOut?(portId: string, bytes: Uint8Array): void;
  /** on-demand request from the engine Worker for a lazy file whose bytes have not been delivered yet */
  lazyNeed?(path: string): void;
}

export class EngineClient {
  private worker: Worker | null = null;
  /** C-2: the render Worker (draws the desktop canvas) */
  private render: Worker | null = null;
  private readonly readbacks = new Map<string, (m: FromWorker) => void>();
  private readyResolve: (() => void) | null = null;
  /** A-03: the start is pending; a Worker that fails before it is ready rejects `init` */
  private readyReject: ((e: Error) => void) | null = null;
  /** A-03: the grace the page gives an idle engine after its stop request (stop) */
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  /** A-03/A-04: a question to the Workers after the engine has ended is answered with this failure at once (the Workers are gone) */
  private static readonly ENDED = 'the engine has ended';
  private exitInfo: ExitInfo | null = null;
  /** a Worker failed: the run ends as a trap (workerDied), so a stop the page makes in reply to its error does not end it as a stop */
  private failed = false;
  private exitAsked = false;
  private exitWaiters: ((i: ExitInfo) => void)[] = [];
  private isIdle = false;
  private readonly events: ClientEvents;
  /** AUD-01: the MIDI ports the page has connected now (ids), for the Worker that is made later */
  private midi: { inputs: MidiPortName[]; outputs: MidiPortName[] } = { inputs: [], outputs: [] };
  private dumpWaiter: ((m: FromWorker) => void) | null = null;
  private interpWaiters: ((stats: InterpStats | null) => void)[] = [];
  /** Snapshot ss-interp fallback counters (calls, insns, top-16 hot VAs) */
  interpStats(): Promise<InterpStats | null> {
    if (!this.worker || this.exitInfo) return Promise.resolve(null);
    return new Promise((res) => {
      this.interpWaiters.push(res);
      this.send({ cmd: 'interp-stats' });
    });
  }
  /** decision 0223 (a test aid): the compositor's whole picture as the window table is now */
  deskDump(peek = false): Promise<{ width: number; height: number; data: ArrayBuffer; windows: string }> {
    return new Promise((res, rej) => {
      if (!this.worker || this.exitInfo) return rej(new Error(EngineClient.ENDED));
      this.dumpWaiter = (m) => {
        if (m.t === 'desk-dump') res({ width: m.width, height: m.height, data: m.data, windows: m.windows });
        else if (m.t === 'desk-dump-error') rej(new Error(m.message));
      };
      this.send({ cmd: peek ? 'desk-peek' : 'desk-dump' });
    });
  }
  /** #1358 (a test aid): the text the engine's memory holds for the markers (read only; the Worker's guestText). minRun: the shortest printable run that radius > 0 lists */
  guestText(
    markers: string[],
    radius = 0,
    minRun = 2,
  ): Promise<{ memBytes: number; best: GuestTextBest | null; near: GuestTextNear[] }> {
    return new Promise((res, rej) => {
      if (!this.worker || this.exitInfo) return rej(new Error(EngineClient.ENDED));
      this.dumpWaiter = (m) => {
        if (m.t === 'guest-text') res({ memBytes: m.memBytes, best: m.best, near: m.near });
        else if (m.t === 'desk-dump-error') rej(new Error(m.message));
      };
      this.send({ cmd: 'guest-text', markers, radius, minRun });
    });
  }
  /** C-6 (#1310, a test aid): the engine's window-API trace on or off (the answer is the engine's stderr, not a message) */
  windowApiTrace(on: boolean): void {
    this.worker?.postMessage({ cmd: 'window-api-trace', on } satisfies ToWorker);
  }
  /** Issue #1402: the page's measured rate of requestAnimationFrame; the engine is paced at it from its next idle */
  setHz(hz: number): void {
    this.worker?.postMessage({ cmd: 'hz', hz } satisfies ToWorker);
  }
  setFrameRate(fps: number): void {
    this.send({ cmd: 'frame-rate', fps });
  }
  /** Issue #1816: a pack the engine started from as bytes is stored now; the engine reads the stored copy from here on */
  packStored(which: 'seed' | 'dll', location: StoredPackLocation): void {
    this.worker?.postMessage({ cmd: 'pack-stored', which, location } satisfies ToWorker);
  }
  /** decision 0223: the page's end of the input ring */
  private ring: RingWriter | null = null;
  /** WEB-10: the page's input sent before init has made the ring (the engine is still loading): kept in the order sent, and given to the ring by init */
  private readonly early = new EarlyInputs((seq, reason) => this.events.inputDropped?.(seq, reason));
  /** events that did not fit in the ring and went as messages, and the Workers woken on the ring (a parked Worker waits for a notify) */
  ringStats = { viaMessage: 0, wakes: 0 };
  private wakePending = false;

  constructor(events: ClientEvents) {
    this.events = events;
  }

  private send(m: ToWorker, transfer: Transferable[] = []): void {
    this.worker?.postMessage(m, transfer);
  }
  private renderSend(m: ToRender): void {
    this.render?.postMessage(m);
  }

  /** spawns the Workers, sends the bundle and resolves when the engine is loaded */
  async init(manifest: Manifest, assets: BundleAssets): Promise<void> {
    const workerCreatedAt = performance.now();
    // NOTE (decision 0189): keep `new Worker(new URL('./worker.ts', import.meta.url), …)` as ONE expression: Vite recognises the Worker only in this form (a `new URL(…)` kept in a variable is emitted as a plain asset `worker-*.ts`, which the server sends with the wrong MIME type and the Worker does not start)
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'ss-engine' });
    this.worker = w;
    w.onmessage = (ev: MessageEvent<FromWorker>) => this.onMessage(ev.data, 'engine');
    w.onerror = (ev) => {
      const msg = `${ev.message || 'the engine Worker raised an error'} (${ev.filename}:${ev.lineno})`;
      this.workerFailed('worker', msg, stackOf(ev.error));
      // decision 0189: a plain event (no message) = the main script was not loaded; record what the page can still learn (no retry, nothing hidden)
      if (isPlainWorkerStartEvent(ev))
        void diagnoseWorkerStart(ev, browserWorkerDiagHost(), workerCreatedAt).then((d) => {
          (globalThis as { __ssWorkerStartFailure?: unknown }).__ssWorkerStartFailure = d;
          this.events.log('warn', `worker start failure diagnostics: ${JSON.stringify(d)}`);
        });
    };
    w.onmessageerror = () => {
      this.workerFailed('worker', 'a message from the engine Worker could not be deserialised');
    };
    // C-2: the desktop is drawn by a second Worker (render-worker.ts); the one canvas goes to it, and the engine composes and says when the picture changed (the link is a MessageChannel between the two)
    // NOTE: as for the engine Worker, the constructor is one expression (decision 0189)
    const r = new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module', name: 'ss-render' });
    this.render = r;
    r.onmessage = (ev: MessageEvent<FromWorker>) => this.onMessage(ev.data, 'render');
    // a render Worker that crashes fails the start before the engine is ready, and ends the run after it (the desktop cannot be drawn any more; A-03)
    r.onerror = (ev) => {
      this.workerFailed(
        'render',
        `${ev.message || 'the render Worker raised an error'} (${ev.filename}:${ev.lineno})`,
        stackOf(ev.error),
      );
    };
    r.onmessageerror = () => {
      this.workerFailed('render', 'a message from the render Worker could not be deserialised');
    };
    const ready = new Promise<void>((res, rej) => {
      this.readyResolve = res;
      this.readyReject = rej;
    });
    const transfer: Transferable[] = [assets.seed, assets.dll].flatMap((p) =>
      p.kind === 'memory' ? [p.bytes.buffer as ArrayBuffer] : [],
    );
    const off = this.events.deskCanvas().transferControlToOffscreen();
    const sab = newRingBuffer();
    this.ring = new RingWriter(sab);
    const ctl = newDeskControl();
    const link = new MessageChannel();
    const renderDesk: RenderHandover = { canvas: off, port: link.port1, ctl };
    r.postMessage({ cmd: 'init', desk: renderDesk } satisfies ToRender, [off, link.port1]);
    const desk: DeskHandover = { ring: sab, ctl, port: link.port2 };
    transfer.push(link.port2);
    const msg: ToWorker = { cmd: 'init', manifest, assets, desk };
    // the packs are handed over, not copied (the DLL pack alone is about 70 MB)
    this.send(msg, transfer);
    // AUD-01: the MIDI ports known before the Worker existed (the page asks for them when the client is made)
    this.send({ cmd: 'midi-ports', inputs: this.midi.inputs, outputs: this.midi.outputs } satisfies ToWorker);
    // WEB-10: the input the page took while the engine was loading goes into the ring first, in the order it was sent; the Worker reads the ring from its first idle
    for (const x of this.early.take()) this.sendInput(x.seq, x.tPage, x.ev);
    await ready;
  }

  start(): void {
    this.send({ cmd: 'start' });
  }
  /**
   * Issue #1385: the page is left (pagehide): the engine closes the FL main window, so FL closes the files it keeps open (the Worker's onExitRequest; once).
   * Issue #1502: the close is followed by FL's shutdown (instance->vtable[0]; a reading: the settings and the Recent list may be written there). The engine has EXIT_FRAME_MS for it;
   * when it has not ended by then it is stopped (stop): an idle engine is asked to end and has STOP_GRACE_MS more, otherwise its Workers are terminated. So the Workers are gone
   * at most EXIT_FRAME_MS + STOP_GRACE_MS after the page is left. pagehide does not wait: the frame is a timer.
   */
  exitRequest(): void {
    if (this.exitAsked || !this.worker) return;
    this.exitAsked = true;
    this.worker.postMessage({ cmd: 'exit-request' } satisfies ToWorker);
    setTimeout(() => {
      if (this.exitInfo !== null) return;
      this.events.log(
        'warn',
        `the page is left: the engine did not end within ${EXIT_FRAME_MS / 1000} s; it is ended now`,
      );
      this.stop();
    }, EXIT_FRAME_MS);
  }
  /** An exit already requested from FL cannot be undone by canceling a navigation. */
  get exitWasRequested(): boolean {
    return this.exitAsked;
  }
  /** decision 0193: the person's answer to the engine's file dialog `id` (the File objects go to the Worker, which reads them into the engine's memory) */
  /** Issue #1362 / Multi-WebView2 isolation: the page's face for controller `id` has loaded the document of the navigation */
  webview2Loaded(id: number): void {
    this.worker?.postMessage({ cmd: 'webview2-loaded', id } satisfies ToWorker);
  }
  /** Issue #1362: a message the face's document posted (window.chrome.webview.postMessage) */
  webview2Message(json: string): void {
    this.worker?.postMessage({ cmd: 'webview2-message', json } satisfies ToWorker);
  }
  /** Untruncated bidirectional WebView2 reply from page to guest runtime */
  webview2Reply(
    id: number,
    kind: 'message' | 'exec-result' | 'new-window' | 'host-set',
    seq: number,
    payload: string,
  ): void {
    this.worker?.postMessage({ cmd: 'webview2-reply', id, kind, seq, payload } satisfies ToWorker);
  }
  /** #1389: the operating system's clipboard text the page read for the engine's Paste (null: none, or the page could not read it) */
  clipboardAnswer(id: number, text: string | null): void {
    this.worker?.postMessage({ cmd: 'clipboard-text', id, text } satisfies ToWorker);
  }
  /** the operating system's image as a PNG (null: none) for the engine's Paste of a bitmap */
  clipboardPngAnswer(id: number, png: Uint8Array | null): void {
    this.worker?.postMessage({ cmd: 'clipboard-png-answer', id, png } satisfies ToWorker);
  }
  /** #1406: the answer to a clipboardProbe request (whether the clipboard holds text; no content is read for it) */
  clipboardProbeAnswer(id: number, has: boolean): void {
    this.worker?.postMessage({ cmd: 'clipboard-probe-answer', id, has } satisfies ToWorker);
  }

  /** AUD-01: the MIDI ports the page has connected now (the ids and names of the inputs and of the outputs); kept, and sent to the engine Worker once it exists */
  midiPorts(inputs: MidiPortName[], outputs: MidiPortName[]): void {
    this.midi = { inputs, outputs };
    this.worker?.postMessage({ cmd: 'midi-ports', inputs, outputs } satisfies ToWorker);
  }
  /** AUD-01: a message an input port of the page received; the engine Worker queues it for the guest (no engine yet: nothing to deliver to) */
  midiIn(id: string, bytes: Uint8Array): void {
    this.worker?.postMessage({ cmd: 'midi-in', id, bytes } satisfies ToWorker);
  }
  /** Issue #2252 (prerequisite): files dropped on the page at the screen point (x, y); the engine Worker posts them to the window there */
  dropFiles(x: number, y: number, names: string[]): void {
    this.worker?.postMessage({ cmd: 'drop-files', x, y, names } satisfies ToWorker);
  }
  answerFileDlg(id: number, answer: FileDlgAnswer): void {
    this.worker?.postMessage({ cmd: 'filedlg-answer', id, answer } satisfies ToWorker);
  }
  /** a raw input event for the engine (decision 0141); `tPage` is the instant the DOM event was handled */
  sendInput(seq: number, tPage: number, ev: RawInput): void {
    // WEB-10: from the page's load on the input is the engine's. Before init has made the ring it waits in `early`; init sends it on in order (below)
    if (!this.ring) {
      this.early.hold(ev, seq, tPage);
      return;
    }
    // decision 0223: with display method D the event goes into the shared ring; the Worker waits on the ring while it is idle, and is woken once per frame (wakeOnFrame).
    // An event the ring refuses goes by message, and so does each event after it until the Worker has handled that message (RingWriter.push): the order of the page's input is kept (#2040)
    if (this.ring.push(seq, tPage, ev)) {
      if (ev.k !== 'mouse' || ev.kind !== IN.MOVE) this.ringStats.wakes += this.ring.notify();
      else this.wakeOnFrame();
      return;
    }
    this.ring.noteMessage();
    this.ringStats.viaMessage++;
    this.worker?.postMessage({ cmd: 'input', seq, tPage, ev } satisfies ToWorker);
  }

  attachDetached(lid: number, id: number, el: HTMLCanvasElement): void {
    if (!this.render) throw new Error('the render Worker is not running');
    const canvas = el.transferControlToOffscreen();
    this.render.postMessage({ cmd: 'detached-add', lid, id, canvas } satisfies ToRender, [canvas]);
  }

  removeDetached(lid: number, id: number): void {
    this.render?.postMessage({ cmd: 'detached-remove', lid, id } satisfies ToRender);
  }

  openerVisibility(hidden: boolean): void {
    this.render?.postMessage({ cmd: 'opener-visibility', hidden } satisfies ToRender);
  }
  /**
   * Wake the idle engine Worker once per DOM event batch via microtask (coalesces burst pointermove events without adding up to 16.7 ms rAF wait).
   */
  private wakeOnFrame(): void {
    if (this.wakePending || !this.ring) return;
    this.wakePending = true;
    const ring = this.ring;
    queueMicrotask(() => {
      this.wakePending = false;
      this.ringStats.wakes += ring.notify();
    });
  }
  /**
   * The engine runs synchronously inside its wasm stack, so a running engine cannot be asked to stop: if it is idle (waiting for input) the session is ended,
   * otherwise the Worker is terminated (what the engine had drawn stays on the canvas).
   */
  stop(): void {
    if (this.failed) return; // the failed Worker ends the run as a trap (workerDied), not as a stop
    if (this.isIdle && this.worker) {
      this.worker.postMessage({ cmd: 'end-idle' } satisfies ToWorker);
      // A-03: the engine may have resumed before the request arrived (its end is then kept for its next idle); when it has not ended within the grace, it is ended by force
      this.stopTimer ??= setTimeout(() => {
        this.stopTimer = null;
        this.finishExit({
          reason: 'stopped',
          code: -1,
          message: `the engine did not end within ${STOP_GRACE_MS / 1000} s of the page's request; its Worker was terminated`,
          presents: 0,
        });
      }, STOP_GRACE_MS);
      return;
    }
    this.finishExit({
      reason: 'stopped',
      code: -1,
      message: 'the engine Worker was terminated by the page while the engine was running',
      presents: 0,
    });
  }
  terminate(): void {
    this.worker?.terminate();
    this.worker = null;
    this.render?.terminate();
    this.render = null;
    for (const w of this.interpWaiters.splice(0)) w(null);
    // A-03: a request still waiting for its answer from the Workers is answered now (with the failure), so that no caller waits for good
    const dump = this.dumpWaiter;
    this.dumpWaiter = null;
    dump?.({ t: 'desk-dump-error', message: EngineClient.ENDED });
    for (const [key, f] of this.readbacks) {
      this.readbacks.delete(key);
      f({ t: 'readback-error', key, message: EngineClient.ENDED });
    }
  }
  /** a Worker failed (an uncaught error, or a message it could not be read): the error is told first, then the Worker's death ends the run (workerDied) */
  private workerFailed(phase: string, message: string, stack?: string): void {
    this.failed = true;
    this.events.error(phase, message, true, stack);
    this.workerDied(message);
  }
  /** A-03: a Worker died. Before the engine is ready the start fails (`init` rejects); after it, the engine has ended */
  private workerDied(message: string): void {
    const reject = this.readyReject;
    if (reject) {
      this.readyResolve = null;
      this.readyReject = null;
      this.terminate();
      reject(new Error(message));
      return;
    }
    this.finishExit({ reason: 'trap', code: -1, message, presents: 0 });
  }

  whenExited(): Promise<ExitInfo> {
    if (this.exitInfo) return Promise.resolve(this.exitInfo);
    return new Promise((res) => this.exitWaiters.push(res));
  }

  /** SHA-256 of the RGBA bytes the canvas of `key` shows (the WebGL2 presenter's readPixels). The render Worker owns the OffscreenCanvas ('desk' for the desktop canvas of display method D) and answers. */
  async readback(key: string): Promise<{ width: number; height: number; sha256: string }> {
    return new Promise((res, rej) => {
      if (!this.render || this.exitInfo) return rej(new Error(EngineClient.ENDED));
      this.readbacks.set(key, (m) => {
        if (m.t === 'readback') res({ width: m.width, height: m.height, sha256: m.sha256 });
        else if (m.t === 'readback-error') rej(new Error(m.message));
      });
      this.renderSend({ cmd: 'readback', key });
    });
  }

  /** the engine has ended (for any reason): both Workers are terminated (the desktop's frame loop goes with the render Worker), the waiters are answered, and the page is told once */
  private finishExit(info: ExitInfo): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    this.terminate();
    this.events.exit(info);
    for (const w of this.exitWaiters.splice(0)) w(info);
  }

  /** `from`: the Worker the message came from. An error the engine reports before it is ready fails the start; the render Worker's errors (e.g. the desktop not shown) do not */
  private onMessage(m: FromWorker, from: 'engine' | 'render'): void {
    switch (m.t) {
      case 'ready':
        if (this.readyResolve) {
          this.readyResolve();
          this.readyResolve = null;
          this.readyReject = null;
        }
        break;
      case 'mark':
        this.events.mark?.(m.name, m.abs - performance.timeOrigin, m.detail);
        break;
      case 'engine-log':
        this.events.engineLog?.(m.stream, m.lines);
        break;
      case 'idle':
        this.isIdle = true;
        this.events.idle?.(m);
        break;
      case 'resume':
        this.isIdle = false;
        this.events.resume?.(m);
        break;
      case 'input-done':
        this.events.inputDone?.(m.items);
        break;
      case 'input-dropped':
        this.events.inputDropped?.(m.seq, m.reason);
        break;
      case 'log':
        this.events.log(m.level, m.text);
        break;
      case 'exit':
        this.finishExit({
          reason: m.reason,
          code: m.code,
          message: m.message,
          presents: m.presents,
          ...(m.restart ? { restart: true } : {}),
        });
        break;
      case 'thread-error':
        this.events.threadError?.(m.tid, m.message);
        break;
      case 'render-error':
        this.events.renderError?.(m.where, m.message);
        break;
      case 'error':
        this.events.error(m.phase, m.message, m.fatal);
        if (m.fatal && from === 'engine' && this.readyReject) this.workerDied(m.message); // the engine's start failed (A-03)
        break;
      case 'readback':
      case 'readback-error': {
        const f = this.readbacks.get(m.key);
        this.readbacks.delete(m.key);
        f?.(m);
        break;
      }
      case 'filedlg-request': {
        const req = parseRequest(m.request);
        if (req === null) {
          this.events.log('warn', `file dialog ${m.id}: the request has a shape the page does not know; cancelled`);
          this.answerFileDlg(m.id, { ok: false, reason: 'unknown request' });
          break;
        }
        if (this.events.fileDlg) this.events.fileDlg(m.id, req);
        else this.answerFileDlg(m.id, { ok: false, reason: 'no dialog in this page' });
        break;
      }
      case 'saved-file':
        this.events.savedFile?.({ guestPath: m.guestPath, name: m.name, size: m.size, opfsPath: m.opfsPath });
        break;
      case 'pong':
        break;
      case 'desk-dump':
      case 'desk-dump-error':
      case 'guest-text': {
        const f = this.dumpWaiter;
        this.dumpWaiter = null;
        f?.(m);
        break;
      }
      case 'frame-rate-label':
        this.events.frameRateLabel?.(m.enabled, m.caption);
        break;
      case 'cpu-load-label':
        this.events.cpuLoadLabel?.(m.caption);
        break;
      case 'osstate':
        this.events.osstate?.(m);
        break;
      case 'cursorpic':
        this.events.cursorPicture?.(m);
        break;
      case 'desk':
        this.events.desk?.(m);
        break;
      case 'taskbar':
        this.events.taskbar?.(m);
        break;
      case 'detached':
        this.events.detached?.(m);
        break;
      case 'detached-canvas':
        this.events.detachedCanvas?.(m);
        break;
      case 'webview2':
        this.events.webview2?.(m);
        break;
      case 'webview2-op':
        this.events.webview2Op?.(m);
        break;
      case 'interp-stats': {
        const w = this.interpWaiters.shift();
        w?.(m.stats);
        break;
      }
      case 'open-url':
        this.events.openUrl?.(m.url);
        break;
      case 'dwm-latched':
        this.events.dwmLatched?.(m.hz);
        break;
      case 'clipboard-write':
        this.events.clipboardWrite?.(m.text);
        break;
      case 'clipboard-write-png':
        this.events.clipboardWritePng?.(m.png);
        break;
      case 'clipboard-read':
        this.events.clipboardRead?.(m.id);
        break;
      case 'clipboard-read-png':
        this.events.clipboardReadPng?.(m.id);
        break;
      case 'clipboard-probe-png':
        this.events.clipboardProbePng?.(m.id);
        break;
      case 'clipboard-probe':
        this.events.clipboardProbe?.(m.id);
        break;
      case 'midi-out':
        this.events.midiOut?.(m.id, m.bytes);
        break;
      case 'lazy-need':
        this.events.lazyNeed?.(m.path);
        break;
    }
  }
}
