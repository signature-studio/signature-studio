import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineClient, engineFaultPlan, type ExitInfo, STOP_GRACE_MS } from '../../src/engine/client.ts';
import { makeLazyShared } from '../../src/engine/lazy-file.ts';
import type { ToRender, ToWorker } from '../../src/engine/protocol.ts';
import type { Manifest } from '../../src/bundle/manifest.ts';
import { RingReader } from '../../src/input/ring.ts';
import { isUnexpectedEngineStop } from '../../src/perf/client-error-reporter.ts';

// the page -> Worker init messages (decision 0223, C-2: the render Worker is handed the desktop canvas; the engine Worker the input ring and the link to the render Worker). Both Workers post to `sent` in the order they were created.
const sent: (ToWorker | ToRender)[] = [];
/** every Worker the client made, in creation order (the engine Worker first, the render Worker second) */
const made: FakeWorker[] = [];
class FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string; filename: string; lineno: number }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly url: unknown;
  readonly opts: unknown;
  readonly posted: (ToWorker | ToRender)[] = [];
  terminated = 0;
  constructor(url: unknown, opts: unknown) {
    this.url = url;
    this.opts = opts;
    made.push(this);
  }
  postMessage(m: ToWorker | ToRender): void {
    sent.push(m);
    this.posted.push(m);
  }
  terminate(): void {
    this.terminated++;
  }
}
const g = globalThis as unknown as { Worker?: unknown; queueMicrotask?: (cb: () => void) => void };
const original = g.Worker;
afterEach(() => {
  g.Worker = original;
  sent.length = 0;
  made.length = 0;
});

const manifest = { engine: { kind: 'signature-studio-v1', env: {} } } as unknown as Manifest;
const assets = {
  module: {} as WebAssembly.Module,
  seed: { kind: 'memory' as const, bytes: new Uint8Array(0) },
  dll: { kind: 'memory' as const, bytes: new Uint8Array(0) },
  lazy: [],
  lazyShared: makeLazyShared(0),
};
const events = { log: () => undefined, exit: () => undefined, error: () => undefined };
const canvasOf = (transfer: () => unknown = () => ({})) => ({
  deskCanvas: () => ({ transferControlToOffscreen: transfer }) as unknown as HTMLCanvasElement,
});

describe('EngineClient.init message', () => {
  it('a full ring does not lose the event: it goes as a message', () => {
    g.Worker = FakeWorker;
    const c = new EngineClient({ ...events, ...canvasOf() });
    void c.init(manifest, assets);
    sent.length = 0;
    const ev = { k: 'mouse', kind: 1, x: 5, y: 6, data: 0 } as const;
    for (let i = 0; i < 1024; i++) c.sendInput(i, 100, ev);
    expect(sent.length).toBe(0);
    c.sendInput(1024, 100, ev);
    expect(sent).toEqual([{ cmd: 'input', seq: 1024, tPage: 100, ev }]);
    expect(c.ringStats.viaMessage).toBe(1);
  });
  it('A-11: after a full ring the events keep the page order: the ring records first, then the messages in the order sent, and the ring takes records again only once they are handled', () => {
    g.Worker = FakeWorker;
    const c = new EngineClient({ ...events, ...canvasOf() });
    void c.init(manifest, assets);
    const reader = new RingReader((sent[1] as Extract<ToWorker, { cmd: 'init' }>).desk.ring);
    sent.length = 0;
    const ev = { k: 'mouse', kind: 1, x: 5, y: 6, data: 0 } as const;
    for (let i = 0; i < 1024; i++) c.sendInput(i, 100, ev);
    c.sendInput(1024, 100, ev);
    c.sendInput(1025, 100, ev);
    expect(sent).toEqual([
      { cmd: 'input', seq: 1024, tPage: 100, ev },
      { cmd: 'input', seq: 1025, tPage: 100, ev },
    ]);
    const taken: number[] = [];
    reader.drain((r) => taken.push(r.seq));
    reader.messageHandled();
    taken.push(1024);
    reader.messageHandled();
    taken.push(1025);
    c.sendInput(1026, 100, ev);
    expect(sent.length).toBe(2);
    reader.drain((r) => taken.push(r.seq));
    expect(taken).toEqual(Array.from({ length: 1027 }, (_, i) => i));
  });
  it('the render Worker is handed the desktop canvas (transferred); the engine Worker gets the input ring and the link to the render Worker (C-2)', () => {
    g.Worker = FakeWorker;
    const transferred: unknown[] = [];
    void new EngineClient({
      ...events,
      ...canvasOf(() => {
        const o = { offscreen: true };
        transferred.push(o);
        return o;
      }),
    }).init(manifest, assets);
    const r = sent[0] as Extract<ToRender, { cmd: 'init' }>;
    expect(r.cmd).toBe('init');
    expect(r.desk.canvas).toBe(transferred[0]);
    expect(r.desk.ctl instanceof SharedArrayBuffer).toBe(true);
    const a = sent[1] as Extract<ToWorker, { cmd: 'init' }>;
    expect(a.cmd).toBe('init');
    expect(a.desk.ring instanceof SharedArrayBuffer).toBe(true);
    expect(a.desk.ctl).toBe(r.desk.ctl);
    expect(Object.keys(a).sort()).toEqual(['assets', 'cmd', 'desk', 'manifest']);
    expect(Object.keys(a.desk).sort()).toEqual(['ctl', 'port', 'ring']);
  });
  it('an input event goes into the ring and no message is sent: the Worker is woken once per microtask batch by a notify', () => {
    g.Worker = FakeWorker;
    const wakes: (() => void)[] = [];
    const origMicrotask = g.queueMicrotask;
    g.queueMicrotask = (cb: () => void) => {
      wakes.push(cb);
    };
    try {
      const c = new EngineClient({ ...events, ...canvasOf() });
      void c.init(manifest, assets);
      const init = sent[1] as Extract<ToWorker, { cmd: 'init' }>;
      sent.length = 0;
      const ev = { k: 'mouse', kind: 1, x: 5, y: 6, data: 0 } as const;
      c.sendInput(1, 100, ev);
      c.sendInput(2, 101, ev);
      expect(sent.length).toBe(0);
      expect(new Int32Array(init.desk.ring)[0]).toBe(2); // HEAD: both records are in the ring
      expect(wakes.length).toBe(1); // one wake for the batch, not one per event
      wakes[0]?.();
      expect(c.ringStats.wakes).toBe(0); // no Worker waits in this test: nobody is woken
      c.sendInput(3, 102, ev);
      expect(wakes.length).toBe(2);
    } finally {
      g.queueMicrotask = origMicrotask;
    }
  });
});

