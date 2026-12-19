import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DATA_OFFSET,
  IN_DATA_OFFSET,
  IN_DEFAULT_CAP,
  IN_MAGIC_VALUE,
  IN_W,
  IN_WORDS,
  inputRingBytes,
  makeInputRingBuffer,
  makeRingBuffer,
  STATE_OPEN,
  STATE_PLAYING,
  W,
} from '../../src/audio/ring-layout.ts';
import { onAudioMessage } from '../../src/audio/worker-hook.ts';
import { PageAudio } from '../../src/audio/page-audio.ts';
import { capturePlanar, makeAudioSabState, publishPlanar } from '../../src/audio/transport-sab.ts';
import { WasmRuntime } from '../../src/engine/wasm-runtime.ts';

const WORKLET_SRC = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/audio/ss-out.worklet.js'),
  'utf8',
);

interface WorkletProc {
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

function makeWorkletWithInput(cap = 4096, inCap = 1024, rate = 44100) {
  const sab = makeRingBuffer(cap, rate);
  const inSab = makeInputRingBuffer(inCap, rate);
  const scope = { currentFrame: 0, currentTime: 0 };
  class Base {
    port = { onmessage: null as ((ev: MessageEvent) => void) | null, postMessage() {} };
  }
  let Registered: new (o: unknown) => WorkletProc = undefined as never;
  // oxlint-disable-next-line typescript/no-implied-eval -- AudioWorklet script loaded into synthetic global scope in unit test
  const fn = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    'scope',
    `
    Object.defineProperty(globalThis, 'currentFrame', { get: () => scope.currentFrame, configurable: true });
    Object.defineProperty(globalThis, 'currentTime', { get: () => scope.currentTime, configurable: true });
    ${WORKLET_SRC}`,
  );
  fn(
    Base,
    (_n: string, c: new (o: unknown) => WorkletProc) => {
      Registered = c;
    },
    rate,
    scope,
  );
  const proc = new Registered({
    processorOptions: { sab, dataOffset: DATA_OFFSET, cap, inSab, inCap, inDataOffset: IN_DATA_OFFSET },
  });
  return {
    proc,
    sab,
    inSab,
    h: new Int32Array(sab, 0, 32),
    d: new Float32Array(sab, DATA_OFFSET, cap * 2),
    ih: new Int32Array(inSab, 0, IN_WORDS),
    inL: new Float32Array(inSab, IN_DATA_OFFSET, inCap),
    inR: new Float32Array(inSab, IN_DATA_OFFSET + inCap * 4, inCap),
  };
}

