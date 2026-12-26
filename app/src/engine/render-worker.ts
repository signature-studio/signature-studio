// The render Worker (module worker; decision C-2). It shows the desktop picture on the one canvas the page transferred to it. The engine Worker (worker.ts) composes the picture in the engine's shared memory and says
// when it changed (EngineToRender, protocol.ts); this Worker reads the changed rectangles from that memory and draws them with WebGL2 (desk-gl.ts). The engine's thread neither draws
// nor waits for the canvas. The engine composes only while this Worker has read the last picture (desk-link.ts), so the picture does not change while it is read.
// The frame loop is this Worker's own requestAnimationFrame, so the engine's business does not hold it back: it asks the engine to compose while the picture moves. When nothing has changed for DESK_SLEEP_AFTER_MS
// the loop sleeps and asks once every DESK_WAKE_MS; the first change that the engine reports wakes the loop.
import { sha256Hex } from '../bundle/sha256.ts';
import type { DeskApi } from './desk.ts';
import {
  GL_MIN_TEXTURE_SIZE,
  GlDeskPresenter,
  projectScene,
  readScene,
  webgl2Probe,
  type GlSurface,
  type SceneApi,
} from './desk-gl.ts';
import { DeskGate, PRESENTER_SCENE } from './desk-link.ts';
import { QuietClock } from './desk-sleep.ts';
import { decodeGlRecords, GlQueueReader, GL_OP_QUERY, type GlQueryReply } from './gl-bridge.ts';
import { GlRecovery } from './gl-recovery.ts';
import { resyncAfterFailure, resyncWait, watchContextLoss, type ContextLossTarget } from './ctx-resync.ts';
import type { EngineToRender, FromWorker, RenderToEngine, ToRender } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

const TIME_ORIGIN = performance.timeOrigin;
const nowAbs = (): number => TIME_ORIGIN + performance.now();
const post = (m: FromWorker, transfer: Transferable[] = []): void => self.postMessage(m, transfer);
const log = (level: 'info' | 'warn' | 'error', text: string): void => post({ t: 'log', level, text });
const mark = (name: string, detail?: Record<string, unknown>): void =>
  post({ t: 'mark', name, abs: nowAbs(), ...(detail ? { detail } : {}) });

/** L-129: a lost WebGL context of the desktop is reported when it is lost a second time, or when it is not back after CONTEXT_RESTORE_MS (the page is then told; nothing is drawn in its place).
 * The count is for the whole session and is not reset when the context comes back: a repeated loss is reported even when each one was restored in time. */
const CONTEXT_RESTORE_MS = 5000;
let contextLosses = 0;
let contextTimer: ReturnType<typeof setTimeout> | null = null;
function contextLost(): void {
  contextLosses++;
  if (contextLosses >= 2) {
    if (contextTimer !== null) clearTimeout(contextTimer);
    contextTimer = null;
    post({
      t: 'render-error',
      where: 'webgl-context-lost',
      message: `the desktop's WebGL context was lost ${contextLosses} times`,
    });
    return;
  }
  if (contextTimer === null)
    contextTimer = setTimeout(() => {
      contextTimer = null;
      post({
        t: 'render-error',
        where: 'webgl-context-lost',
        message: `the desktop's WebGL context was not restored within ${CONTEXT_RESTORE_MS / 1000} s`,
      });
    }, CONTEXT_RESTORE_MS);
}
function contextRestored(): void {
  if (contextTimer !== null) clearTimeout(contextTimer);
  contextTimer = null;
}

/** decision 0223 / desk2: keep the rAF loop alive across boot/idle pauses before sleeping */
const DESK_SLEEP_AFTER_MS = 2000;
/** C-2: while the picture does not move, wake at 30 Hz (zero compose cost when sceneDirty === 0) */
const DESK_WAKE_MS = 33;
/** software-GL frame request floor (~30 Hz) to avoid saturating headless CPU hosts; hardware WebGL2 stays unthrottled. */
const SW_WANT_MS = 33;

