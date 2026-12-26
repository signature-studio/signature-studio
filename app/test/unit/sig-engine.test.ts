import { describe, expect, it } from 'vitest';
import type { Manifest } from '../../src/bundle/manifest.ts';
import { buildPack } from '../../src/bundle/pack.ts';
import { AV_WINDOW_BYTES } from '../../src/engine/appview.ts';
import {
  classifyEngineError,
  dropFileList,
  SigEngine,
  type EngineAssets,
  type EngineHost,
} from '../../src/engine/sig-engine.ts';
import { hostPackFromBytes } from '../../src/engine/hostfiles.ts';
import { IdleDriver } from '../../src/engine/idle-driver.ts';
import { hasJspi } from '../../src/engine/jspi.ts';
import { StorageNotice } from '../../src/engine/storage-notice.ts';
import { IN } from '../../src/input/events.ts';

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
const str = (s: string): number[] => [...u32(s.length), ...Array.from(new TextEncoder().encode(s))];
const sec = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];

// Minimal wasm module: memory (2 pages) + ss_surface_table() -> 128 + __main_argc_argv(i32, i32) -> i32 (returns 0)
const MIN_ENGINE = new Uint8Array([
  0,
  0x61,
  0x73,
  0x6d,
  1,
  0,
  0,
  0,
  ...sec(1, [2, 0x60, 0, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
  ...sec(3, [2, 0, 1]),
  ...sec(5, [1, 0, 2]),
  ...sec(7, [3, ...str('memory'), 2, 0, ...str('ss_surface_table'), 0, 0, ...str('__main_argc_argv'), 0, 1]),
  ...sec(10, [2, 5, 0, 0x41, 0x80, 0x01, 0x0b, 4, 0, 0x41, 0x00, 0x0b]),
]);

// Wasm module whose __main_argc_argv calls wasi_snapshot_preview1.proc_exit(code)
function wasmCallingProcExit(code: number): Uint8Array {
  const sleb = (n: number): number[] => {
    const out: number[] = [];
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
  const body = [0, 0x41, ...sleb(code), 0x10, 0x00, 0x41, 0x00, 0x0b];
  return new Uint8Array([
    0,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...sec(1, [2, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...sec(2, [1, ...str('wasi_snapshot_preview1'), ...str('proc_exit'), 0, 0]),
    ...sec(3, [1, 1]),
    ...sec(5, [1, 0, 2]),
    ...sec(7, [2, ...str('memory'), 2, 0, ...str('__main_argc_argv'), 0, 1]),
    ...sec(10, [1, ...u32(body.length), ...body]),
  ]);
}

// Wasm module whose __main_argc_argv traps with unreachable
const TRAP_ENGINE = new Uint8Array([
  0,
  0x61,
  0x73,
  0x6d,
  1,
  0,
  0,
  0,
  ...sec(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
  ...sec(3, [1, 0]),
  ...sec(5, [1, 0, 2]),
  ...sec(7, [2, ...str('memory'), 2, 0, ...str('__main_argc_argv'), 0, 0]),
  ...sec(10, [1, 3, 0, 0x00, 0x0b]),
]);

const sha = 'a'.repeat(64);
const manifest = (): Manifest => ({
  schema: 1,
  bundle: { name: 'fl', version: '1' },
  engine: {
    kind: 'signature-studio-v1',
    wasm: { url: '/e.wasm', size: 1, sha256: sha, compression: 'identity' },
    args: ['/data/FLEngine_x64.dll', '/data/m1.dll:/data/m2.dll'],
    env: { SS_CALL_FRUITY: '1', SS_VFS_SEED_ROOT: '/data/seed' },
    options: { root: '/data', hostFilesAbi: 'crucible-wasm-v1' },
  },
  seedPack: { url: '/s', size: 1, sha256: sha, compression: 'identity', format: 'ssseedp1' },
  dllPack: { url: '/d', size: 1, sha256: sha, compression: 'identity', format: 'sspack1' },
});

function host() {
  const details: Record<string, Record<string, unknown> | undefined> = {};
  const marks: string[] = [],
    out: string[] = [],
    err: string[] = [],
    logs: string[] = [];
  let idles = 0;
  const h: EngineHost = {
    mark: (n, d) => {
      marks.push(n);
      details[n] = d;
    },
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    log: (_l, t) => logs.push(t),
    idle: () => {
      idles++;
    },
  };
  return { h, marks, details, out, err, logs, idles: () => idles };
}

const packs = () => {
  const seed = hostPackFromBytes(
    buildPack([
      { path: 'seed/a.tsv', data: new Uint8Array([1, 2]) },
      { path: 'seed/x/y.bin', data: new Uint8Array([3]) },
      { path: 'seed/x/z.bin', data: new Uint8Array([4, 5, 6]) },
    ]),
  );
  const dll = hostPackFromBytes(
    buildPack([
      { path: 'FLEngine_x64.dll', data: new Uint8Array([9, 9, 9, 9]) },
      { path: 'm1.dll', data: new Uint8Array([8]) },
    ]),
  );
  return { seed, dll };
};
const assets = async (bytes: Uint8Array = MIN_ENGINE): Promise<EngineAssets> => ({
  module: await WebAssembly.compile(bytes as BufferSource),
  ...packs(),
});

/** Both entries read a window view. Model its contended class lock with an
 * atomic.wait32 (the runtime lock) or the old cooperative JSPI wait. */
function idleEntryModule(cooperative: boolean): Uint8Array {
  const exp = (name: string, idx: number) => [...str(name), 0, idx];
  const enter = (result: number) => [
    0,
    0x41,
    0,
    0x41,
    2,
    0x42,
    0xc0,
    0x84,
    0x3d, // wait(0, 2, 1_000_000 ns)
    ...(cooperative ? [0x10, 1] : [0xfe, 1, 2, 0]), // call 1 or memory.atomic.wait32 align=4 offset=0
    0x1a,
    0x41,
    result,
    0x0b,
  ];
  const bodies = [
    [0, 0x44, ...Array<number>(8).fill(0), 0x44, ...Array<number>(8).fill(0), 0x10, 0, 0xaa, 0x0b],
    enter(1),
    enter(32),
    [0, 0x0b],
  ]; // main returns i32.trunc_f64_s(idle(0, 0))
  return new Uint8Array([
    0,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...sec(
      1,
      [
        6, 0x60, 2, 0x7c, 0x7c, 1, 0x7c, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 4,
        0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x7f, 0x60, 0, 0,
      ],
    ),
    ...sec(2, [
      3,
      ...str('env'),
      ...str('ss_idle_wait'),
      0,
      0,
      ...str('env'),
      ...str('ss_js_coop_futex_wait'),
      0,
      1,
      ...str('env'),
      ...str('memory'),
      2,
      3,
      2,
      4,
    ]),
    ...sec(3, [4, 2, 3, 4, 5]),
    ...sec(7, [
      9,
      ...exp('__main_argc_argv', 2),
      ...exp('ss_g3_mouse', 3),
      ...exp('ss_g3_key', 3),
      ...exp('ss_g3_text', 3),
      ...exp('ss_g3_clock_to', 5),
      ...exp('ss_desk_scene', 4),
      ...exp('ss_desk_scene_mode', 5),
      ...exp('ss_desk_compose', 4),
      ...exp('ss_desk_resync', 5),
    ]),
    ...sec(10, [bodies.length, ...bodies.flatMap((b) => [...u32(b.length), ...b])]),
  ]);
}

describe.skipIf(!hasJspi())('synchronous host re-entry during the guest JSPI idle wait (#3202)', () => {
  const move = { k: 'mouse', kind: IN.MOVE, x: 10, y: 20, data: 0 } as const;

  it.each([false, true])(
    'presents the scene and injects a contended mouse event (already queued: %s)',
    async (queued) => {
      const { h } = host();
      const eng = await SigEngine.create(
        manifest(),
        {
          ...(await assets(idleEntryModule(false))),
          memoryOptions: { initial: 2, maximum: 4, shared: true },
        },
        h,
      );
      let driver: IdleDriver;
      let scene = 0;
      h.idle = (n, now, next) => {
        Atomics.store(new Int32Array(eng.memory!.buffer), 0, 2);
        scene = eng.deskApi!.scene!();
        driver = new IdleDriver(eng.inputApi!, {
          deliver: (code) => eng.deliver(code),
          now: () => 0,
          setTimer: () => null,
          clearTimer: () => {},
        });
        if (queued) driver.submit(move, 1, 0); // apply synchronously inside fleIdleWait
        driver.onIdle(n, now, next);
        if (!queued) queueMicrotask(() => driver.submit(move, 1, 0)); // apply after guest is already suspended
      };
      expect(await eng.run()).toEqual({ kind: 'returned', code: null });
      expect(scene).toBe(32);
      expect(driver!.stats).toMatchObject({ injected: 1, rejected: 0 });
    },
  );

  it.each(['mouse', 'scene'])(
    'reproduces a SuspendError when the %s entry uses the old cooperative wait',
    async (entry) => {
      const { h } = host();
      const eng = await SigEngine.create(
        manifest(),
        {
          ...(await assets(idleEntryModule(true))),
          memoryOptions: { initial: 2, maximum: 4, shared: true },
        },
        h,
      );
      let entryError: unknown;
      h.idle = (n, now, next) => {
        Atomics.store(new Int32Array(eng.memory!.buffer), 0, 2);
        try {
          if (entry === 'scene') eng.deskApi!.scene!();
          const driver = new IdleDriver(eng.inputApi!, {
            deliver: (code) => eng.deliver(code),
            now: () => 0,
            setTimer: () => null,
            clearTimer: () => {},
          });
          driver.submit(move, 1, 0);
          driver.onIdle(n, now, next);
        } catch (e) {
          entryError = e;
          throw e;
        }
      };
      expect(await eng.run()).toMatchObject({ kind: 'trap' });
      const name = entry === 'scene' ? 'ss_desk_scene' : 'ss_g3_mouse';
      expect(String(entryError)).toContain('SuspendError: trying to suspend');
      expect(String(entryError)).toContain(`direct entry: ${name}`);
    },
  );
});

describe('SigEngine: the input exports and the window list (decision 0141)', () => {
  const withExports = async (ex: Record<string, unknown>, mem?: WebAssembly.Memory) => {
    const eng = await SigEngine.create(manifest(), await assets(), host().h);
    (eng as unknown as { instance: unknown }).instance = { exports: ex };
    if (mem) (eng as unknown as { memory: unknown }).memory = mem;
    return eng;
  };
  it('inputApi passes the arguments of ss_g3_mouse / ss_g3_key / ss_g3_clock_to / ss_g3_text in the order of sigengine_idle.c', async () => {
    const calls: string[] = [];
    const eng = await withExports({
      ss_g3_mouse: (k: number, x: number, y: number, d: number) => {
        calls.push(`mouse ${k} ${x} ${y} ${d}`);
        return 1;
      },
      ss_g3_key: (k: number, vk: number, sc: number, e: number) => {
        calls.push(`key ${k} ${vk} ${sc} ${e}`);
        return 1;
      },
      ss_g3_clock_to: (t: number) => {
        calls.push(`clock ${t}`);
      },
      ss_g3_text: (op: number, unit: number, first: number) => {
        calls.push(`text ${op} ${unit} ${first}`);
        return 1;
      },
    });
    const api = eng.inputApi!;
    expect(api.mouse(2, 958, 599, 0)).toBe(1);
    expect(api.key(5, 0x20, 0x39, 0)).toBe(1);
    api.clockTo(36_000_160_000);
    expect(api.text({ k: 'text', kind: 12, op: 2, unit: 0x65e5, first: true })).toBe(1);
    expect(calls).toEqual(['mouse 2 958 599 0', 'key 5 32 57 0', 'clock 36000160000', 'text 2 26085 1']);
  });
  it('a wasm without ss_g3_text has no inputApi (the text export is required with the other input exports; no fallback)', async () => {
    const eng = await withExports({ ss_g3_mouse: () => 1, ss_g3_key: () => 1, ss_g3_clock_to: () => undefined });
    expect(eng.inputApi).toBeNull();
  });
  it('decision 0272: taskbarIconic needs both taskbar exports of sigengine_idle.c; syscommand is in the inputApi only with both; a bundle built before decision 0267 has neither (null, nothing is shown)', async () => {
    const base = { ss_g3_mouse: () => 1, ss_g3_key: () => 1, ss_g3_clock_to: () => undefined, ss_g3_text: () => 1 };
    const none = await withExports(base);
    expect(none.taskbarIconic()).toBeNull();
    expect(Object.getOwnPropertyDescriptor(none.inputApi!, 'syscommand')?.value).toBeUndefined();
    const half = await withExports({ ...base, ss_g3_taskbar_iconic: () => 7 });
    expect(half.taskbarIconic()).toBeNull();
    expect(Object.getOwnPropertyDescriptor(half.inputApi!, 'syscommand')?.value).toBeUndefined();
    const calls: string[] = [];
    let iconic = 0;
    const full = await withExports({
      ...base,
      ss_g3_taskbar_iconic: () => iconic,
      ss_g3_taskbar_syscommand: (lid: number, cmd: number) => {
        calls.push(`syscmd ${lid} ${cmd.toString(16)}`);
        return 1;
      },
    });
    expect(full.taskbarIconic()).toBe(0);
    iconic = 7;
    expect(full.taskbarIconic()).toBe(7);
    expect(full.inputApi!.syscommand!(7, 0xf120)).toBe(1);
    expect(calls).toEqual(['syscmd 7 f120']);
  });
  it('a wasm without the input exports has no inputApi and no window list', async () => {
    const eng = await withExports({ ss_surface_table: () => 128 });
    expect(eng.inputApi).toBeNull();
    expect(eng.hasAppView).toBe(false);
    expect(eng.readAppView()).toBeNull();
  });
  it("readAppView reads the structure ss_av_poll() points at, in the engine's memory", async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer, 256);
    dv.setUint32(0, 0x50414c46, true);
    dv.setUint32(4, 1, true);
    dv.setUint32(8, AV_WINDOW_BYTES, true);
    dv.setUint32(12, 32, true);
    dv.setUint32(16, 7, true);
    dv.setUint32(20, 0x7fca0004, true);
    dv.setUint32(24, 32512, true);
    const eng = await withExports({ ss_av_poll: () => 256 }, mem);
    expect(eng.hasAppView).toBe(true);
    expect(eng.readAppView()).toMatchObject({ seq: 7, cursor: 0x7fca0004, cursorIdc: 32512, windows: [] });
  });
});

describe('SigEngine (zero-Emscripten WasmRuntime)', () => {
  it('runs directly without Emscripten glue: mounts packs, runs wasm, reports proc_exit code', async () => {
    const h = host();
    const eng = await SigEngine.create(manifest(), await assets(wasmCallingProcExit(134)), h.h);
    const r = await eng.run();
    expect(r).toEqual({ kind: 'exit', code: 134 });
    expect(h.marks).toEqual(['wasm_instantiated', 'files_ready', 'main_start', 'exit']);
    expect(h.details.files_ready).toMatchObject({
      how: 'packs-v1',
      dllFiles: 2,
      dllBytes: 5,
      seedFiles: 3,
      seedBytes: 6,
    });
    expect(eng.memory!.buffer.byteLength).toBe(2 * 65536);
    // Zero Emscripten stack-cookie scribble at address 0x0!
    expect([...new Uint8Array(eng.memory!.buffer, 0, 8)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('a normal return of __main_argc_argv without proc_exit is "returned"', async () => {
    const eng = await SigEngine.create(manifest(), await assets(MIN_ENGINE), host().h);
    expect(await eng.run()).toEqual({ kind: 'returned', code: null });
  });

  it('a wasm trap (unreachable) settles as "trap" with the stack', async () => {
    const eng = await SigEngine.create(manifest(), await assets(TRAP_ENGINE), host().h);
    const r = await eng.run();
    expect(r.kind).toBe('trap');
    expect((r as { message: string }).message).toMatch(/unreachable/i);
  });

  it('stays pending while ss_idle_wait is suspended, and endIdle() delivers -1', async () => {
    const h = host();
    const eng = await SigEngine.create(manifest(), await assets(MIN_ENGINE), h.h);
    await eng.runtime.instantiate(await WebAssembly.compile(MIN_ENGINE));
    let resolved: number | null = null;
    const p = eng.runtime.enterIdle(99, 0).then((c) => {
      resolved = c;
    });
    expect(h.idles()).toBe(1);
    expect(eng.idle).toBe(true);
    expect(resolved).toBeNull();
    expect(eng.endIdle()).toBe(true);
    await p;
    expect(resolved).toBe(-1);
    expect(eng.idle).toBe(false);
    expect(eng.endIdle()).toBe(false);
  });
});

describe('classifyEngineError', () => {
  it('tells out-of-memory apart from the rest', () => {
    expect(classifyEngineError('RangeError: WebAssembly.Memory(): could not allocate memory').kind).toBe('oom');
    expect(classifyEngineError('RangeError: Array buffer allocation failed').kind).toBe('oom');
    expect(classifyEngineError('Aborted(Cannot enlarge memory arrays to size 2147483648)').kind).toBe('oom');
    expect(classifyEngineError('CompileError: WebAssembly.instantiate(): invalid opcode').kind).toBe('compile');
    expect(classifyEngineError('TypeError: WebAssembly.Suspending is not a constructor').kind).toBe('jspi');
    expect(classifyEngineError('Error: unreachable\n  at foo').kind).toBe('other');
  });
  it('the OOM text says what happened', () => {
    expect(classifyEngineError('RangeError: WebAssembly.Memory(): could not allocate memory').what).toContain(
      'ran out of memory',
    );
  });
  it('a full storage quota and an unreadable lazy file are named, not reported as other (Issue #2160)', () => {
    expect(classifyEngineError('QuotaExceededError: the quota is full\n  at foo').kind).toBe('quota');
    expect(classifyEngineError('QuotaExceededError: the quota is full').what).toContain('storage quota is full');
    const lazy = 'LazyFileError: data/x.dll: the download failed (HTTP 404)\n  at readInto';
    expect(classifyEngineError(lazy).kind).toBe('lazy');
    expect(classifyEngineError(lazy).what).toContain('data/x.dll: the download failed (HTTP 404)');
  });
});

describe('SigEngine: exports that a bundle may lack, and strings the engine may not terminate (A-14, A-19)', () => {
  const withExports = async (ex: Record<string, unknown>, mem?: WebAssembly.Memory) => {
    const eng = await SigEngine.create(manifest(), await assets(), host().h);
    (eng as unknown as { instance: unknown }).instance = { exports: ex };
    if (mem) (eng as unknown as { memory: unknown }).memory = mem;
    return eng;
  };
  it('a bundle without ss_g3_detached_scan / ss_g3_detached_table has no detached windows (nothing is called)', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const eng = await withExports({ ss_g3_detached_table: () => 0 }, mem);
    expect(eng.detachedWindows()).toEqual([]);
    const eng2 = await withExports({ ss_g3_detached_scan: () => 1 }, mem);
    expect(eng2.detachedWindows()).toEqual([]);
  });
  it('the detached windows of a bundle with both exports are read from the table (seven words each)', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    new Int32Array(mem.buffer, 1024, 7).set([3, 0x7f99000c, -30, 72, 640, 480, 1]);
    const eng = await withExports({ ss_g3_detached_scan: () => 1, ss_g3_detached_table: () => 1024 }, mem);
    expect(eng.detachedWindows()).toEqual([{ lid: 3, hwnd: 0x7f99000c, x: -30, y: 72, w: 640, h: 480, visible: true }]);
  });
  it('pollSaved gives nothing for a string that is not terminated inside the memory (no endless scan)', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    new Uint8Array(mem.buffer).fill(0x41);
    const eng = await withExports({ ss_filedlg_saved_poll: () => 100 }, mem);
    expect(eng.pollSaved()).toBeNull();
    const past = await withExports({ ss_filedlg_saved_poll: () => 65536 + 8 }, mem);
    expect(past.pollSaved()).toBeNull();
  });
  it('the desk description of a bundle whose string is not terminated is empty, and the scan ends', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    new Uint8Array(mem.buffer).fill(0x42);
    const eng = await withExports(
      { ss_desk_compose: () => 0, ss_desk_resync: () => undefined, ss_desk_describe: () => 200 },
      mem,
    );
    expect(eng.deskApi!.describe()).toBe('');
  });
  it('a terminated description is read as before', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    new Uint8Array(mem.buffer).set([...new TextEncoder().encode('desk line'), 0], 900);
    const eng = await withExports(
      { ss_desk_compose: () => 0, ss_desk_resync: () => undefined, ss_desk_describe: () => 900 },
      mem,
    );
    expect(eng.deskApi!.describe()).toBe('desk line');
  });
});

describe('SigEngine: a file drop (Issue #2252 prerequisite; ss_g3_drop_files)', () => {
  const withExports = async (ex: Record<string, unknown>, mem?: WebAssembly.Memory) => {
    const eng = await SigEngine.create(manifest(), await assets(), host().h);
    (eng as unknown as { instance: unknown }).instance = { exports: ex };
    if (mem) (eng as unknown as { memory: unknown }).memory = mem;
    return eng;
  };
  it('dropFileList gives UTF-16 code units, each name ended by NUL and the list by one more NUL (a surrogate pair is two units)', () => {
    expect(Array.from(dropFileList(['a.wav', 'xy.flp'])!)).toEqual([
      97, 46, 119, 97, 118, 0, 120, 121, 46, 102, 108, 112, 0, 0,
    ]);
    expect(Array.from(dropFileList(['日本', '𝄞'])!)).toEqual([0x65e5, 0x672c, 0, 0xd834, 0xdd1e, 0, 0]);
  });
  it('dropFileList refuses an empty list, an empty name (it would end the list) and a NUL inside a name', () => {
    expect(dropFileList([])).toBeNull();
    expect(dropFileList(['a.wav', ''])).toBeNull();
    expect(dropFileList(['a\0b.wav'])).toBeNull();
  });
  it('dropFiles gives the list to ss_g3_drop_files in a malloc block, frees the block after the call, and answers whether the engine posted', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const calls: string[] = [];
    let accept = 1;
    const eng = await withExports(
      {
        malloc: (n: number) => {
          calls.push(`malloc ${n}`);
          return 1024;
        },
        free: (p: number) => {
          calls.push(`free ${p}`);
        },
        ss_g3_drop_files: (x: number, y: number, list: number, units: number) => {
          const words = Array.from(new Uint16Array(mem.buffer, list, units)).join(',');
          calls.push(`drop ${x} ${y} ${list} ${units} ${words}`);
          return accept;
        },
      },
      mem,
    );
    expect(eng.dropFiles(150, 60, ['a.wav', 'xy.flp'])).toBe(true);
    accept = 0;
    expect(eng.dropFiles(150, 60, ['a.wav'])).toBe(false);
    expect(calls).toEqual([
      'malloc 28',
      'drop 150 60 1024 14 97,46,119,97,118,0,120,121,46,102,108,112,0,0',
      'free 1024',
      'malloc 14',
      'drop 150 60 1024 7 97,46,119,97,118,0,0',
      'free 1024',
    ]);
  });
  it('dropFiles is false, and allocates nothing, when the wasm lacks the drop export or the names are refused', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    let allocs = 0;
    const malloc = () => {
      allocs++;
      return 1024;
    };
    const noExport = await withExports({ malloc, free: () => undefined }, mem);
    expect(noExport.dropFiles(1, 2, ['a'])).toBe(false);
    const eng = await withExports({ malloc, free: () => undefined, ss_g3_drop_files: () => 1 }, mem);
    expect(eng.dropFiles(1, 2, [])).toBe(false);
    expect(eng.dropFiles(1, 2, ['a', ''])).toBe(false);
    expect(allocs).toBe(0);
  });
  it('the block is freed even when the engine throws', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const freed: number[] = [];
    const eng = await withExports(
      {
        malloc: () => 2048,
        free: (p: number) => {
          freed.push(p);
        },
        ss_g3_drop_files: () => {
          throw new Error('trap');
        },
      },
      mem,
    );
    expect(() => eng.dropFiles(1, 2, ['a'])).toThrow('trap');
    expect(freed).toEqual([2048]);
  });
});

