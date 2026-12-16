// The plugin Worker chain (decision 0173, S1) with a generated stand-in for the lifted OTT: PluginInstance and drive() run unchanged, the plugin side is the
// echo thread of helpers/echo-plugin-worker.ts (the SAB protocol, the output is the input times 0.5) behind a WorkerHandle that reports ready and done the way
// plugin-worker.ts does, and the module is an empty synthetic WebAssembly module. Nothing is read from disk, so nothing is skipped: every output sample is checked
// against the input stream (OttTestSignal, deterministic) times 0.5. MT1_RT_STRICT=0 turns the real-time deadline assertion into a report (a very loaded machine).
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { drive } from '../../src/plugins/driver.ts';
import { PluginInstance, type PluginConfig, type WorkerHandle } from '../../src/plugins/plugin-client.ts';
import type { InitMessage, WorkerOut } from '../../src/plugins/plugin-worker.ts';
import { W, Slot } from '../../src/plugins/protocol.ts';
import { OttTestSignal } from '../../src/plugins/test-signal.ts';

const FRAMES = 4096;
const BLOCKS = 40;
const PERIOD = (FRAMES / 44100) * 1000;
const ECHO = new URL('../helpers/echo-plugin-worker.ts', import.meta.url);
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const FNV_BASIS = 2166136261;

/** The echo thread as a WorkerHandle: 'ready' goes out when the thread reports that its request loop runs, 'done' when the thread has left on QUIT (its exit), with the blocks it served (the requests but the QUIT). */
function echoWorker(): WorkerHandle {
  let emit: (m: WorkerOut) => void = () => undefined;
  let fail: (e: Error) => void = () => undefined;
  let worker: Worker | null = null;
  return {
    post(message) {
      const init = message as InitMessage;
      const slot = Slot.attach(init.sab);
      worker = new Worker(ECHO, { workerData: { sab: init.sab } });
      worker.on('error', (e: unknown) => fail(e as Error));
      worker.on('exit', () =>
        emit({
          type: 'done',
          id: init.id,
          rc: 0,
          served: Atomics.load(slot.ctrl, W.REQ) - 1,
          result: {},
          lines: [],
          missing: [],
        }),
      );
      worker.on('message', () => emit({ type: 'ready', id: init.id, initMs: 0, prerollLine: null }));
    },
    onMessage: (cb) => {
      emit = cb;
    },
    onError: (cb) => {
      fail = cb;
    },
    terminate: () => void worker?.terminate(),
  };
}

function config(extra: Partial<PluginConfig> = {}): PluginConfig {
  return {
    module: new WebAssembly.Module(EMPTY_WASM),
    files: {},
    pluginPath: '/echo.vst3',
    frames: FRAMES,
    maxBlocks: FRAMES,
    ...extra,
  };
}

/** FNV-1a over the bits of one block of float32 samples */
function fold(h: number, block: Float32Array): number {
  for (const x of new Uint32Array(block.buffer, block.byteOffset, block.length)) h = Math.imul(h ^ x, 16777619) >>> 0;
  return h;
}

/** One instance, BLOCKS blocks of the test signal: every output sample is compared with the input times 0.5 (the echo's gain) */
async function runScenario(opts: { scale?: number; silence?: boolean } = {}) {
  const p = await PluginInstance.start(echoWorker, config());
  const sig = new OttTestSignal(opts);
  const ref = new OttTestSignal(opts);
  const l = new Float32Array(FRAMES);
  const r = new Float32Array(FRAMES);
  const ol = new Float32Array(FRAMES);
  const or = new Float32Array(FRAMES);
  const rl = new Float32Array(FRAMES);
  const rr = new Float32Array(FRAMES);
  let mismatches = 0;
  let peak = 0;
  let digest = FNV_BASIS;
  for (let b = 0; b < BLOCKS; b++) {
    sig.next(FRAMES, l, r);
    p.processSync(l, r, ol, or);
    ref.next(FRAMES, rl, rr);
    for (let i = 0; i < FRAMES; i++) {
      if (ol[i] !== rl[i]! * 0.5 || or[i] !== rr[i]! * 0.5) mismatches++;
      peak = Math.max(peak, Math.abs(ol[i]!));
    }
    digest = fold(fold(digest, ol), or);
  }
  const res = await p.stop();
  return { rc: res.rc, served: res.served, missing: res.missing, mismatches, peak, digest };
}