let canvas: OffscreenCanvas | null = null;
let port: MessagePort | null = null;
let gate: DeskGate | null = null;
let presenter: GlDeskPresenter | null = null;
let pluginStream: GlQueueReader | null = null;
let pluginRecovery = new GlRecovery();
const detached = new Map<number, { id: number; gl: GlDeskPresenter; ready: boolean; cleanup(): void }>();
let openerHidden = false;
let hiddenPoll: ReturnType<typeof setInterval> | null = null;
let softwareRender = false;
let lastSwWantAt = -Infinity;
let memory: ArrayBufferLike | null = null;
let contrastFrameLids: ReadonlySet<number> | undefined;
/** the address the engine gave with the last frame: the compositor's state, or the scene in scene mode (both are the same address on every compose) */
let ptr = 0;
const engineApi: DeskApi & SceneApi = {
  compose: () => ptr,
  scene: () => ptr,
  sceneMode: (on: number) => {
    if (on) toEngine({ cmd: 'scene-mode' });
  },
  resync: () => toEngine({ cmd: 'resync' }),
  describe: () => '',
};
const counters = { ticks: 0, idleTicks: 0, ringReads: 0, wakes: 0, engineComposeMs: 0 };
const quiet = new QuietClock(DESK_SLEEP_AFTER_MS, performance.now());
/** one question to the engine is open (the frame loop asks once per frame; the sleeping loop once per DESK_WAKE_MS) */
let waiting = false;
let loopOn = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let firstPixel = false;
let lastReport = 0;
const presentedAt: number[] = [];
const displayedAt: number[] = [];
let answers: number[] = [];
const hasRaf = typeof (self as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame === 'function';
let displayFrames: number | null = hasRaf ? 0 : null;
let pendingCommit = false;
const pendingAnswers: number[] = [];
/** A-09: the least time between two resync requests after failures */
const RESYNC_MIN_MS = 250;
let resyncSentAt = Number.NEGATIVE_INFINITY;
let resyncTimer: ReturnType<typeof setTimeout> | null = null;

function toEngine(m: RenderToEngine, transfer: Transferable[] = []): void {
  port?.postMessage(m, transfer);
}

/** asks the engine to compose; false when a question is still open */
function ask(): boolean {
  if (!port) return false;
  if (softwareRender) {
    const now = performance.now();
    if (waiting || now - lastSwWantAt < SW_WANT_MS) return false;
    lastSwWantAt = now;
    gate?.request();
    waiting = true;
    toEngine({ cmd: 'want' });
    return true;
  }
  if (!waiting || (gate && !gate.busy)) gate?.request();
  if (waiting) return false;
  waiting = true;
  toEngine({ cmd: 'want' });
  return true;
}

function nextFrame(): void {
  const g = self as unknown as { requestAnimationFrame?: (cb: () => void) => number };
  if (g.requestAnimationFrame) g.requestAnimationFrame(frame);
  else setTimeout(frame, 16);
}

/** Commits uploaded WebGL2 textures to the drawing buffer strictly inside requestAnimationFrame so swapchain presentation stays vsync-aligned and tear-free. */
function commitPending(): void {
  if (!pendingCommit || !presenter) return;
  pendingCommit = false;
  try {
    const shown = presenter.commit();
    if (shown > 0) {
      const at = nowAbs();
      presentedAt.push(at);
      if (displayFrames !== null) displayFrames++;
      displayedAt.push(at);
      if (displayedAt.length > 256) displayedAt.shift();
      if (!firstPixel) {
        firstPixel = true;
        mark('first_pixel', { source: 'desktop', width: canvas?.width, height: canvas?.height });
      }
      if (pendingAnswers.length > 0) answers.push(...pendingAnswers.splice(0));
    } else {
      pendingAnswers.length = 0;
    }
  } catch (e) {
    pendingAnswers.length = 0;
    log('error', `desktop commit failed: ${String((e as Error)?.stack ?? e)}`);
    resyncDesk();
  }
  if (answers.length > 0 && presentedAt.length > 0) flushDesk(true, answers.splice(0));
  else flushDesk(false);
}

/** A-09: the whole picture is sent again after a failed upload or commit, and the loop is woken to ask for it; a request within RESYNC_MIN_MS of the last one waits for the window to end (a GL path that keeps failing does not make the engine compose the whole picture at every frame) */
function resyncDesk(): void {
  if (resyncTimer !== null) return;
  const wait = resyncWait(resyncSentAt, performance.now(), RESYNC_MIN_MS);
  if (wait > 0) {
    resyncTimer = setTimeout(() => {
      resyncTimer = null;
      resyncDesk();
    }, wait);
    return;
  }
  resyncSentAt = performance.now();
  resyncAfterFailure(presenter, (m) => log('error', m));
  wakeDesk();
}

/** Uploads changed textures immediately and acks the shared gate in <1 ms so the engine never stalls across an rAF interval; WebGL2 drawArrays commits cleanly inside the next rAF. */
function presentFrame(f: Extract<EngineToRender, { t: 'frame' }>): void {
  let deferredCommit = false;
  try {
    if (f.buffer) memory = f.buffer;
    if (f.contrastFrameLids) contrastFrameLids = new Set(f.contrastFrameLids);
    ptr = f.ptr;
    if (f.changed && presenter && memory) {
      deferredCommit = true;
      const uploaded = presenter.upload(undefined, contrastFrameLids);
      if (uploaded > 0) {
        pendingCommit = true;
        if (f.answers) pendingAnswers.push(...f.answers);
        if (quiet.changed(performance.now()) || !loopOn) startLoop();
      }
      // Read the same frozen scene before acknowledging the gate. Commit only uses GPU textures.
      if (detached.size) {
        const raw = readScene(memory, ptr, contrastFrameLids);
        if (raw)
          for (const [lid, view] of detached) {
            try {
              const scene = projectScene(raw, lid);
              if (scene && view.gl.upload(scene) > 0) wakeDesk();
            } catch (e) {
              failDetached(lid, view.id, e);
            }
          }
      }
    }
  } catch (e) {
    log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
    resyncDesk();
  } finally {
    if (f.changed) gate?.ack(f.gen);
  }
  if (openerHidden && detached.size) commitDetached();
  if (deferredCommit) {
    if (!pendingCommit) flushDesk(false);
    return;
  }
  if (answers.length > 0 && presentedAt.length > 0) flushDesk(true, answers.splice(0));
  else flushDesk(false);
}

function commitDetached(): void {
  for (const [lid, view] of detached) {
    try {
      if (view.gl.commit() > 0 && !view.ready) {
        view.ready = true;
        post({ t: 'detached-canvas', lid, id: view.id, ready: true });
      }
    } catch (e) {
      failDetached(lid, view.id, e);
    }
  }
}

const reportGl = (message: string): void => log('warn', `OpenGL replay: ${message}`);
function pluginRedraw(): void {
  pendingCommit = true;
  if (quiet.changed(performance.now()) || !loopOn) startLoop();
}

function replayPluginGl(): boolean {
  if (!pluginStream) return false;
  const queue = pluginStream;
  const lost = (): void => queue.reportLoss();
  try {
    if (presenter?.syncGl(pluginRecovery, reportGl, lost)) pluginRedraw();
    for (const view of detached.values()) if (view.gl.syncGl(pluginRecovery, reportGl, lost)) wakeDesk();
    return queue.drain((frame) => {
      const records = decodeGlRecords(frame.words);
      let response: GlQueryReply | undefined;
      const reply = (result: GlQueryReply): void => {
        response ??= result;
      };
      const query = records.some(({ op }) => op === GL_OP_QUERY);
      if (presenter?.replayGl(frame, reportGl, lost, records, query ? reply : undefined)) pluginRedraw();
      for (const view of detached.values())
        if (view.gl.replayGl(frame, reportGl, lost, records, query && !response ? reply : undefined)) wakeDesk();
      if (query) queue.reply(response ?? { error: 0x0502 }); // INVALID_OPERATION: no live replay context
      pluginRecovery.capture(frame, records);
    });
  } catch (e) {
    pluginStream = null;
    Atomics.notify(queue.querySignal, 0);
    queue.reply({ error: 0x0502 });
    pluginRecovery.dispose();
    if (!queue.producerFailed) queue.reportLoss();
    reportGl(String(e));
    if (presenter?.stopGl()) pluginRedraw();
    for (const view of detached.values()) if (view.gl.stopGl()) wakeDesk();
    return false;
  }
}

/** Wake immediately for a synchronous guest query, including while rAF is suspended. */
async function watchGlQueries(queue: GlQueueReader): Promise<void> {
  const signal = queue.querySignal;
  const atomics = Atomics as typeof Atomics & {
    waitAsync(a: Int32Array, i: number, value: number): { async: true; value: Promise<unknown> } | { async: false };
  };
  while (pluginStream === queue) {
    const epoch = Atomics.load(signal, 0);
    if (replayPluginGl()) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      continue;
    }
    if (pluginStream !== queue) return;
    const wait = atomics.waitAsync(signal, 0, epoch);
    if (wait.async) await wait.value;
  }
}

