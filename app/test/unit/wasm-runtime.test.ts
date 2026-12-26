import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resizeHeap } from '../../src/engine/heap-grow.ts';
import { HostFiles } from '../../src/engine/hostfiles.ts';
import type { SavedRecords } from '../../src/engine/regstore.ts';
import { releaseThreadJoin } from '../../src/engine/thread-done.ts';
import { hasJspi } from '../../src/engine/jspi.ts';
import { makeMidiPortTable } from '../../src/engine/midi-ports.ts';
import { DEFAULT_INITIAL_PAGES, WasmExitStatus, WasmRuntime } from '../../src/engine/wasm-runtime.ts';
import { XmodLoader, type XmodSyncDescriptor } from '../../src/engine/xmod.ts';
import {
  LazyByteClient,
  LazyFileFeed,
  LazyFileSource,
  makeLazyShared,
  type LazyFileMeta,
} from '../../src/engine/lazy-file.ts';
import { startLazyServer } from './helpers/lazy-server.ts';
import { engineFixture, engineWorker, xmodPluginFixture } from './helpers/xmod-fixture.ts';

const savedOf = (b: Uint8Array): SavedRecords => ({ length: b.length, copyTo: (dst, at) => dst.set(b, at) });

describe('engine linear memory', () => {
  const PAGE = 65536;
  const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');

  it('starts with 128 MiB above GLOBAL_BASE (widened by 5 MiB, Issue #3376), matching the linker', () => {
    const link = fs.readFileSync(path.resolve(REPO, 'lift/harness/web/link.rsp'), 'utf8').split(/\r?\n/);
    expect(link).toContain('--global-base=1213202432');
    expect(link).toContain(`--initial-memory=${DEFAULT_INITIAL_PAGES * PAGE}`);
    expect(DEFAULT_INITIAL_PAGES * PAGE).toBe(1213202432 + 128 * 1024 * 1024);
  });

  it('grows shared memory in 32 MiB steps, capped at the maximum', () => {
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 1100, shared: true });
    expect(resizeHeap(memory, 512 * PAGE + 1, 1100)).toBe(1);
    expect(memory.buffer.byteLength).toBe(1024 * PAGE);
    expect(resizeHeap(memory, 1024 * PAGE + 1, 1100)).toBe(1);
    expect(memory.buffer.byteLength).toBe(1100 * PAGE);
    expect(resizeHeap(memory, 1100 * PAGE + 1, 1100)).toBe(0);
  });

  it('rounds a request larger than the growth step up to the next page', () => {
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 1100 });
    expect(resizeHeap(memory, 1050 * PAGE + 1, 1100)).toBe(1);
    expect(memory.buffer.byteLength).toBe(1051 * PAGE);
  });

  it('tries the exact page count if the speculative step fails', () => {
    const memory = new WebAssembly.Memory({ initial: 16, maximum: 17 });
    expect(resizeHeap(memory, 16 * PAGE + 1, 32)).toBe(1);
    expect(memory.buffer.byteLength).toBe(17 * PAGE);
    expect(resizeHeap(memory, 17 * PAGE + 1, 32)).toBe(0);
    expect(memory.buffer.byteLength).toBe(17 * PAGE);
  });
});

const u32 = (v: number): number[] => {
  const out: number[] = [];
  let x = v >>> 0;
  do {
    const b = x & 127;
    x >>>= 7;
    out.push(b | (x ? 128 : 0));
  } while (x);
  return out;
};
const sleb = (v: number): number[] => {
  const out: number[] = [];
  let n = v | 0;
  let more = true;
  while (more) {
    let b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
};
const str = (s: string): number[] => [...u32(s.length), ...Array.from(new TextEncoder().encode(s))];
const sec = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];

// Module importing env.memory (2..4 pages shared) and exporting a tiny bump-allocator malloc + __main_argc_argv
function makeSharedMemModule(): WebAssembly.Module {
  // Bump pointer stored at memory[4096]; malloc(n) returns old ptr and advances by (n+15)&~15
  // Note: address 0..4095 is intentionally never touched to verify zero 0x0 "emsc" scribble!
  const mallocBody = [
    1,
    1,
    0x7f, // local 1: cur
    0x41,
    ...sleb(4096), // addr 4096
    0x28,
    0x02,
    0x00, // i32.load
    0x21,
    0x01, // local.set 1
    0x20,
    0x01, // if cur == 0 -> cur = 8192
    0x45, // i32.eqz
    0x04,
    0x40,
    0x41,
    ...sleb(8192),
    0x21,
    0x01,
    0x0b,
    0x41,
    ...sleb(4096),
    0x20,
    0x01,
    0x20,
    0x00,
    0x41,
    0x0f,
    0x6a, // n + 15
    0x41,
    0x70,
    0x71, // & -16
    0x6a, // cur + aligned
    0x36,
    0x02,
    0x00, // i32.store
    0x20,
    0x01, // return cur
    0x0b,
  ];
  const mainBody = [0, 0x41, 0x00, 0x0b];
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
      ...sec(2, [1, ...str('env'), ...str('memory'), 0x02, 0x03, 2, 4]), // shared memory min=2 max=4
      ...sec(3, [2, 0, 1]),
      ...sec(7, [2, ...str('malloc'), 0, 0, ...str('__main_argc_argv'), 0, 1]),
      ...sec(10, [2, ...u32(mallocBody.length), ...mallocBody, ...u32(mainBody.length), ...mainBody]),
    ]),
  );
}