describe('SigEngine: the storage notice (WEB-07; ss_g3_storage_notice)', () => {
  const withExports = async (ex: Record<string, unknown>) => {
    const eng = await SigEngine.create(manifest(), await assets(), host().h);
    (eng as unknown as { instance: unknown }).instance = { exports: ex };
    return eng;
  };
  it('storageNotice calls ss_g3_storage_notice once and answers true', async () => {
    let calls = 0;
    const eng = await withExports({
      ss_g3_storage_notice: () => {
        calls++;
      },
    });
    expect(eng.storageNotice()).toBe(true);
    expect(calls).toBe(1);
  });
  it('storageNotice is false, and calls nothing, when the wasm lacks the export', async () => {
    const eng = await withExports({ ss_g3_mouse: () => 1 });
    expect(eng.storageNotice()).toBe(false);
  });
  it('a queued notice reaches the engine at the idle that takes it, once; a wasm without the export keeps it queued', async () => {
    let calls = 0;
    const tell = (): void => {};
    const notice = new StorageNotice(tell);
    const eng = await withExports({
      ss_g3_storage_notice: () => {
        calls++;
      },
    });
    notice.fault('OPFS file I/O failed: a write');
    notice.fault('OPFS file I/O failed: another write');
    expect(notice.deliver(() => eng.storageNotice())).toBe(true);
    expect(notice.deliver(() => eng.storageNotice())).toBe(false);
    expect(calls).toBe(1);
    const old = await withExports({});
    notice.fault('OPFS file I/O failed: a later write');
    expect(notice.deliver(() => old.storageNotice())).toBe(false);
    expect(notice.pending).toBe(1);
  });
});