function frame(): void {
  if (!loopOn) return;
  replayPluginGl();
  commitPending();
  if (detached.size) commitDetached();
  if (softwareRender) {
    const now = performance.now();
    if (!waiting && now - lastSwWantAt >= SW_WANT_MS) {
      lastSwWantAt = now;
      gate?.request();
      waiting = true;
      counters.ticks++;
      toEngine({ cmd: 'want' });
    }
  } else {
    gate?.request();
    if (!waiting) {
      waiting = true;
      counters.ticks++;
      toEngine({ cmd: 'want' });
    }
  }
  if (quiet.sleepAfterFrame(performance.now())) {
    loopOn = false;
    sleepPoll();
    return;
  }
  nextFrame();
}

function startLoop(): void {
  if (loopOn || !port) return;
  loopOn = true;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  nextFrame();
}

function sleepPoll(): void {
  if (pollTimer !== null || loopOn) return;
  pollTimer = setTimeout(poll, DESK_WAKE_MS);
}

function poll(): void {
  pollTimer = null;
  if (loopOn) return;
  replayPluginGl();
  if (ask()) counters.idleTicks++;
  sleepPoll();
}

function wakeDesk(): void {
  if (quiet.wake(performance.now())) startLoop();
}

self.onmessage = (ev: MessageEvent<ToRender>) => {
  const m = ev.data;
  switch (m.cmd) {
    case 'init':
      init(m.desk);
      break;
    case 'readback':
      void readback(m.key).catch((e: unknown) =>
        post({ t: 'error', phase: m.cmd, message: String((e as Error)?.stack ?? e), fatal: true }),
      );
      break;
    case 'detached-add':
      addDetached(m.lid, m.id, m.canvas);
      break;
    case 'detached-remove':
      removeDetached(m.lid, m.id);
      break;
    case 'opener-visibility':
      openerHidden = m.hidden;
      syncHiddenPoll();
      break;
  }
};

