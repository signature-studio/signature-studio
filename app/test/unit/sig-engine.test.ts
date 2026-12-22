import { describe, expect, it } from 'vitest';
import type { Manifest } from '../../src/bundle/manifest.ts';
import { buildPack } from '../../src/bundle/pack.ts';
import { AV_WINDOW_BYTES } from '../../src/engine/appview.ts';
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from '../../src/engine/filedlg.ts';
import {
  classifyEngineError,
  dropFileList,
  dropFilesValid,
  SigEngine,
  type EngineAssets,
  type EngineHost,
} from '../../src/engine/sig-engine.ts';
import { hostPackFromBytes } from '../../src/engine/hostfiles.ts';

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
  // a dropped file as the page gives it: a guest path and its bytes
  const dropped = (path: string, bytes: number[] = []): { path: string; data: ArrayBuffer } => ({
    path,
    data: new Uint8Array(bytes).buffer,
  });
  // a heap of the test: malloc hands out blocks, free takes them back; `live` is what is not freed yet (a block the volume takes over is given back by its put)
  const heap = () => {
    const live = new Set<number>();
    let next = 1024;
    return {
      live,
      malloc: () => {
        const p = next;
        next += 4096;
        live.add(p);
        return p;
      },
      free: (p: number) => {
        live.delete(p);
      },
    };
  };
  const wordsOf = (mem: WebAssembly.Memory, p: number, units: number): number[] =>
    Array.from(new Uint16Array(mem.buffer, p, units));
  it('dropFiles puts each file on the volume at its guest path with its bytes, then gives the path list to ss_g3_drop_files, and answers whether the engine posted', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const h = heap();
    const puts: { path: number[]; bytes: number[] }[] = [];
    const drops: { x: number; y: number; list: number[] }[] = [];
    let accept = 1;
    const eng = await withExports(
      {
        malloc: h.malloc,
        free: h.free,
        ss_g3_drop_put: (wpath: number, data: number, size: number) => {
          const units = wordsOf(mem, wpath, 64);
          puts.push({
            path: units.slice(0, units.indexOf(0)),
            bytes: size ? Array.from(new Uint8Array(mem.buffer, data, size)) : [],
          });
          if (data) h.free(data);
          return 0;
        },
        ss_g3_drop_files: (x: number, y: number, list: number, units: number) => {
          drops.push({ x, y, list: wordsOf(mem, list, units) });
          return accept;
        },
      },
      mem,
    );
    const a = 'C:\\Users\\user\\Downloads\\Drop-1\\a.wav';
    const b = 'C:\\Users\\user\\Downloads\\Drop-1\\xy.flp';
    expect(eng.dropFiles(150, 60, [dropped(a, [1, 2, 255]), dropped(b)])).toBe(true);
    expect(puts).toEqual([
      { path: Array.from(a, (c) => c.charCodeAt(0)), bytes: [1, 2, 255] },
      { path: Array.from(b, (c) => c.charCodeAt(0)), bytes: [] },
    ]);
    expect(drops).toEqual([{ x: 150, y: 60, list: Array.from(dropFileList([a, b])!) }]);
    accept = 0;
    expect(eng.dropFiles(150, 60, [dropped(a)])).toBe(false);
    expect(h.live.size).toBe(0);
  });
  it('dropFiles stops at a file the volume refuses: the engine gets no list, and every block is freed', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const h = heap();
    let drops = 0;
    let refuse = 0;
    const eng = await withExports(
      {
        malloc: h.malloc,
        free: h.free,
        ss_g3_drop_put: (_wpath: number, data: number) => {
          if (data) h.free(data);
          return refuse;
        },
        ss_g3_drop_files: () => {
          drops++;
          return 1;
        },
      },
      mem,
    );
    expect(eng.dropFiles(1, 2, [dropped('C:\\a.wav', [9]), dropped('C:\\b.wav')])).toBe(true);
    refuse = 3; // the volume: the target is open
    expect(eng.dropFiles(1, 2, [dropped('C:\\a.wav', [9]), dropped('C:\\b.wav')])).toBe(false);
    expect(drops).toBe(1);
    expect(h.live.size).toBe(0);
  });
  it('the drops of one engine stay within MAX_TOTAL_BYTES in all: the bytes of the earlier drops stay resident, so a drop past the limit is refused before any block is allocated', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const h = heap();
    let puts = 0;
    const eng = await withExports(
      {
        malloc: h.malloc,
        free: h.free,
        ss_g3_drop_put: (_wpath: number, data: number) => {
          puts++;
          if (data) h.free(data);
          return 0;
        },
        ss_g3_drop_files: () => 1,
      },
      mem,
    );
    expect(eng.dropFiles(1, 2, [dropped('C:\\a.wav', [1, 2, 3])])).toBe(true);
    expect((eng as unknown as { dropBytes: number }).dropBytes).toBe(3);
    expect(dropFilesValid([dropped('C:\\b.wav', [1, 2, 3])], MAX_TOTAL_BYTES - 3)).toBe(true);
    expect(dropFilesValid([dropped('C:\\b.wav', [1, 2, 3, 4])], MAX_TOTAL_BYTES - 3)).toBe(false);
    (eng as unknown as { dropBytes: number }).dropBytes = MAX_TOTAL_BYTES - 2;
    expect(eng.dropFiles(1, 2, [dropped('C:\\b.wav', [1, 2, 3])])).toBe(false);
    expect(puts).toBe(1);
    expect(h.live.size).toBe(0);
  });
  it('dropFiles is false, and allocates nothing, when the wasm lacks an export or a file is refused', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    let allocs = 0;
    const malloc = () => {
      allocs++;
      return 1024;
    };
    const exports = { malloc, free: () => undefined, ss_g3_drop_put: () => 0, ss_g3_drop_files: () => 1 };
    const noPut = await withExports({ ...exports, ss_g3_drop_put: undefined }, mem);
    expect(noPut.dropFiles(1, 2, [dropped('C:\\a.wav')])).toBe(false);
    const noDrop = await withExports({ ...exports, ss_g3_drop_files: undefined }, mem);
    expect(noDrop.dropFiles(1, 2, [dropped('C:\\a.wav')])).toBe(false);
    const eng = await withExports(exports, mem);
    expect(eng.dropFiles(1, 2, [])).toBe(false);
    expect(eng.dropFiles(1, 2, [dropped('a.wav')])).toBe(false); // not a guest path
    expect(eng.dropFiles(1, 2, [dropped('C:\\a.wav'), dropped('C:\\b\\')])).toBe(false); // a trailing separator
    expect(allocs).toBe(0);
    expect(dropFilesValid([dropped('C:\\a.wav')])).toBe(true);
    expect(dropFilesValid(Array.from({ length: MAX_FILES + 1 }, (_, i) => dropped(`C:\\${i}.wav`)))).toBe(false);
    expect(dropFilesValid([{ path: 'C:\\big.wav', data: new ArrayBuffer(MAX_FILE_BYTES + 1) }])).toBe(false);
  });
  it('the blocks are freed even when the engine throws', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const h = heap();
    const eng = await withExports(
      {
        malloc: h.malloc,
        free: h.free,
        ss_g3_drop_put: (_wpath: number, data: number) => {
          if (data) h.free(data);
          return 0;
        },
        ss_g3_drop_files: () => {
          throw new Error('trap');
        },
      },
      mem,
    );
    expect(() => eng.dropFiles(1, 2, [dropped('C:\\a.wav', [1])])).toThrow('trap');
    expect(h.live.size).toBe(0);
  });
});