describe('the plugin Worker protocol with a generated plugin: same output as the input times 0.5', () => {
  it('default input: every block is answered and every sample is the input times 0.5', async () => {
    const r = await runScenario();
    expect(r.rc).toBe(0);
    expect(r.served).toBe(BLOCKS);
    expect(r.missing).toEqual([]);
    expect(r.mismatches).toBe(0);
    expect(r.peak).toBeGreaterThan(0.2);
  });
  it('input x0.5: the same check, a quieter signal', async () => {
    const r = await runScenario({ scale: 0.5 });
    expect(r.mismatches).toBe(0);
    expect(r.peak).toBeLessThan(0.2);
    expect(r.peak).toBeGreaterThan(0.1);
  });
  it('silence: the output is silence', async () => {
    const r = await runScenario({ silence: true });
    expect(r.mismatches).toBe(0);
    expect(r.peak).toBe(0);
  });
  it('the same input gives the same output (a second instance, the same digest)', async () => {
    expect((await runScenario()).digest).toBe((await runScenario()).digest);
  });
});

describe('four instances at once', () => {
  it('fan-out on one compiled module: every instance gives the single-instance output', async () => {
    const cfg = config();
    const ps = await Promise.all([0, 1, 2, 3].map(() => PluginInstance.start(echoWorker, cfg)));
    const sigs = ps.map(() => new OttTestSignal());
    const digests = ps.map(() => FNV_BASIS);
    const res = drive(ps, {
      blocks: BLOCKS,
      periodMs: 0,
      topology: 'fanout',
      signal: (k, n, l, r) => sigs[k]!.next(n, l, r),
      sink: (k, _block, l, r) => {
        digests[k] = fold(fold(digests[k]!, l), r);
      },
    });
    expect(res.latencyMs.length).toBe(BLOCKS);
    const out = await Promise.all(ps.map((p) => p.stop()));
    expect(out.map((o) => o.served)).toEqual(Array(4).fill(BLOCKS));
    expect(digests).toEqual(Array(4).fill((await runScenario()).digest));
  }, 60000);

  it('real-time paced (92.88 ms): no block misses its deadline', async () => {
    const cfg = config();
    const ps = await Promise.all([0, 1, 2, 3].map(() => PluginInstance.start(echoWorker, cfg)));
    const sigs = ps.map(() => new OttTestSignal());
    const blocks = 120;
    const res = drive(ps, {
      blocks,
      periodMs: PERIOD,
      topology: 'fanout',
      signal: (k, n, l, r) => sigs[k]!.next(n, l, r),
    });
    await Promise.all(ps.map((p) => p.stop()));
    const sorted = [...res.latencyMs].sort((a, b) => a - b);
    console.log(
      `paced x4: p50 ${sorted[blocks >> 1]!.toFixed(2)} ms, p99 ${sorted[Math.floor(blocks * 0.99)]!.toFixed(2)} ms, max ${sorted[blocks - 1]!.toFixed(2)} ms, late blocks ${res.late.length}`,
    );
    if (process.env['MT1_RT_STRICT'] !== '0') expect(res.late).toEqual([]);
  }, 60000);
});

describe('first block round trip (the stand-in does not model the preroll and prerollReset options)', () => {
  // The stand-in thread does not model the pre-roll options (preroll, prerollReset), so this file does not check their output: it covers the first block's round trip only.
  it('the first block is a measured round trip, answered as the input times 0.5', async () => {
    const p = await PluginInstance.start(echoWorker, config());
    const sig = new OttTestSignal();
    const l = new Float32Array(FRAMES);
    const r = new Float32Array(FRAMES);
    const ol = new Float32Array(FRAMES);
    const or = new Float32Array(FRAMES);
    let firstMs = 0;
    for (let b = 0; b < BLOCKS; b++) {
      sig.next(FRAMES, l, r);
      const ms = p.processSync(l, r, ol, or);
      if (b === 0) {
        firstMs = ms;
        expect(ol[100]).toBe(l[100]! * 0.5);
      }
    }
    expect(firstMs).toBeGreaterThan(0);
    const res = await p.stop();
    expect(res.served).toBe(BLOCKS);
  }, 60000);
});

describe('pre-roll options: sent to the plugin Worker, and the RESULT preroll line of its ready message is kept', () => {
  it('preroll and prerollReset are in the init message, and the pre-roll line is on the instance', async () => {
    const sent: InitMessage[] = [];
    let emit: (m: WorkerOut) => void = () => undefined;
    const handle: WorkerHandle = {
      post(message) {
        const init = message as InitMessage;
        sent.push(init);
        emit({ type: 'ready', id: init.id, initMs: 0, prerollLine: 'RESULT preroll 6 blocks' });
      },
      onMessage: (cb) => {
        emit = cb;
      },
      onError: () => undefined,
      terminate: () => undefined,
    };
    const p = await PluginInstance.start(() => handle, config({ preroll: 6, prerollReset: 2 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ preroll: 6, prerollReset: 2, pluginPath: '/echo.vst3' });
    expect(p.prerollLine).toBe('RESULT preroll 6 blocks');
  });
});