function syncHiddenPoll(): void {
  // Worker rAF follows the opener: while it is hidden frame() stops, even when a PiP or popup canvas is visible. The GL FIFO is then drained
  // from this timer, with or without a detached canvas, since a full FIFO stops GL for the session. The engine is asked only for a detached canvas.
  if (openerHidden) {
    hiddenPoll ??= setInterval(() => {
      replayPluginGl();
      commitDetached();
      if (detached.size && ask()) counters.idleTicks++;
    }, DESK_WAKE_MS);
  } else if (hiddenPoll !== null) {
    clearInterval(hiddenPoll);
    hiddenPoll = null;
  }
}

function removeDetached(lid: number, id: number): void {
  const view = detached.get(lid);
  if (view?.id !== id) return;
  detached.delete(lid);
  view.cleanup();
  view.gl.dispose();
}

function failDetached(lid: number, id: number, e: unknown): void {
  log('warn', `detached canvas ${lid}: ${String(e)}`);
  removeDetached(lid, id);
  post({ t: 'detached-canvas', lid, id, ready: false });
}

function addDetached(lid: number, id: number, surface: OffscreenCanvas): void {
  const old = detached.get(lid);
  if (old) removeDetached(lid, old.id);
  try {
    const gl = new GlDeskPresenter(surface as unknown as GlSurface, engineApi, () => memory);
    const lost = (e: Event): void => {
      e.preventDefault();
      gl.setLost(true);
    };
    const restored = (): void => {
      try {
        gl.setLost(false);
        wakeDesk();
      } catch (e) {
        failDetached(lid, id, e);
      }
    };
    surface.addEventListener('webglcontextlost', lost);
    surface.addEventListener('webglcontextrestored', restored);
    detached.set(lid, {
      id,
      gl,
      ready: false,
      cleanup() {
        surface.removeEventListener('webglcontextlost', lost);
        surface.removeEventListener('webglcontextrestored', restored);
      },
    });
    toEngine({ cmd: 'resync' });
    wakeDesk();
  } catch (e) {
    failDetached(lid, id, e);
  }
}

