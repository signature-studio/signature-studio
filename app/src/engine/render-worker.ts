// The render Worker (module worker; decision C-2). It shows the desktop picture on the one canvas the page transferred to it. The engine Worker (worker.ts) composes the picture in the engine's shared memory and says
// when it changed (EngineToRender, protocol.ts); this Worker reads the changed rectangles from that memory and draws them, with putImageData (desk.ts) or WebGL2 (desk-gl.ts). The engine's thread neither draws
// nor waits for the canvas. The engine composes only while this Worker has read the last picture (desk-link.ts), so the picture does not change while it is read.
// The frame loop is this Worker's own requestAnimationFrame, so the engine's business does not hold it back: it asks the engine to compose while the picture moves. When nothing has changed for DESK_SLEEP_AFTER_MS
// the loop sleeps and asks once every DESK_WAKE_MS; the first change that the engine reports wakes the loop.
import { sha256Hex } from '../bundle/sha256.ts';
import { DeskPresenter, type DeskApi, type DeskSurface } from './desk.ts';
import { GlDeskPresenter, webgl2Probe, type DeskShow, type GlSurface, type SceneApi } from './desk-gl.ts';
import { DeskGate, PRESENTER_IMAGE, PRESENTER_SCENE } from './desk-link.ts';
import { QuietClock } from './desk-sleep.ts';
import { watchContextLoss, type ContextLossTarget } from './ctx-resync.ts';
import type { EngineToRender, FromWorker, RenderToEngine, ToRender } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

const TIME_ORIGIN = performance.timeOrigin;
const nowAbs = (): number => TIME_ORIGIN + performance.now();
const post = (m: FromWorker, transfer: Transferable[] = []): void => self.postMessage(m, transfer);
const log = (level: 'info' | 'warn' | 'error', text: string): void => post({ t: 'log', level, text });
const mark = (name: string, detail?: Record<string, unknown>): void =>
  post({ t: 'mark', name, abs: nowAbs(), ...(detail ? { detail } : {}) });

/** decision 0223 / desk2: keep the rAF loop alive across boot/idle pauses before sleeping */
const DESK_SLEEP_AFTER_MS = 2000;
/** C-2: while the picture does not move, wake at 30 Hz (zero compose cost when sceneDirty === 0) */
const DESK_WAKE_MS = 33;
/** Software-2D / software-GL frame request floor (~30 Hz) to avoid saturating headless CPU hosts; hardware WebGL2 stays unthrottled. */
const SW_WANT_MS = 33;

let canvas: OffscreenCanvas | null = null;
let port: MessagePort | null = null;
let gate: DeskGate | null = null;
let presenter: DeskShow | null = null;
let softwareRender = false;
let lastSwWantAt = -Infinity;
let memory: ArrayBufferLike | null = null;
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
let presentedThisRaf = false;
let pendingCommit = false;
const pendingAnswers: number[] = [];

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
  if (!pendingCommit || !presenter?.commit) return;
  pendingCommit = false;
  try {
    const shown = presenter.commit();
    if (shown > 0) {
      const at = nowAbs();
      presentedAt.push(at);
      presentedThisRaf = true;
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
  }
  if (answers.length > 0 && presentedAt.length > 0) flushDesk(true, answers.splice(0));
  else flushDesk(false);
}

/** Uploads changed textures immediately and acks the shared gate in <1 ms so the engine never stalls across an rAF interval; WebGL2 drawArrays commits cleanly inside the next rAF. */
function presentFrame(f: Extract<EngineToRender, { t: 'frame' }>): void {
  let deferredCommit = false;
  try {
    if (f.buffer) memory = f.buffer;
    ptr = f.ptr;
    if (f.changed && presenter && memory) {
      if (presenter.upload && presenter.commit) {
        deferredCommit = true;
        const uploaded = presenter.upload();
        if (uploaded > 0) {
          pendingCommit = true;
          if (f.answers) pendingAnswers.push(...f.answers);
          if (quiet.changed(performance.now()) || !loopOn) startLoop();
        }
      } else {
        const shown = presenter.present();
        if (shown > 0) {
          const at = nowAbs();
          presentedAt.push(at);
          if (!presentedThisRaf) {
            presentedThisRaf = true;
            if (displayFrames !== null) displayFrames++;
            displayedAt.push(at);
            if (displayedAt.length > 256) displayedAt.shift();
          }
          if (!firstPixel) {
            firstPixel = true;
            mark('first_pixel', { source: 'desktop', width: canvas?.width, height: canvas?.height });
          }
          if (f.answers) answers.push(...f.answers);
          if (quiet.changed(performance.now())) startLoop();
        }
      }
    }
  } catch (e) {
    log('error', `desktop present failed: ${String((e as Error)?.stack ?? e)}`);
  } finally {
    if (f.changed) gate?.ack(f.gen);
  }
  if (deferredCommit) {
    if (!pendingCommit) flushDesk(false);
    return;
  }
  if (answers.length > 0 && presentedAt.length > 0) flushDesk(true, answers.splice(0));
  else flushDesk(false);
}