describe('Virtual ASIO zero-copy planar Float32 output & input SPSC rings', () => {
  it('makeInputRingBuffer initializes planar Float32 header words and validates power-of-two capacity', () => {
    expect(inputRingBytes(1024)).toBe(IN_DATA_OFFSET + 1024 * 8);
    expect(() => makeInputRingBuffer(1000)).toThrow();
    const sab = makeInputRingBuffer(IN_DEFAULT_CAP, 44100);
    const h = new Int32Array(sab, 0, IN_WORDS);
    expect(h[IN_W.CAP]).toBe(IN_DEFAULT_CAP);
    expect(h[IN_W.RATE]).toBe(44100);
    expect(h[IN_W.CHANNELS]).toBe(2);
    expect(h[IN_W.MAGIC]).toBe(IN_MAGIC_VALUE);
    expect(h[IN_W.ACTIVE]).toBe(0);
  });

  it('PageAudio exposes inSab on initMessage and Worker hook forwards it cleanly', () => {
    const audio = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
    const msg = { ...audio.initMessage(), rate: 44100 }; // the page's AudioContext rate (a fixture: this test makes no context)
    expect(msg.inSab).toBe(audio.inSab);
    expect(msg.inCap).toBe(IN_DEFAULT_CAP);
    expect(msg.inDataOffset).toBe(IN_DATA_OFFSET);
    const scope: { ssAudioSab?: Record<string, unknown>; postMessage(m: unknown): void } = { postMessage() {} };
    expect(onAudioMessage(msg, scope as never)).toBe(true);
    expect(scope.ssAudioSab).toEqual({
      sab: audio.sab,
      cap: 4096,
      dataOffset: DATA_OFFSET,
      rate: 44100,
      inSab: audio.inSab,
      inCap: IN_DEFAULT_CAP,
      inDataOffset: IN_DATA_OFFSET,
    });
  });

  it('ss-out.worklet captures stereo and mono live inputs into planar Float32 input ring with wrap-around', () => {
    const w = makeWorkletWithInput(4096, 512, 44100);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Unconnected input: leaves IN_W.ACTIVE = 0 and IN_W.WR = 0
    w.proc.process([[]], [[outL, outR]]);
    expect(Atomics.load(w.ih, IN_W.ACTIVE)).toBe(0);
    expect(Atomics.load(w.ih, IN_W.WR)).toBe(0);

    // Connected stereo input across 5 quanta (640 frames > 512 cap -> exercises wrap-around)
    for (let q = 0; q < 5; q++) {
      const inL = new Float32Array(128);
      const inR = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        inL[i] = (q * 128 + i) * 0.001;
        inR[i] = -(q * 128 + i) * 0.001;
      }
      w.proc.process([[inL, inR]], [[outL, outR]]);
    }
    expect(Atomics.load(w.ih, IN_W.ACTIVE)).toBe(1);
    expect(Atomics.load(w.ih, IN_W.WR)).toBe(640);
    // Wrapped slot 0 now holds frame 512
    expect(w.inL[0]).toBeCloseTo(512 * 0.001, 5);
    expect(w.inR[0]).toBeCloseTo(-512 * 0.001, 5);

    // Mono input duplicates channel 0 to both L and R
    const mono = new Float32Array(128).fill(0.42);
    w.proc.process([[mono]], [[outL, outR]]);
    expect(Atomics.load(w.ih, IN_W.WR)).toBe(768);
    expect(w.inL[128]).toBeCloseTo(0.42, 5);
    expect(w.inR[128]).toBeCloseTo(0.42, 5);
  });

  it('WasmRuntime ss_js_publish_planar and ss_js_capture_planar transfer planar Float32 directly', () => {
    const cap = 4096;
    const inCap = 1024;
    const sab = makeRingBuffer(cap, 44100);
    const inSab = makeInputRingBuffer(inCap, 44100);
    const g = globalThis as unknown as {
      ssAudioSab?: {
        sab: SharedArrayBuffer;
        cap: number;
        dataOffset: number;
        rate: number;
        inSab: SharedArrayBuffer;
        inCap: number;
        inDataOffset: number;
      };
    };
    const prev = g.ssAudioSab;
    g.ssAudioSab = { sab, cap, dataOffset: DATA_OFFSET, rate: 44100, inSab, inCap, inDataOffset: IN_DATA_OFFSET };
    try {
      const rt = new WasmRuntime({
        args: [],
        env: {},
        hostFiles: {} as never,
        xmod: { loadAt: () => 0 } as never,
        stdout: () => {},
        stderr: () => {},
        log: () => {},
        onExit: () => {},
        onRuntimeInitialized: () => {},
        onIdle: () => {},
        onThreadFailed: () => {},
        memoryOptions: { initial: 4, maximum: 4, shared: false },
      });
      rt.memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
      const env = rt.imports.env as Record<string, (...a: number[]) => number | void>;
      expect(env.ss_js_init!()).toBe(1);

      // Planar publish: L at 0x1000, R at 0x2000, 256 frames
      const pL = 0x1000;
      const pR = 0x2000;
      const srcL = new Float32Array(rt.memory.buffer, pL, 256);
      const srcR = new Float32Array(rt.memory.buffer, pR, 256);
      for (let i = 0; i < 256; i++) {
        srcL[i] = i / 256;
        srcR[i] = -i / 256;
      }
      Atomics.store(new Int32Array(sab, 0, 32), W.STATE, STATE_PLAYING);
      env.ss_js_publish_planar!(pL, pR, 256, 0, 44100);

      const h = new Int32Array(sab, 0, 32);
      const d = new Float32Array(sab, DATA_OFFSET, cap * 2);
      expect(Atomics.load(h, W.WR)).toBe(256);
      expect(Atomics.load(h, W.PUBLISHES)).toBe(1);
      expect(Atomics.load(h, W.PUBLISHED_FRAMES)).toBe(256);
      expect(d[2 * 100]).toBeCloseTo(100 / 256, 5);
      expect(d[2 * 100 + 1]).toBeCloseTo(-100 / 256, 5);

      // Capture while mic inactive -> zero-fills destination cleanly
      const capL = 0x3000;
      const capR = 0x4000;
      const dstL = new Float32Array(rt.memory.buffer, capL, 128).fill(9.0);
      const dstR = new Float32Array(rt.memory.buffer, capR, 128).fill(9.0);
      env.ss_js_capture_planar!(capL, capR, 128);
      expect(dstL[0]).toBe(0);
      expect(dstR[127]).toBe(0);

      // Capture while input ring active -> copies planar stereo samples verbatim
      const ih = new Int32Array(inSab, 0, IN_WORDS);
      const ringInL = new Float32Array(inSab, IN_DATA_OFFSET, inCap);
      const ringInR = new Float32Array(inSab, IN_DATA_OFFSET + inCap * 4, inCap);
      for (let i = 0; i < 128; i++) {
        ringInL[i] = 0.25 + i * 0.001;
        ringInR[i] = -0.25 - i * 0.001;
      }
      Atomics.store(ih, IN_W.WR, 128);
      Atomics.store(ih, IN_W.ACTIVE, 1);
      env.ss_js_capture_planar!(capL, capR, 128);
      expect(dstL[0]).toBeCloseTo(0.25, 5);
      expect(dstR[0]).toBeCloseTo(-0.25, 5);
      expect(dstL[127]).toBeCloseTo(0.25 + 127 * 0.001, 5);
      expect(dstR[127]).toBeCloseTo(-0.25 - 127 * 0.001, 5);
      expect(Atomics.load(ih, IN_W.RD)).toBe(128);
    } finally {
      g.ssAudioSab = prev;
    }
  });

  it('ss-out.worklet notifies W.ASIO_WAKE only when W.ASIO_LEAD > 0 and remaining fill drops below target lead', () => {
    const w = makeWorkletWithInput(4096, 512, 44100);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    Atomics.store(w.h, W.STATE, STATE_PLAYING);
    Atomics.store(w.h, W.WR, 1536);

    // Disabled (ASIO_LEAD == 0): never increments ASIO_WAKE
    Atomics.store(w.h, W.ASIO_LEAD, 0);
    w.proc.process([[]], [[outL, outR]]);
    expect(Atomics.load(w.h, W.RD)).toBe(128);
    expect(Atomics.load(w.h, W.ASIO_WAKE)).toBe(0);

    // Enabled with lead = 1024, WR = 1536, RD = 128 -> after consuming 128, fill = 1280 >= 1024 -> no wake yet
    Atomics.store(w.h, W.ASIO_LEAD, 1024);
    w.proc.process([[]], [[outL, outR]]);
    expect(Atomics.load(w.h, W.RD)).toBe(256);
    expect(Atomics.load(w.h, W.ASIO_WAKE)).toBe(0);

    // Lead = 1536, WR = 1536, RD = 256 -> after consuming 128, fill = 1152 < 1536 -> wakes OS ASIO worker
    Atomics.store(w.h, W.ASIO_LEAD, 1536);
    w.proc.process([[]], [[outL, outR]]);
    expect(Atomics.load(w.h, W.RD)).toBe(384);
    expect(Atomics.load(w.h, W.ASIO_WAKE)).toBe(1);
  });

  it('WasmRuntime ss_js_asio_wake arms W.ASIO_LEAD & W.ASIO_WAKE, ss_wasm_os_wake_main triggers onOsWake, and ss_wasm_os_thread_spawn falls back when Worker is absent', () => {
    const cap = 4096;
    const sab = makeRingBuffer(cap, 44100);
    const g = globalThis as unknown as {
      ssAudioSab?: { sab: SharedArrayBuffer; cap: number; dataOffset: number; rate: number };
      fleAudioWorkerState?: () => { publishes: number; skipped: number };
    };
    const prev = g.ssAudioSab;
    g.ssAudioSab = { sab, cap, dataOffset: DATA_OFFSET, rate: 44100 };
    let osWakes = 0;
    try {
      const rt = new WasmRuntime({
        args: [],
        env: {},
        hostFiles: {} as never,
        xmod: { loadAt: () => 0, syncFromShared: () => 0 } as never,
        stdout: () => {},
        stderr: () => {},
        log: () => {},
        onExit: () => {},
        onRuntimeInitialized: () => {},
        onIdle: () => {},
        onThreadFailed: () => {},
        onOsWake: () => {
          osWakes++;
        },
        memoryOptions: { initial: 4, maximum: 4, shared: false },
      });
      rt.memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
      const env = rt.imports.env as Record<string, (...a: number[]) => number | void>;
      expect(env.ss_js_init!()).toBe(1);
      // In Node test env (no browser Worker / unshared memory), ss_wasm_os_thread_spawn returns 0 cleanly
      expect(env.ss_wasm_os_thread_spawn!(1, 0x1000, 0x2000, 0x3000, 0x4000)).toBe(0);
      env.ss_wasm_os_wake_main!();
      expect(osWakes).toBe(1);

      const h = new Int32Array(sab, 0, 32);
      env.ss_js_asio_wake!(1536);
      expect(Atomics.load(h, W.ASIO_LEAD)).toBe(1536);
      expect(Atomics.load(h, W.ASIO_WAKE)).toBe(1);

      // Publishes written by an OS worker directly into SAB are visible via fleAudioWorkerState
      Atomics.add(h, W.PUBLISHES, 42);
      Atomics.add(h, W.SKIPPED_FRAMES, 7);
      expect(g.fleAudioWorkerState?.().publishes).toBe(42);
      expect(g.fleAudioWorkerState?.().skipped).toBe(7);
    } finally {
      g.ssAudioSab = prev;
    }
  });

  it('a planar block published after a gap is written as silence and counted in W.GAP_FRAMES, on the main Worker and on the OS Worker (both run transport-sab)', () => {
    const cap = 4096;
    const g = globalThis as unknown as {
      ssAudioSab?: { sab: SharedArrayBuffer; cap: number; dataOffset: number; rate: number };
      fleAudioWorkerState?: () => { gapFrames: number; skipped: number };
    };
    const prev = g.ssAudioSab;

    const mainSab = makeRingBuffer(cap, 44100);
    g.ssAudioSab = { sab: mainSab, cap, dataOffset: DATA_OFFSET, rate: 44100 };
    try {
      const rt = new WasmRuntime({
        args: [],
        env: {},
        hostFiles: {} as never,
        xmod: { loadAt: () => 0, syncFromShared: () => 0 } as never,
        stdout: () => {},
        stderr: () => {},
        log: () => {},
        onExit: () => {},
        onRuntimeInitialized: () => {},
        onIdle: () => {},
        onThreadFailed: () => {},
        memoryOptions: { initial: 4, maximum: 4, shared: false },
      });
      rt.memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
      const env = rt.imports.env as Record<string, (...a: number[]) => number | void>;
      expect(env.ss_js_init!()).toBe(1);
      const mainPublish = (first: number, n: number, v: number): void => {
        new Float32Array(rt.memory!.buffer, 0x1000, n).fill(v);
        new Float32Array(rt.memory!.buffer, 0x2000, n).fill(-v);
        env.ss_js_publish_planar!(0x1000, 0x2000, n, first, 44100);
      };
      expectLateBlocksCounted(mainSab, cap, mainPublish);
      expect(g.fleAudioWorkerState?.().gapFrames).toBe(256);
      expect(g.fleAudioWorkerState?.().skipped).toBe(12);
    } finally {
      g.ssAudioSab = prev;
    }

    const osSab = makeRingBuffer(cap, 44100);
    const osMem = new ArrayBuffer(0x4000);
    const osState = makeAudioSabState({ sab: osSab, cap, dataOffset: DATA_OFFSET, rate: 44100 });
    expectLateBlocksCounted(osSab, cap, (first, n, v) => {
      new Float32Array(osMem, 0x1000, n).fill(v);
      new Float32Array(osMem, 0x2000, n).fill(-v);
      publishPlanar(osState, osMem, 0x1000, 0x2000, n, first);
    });
  });

  it('while the output is not playing, a block after a gap only moves the write cursor: the frames it skips are not overwritten and not counted', () => {
    const cap = 4096;
    const sab = makeRingBuffer(cap, 44100);
    const h = new Int32Array(sab, 0, 32);
    const d = new Float32Array(sab, DATA_OFFSET, cap * 2);
    d.fill(0.5);
    Atomics.store(h, W.STATE, STATE_OPEN);
    const mem = new ArrayBuffer(0x4000);
    const st = makeAudioSabState({ sab, cap, dataOffset: DATA_OFFSET, rate: 44100 });
    publishPlanar(st, mem, 0x1000, 0x2000, 128, 0);
    publishPlanar(st, mem, 0x1000, 0x2000, 128, 384);
    expect(Atomics.load(h, W.GAP_FRAMES)).toBe(0);
    expect(Atomics.load(h, W.WR)).toBe(512);
    expect(d[2 * 200]).toBe(0.5);
  });

  it('a simulated microphone stream reaches the guest input buffers as non-silent stereo PCM: worklet -> inSab -> ss_js_capture_planar', () => {
    const cap = 4096;
    const inCap = 1024;
    const w = makeWorkletWithInput(cap, inCap, 44100);
    const g = globalThis as unknown as { ssAudioSab?: Record<string, unknown> };
    const prev = g.ssAudioSab;
    g.ssAudioSab = {
      sab: w.sab,
      cap,
      dataOffset: DATA_OFFSET,
      rate: 44100,
      inSab: w.inSab,
      inCap,
      inDataOffset: IN_DATA_OFFSET,
    };
    try {
      const rt = new WasmRuntime({
        args: [],
        env: {},
        hostFiles: {} as never,
        xmod: { loadAt: () => 0 } as never,
        stdout: () => {},
        stderr: () => {},
        log: () => {},
        onExit: () => {},
        onRuntimeInitialized: () => {},
        onIdle: () => {},
        onThreadFailed: () => {},
        memoryOptions: { initial: 4, maximum: 4, shared: false },
      });
      rt.memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
      const env = rt.imports.env as Record<string, (...a: number[]) => number | void>;
      expect(env.ss_js_init!()).toBe(1);

      env.ss_js_asio_input!(1);
      expect(Atomics.load(w.ih, IN_W.REQUEST)).toBe(1);

      const micL = new Float32Array(128);
      const micR = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        micL[i] = 0.1 + i * 0.001;
        micR[i] = -(0.1 + i * 0.001);
      }
      w.proc.process([[micL, micR]], [[new Float32Array(128), new Float32Array(128)]]);
      expect(Atomics.load(w.ih, IN_W.ACTIVE)).toBe(1);

      const capL = 0x3000;
      const capR = 0x4000;
      env.ss_js_capture_planar!(capL, capR, 128);
      const gotL = new Float32Array(rt.memory.buffer, capL, 128);
      const gotR = new Float32Array(rt.memory.buffer, capR, 128);
      for (let i = 0; i < 128; i++) {
        expect(gotL[i]).toBeCloseTo(0.1 + i * 0.001, 5);
        expect(gotR[i]).toBeCloseTo(-(0.1 + i * 0.001), 5);
      }
      expect(gotL.some((v) => v !== 0)).toBe(true);
      expect(Atomics.load(w.ih, IN_W.RD)).toBe(128);

      env.ss_js_asio_input!(0);
      expect(Atomics.load(w.ih, IN_W.REQUEST)).toBe(0);
    } finally {
      g.ssAudioSab = prev;
    }
  });

  it('a refused microphone permission leaves the input ring silent: enableMicInput fails with micError, the ring stays inactive and the capture zero-fills', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')) },
    });
    try {
      const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
      a.ctx = { createMediaStreamSource: vi.fn() } as unknown as AudioContext;
      a.node = { connect: vi.fn() } as unknown as AudioWorkletNode;
      expect(await a.enableMicInput()).toBe(false);
      expect(a.micActive).toBe(false);
      expect(a.micError).toBe('Permission denied');
      expect(Atomics.load(a.inHeader, IN_W.ACTIVE)).toBe(0);

      const st = makeAudioSabState({
        sab: a.sab,
        cap: 4096,
        dataOffset: DATA_OFFSET,
        rate: 0, // no AudioContext in this test: the page's rate is not set
        inSab: a.inSab,
        inCap: IN_DEFAULT_CAP,
        inDataOffset: IN_DATA_OFFSET,
      });
      const mem = new ArrayBuffer(0x4000);
      const dst = new Float32Array(mem, 0x1000, 128).fill(9);
      capturePlanar(st, mem, 0x1000, 0, 128);
      expect(dst.every((v) => v === 0)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the microphone is asked for only on the guest's input request: no prompt before it, one open per request, closed when the guest stops", async () => {
    const tracks = [{ stop: vi.fn() }];
    const getUserMedia = vi.fn(() => Promise.resolve({ getTracks: () => tracks } as unknown as MediaStream));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const src = { connect: vi.fn(), disconnect: vi.fn() };
    try {
      const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
      a.ctx = { createMediaStreamSource: vi.fn(() => src) } as unknown as AudioContext;
      a.node = { connect: vi.fn() } as unknown as AudioWorkletNode;
      const poll = (): void => (a as unknown as { pollInputRequest(): void }).pollInputRequest();
      poll();
      expect(getUserMedia).not.toHaveBeenCalled();

      Atomics.store(a.inHeader, IN_W.REQUEST, 1);
      poll();
      await vi.waitFor(() => {
        expect(a.micActive).toBe(true);
      });
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(Atomics.load(a.inHeader, IN_W.ACTIVE)).toBe(1);
      poll();
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      Atomics.store(a.inHeader, IN_W.REQUEST, 0);
      poll();
      expect(a.micActive).toBe(false);
      expect(src.disconnect).toHaveBeenCalledTimes(1);
      expect(tracks[0]!.stop).toHaveBeenCalledTimes(1);
      expect(Atomics.load(a.inHeader, IN_W.ACTIVE)).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a request that is refused is not asked again until the guest withdraws it and raises it again', async () => {
    const getUserMedia = vi.fn(() => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    try {
      const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
      a.ctx = { createMediaStreamSource: vi.fn() } as unknown as AudioContext;
      a.node = { connect: vi.fn() } as unknown as AudioWorkletNode;
      const poll = (): void => (a as unknown as { pollInputRequest(): void }).pollInputRequest();
      Atomics.store(a.inHeader, IN_W.REQUEST, 1);
      poll();
      await vi.waitFor(() => {
        expect(a.micError).toBe('Permission denied');
      });
      poll();
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      Atomics.store(a.inHeader, IN_W.REQUEST, 0);
      poll();
      Atomics.store(a.inHeader, IN_W.REQUEST, 1);
      poll();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** the same published blocks on either path: frames 128..383 were not published (silence, 256 gap frames), and the output had passed the first 12 frames of the last block (12 skipped) */
function expectLateBlocksCounted(
  sab: SharedArrayBuffer,
  cap: number,
  publish: (first: number, n: number, v: number) => void,
): void {
  const h = new Int32Array(sab, 0, 32);
  const d = new Float32Array(sab, DATA_OFFSET, cap * 2);
  Atomics.store(h, W.STATE, STATE_PLAYING);
  publish(0, 128, 0.25);
  publish(384, 128, 0.5);
  expect(Atomics.load(h, W.GAP_FRAMES)).toBe(256);
  expect(d[2 * 200]).toBe(0);
  expect(d[2 * 200 + 1]).toBe(0);
  expect(d[2 * 384]).toBe(0.5);
  Atomics.store(h, W.RD, 512);
  publish(500, 40, 0.75);
  expect(Atomics.load(h, W.SKIPPED_FRAMES)).toBe(12);
  expect(Atomics.load(h, W.GAP_FRAMES)).toBe(256);
  expect(Atomics.load(h, W.WR)).toBe(540);
}