function init(desk: Extract<ToRender, { cmd: 'init' }>['desk']): void {
  canvas = desk.canvas;
  port = desk.port;
  gate = new DeskGate(desk.ctl);
  port.onmessage = (ev: MessageEvent<EngineToRender>) => onEngine(ev.data);
  watchContextLoss(canvas as unknown as ContextLossTarget, {
    lost: () => {
      pendingCommit = false;
      presenter?.resync();
      wakeDesk();
    },
    restored: () => {
      presenter?.resync();
      wakeDesk();
    },
  }); // a sleeping frame loop is woken: the whole picture is sent again
}

function onEngine(m: EngineToRender): void {
  if (m.t === 'desk-ready') {
    if (pluginStream) Atomics.notify(pluginStream.querySignal, 0);
    pluginRecovery.dispose();
    pluginRecovery = new GlRecovery();
    pluginStream = m.glQueue ? new GlQueueReader(m.glQueue) : null;
    startDesk(m.scene);
    if (pluginStream) void watchGlQueries(pluginStream);
    return;
  }
  if (m.t === 'read-pixels') {
    readPixelsForEngine();
    return;
  }
  onFrame(m);
}

/** decision 0240: the desktop is shown with WebGL2 from the runtime's scene description. Without a scene description or a usable WebGL2 there is no desktop: the error is the page's, and nothing is drawn in its place */
function makeDeskPresenter(scene: boolean): GlDeskPresenter {
  if (!scene) throw new Error('this engine build has no scene description (ss_desk_scene)');
  const probe = webgl2Probe(() => new OffscreenCanvas(1, 1) as unknown as GlSurface);
  if (!probe.usable)
    throw new Error(
      `no usable WebGL2 (${probe.reason}; the desktop needs textures of at least ${GL_MIN_TEXTURE_SIZE} texels)`,
    );
  const memFn = (): ArrayBufferLike | null => memory;
  const gl = new GlDeskPresenter(canvas as unknown as GlSurface, engineApi, memFn, undefined, {
    partialScissor: probe.software,
  });
  const target = canvas as unknown as { addEventListener(type: string, listener: (ev: Event) => void): void };
  target.addEventListener('webglcontextlost', (ev) => {
    ev.preventDefault();
    pendingCommit = false;
    gl.setLost(true);
    contextLost();
  });
  target.addEventListener('webglcontextrestored', () => {
    gl.setLost(false);
    contextRestored();
    wakeDesk();
  });
  softwareRender = probe.software;
  log(
    'info',
    `display method D: WebGL2 presenter (${probe.software ? 'software-GL partial scissor' : 'GPU zero-copy swapchain flip'})`,
  );
  return gl;
}