function frame(): void {
  if (!loopOn) return;
  presentedThisRaf = false;
  commitPending();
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
  presentedThisRaf = false;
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
        post({ t: 'error', phase: m.cmd, message: String((e as Error)?.stack ?? e) }),
      );
      break;
    case 'desk-gl-read':
      deskGlRead();
      break;
  }
};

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
    startDesk(m.scene);
    return;
  }
  if (m.t === 'read-pixels') {
    readPixelsForEngine();
    return;
  }
  onFrame(m);
}

/** decision 0240: the description is drawn with WebGL2 when the engine has one and the canvas gives a WebGL2 context; otherwise the one picture is shown with putImageData (the choice of the Worker, once) */
function makeDeskPresenter(scene: boolean): DeskShow {
  const memFn = (): ArrayBufferLike | null => memory;
  const probe = scene
    ? webgl2Probe(() => new OffscreenCanvas(1, 1) as unknown as GlSurface)
    : { usable: false, software: false };
  if (probe.usable) {
    try {
      const gl = new GlDeskPresenter(canvas as unknown as GlSurface, engineApi, memFn, undefined, {
        partialScissor: probe.software,
      });
      const target = canvas as unknown as { addEventListener(type: string, listener: (ev: Event) => void): void };
      target.addEventListener('webglcontextlost', (ev) => {
        ev.preventDefault();
        pendingCommit = false;
        gl.setLost(true);
      });
      target.addEventListener('webglcontextrestored', () => {
        gl.setLost(false);
        wakeDesk();
      });
      softwareRender = probe.software;
      log(
        'info',
        `display method D: WebGL2 presenter (${probe.software ? 'software-GL partial scissor' : 'GPU zero-copy swapchain flip'})`,
      );
      return gl;
    } catch (e) {
      log(
        'info',
        `display method D: no WebGL2 for the desktop canvas (${String((e as Error)?.message ?? e)}); the runtime composes one picture and the render Worker shows it with putImageData`,
      );
    }
  } else
    log(
      'info',
      'display method D: no scene description in this engine build (fle_desk_scene) or no usable WebGL2 (a context with a largest texture of at least 8192); the runtime composes one picture and the render Worker shows it with putImageData',
    );
  softwareRender = true;
  return new DeskPresenter(canvas as unknown as DeskSurface, engineApi, memFn);
}

function startDesk(scene: boolean): void {
  if (presenter || !canvas || !port) return;
  try {
    presenter = makeDeskPresenter(scene);
  } catch (e) {
    log('error', `desktop not shown: ${String((e as Error)?.stack ?? e)}`);
    return;
  }
  // Issue #1520: the engine composes while it runs (its scheduler's points), and only for a presenter that exists: the mode is told through the shared block
  gate?.setPresenter(presenter instanceof GlDeskPresenter ? PRESENTER_SCENE : PRESENTER_IMAGE);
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
  if (presenter instanceof GlDeskPresenter) {
    const r = presenter.readPixels();
    if (!r) {
      post({ t: 'readback-error', key, message: 'no scene has been drawn yet' });
      return;
    }
    post({ t: 'readback', key, width: r.width, height: r.height, sha256: await sha256Hex(r.data) });
    return;
  }
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
  post({
    t: 'readback',
    key,
    width: canvas.width,
    height: canvas.height,
    sha256: await sha256Hex(new Uint8Array(d.data.buffer)),
  });
}

function deskGlRead(): void {
  if (!(presenter instanceof GlDeskPresenter)) {
    post({ t: 'desk-dump-error', message: 'the desktop is not shown with WebGL (the canvas gave no WebGL2 context)' });
    return;
  }
  const r = presenter.readPixels();
  if (!r) {
    post({ t: 'desk-dump-error', message: 'no scene has been drawn yet' });
    return;
  }
  const data = r.data.buffer as ArrayBuffer;
  post({ t: 'desk-gl-pixels', width: r.width, height: r.height, data }, [data]);
}

/** a test aid of the engine (desk-peek with WebGL): the scene drawn again, read back from the GL canvas */
function readPixelsForEngine(): void {
  const r = presenter instanceof GlDeskPresenter ? presenter.readPixels() : null;
  if (!r) {
    toEngine({ cmd: 'pixels-error', message: 'the desktop is not shown with WebGL' });
    return;
  }
  const data = r.data.buffer as ArrayBuffer;
  toEngine({ cmd: 'pixels', width: r.width, height: r.height, data }, [data]);
}