// A module that only imports env.memory with the given page limits: the engine's memory past 2 GiB needs a maximum past 2 GiB
function makeWideMemModule(minPages: number, maxPages: number): WebAssembly.Module {
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(2, [1, ...str('env'), ...str('memory'), 0x02, 0x03, ...u32(minPages), ...u32(maxPages)]),
    ]),
  );
}

// Module whose __wasm_call_ctors calls the runtime's JSPI suspend import ss_js_coop_futex_wait (a constructor that waits on a lock); main returns 0
function makeCtorSuspendModule(): WebAssembly.Module {
  const ctorBody = [0, 0x41, 0x00, 0x41, 0x00, 0x42, 0x00, 0x10, 0x00, 0x1a, 0x0b];
  const mainBody = [0, 0x41, 0x00, 0x0b];
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(1, [3, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
      ...sec(2, [
        2,
        ...str('env'),
        ...str('memory'),
        0x02,
        0x03,
        2,
        4,
        ...str('env'),
        ...str('ss_js_coop_futex_wait'),
        0x00,
        0,
      ]),
      ...sec(3, [2, 1, 2]),
      ...sec(7, [2, ...str('__wasm_call_ctors'), 0, 1, ...str('__main_argc_argv'), 0, 2]),
      ...sec(10, [2, ...u32(ctorBody.length), ...ctorBody, ...u32(mainBody.length), ...mainBody]),
    ]),
  );
}

// Module whose malloc calls the runtime's JSPI suspend import ss_js_coop_futex_wait (an allocation that waits on a lock); main returns 0. run() allocates the argv block through malloc before main (issue #3202)
function makeMallocSuspendModule(): WebAssembly.Module {
  const mallocBody = [0, 0x41, 0x00, 0x41, 0x00, 0x42, 0x00, 0x10, 0x00, 0x1a, 0x41, 0x10, 0x0b];
  const mainBody = [0, 0x41, 0x00, 0x0b];
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(1, [3, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
      ...sec(2, [
        2,
        ...str('env'),
        ...str('memory'),
        0x02,
        0x03,
        2,
        4,
        ...str('env'),
        ...str('ss_js_coop_futex_wait'),
        0x00,
        0,
      ]),
      ...sec(3, [2, 1, 2]),
      ...sec(7, [2, ...str('__main_argc_argv'), 0, 1, ...str('malloc'), 0, 2]),
      ...sec(10, [2, ...u32(mainBody.length), ...mainBody, ...u32(mallocBody.length), ...mallocBody]),
    ]),
  );
}

function makeRuntime(overrides: Partial<ConstructorParameters<typeof WasmRuntime>[0]> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const logs: string[] = [];
  const exits: number[] = [];
  const fatals: string[] = [];
  const idles: Array<[number, number, number]> = [];
  let memRef: WebAssembly.Memory | null = null;
  let exRef: Record<string, unknown> | null = null;
  const hostFiles = new HostFiles(() => memRef);
  const xmod = new XmodLoader(
    '/data',
    [],
    () => exRef,
    () => memRef,
  );
  const rt = new WasmRuntime({
    args: ['/data/FLEngine_x64.dll'],
    env: { SS_DWM_HZ: '240', LANG: 'en-US' },
    hostFiles,
    xmod,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    log: (_lvl, t) => logs.push(t),
    onExit: (c, fatal) => {
      exits.push(c);
      if (fatal !== undefined) fatals.push(fatal);
    },
    onRuntimeInitialized: () => undefined,
    onIdle: (n, now, next) => idles.push([n, now, next]),
    onThreadFailed: () => undefined,
    memoryOptions: { initial: 2, maximum: 4, shared: true },
    ...overrides,
  });
  const attachRefs = async (mod: WebAssembly.Module) => {
    const res = await rt.instantiate(mod);
    memRef = res.memory;
    exRef = res.instance.exports as Record<string, unknown>;
    return res;
  };
  return { rt, out, err, logs, exits, fatals, idles, attachRefs, xmod };
}