function startDesk(scene: boolean): void {
  if (presenter || !canvas || !port) return;
  try {
    presenter = makeDeskPresenter(scene);
  } catch (e) {
    post({
      t: 'error',
      phase: 'desk',
      message: `desktop not shown: ${String((e as Error)?.message ?? e)}`,
      fatal: true,
    });
    return;
  }
  // Issue #1520: the engine composes while it runs (its scheduler's points), and only for a presenter that exists: the mode is told through the shared block
  gate?.setPresenter(PRESENTER_SCENE);
  startLoop();
}

/** one answer of the engine: present immediately on arrival so gate.ack releases the engine in <1 ms instead of holding gate.busy across an rAF interval */
function onFrame(f: Extract<EngineToRender, { t: 'frame' }>): void {
  counters.ringReads = f.ringReads;
  counters.wakes = f.wakes;
  counters.engineComposeMs += f.composeMs;
  waiting = false;
  if (!f.changed) {
    if (f.buffer) memory = f.buffer;
    ptr = f.ptr;
    flushDesk(false);
    return;
  }
  presentFrame(f);
}

/** the counters and the instants of the presents, at most every 100 ms (1 s when nothing was presented); `answers`: the inputs the present in this message answers */
function flushDesk(force: boolean, answerList?: number[]): void {
  if (!presenter) return;
  const now = performance.now();
  if (!force && now - lastReport < 100) return;
  if (presentedAt.length === 0 && displayedAt.length === 0 && !force && now - lastReport < 1000) return;
  lastReport = now;
  const displayBatch = displayedAt.length > 0 ? displayedAt.splice(0) : undefined;
  post({
    t: 'desk',
    stats: {
      ...presenter.stats,
      composeMs: presenter.stats.composeMs + counters.engineComposeMs,
      ringReads: counters.ringReads,
      ringFull: 0,
      wakes: counters.wakes,
      ticks: counters.ticks,
      idleTicks: counters.idleTicks,
      sleeps: quiet.sleeps,
      displayFrames,
    },
    at: presentedAt.splice(0, 64),
    ...(displayBatch ? { displayAt: displayBatch } : {}),
    ...(answerList && answerList.length > 0 ? { answers: answerList } : {}),
    nWindows: 0,
  });
}

async function readback(key: string): Promise<void> {
  if (key !== 'desk' || !canvas) {
    post({ t: 'readback-error', key, message: `no OffscreenCanvas bound to ${key}` });
    return;
  }
  if (!presenter) {
    post({ t: 'readback-error', key, message: 'the desktop is not shown with WebGL' });
    return;
  }
  const r = presenter.readPixels();
  if (!r) {
    post({ t: 'readback-error', key, message: 'no scene has been drawn yet' });
    return;
  }
  post({ t: 'readback', key, width: r.width, height: r.height, sha256: await sha256Hex(r.data) });
}

/** a test aid of the engine (desk-peek with WebGL): the scene drawn again, read back from the GL canvas */
function readPixelsForEngine(): void {
  const r = presenter ? presenter.readPixels() : null;
  if (!r) {
    toEngine({ cmd: 'pixels-error', message: 'the desktop is not shown with WebGL' });
    return;
  }
  const data = r.data.buffer as ArrayBuffer;
  toEngine({ cmd: 'pixels', width: r.width, height: r.height, data }, [data]);
}