describe('EngineClient: a Worker that fails or ends (A-03, A-04)', () => {
  /** a client whose exits are recorded */
  const make = () => {
    const exits: ExitInfo[] = [];
    const c = new EngineClient({ ...events, exit: (i: ExitInfo) => exits.push(i), ...canvasOf() });
    return { c, exits };
  };
  /** the engine's `ready` message */
  const ready = (engine: FakeWorker): void => engine.onmessage?.({ data: { t: 'ready', kind: 'test' } });

  it('a Worker error before the engine is ready rejects init (the start does not hang) and both Workers are let go', async () => {
    g.Worker = FakeWorker;
    const { c, exits } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    const render = made[1]!;
    engine.onerror?.({ message: 'the script failed', filename: 'worker.js', lineno: 3 });
    await expect(started).rejects.toThrow('the script failed (worker.js:3)');
    expect(engine.terminated).toBe(1);
    expect(render.terminated).toBe(1);
    expect(exits).toEqual([]);
  });

  it('an error the engine reports before it is ready rejects init with its message', async () => {
    g.Worker = FakeWorker;
    const { c } = make();
    const started = c.init(manifest, assets);
    made[0]!.onmessage?.({
      data: { t: 'error', phase: 'init', message: 'the registry could not be opened', fatal: true },
    });
    await expect(started).rejects.toThrow('the registry could not be opened');
  });

  it('a non-fatal error the engine reports before it is ready does not fail the start (WEB-07)', async () => {
    g.Worker = FakeWorker;
    const errors: { phase: string; message: string; fatal: boolean }[] = [];
    const c = new EngineClient({
      ...events,
      error: (phase: string, message: string, fatal: boolean) => errors.push({ phase, message, fatal }),
      ...canvasOf(),
    });
    const started = c.init(manifest, assets);
    made[0]!.onmessage?.({ data: { t: 'error', phase: 'registry', message: 'the disk is full', fatal: false } });
    made[0]!.onmessage?.({ data: { t: 'ready', kind: 'test' } });
    await expect(started).resolves.toBeUndefined();
    expect(errors).toEqual([{ phase: 'registry', message: 'the disk is full', fatal: false }]);
  });

  it('a render Worker that cannot be read before the engine is ready rejects init too', async () => {
    g.Worker = FakeWorker;
    const { c } = make();
    const started = c.init(manifest, assets);
    made[1]!.onmessageerror?.();
    await expect(started).rejects.toThrow('a message from the render Worker could not be deserialised');
  });

  it('a Worker that crashes while the engine runs ends the run: whenExited resolves as a trap, the page is told once, both Workers are let go', async () => {
    g.Worker = FakeWorker;
    const { c, exits } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    ready(engine);
    await started;
    const ended = c.whenExited();
    engine.onerror?.({ message: 'out of memory', filename: 'worker.js', lineno: 9 });
    const info = await ended;
    expect(info.reason).toBe('trap');
    expect(info.message).toContain('out of memory');
    expect(exits).toHaveLength(1);
    expect(engine.terminated).toBe(1);
    expect(made[1]!.terminated).toBe(1);
    engine.onmessageerror?.();
    expect(exits).toHaveLength(1);
  });

  it('a render Worker that crashes while the engine runs ends the run as well (the desktop cannot be drawn any more): whenExited resolves, both Workers are let go', async () => {
    g.Worker = FakeWorker;
    const { c, exits } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    const render = made[1]!;
    ready(engine);
    await started;
    const ended = c.whenExited();
    render.onerror?.({ message: 'the desktop frame loop failed', filename: 'render-worker.js', lineno: 4 });
    const info = await ended;
    expect(info.reason).toBe('trap');
    expect(info.message).toContain('the desktop frame loop failed');
    expect(exits).toHaveLength(1);
    expect(engine.terminated).toBe(1);
    expect(render.terminated).toBe(1);
    render.onmessageerror?.();
    expect(exits).toHaveLength(1);
  });

  it('a normal exit of the engine terminates the engine Worker and the render Worker (the desktop loop goes with it)', async () => {
    g.Worker = FakeWorker;
    const { c, exits } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    const render = made[1]!;
    ready(engine);
    await started;
    engine.onmessage?.({
      data: { t: 'exit', reason: 'finished', code: 0, message: 'the engine exited with code 0', presents: 3 },
    });
    expect(exits).toEqual([{ reason: 'finished', code: 0, message: 'the engine exited with code 0', presents: 3 }]);
    expect(engine.terminated).toBe(1);
    expect(render.terminated).toBe(1);
  });

  it('a question to the Workers after the engine has ended fails at once (nothing waits for a Worker that is gone)', async () => {
    g.Worker = FakeWorker;
    const { c } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    ready(engine);
    await started;
    engine.onmessage?.({
      data: { t: 'exit', reason: 'trap', code: -1, message: 'trap', presents: 0 },
    });
    await expect(c.deskDump(true)).rejects.toThrow('the engine has ended');
    await expect(c.guestText(['x'])).rejects.toThrow('the engine has ended');
    await expect(c.readback('desk')).rejects.toThrow('the engine has ended');
    await expect(c.interpStats()).resolves.toBeNull();
  });

  it('an error of the render Worker before the engine is ready does not fail the start (the desktop is reported, the engine goes on)', async () => {
    g.Worker = FakeWorker;
    const errors: string[] = [];
    const c = new EngineClient({ ...events, error: (_p: string, m: string) => errors.push(m), ...canvasOf() });
    const started = c.init(manifest, assets);
    made[1]!.onmessage?.({
      data: { t: 'error', phase: 'desk', message: 'desktop not shown: no WebGL2', fatal: true },
    });
    ready(made[0]!);
    await expect(started).resolves.toBeUndefined();
    expect(errors).toEqual(['desktop not shown: no WebGL2']);
  });

  it('a stop while the engine is idle asks it to end; an engine that does not end within the grace is ended by force', async () => {
    vi.useFakeTimers();
    try {
      g.Worker = FakeWorker;
      const { c, exits } = make();
      const started = c.init(manifest, assets);
      const engine = made[0]!;
      ready(engine);
      await started;
      engine.onmessage?.({ data: { t: 'idle' } });
      c.stop();
      expect(engine.posted.at(-1)).toEqual({ cmd: 'end-idle' });
      vi.advanceTimersByTime(STOP_GRACE_MS - 1);
      expect(exits).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(exits).toHaveLength(1);
      expect(exits[0]?.reason).toBe('stopped');
      expect(engine.terminated).toBe(1);
      await expect(c.whenExited()).resolves.toMatchObject({ reason: 'stopped' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an engine that ends within the grace after the stop request is told once (the grace does not end it again)', async () => {
    vi.useFakeTimers();
    try {
      g.Worker = FakeWorker;
      const { c, exits } = make();
      const started = c.init(manifest, assets);
      const engine = made[0]!;
      ready(engine);
      await started;
      engine.onmessage?.({ data: { t: 'idle' } });
      c.stop();
      engine.onmessage?.({ data: { t: 'resume', abs: 0, why: 'end' } });
      engine.onmessage?.({
        data: { t: 'exit', reason: 'finished', code: 0, message: 'the engine exited with code 0', presents: 0 },
      });
      vi.advanceTimersByTime(STOP_GRACE_MS * 2);
      expect(exits.map((i) => i.reason)).toEqual(['finished']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a readback still waiting when the engine has ended is answered with the failure', async () => {
    g.Worker = FakeWorker;
    const { c } = make();
    const started = c.init(manifest, assets);
    const engine = made[0]!;
    ready(engine);
    await started;
    const pending = c.readback('desk');
    engine.onmessage?.({ data: { t: 'exit', reason: 'trap', code: -1, message: 'trap', presents: 0 } });
    await expect(pending).rejects.toThrow('the engine has ended');
  });
});

describe('EngineClient: an error the engine reports after its start (WEB-10)', () => {
  const make = () => {
    const errors: { phase: string; message: string; fatal: boolean }[] = [];
    const exits: ExitInfo[] = [];
    const c = new EngineClient({
      ...events,
      exit: (i: ExitInfo) => exits.push(i),
      error: (phase: string, message: string, fatal: boolean) => errors.push({ phase, message, fatal }),
      ...canvasOf(),
    });
    return { c, errors, exits };
  };
  const started = async (c: EngineClient): Promise<FakeWorker> => {
    const init = c.init(manifest, assets);
    const engine = made[0]!;
    engine.onmessage?.({ data: { t: 'ready', kind: 'test' } });
    await init;
    return engine;
  };

  it('a fatal error is reported as fatal, and the page can still stop the engine (it is terminated)', async () => {
    g.Worker = FakeWorker;
    const { c, errors, exits } = make();
    const engine = await started(c);
    engine.onmessage?.({ data: { t: 'error', phase: 'handle', message: 'wasm trap', fatal: true } });
    expect(errors).toEqual([{ phase: 'handle', message: 'wasm trap', fatal: true }]);
    expect(exits).toEqual([]);
    c.stop();
    expect(exits.map((i) => i.reason)).toEqual(['stopped']);
    expect(engine.terminated).toBe(1);
  });

  it('a non-fatal error is reported as non-fatal and the engine goes on: nothing is ended, and its own end is still told', async () => {
    g.Worker = FakeWorker;
    const { c, errors, exits } = make();
    const engine = await started(c);
    engine.onmessage?.({ data: { t: 'error', phase: 'registry', message: 'the disk is full', fatal: false } });
    expect(errors).toEqual([{ phase: 'registry', message: 'the disk is full', fatal: false }]);
    expect(exits).toEqual([]);
    expect(engine.terminated).toBe(0);
    expect(made[1]!.terminated).toBe(0);
    engine.onmessage?.({ data: { t: 'idle' } });
    engine.onmessage?.({
      data: { t: 'exit', reason: 'finished', code: 0, message: 'the engine exited with code 0', presents: 1 },
    });
    expect(exits.map((i) => i.reason)).toEqual(['finished']);
  });

  it('a Worker that crashes while the engine runs is a trap, even though the page stops the engine in its error report (as main.ts does): the error is told first, then the trap', async () => {
    g.Worker = FakeWorker;
    const order: string[] = [];
    const exits: ExitInfo[] = [];
    const c: EngineClient = new EngineClient({
      ...events,
      exit: (i: ExitInfo) => {
        order.push(`exit:${i.reason}`);
        exits.push(i);
      },
      error: (_phase: string, _message: string, fatal: boolean) => {
        order.push(fatal ? 'error:fatal' : 'error');
        if (fatal) c.stop();
      },
      ...canvasOf(),
    });
    const engine = await started(c);
    const ended = c.whenExited();
    engine.onerror?.({ message: 'out of memory', filename: 'worker.js', lineno: 9 });
    await expect(ended).resolves.toMatchObject({ reason: 'trap', message: expect.stringContaining('out of memory') });
    expect(exits.map((i) => i.reason)).toEqual(['trap']);
    expect(order).toEqual(['error:fatal', 'exit:trap']);
    expect(engine.terminated).toBe(1);
  });

  it('a render Worker that crashes while the engine runs is a trap when the page stops the engine in its error report too', async () => {
    g.Worker = FakeWorker;
    const exits: ExitInfo[] = [];
    const c: EngineClient = new EngineClient({
      ...events,
      exit: (i: ExitInfo) => exits.push(i),
      error: (_phase: string, _message: string, fatal: boolean) => {
        if (fatal) c.stop();
      },
      ...canvasOf(),
    });
    const engine = await started(c);
    const ended = c.whenExited();
    made[1]!.onerror?.({ message: 'the desktop frame loop failed', filename: 'render-worker.js', lineno: 4 });
    await expect(ended).resolves.toMatchObject({ reason: 'trap' });
    expect(exits.map((i) => i.reason)).toEqual(['trap']);
    expect(engine.terminated).toBe(1);
  });

  it('a fatal error from the desktop (render Worker) after the start reaches the page as fatal, and the page can end the engine', async () => {
    g.Worker = FakeWorker;
    const { c, errors, exits } = make();
    const engine = await started(c);
    made[1]!.onmessage?.({ data: { t: 'error', phase: 'desk', message: 'desktop not shown: no WebGL2', fatal: true } });
    expect(errors).toEqual([{ phase: 'desk', message: 'desktop not shown: no WebGL2', fatal: true }]);
    expect(exits).toEqual([]);
    c.stop();
    expect(exits.map((i) => i.reason)).toEqual(['stopped']);
    expect(engine.terminated).toBe(1);
  });
});

describe('EngineClient: the test aids that only injected input or redrew the desktop are gone (WEB-18)', () => {
  it('the client has no settingsRedraw or deskGlPixels method (the engine and the render Worker get no redraw or read-back request from the page)', () => {
    const proto = EngineClient.prototype as unknown as Record<string, unknown>;
    expect('settingsRedraw' in proto).toBe(false);
    expect('deskGlPixels' in proto).toBe(false);
  });
});

describe('engineFaultPlan: what the page does with an error the engine reports (WEB-07, WEB-10)', () => {
  it('a non-fatal error is only recorded: it shows nothing and ends nothing, before or after the start', () => {
    expect(engineFaultPlan(false, true)).toEqual({ showsError: false, endsEngine: false });
    expect(engineFaultPlan(false, false)).toEqual({ showsError: false, endsEngine: false });
  });

  it('a fatal error after the start shows the error and ends the engine', () => {
    expect(engineFaultPlan(true, true)).toEqual({ showsError: true, endsEngine: true });
  });

  it('a fatal error before the start shows the error; the start itself ends in boot', () => {
    expect(engineFaultPlan(true, false)).toEqual({ showsError: true, endsEngine: false });
  });

  it('the stop the page makes after a fatal error is its own, so it is not reported as an unexpected stop (L-129)', () => {
    const plan = engineFaultPlan(true, true);
    expect(
      isUnexpectedEngineStop('stopped', { endRequested: plan.endsEngine, exitRequested: false, pageLeft: false }),
    ).toBe(false);
    expect(isUnexpectedEngineStop('stopped', { endRequested: false, exitRequested: false, pageLeft: false })).toBe(
      true,
    );
  });
});

describe('the page rate reaches both Workers (Issue #2517)', () => {
  it('can update the render Worker without changing the engine pacing', () => {
    g.Worker = FakeWorker;
    const c = new EngineClient({ ...events, ...canvasOf() });
    void c.init(manifest, assets);
    const engine = made[made.length - 2] as FakeWorker;
    const render = made[made.length - 1] as FakeWorker;
    const engineInit = engine.posted.length;
    const renderInit = render.posted.length;
    c.setRenderHz(120);
    expect(engine.posted).toHaveLength(engineInit);
    expect(render.posted.slice(renderInit)).toEqual([{ cmd: 'hz', hz: 120 }]);
    c.setHz(144);
    expect(engine.posted.slice(engineInit)).toEqual([{ cmd: 'hz', hz: 144 }]);
    expect(render.posted).toHaveLength(renderInit + 1);
  });
  it('the render Worker starts at the rate in the environment (SS_DWM_HZ, set by applyHz), and at the default without one', () => {
    g.Worker = FakeWorker;
    const at = (env: Record<string, string>): number => {
      const t = { engine: { kind: 'signature-studio-v1', env } } as unknown as Manifest;
      void new EngineClient({ ...events, ...canvasOf() }).init(t, assets);
      const render = made[made.length - 1] as FakeWorker;
      return (render.posted[0] as Extract<ToRender, { cmd: 'init' }>).desk.hz;
    };
    expect(at({ SS_DWM_HZ: '120', SS_DISPLAYSETTINGS_FREQUENCY: '120' })).toBe(120);
    expect(at({})).toBe(60);
  });
});