describe('WasmRuntime (zero-Emscripten direct WASM host)', () => {
  it('instantiates imported shared WebAssembly.Memory with ZERO 0x0 "emsc" scribble and runs main', async () => {
    const { rt, attachRefs } = makeRuntime();
    const { memory } = await attachRefs(makeSharedMemModule());
    expect(memory.buffer instanceof SharedArrayBuffer).toBe(true);
    expect(memory.buffer.byteLength).toBe(2 * 65536);
    const rc = await rt.run();
    expect(rc).toBe(0);
    // Verify bytes 0..15 were never scribbled with Emscripten's "emsc" stack cookie
    expect([...new Uint8Array(memory.buffer, 0, 16)]).toEqual(Array.from({ length: 16 }, () => 0));
  });

  it('runs the constructors under WebAssembly.promising, so a constructor can suspend as main can (issue #3202)', async () => {
    if (!hasJspi()) return;
    const { rt, attachRefs } = makeRuntime();
    await attachRefs(makeCtorSuspendModule());
    await expect(rt.run()).resolves.toBe(0);
  });

  it('allocates the argv block under WebAssembly.promising, so malloc can suspend before main (issue #3202)', async () => {
    if (!hasJspi()) return;
    const { rt, attachRefs } = makeRuntime();
    await attachRefs(makeMallocSuspendModule());
    await expect(rt.run()).resolves.toBe(0);
  });

  it('implements WASI fd_write line buffering on stdout/stderr, environ_*, clock_time_get, and proc_exit', async () => {
    const { rt, out, err, exits, attachRefs } = makeRuntime();
    const { memory } = await attachRefs(makeSharedMemModule());
    const wasi = rt.imports.wasi_snapshot_preview1 as Record<string, (...a: unknown[]) => unknown>;
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);

    // fd_write stdout (line buffered + trailing flush)
    const msg = new TextEncoder().encode('alpha\nbeta');
    u8.set(msg, 1024);
    dv.setUint32(512, 1024, true);
    dv.setUint32(516, msg.length, true);
    expect(wasi.fd_write!(1, 512, 1, 520)).toBe(0);
    expect(dv.getUint32(520, true)).toBe(msg.length);
    expect(out).toEqual(['alpha']);
    rt.flushStreams();
    expect(out).toEqual(['alpha', 'beta']);

    // fd_write stderr
    const emsg = new TextEncoder().encode('warn line\n');
    u8.set(emsg, 1100);
    dv.setUint32(512, 1100, true);
    dv.setUint32(516, emsg.length, true);
    expect(wasi.fd_write!(2, 512, 1, 520)).toBe(0);
    expect(err).toEqual(['warn line']);

    // environ_sizes_get & environ_get
    expect(wasi.environ_sizes_get!(600, 604)).toBe(0);
    expect(dv.getUint32(600, true)).toBe(2);
    const envBytes = dv.getUint32(604, true);
    expect(wasi.environ_get!(640, 700)).toBe(0);
    const p0 = dv.getUint32(640, true);
    const p1 = dv.getUint32(644, true);
    const decStr = (p: number) => {
      let e = p;
      while (u8[e] !== 0) e++;
      return new TextDecoder().decode(u8.slice(p, e));
    };
    expect([decStr(p0), decStr(p1)]).toEqual(['SS_DWM_HZ=240', 'LANG=en-US']);
    expect(envBytes).toBe('SS_DWM_HZ=240\0LANG=en-US\0'.length);

    // clock_time_get
    expect(wasi.clock_time_get!(0, 0n, 800)).toBe(0);
    expect(dv.getBigUint64(800, true)).toBeGreaterThan(1_700_000_000_000_000_000n);

    // proc_exit throws WasmExitStatus and triggers onExit once
    expect(() => wasi.proc_exit!(42)).toThrow(WasmExitStatus);
    expect(exits).toEqual([42]);
  });

  it('tells the page that the saved records were copied only by the call that copies them (the size query copies nothing)', async () => {
    let saved = new Uint8Array([1, 2, 3, 4]);
    const image: SavedRecords = {
      get length() {
        return saved.length;
      },
      copyTo: (dst, at) => dst.set(saved, at),
    };
    const copied: number[] = [];
    const { rt, attachRefs } = makeRuntime({
      regSaved: () => image,
      regSavedCopied: () => {
        copied.push(1);
        // RegState.releaseSaved() clears the image immediately after the copy.
        saved = new Uint8Array(0);
      },
    });
    const { memory } = await attachRefs(makeSharedMemModule());
    const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;
    expect(env.ss_js_reg_saved!(0, 0)).toBe(4);
    expect(copied).toEqual([]);
    expect(env.ss_js_reg_saved!(64, 2)).toBe(4);
    expect(copied).toEqual([]);
    expect(env.ss_js_reg_saved!(64, 4)).toBe(4);
    expect(copied).toEqual([1]);
    expect([...new Uint8Array(memory.buffer, 64, 4)]).toEqual([1, 2, 3, 4]);
    expect(env.ss_js_reg_saved!(0, 0)).toBe(0);
  });

  it('implements ss_js_collate, ss_js_normalize, ss_js_reg_*, and refreshes views after emscripten_resize_heap', async () => {
    const saved = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const written: Uint8Array[] = [];
    const { rt, attachRefs } = makeRuntime({
      regSaved: () => savedOf(saved),
      regPut: (r) => written.push(r),
    });
    const { memory } = await attachRefs(makeSharedMemModule());
    const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;

    // Grow shared memory via emscripten_resize_heap (2 -> 3 pages) and verify writes past 128 KiB work!
    expect(env.emscripten_resize_heap!(3 * 65536)).toBe(1);
    expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(3 * 65536);

    const hiBase = 2 * 65536 + 64; // inside newly grown page
    expect(env.ss_js_reg_saved!(hiBase, 16)).toBe(4);
    expect([...new Uint8Array(memory.buffer, hiBase, 4)]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    env.ss_js_reg_put!(hiBase, 4);
    expect([...written[0]!]).toEqual([0xde, 0xad, 0xbe, 0xef]);

    // ss_js_collate (numeric sort flag=8: "track 2" < "track 10")
    const putUtf16 = (addr: number, s: string) => {
      const b = new Uint8Array(memory.buffer);
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        b[addr + i * 2] = c & 0xff;
        b[addr + i * 2 + 1] = c >>> 8;
      }
    };
    putUtf16(hiBase + 100, 'track 2');
    putUtf16(hiBase + 200, 'track 10');
    expect(env.ss_js_collate!(8, hiBase + 100, 7, hiBase + 200, 8)).toBe(1); // CSTR_LESS_THAN

    // ss_js_normalize (NFC=1: "e\u0301" -> "\u00e9")
    putUtf16(hiBase + 300, 'e\u0301');
    const outLen = env.ss_js_normalize!(1, hiBase + 300, 2, hiBase + 400, 8);
    expect(outLen).toBe(1);
    const outU8 = new Uint8Array(memory.buffer);
    expect(outU8[hiBase + 400]! | (outU8[hiBase + 401]! << 8)).toBe(0x00e9);
  });

  it('gives the page MIDI ports to the guest: counts, port tokens, input words up to max, and short and long output (AUD-01)', async () => {
    const sent: Array<[number, number[]]> = [];
    const queue = [
      { token: 7, msg: 0x403c90 },
      { token: 8, msg: 0x0040b0 },
      { token: 7, msg: 0x00007f },
    ];
    const { rt, attachRefs } = makeRuntime({
      midiPortCount: (dir) => (dir === 0 ? 2 : 1),
      midiPort: (dir, index) => (dir === 0 ? 70 + index : 80 + index),
      midiPortName: (dir, index) => (dir === 0 && index === 0 ? 'Keyboard' : ''),
      midiSend: (token, bytes) => sent.push([token, [...bytes]]),
      midiTake: () => queue.splice(0),
    });
    const { memory } = await attachRefs(makeSharedMemModule());
    const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;

    expect(env.ss_midi_host_count!(0)).toBe(2);
    expect(env.ss_midi_host_count!(1)).toBe(1);
    expect(env.ss_midi_host_port!(0, 1)).toBe(71);

    // the name: UTF-16 units at dst (at most cap of them), and the length of the whole name; a port with no name has length 0
    expect(env.ss_midi_host_name!(0, 0, 2048, 3)).toBe(8);
    const nameDv = new DataView(memory.buffer);
    expect(
      String.fromCharCode(nameDv.getUint16(2048, true), nameDv.getUint16(2050, true), nameDv.getUint16(2052, true)),
    ).toBe('Key');
    expect(env.ss_midi_host_name!(0, 1, 2048, 8)).toBe(0);

    // two words per message (the token, then the packed message); the host gave three, the guest takes at most max (two)
    const buf = 1024;
    expect(env.ss_js_midi_poll!(buf, 2)).toBe(2);
    const dv = new DataView(memory.buffer);
    expect([dv.getUint32(buf, true), dv.getUint32(buf + 4, true)]).toEqual([7, 0x403c90]);
    expect([dv.getUint32(buf + 8, true), dv.getUint32(buf + 12, true)]).toEqual([8, 0x0040b0]);
    expect(dv.getUint32(buf + 16, true)).toBe(0);

    env.ss_midi_host_send!(70, 0x403c90, 3);
    env.ss_midi_host_send!(70, 0x05c0, 2);
    env.ss_midi_host_long_byte!(0x90);
    env.ss_midi_host_long_byte!(0x01);
    env.ss_midi_host_long_send!(70);
    expect(sent).toEqual([
      [70, [0x90, 0x3c, 0x40]],
      [70, [0xc0, 0x05]],
      [70, [0x90, 0x01]],
    ]);

    const none = makeRuntime();
    const { memory: bare } = await none.attachRefs(makeSharedMemModule());
    expect(bare.buffer.byteLength).toBe(2 * 65536);
    const noEnv = none.rt.imports.env as Record<string, (...a: unknown[]) => number>;
    expect(noEnv.ss_midi_host_count!(0)).toBe(0);
    expect(noEnv.ss_midi_host_count!(1)).toBe(0);
    expect(noEnv.ss_js_midi_poll!(buf, 2)).toBe(0);
  });

  it('gives an OS pthread the page MIDI port table, and sends the messages a pthread posts to the page output (AUD-01)', async () => {
    const created: Array<{ init: unknown; onmessage: ((ev: { data: unknown }) => void) | null }> = [];
    class FakeOsWorker {
      init: unknown = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(msg: unknown): void {
        this.init = msg;
      }
      terminate(): void {
        /* the test does not end the worker */
      }
    }
    vi.stubGlobal('Worker', FakeOsWorker);
    const sent: Array<[number, number[]]> = [];
    const table = makeMidiPortTable();
    try {
      const { rt, attachRefs } = makeRuntime({
        midiSend: (token, bytes) => sent.push([token, [...bytes]]),
        midiTable: table,
      });
      await attachRefs(makeSharedMemModule());
      const spawn = (tid: number): number =>
        (
          rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
        ).spawnOsWorker(tid, 0, 0, 0, 0);
      expect(spawn(1)).toBe(1);
      expect((created[0].init as { midi: unknown }).midi).toBe(table);
      created[0].onmessage?.({ data: { t: 'midi-out', token: 70, bytes: Uint8Array.of(0x90, 0x3c, 0x40) } });
      created[0].onmessage?.({ data: { t: 'midi-out', token: 71, bytes: Uint8Array.of(0xf8) } });
      expect(sent).toEqual([
        [70, [0x90, 0x3c, 0x40]],
        [71, [0xf8]],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('implements all audio SAB transport imports (ss_js_init, ss_js_publish, ss_js_consumed, ss_js_state)', async () => {
    const g = globalThis as unknown as {
      ssAudioSab?: { sab: SharedArrayBuffer; cap: number; dataOffset: number };
      fleAudioWorkerState?: () => { publishes: number; unlocks: unknown[] };
    };
    const prev = g.ssAudioSab;
    const cap = 64;
    const dataOffset = 128;
    const sab = new SharedArrayBuffer(dataOffset + cap * 2 * 4 + cap);
    g.ssAudioSab = { sab, cap, dataOffset };
    try {
      const { rt, attachRefs } = makeRuntime();
      const { memory } = await attachRefs(makeSharedMemModule());
      const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;
      expect(env.ss_js_init!()).toBe(1);
      env.ss_js_state!(1, 48000);
      const hdr = new Int32Array(sab, 0, 32);
      expect(Atomics.load(hdr, 2)).toBe(1);
      expect(Atomics.load(hdr, 3)).toBe(48000);
      // Publish 2 stereo frames from WASM memory
      const f32 = new Float32Array(memory.buffer, 1024, 4);
      f32.set([0.25, -0.25, 0.5, -0.5]);
      env.ss_js_publish!(1024, 2, 0, 48000);
      expect(Atomics.load(hdr, 1)).toBe(2);
      const outRing = new Float32Array(sab, dataOffset, 4);
      expect([...outRing]).toEqual([0.25, -0.25, 0.5, -0.5]);
      expect(g.fleAudioWorkerState?.().publishes).toBe(1);
      Atomics.store(hdr, 0, 2);
      expect(env.ss_js_consumed!()).toBe(2);
    } finally {
      g.ssAudioSab = prev;
    }
  });

  it('ss_js_sample_rate gives the output rate the page gave the ring, and 0 without a page', () => {
    const g = globalThis as unknown as {
      ssAudioSab?: { sab: SharedArrayBuffer; cap: number; dataOffset: number; sampleRate: number };
    };
    const prev = g.ssAudioSab;
    try {
      const { rt } = makeRuntime();
      const env = rt.imports.env as Record<string, () => number>;
      g.ssAudioSab = { sab: new SharedArrayBuffer(128 + 64 * 2 * 4 + 64), cap: 64, dataOffset: 128, sampleRate: 48000 };
      expect(env.ss_js_sample_rate!()).toBe(48000);
      g.ssAudioSab = undefined;
      expect(env.ss_js_sample_rate!()).toBe(0);
    } finally {
      g.ssAudioSab = prev;
    }
  });

  it('drops and terminates an OS pthread worker when it reports done or fails, so the pool holds only live workers', async () => {
    const created: FakeOsWorker[] = [];
    class FakeOsWorker {
      terminated = 0;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string; error?: unknown }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(): void {
        /* the init message is not inspected */
      }
      terminate(): void {
        this.terminated++;
      }
    }
    vi.stubGlobal('Worker', FakeOsWorker);
    try {
      const { rt, attachRefs } = makeRuntime();
      await attachRefs(makeSharedMemModule());
      const spawn = (tid: number): number =>
        (
          rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
        ).spawnOsWorker(tid, 0, 0, 0, 0);
      expect(spawn(1)).toBe(1);
      expect(spawn(2)).toBe(1);
      expect(rt.osThreadsAlive).toBe(2);
      created[0].onmessage?.({ data: { t: 'done', tid: 1 } });
      expect(created[0].terminated).toBe(1);
      expect(rt.osThreadsAlive).toBe(1);
      created[1].onerror?.({ message: 'worker failed to load' });
      expect(created[1].terminated).toBe(1);
      expect(rt.osThreadsAlive).toBe(0);
      expect(rt.osThreadSpawns).toBe(2);
      created[1].onmessage?.({ data: { t: 'done', tid: 2 } });
      expect(created[1].terminated).toBe(2);
      expect(rt.osThreadsAlive).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hands a plugin module to every live OS pthread worker: one compiled on Worker #1 goes to all, one reported by a worker goes on to the others once (xmod-module)', async () => {
    const created: FakeOsWorker[] = [];
    class FakeOsWorker {
      posted: unknown[] = [];
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string; error?: unknown }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(msg: unknown): void {
        this.posted.push(msg);
      }
      terminate(): void {
        /* nothing */
      }
    }
    vi.stubGlobal('Worker', FakeOsWorker);
    try {
      const { rt, attachRefs, xmod } = makeRuntime();
      await attachRefs(makeSharedMemModule());
      const spawn = (tid: number): number =>
        (
          rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
        ).spawnOsWorker(tid, 0, 0, 0, 0);
      spawn(1);
      spawn(2);
      spawn(3);
      const relayed = (w: FakeOsWorker): unknown[] => w.posted.filter((m) => (m as { t?: string }).t === 'xmod-module');

      const compiled = makeSharedMemModule();
      xmod.onModuleCompiled?.(0, compiled);
      for (const w of created) expect(relayed(w)).toEqual([{ t: 'xmod-module', lazyIdx: 0, module: compiled }]);

      const reported = makeSharedMemModule();
      created[1].onmessage?.({ data: { t: 'xmod-module', lazyIdx: 1, module: reported } });
      expect(relayed(created[0])).toHaveLength(2);
      expect(relayed(created[1])).toHaveLength(1);
      expect(relayed(created[2])).toHaveLength(2);
      created[2].onmessage?.({ data: { t: 'xmod-module', lazyIdx: 1, module: reported } });
      expect(relayed(created[0])).toHaveLength(2);
      expect(relayed(created[2])).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an OS pthread worker that dies releases the compile claims of the owner it was given (xmod owner)', async () => {
    const created: FakeXmodWorker[] = [];
    class FakeXmodWorker {
      posted: unknown[] = [];
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string; error?: unknown }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(msg: unknown): void {
        this.posted.push(msg);
      }
      terminate(): void {
        /* nothing */
      }
    }
    vi.stubGlobal('Worker', FakeXmodWorker);
    try {
      const { rt, attachRefs, xmod } = makeRuntime();
      await attachRefs(makeSharedMemModule());
      const release = vi.spyOn(xmod, 'releaseOwner');
      (
        rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
      ).spawnOsWorker(1, 0, 0, 0, 0);
      const init = created[0].posted[0] as { xmod: { owner: number } };
      expect(release).not.toHaveBeenCalled();
      created[0].onerror?.({ message: 'worker failed to load' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(init.xmod.owner);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('without JSPI the guest cannot wait for a plugin on Worker #1: its wait returns at once and the modules still missing are compiled by the sync after it', () => {
    const wa = WebAssembly as unknown as { Suspending?: unknown };
    const suspending = wa.Suspending;
    delete wa.Suspending;
    try {
      const { rt, xmod } = makeRuntime();
      const force = vi.spyOn(xmod, 'forceMissing');
      const env = rt.imports.env as Record<string, () => number>;
      expect(env.ss_js_xmod_wait!()).toBe(0);
      expect(force).toHaveBeenCalledTimes(1);
    } finally {
      if (suspending !== undefined) wa.Suspending = suspending;
    }
  });

  it('with JSPI the guest on Worker #1 suspends in its plugin wait until the wait ends, and compiles no plugin itself (ss_js_xmod_wait)', async () => {
    if (!hasJspi()) return;
    const { rt, xmod } = makeRuntime();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wait = vi.spyOn(xmod, 'waitForPendingModules').mockImplementation(() => gate);
    const force = vi.spyOn(xmod, 'forceMissing');
    // module: imports env.ss_js_xmod_wait() -> i32 and exports run() -> i32, which calls it
    const body = [0, 0x10, 0, 0x0b];
    const bytes = new Uint8Array([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(1, [1, 0x60, 0, 1, 0x7f]),
      ...sec(2, [1, ...str('env'), ...str('ss_js_xmod_wait'), 0, 0]),
      ...sec(3, [1, 0]),
      ...sec(7, [1, ...str('run'), 0, 1]),
      ...sec(10, [1, ...u32(body.length), ...body]),
    ]);
    const env = rt.imports.env as Record<string, WebAssembly.ImportValue>;
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
      env: { ss_js_xmod_wait: env.ss_js_xmod_wait! },
    });
    const { run } = instance.exports as Record<'run', WebAssembly.ExportValue>;
    const promising = (WebAssembly as unknown as { promising: (f: WebAssembly.ExportValue) => () => Promise<number> })
      .promising;
    let done = false;
    const result = promising(run)().then((v) => {
      done = true;
      return v;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wait).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    release();
    expect(await result).toBe(0);
    expect(force).not.toHaveBeenCalled();
  });

  it('relays a failed compile of Worker #1 to the OS pthread workers, and passes on one an OS worker reports, so the waiters check again (xmod-released)', async () => {
    const created: FakeXmodWorker[] = [];
    class FakeXmodWorker {
      posted: unknown[] = [];
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string; error?: unknown }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(msg: unknown): void {
        this.posted.push(msg);
      }
      terminate(): void {
        /* nothing */
      }
    }
    const released = (w: FakeXmodWorker): unknown[] =>
      w.posted.filter((m) => (m as { t?: string }).t === 'xmod-released');
    vi.stubGlobal('Worker', FakeXmodWorker);
    try {
      const { rt, attachRefs, xmod } = makeRuntime();
      await attachRefs(makeSharedMemModule());
      const spawn = (tid: number): number =>
        (
          rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
        ).spawnOsWorker(tid, 0, 0, 0, 0);
      spawn(1);
      spawn(2);
      spawn(3);
      xmod.onClaimFailed?.();
      for (const w of created) expect(released(w)).toEqual([{ t: 'xmod-released' }]);

      const wake = vi.spyOn(xmod, 'wake');
      created[1].onmessage?.({ data: { t: 'xmod-released' } });
      expect(wake).toHaveBeenCalledTimes(1);
      expect(released(created[0])).toHaveLength(2);
      expect(released(created[1])).toHaveLength(1);
      expect(released(created[2])).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('compiles a real plugin once for the whole pool: the module an OS worker compiles reaches the second worker and Worker #1 through spawnOsWorker, without a read', async () => {
    const plugin = xmodPluginFixture(0x6000);
    const shared = makeLazyShared(1);
    const server = await startLazyServer(shared, [plugin]);
    try {
      new LazyFileFeed(shared, 0).ready();
      const client = new LazyByteClient(shared);
      const meta: LazyFileMeta = { name: 'p1.wasm', path: 'p1.wasm', size: plugin.length, slot: 0 };
      const mod = engineFixture('cb_host');
      const memory = new WebAssembly.Memory({ initial: 1 });
      new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);

      const src1 = new LazyFileSource(meta, client);
      const reads1 = vi.spyOn(src1, 'readInto');
      const one = engineWorker(mod, [src1], memory);

      const created: FakeOsWorker[] = [];
      class FakeOsWorker {
        inbox: unknown[] = [];
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onerror: ((ev: { message: string; error?: unknown }) => void) | null = null;
        constructor() {
          created.push(this);
        }
        postMessage(msg: unknown): void {
          this.inbox.push(msg);
        }
        terminate(): void {
          /* nothing */
        }
      }
      // the loader of an OS worker is built from the descriptor it was spawned with, as runPthread builds it; its module messages go to the pool through onmessage
      const osWorker = (w: FakeOsWorker) => {
        const { xmod: desc } = w.inbox[0] as { xmod: XmodSyncDescriptor };
        const src = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
        const reads = vi.spyOn(src, 'readInto');
        const { loader } = engineWorker(mod, [src], memory, { syncSab: desc.syncSab, owner: desc.owner });
        loader.onModuleCompiled = (lazyIdx, module) => w.onmessage?.({ data: { t: 'xmod-module', lazyIdx, module } });
        // the pool's messages reach the worker's event loop late: deliver() hands the queued ones to its loader
        const deliver = (): void => {
          for (const m of w.inbox.splice(0)) {
            const msg = m as { t?: string; lazyIdx?: number; module?: WebAssembly.Module };
            if (msg.t === 'xmod-module') loader.receiveCompiledModule(msg.lazyIdx!, msg.module!);
          }
        };
        return { loader, reads, deliver };
      };

      vi.stubGlobal('Worker', FakeOsWorker);
      try {
        const { rt, attachRefs } = makeRuntime({ xmod: one.loader });
        await attachRefs(makeSharedMemModule());
        const spawn = (tid: number): number =>
          (
            rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
          ).spawnOsWorker(tid, 0, 0, 0, 0);
        spawn(1);
        spawn(2);
        const a = osWorker(created[0]!);
        const b = osWorker(created[1]!);

        // the first OS worker loads and compiles the plugin: its module goes to Worker #1 and on to the second OS worker
        expect(a.loader.loadAt(16)).toBe(1);
        expect(a.reads).toHaveBeenCalledTimes(1);
        expect(one.loader.syncFromShared()).toBe(1);
        expect(reads1).not.toHaveBeenCalled();

        // the second OS worker's copy of the module is still in transit: it waits for it and reads nothing
        expect(b.loader.syncFromShared()).toBe(0);
        expect(b.loader.hasPendingSync()).toBe(1);
        b.deliver();
        expect(b.loader.syncFromShared()).toBe(1);
        expect(b.loader.hasPendingSync()).toBe(0);
        expect(b.reads).not.toHaveBeenCalled();
        expect(a.reads).toHaveBeenCalledTimes(1);
        expect(reads1).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      await server.terminate();
    }
  });

  it('dispose drops the owner ids of the OS pthread workers along with the workers', async () => {
    class FakeOwnerWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string }) => void) | null = null;
      postMessage(): void {
        /* the init message is not inspected */
      }
      terminate(): void {
        /* nothing */
      }
    }
    vi.stubGlobal('Worker', FakeOwnerWorker);
    try {
      const { rt, attachRefs } = makeRuntime();
      await attachRefs(makeSharedMemModule());
      (
        rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
      ).spawnOsWorker(1, 0, 0, 0, 0);
      const owners = (rt as unknown as { osWorkerOwners: Map<unknown, number> }).osWorkerOwners;
      expect(owners.size).toBe(1);
      rt.dispose();
      expect(owners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an OS pthread worker that dies without saying so releases the join of its thread (done word 2) and wakes the engine (A-03)', async () => {
    const created: FakeOsWorker[] = [];
    class FakeOsWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: { message: string }) => void) | null = null;
      constructor() {
        created.push(this);
      }
      postMessage(): void {
        /* the init message is not inspected */
      }
      terminate(): void {
        /* nothing */
      }
    }
    vi.stubGlobal('Worker', FakeOsWorker);
    try {
      let woke = 0;
      const { rt, attachRefs } = makeRuntime({ onOsWake: () => woke++ });
      const { memory } = await attachRefs(makeSharedMemModule());
      const doneFutexPtr = 64;
      (
        rt as unknown as { spawnOsWorker(tid: number, c: number, t: number, p: number, d: number): number }
      ).spawnOsWorker(3, 0, 0, 0, doneFutexPtr);
      const word = new Int32Array(memory.buffer);
      expect(Atomics.load(word, doneFutexPtr >>> 2)).toBe(0);
      created[0]?.onerror?.({ message: 'the worker crashed' });
      expect(Atomics.load(word, doneFutexPtr >>> 2)).toBe(2);
      expect(woke).toBe(1);
      expect(rt.osThreadsAlive).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('releaseThreadJoin sets the done word to 2, wakes its waiters, and does nothing for address 0 (A-03)', () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const word = new Int32Array(memory.buffer);
    releaseThreadJoin(memory, 0);
    expect(word[0]).toBe(0);
    releaseThreadJoin(memory, 128);
    releaseThreadJoin(memory, 128);
    expect(word[32]).toBe(2);
  });

  it('a cooperative thread that fails ends the run once, as a failure (not an exit of the guest): the exit is told with the failure, and an idle that is still pending is not resumed (A-03)', async () => {
    const { rt, exits, fatals, attachRefs } = makeRuntime();
    await attachRefs(makeSharedMemModule());
    const fail = (i: number, e: unknown): void =>
      (rt as unknown as { threadFail(i: number, e: unknown): void }).threadFail(i, e);
    fail(2, new Error('the thread trapped'));
    expect(exits).toEqual([1]);
    expect(fatals).toHaveLength(1);
    expect(fatals[0]).toContain('fle thread 2 failed');
    expect(fatals[0]).toContain('the thread trapped');
    fail(3, new Error('the next one'));
    expect(exits).toEqual([1]);
    expect(rt.deliverIdle(0)).toBe(false);
  });

  it('suspends and resumes a real WebAssembly __main_argc_argv frame across ss_idle_wait via JSPI with zero glue', async () => {
    if (!hasJspi()) return;
    // Module: imports env.ss_idle_wait(f64, f64) -> f64; exports memory(1) + __main_argc_argv(i32, i32) -> i32
    // __main_argc_argv calls ss_idle_wait(123.0, 456.0) and converts returned f64 to i32!
    const f64Bytes = (v: number): number[] => {
      const b = new ArrayBuffer(8);
      new DataView(b).setFloat64(0, v, true);
      return [...new Uint8Array(b)];
    };
    const body = [
      0,
      0x44,
      ...f64Bytes(123.0),
      0x44,
      ...f64Bytes(456.0),
      0x10,
      0x00, // call env.ss_idle_wait
      0xaa, // i32.trunc_f64_s
      0x0b,
    ];
    const mod = new WebAssembly.Module(
      new Uint8Array([
        0,
        0x61,
        0x73,
        0x6d,
        1,
        0,
        0,
        0,
        ...sec(1, [2, 0x60, 2, 0x7c, 0x7c, 1, 0x7c, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
        ...sec(2, [1, ...str('env'), ...str('ss_idle_wait'), 0, 0]),
        ...sec(3, [1, 1]),
        ...sec(5, [1, 0, 1]),
        ...sec(7, [2, ...str('memory'), 2, 0, ...str('__main_argc_argv'), 0, 1]),
        ...sec(10, [1, ...u32(body.length), ...body]),
      ]),
    );
    const { rt, idles, attachRefs } = makeRuntime();
    await attachRefs(mod);
    let done = false;
    const p = rt.run().then((rc) => {
      done = true;
      return rc;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(idles).toEqual([[1, 123, 456]]);
    expect(rt.isIdleWaiting()).toBe(true);
    expect(rt.deliverIdle(77)).toBe(true);
    expect(await p).toBe(77);
    expect(rt.isIdleWaiting()).toBe(false);
  });

  // PIN-02: the engine's addresses from 2 GiB to 3.75 GiB read as negative i32 in the page; every import must take them back as unsigned (>>> 0)
  it('takes the guest addresses from 2 GiB to 3.75 GiB back as unsigned in the imports (reg, normalize, collate, clipboard)', async () => {
    const top = 0xf000_0000;
    const hi = 0x8000_0000;
    const puts: number[][] = [];
    const clips: string[] = [];
    const pngs: number[][] = [];
    const { rt, attachRefs } = makeRuntime({
      memoryOptions: { initial: top / 65536 + 1, maximum: 65536, shared: true },
      regSaved: () => savedOf(new Uint8Array([7, 8, 9])),
      regPut: (r) => puts.push([...r]),
      clipWrite: (t) => clips.push(t),
      clipWritePng: (p) => pngs.push([...p]),
    });
    const { memory } = await attachRefs(makeWideMemModule(top / 65536 + 1, 65536));
    const u8 = new Uint8Array(memory.buffer);
    const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;
    // the guest's i32 for an address above 2 GiB: 0x8000_0000 arrives as -2147483648
    const i32 = (addr: number): number => addr | 0;
    const putUtf16 = (addr: number, s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        u8[addr + i * 2] = c & 0xff;
        u8[addr + i * 2 + 1] = c >>> 8;
      }
    };

    u8.set([1, 2, 3, 4], hi);
    env.ss_js_reg_put!(i32(hi), 4);
    expect(puts).toEqual([[1, 2, 3, 4]]);

    expect(env.ss_js_reg_saved!(i32(0xc000_0000), 16)).toBe(3);
    expect([...u8.subarray(0xc000_0000, 0xc000_0003)]).toEqual([7, 8, 9]);

    putUtf16(hi + 0x100, 'e\u0301');
    expect(env.ss_js_normalize!(1, i32(hi + 0x100), 2, i32(top - 0x100), 8)).toBe(1);
    expect(u8[top - 0x100]! | (u8[top - 0x100 + 1]! << 8)).toBe(0x00e9);

    putUtf16(hi + 0x200, 'track 2');
    putUtf16(top - 0x200, 'track 10');
    expect(env.ss_js_collate!(8, i32(hi + 0x200), 7, i32(top - 0x200), 8)).toBe(1);

    putUtf16(hi + 0x300, 'ab');
    env.ss_clip_host_write!(i32(hi + 0x300), 4);
    expect(clips).toEqual(['ab']);

    env.ss_clip_host_write_png!(i32(hi + 0x300), 4);
    expect(pngs).toEqual([[0x61, 0x00, 0x62, 0x00]]);
  });

  it('publishes the audio that the guest writes above 2 GiB (ss_js_publish reads its frames unsigned)', async () => {
    const g = globalThis as unknown as {
      ssAudioSab?: { sab: SharedArrayBuffer; cap: number; dataOffset: number };
    };
    const prev = g.ssAudioSab;
    const cap = 64;
    const dataOffset = 128;
    const sab = new SharedArrayBuffer(dataOffset + cap * 2 * 4 + cap);
    g.ssAudioSab = { sab, cap, dataOffset };
    try {
      const top = 0xf000_0000;
      const { rt, attachRefs } = makeRuntime({
        memoryOptions: { initial: top / 65536 + 1, maximum: 65536, shared: true },
      });
      const { memory } = await attachRefs(makeWideMemModule(top / 65536 + 1, 65536));
      const env = rt.imports.env as Record<string, (...a: unknown[]) => number>;
      expect(env.ss_js_init!()).toBe(1);
      env.ss_js_state!(1, 48000);
      const hdr = new Int32Array(sab, 0, 32);
      new Float32Array(memory.buffer, 0x8000_0000, 4).set([0.25, -0.25, 0.5, -0.5]);
      env.ss_js_publish!(0x8000_0000 | 0, 2, 0, 48000);
      expect(Atomics.load(hdr, 1)).toBe(2);
      expect([...new Float32Array(sab, dataOffset, 4)]).toEqual([0.25, -0.25, 0.5, -0.5]);
    } finally {
      g.ssAudioSab = prev;
    }
  });
});
