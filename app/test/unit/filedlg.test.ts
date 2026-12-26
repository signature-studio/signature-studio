import { describe, expect, it, vi } from 'vitest';
import { Worker as NodeWorker } from 'node:worker_threads';
import { HostFiles } from '../../src/engine/hostfiles.ts';
import { hasJspi, wrapPromising } from '../../src/engine/jspi.ts';
import {
  MAX_OPEN_HANDLES,
  OpfsUserFiles,
  opfsStreamStore,
  type OpfsDirLike,
  type OpfsSyncHandle,
} from '../../src/engine/opfs-stream.ts';
import { encodeRecord, REG_OP } from '../../src/engine/reg-journal.ts';
import { WasmRuntime } from '../../src/engine/wasm-runtime.ts';
import { XmodLoader } from '../../src/engine/xmod.ts';
import { EngineClient } from '../../src/engine/client.ts';
import {
  extensionsOfSpec,
  isValidComponent,
  isValidGuestPath,
  MAX_PATH_UNITS,
  parseRequest,
  sanitizeComponent,
  type FileDlgRequest,
} from '../../src/engine/filedlg.ts';
import { SigEngine } from '../../src/engine/sig-engine.ts';
import { makeLazyShared } from '../../src/engine/lazy-file.ts';
import type { ToWorker } from '../../src/engine/protocol.ts';
import { buildPack } from '../../src/bundle/pack.ts';
import { hostPackFromBytes } from '../../src/engine/hostfiles.ts';
import { deferred } from './helpers/deferred.ts';

// decision 0193 (fpick1): the page's side of the engine's file dialogs. The rules for the guest path are the volume's (lift/runtime/ss_vfs.c put_name_ok / put_walk); the C side has the same cases in
// lift/crates/fe-lift/tests/wall_fpick1.rs (the two lists are written separately from the rules, not from each other's code).

/** A native wasm boundary with the product's import signatures and a fixed test malloc. */
function opfsModule(
  pthread?: (wasm: {
    constant: (n: number | bigint) => number[];
    call: (name: string, ...args: (number | bigint)[]) => number[];
  }) => number[],
): WebAssembly.Module {
  const uleb = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...uleb(n >>> 7)]);
  const str = (s: string): number[] => [...uleb(s.length), ...new TextEncoder().encode(s)];
  const sec = (id: number, b: number[]): number[] => [id, ...uleb(b.length), ...b];
  const i32 = 0x7f,
    i64 = 0x7e;
  const imports = [
    ['ss_js_opfs_entry', [i32, i32, i32, i32]],
    ['ss_filedlg_host_pick', [i32]],
    ['ss_filedlg_host_poll', []],
    ['ss_js_opfs_io', [i32, i32, i64, i32, i32]],
    ['ss_js_opfs_create', [i32, i32]],
    ['ss_js_opfs_move', [i32, i32, i32, i32]],
    ['ss_js_coop_futex_wait', [i32, i32, i64]],
  ] as const;
  const sleb = (n: bigint): number[] => {
    const b = Number(n & 127n);
    const next = n >> 7n;
    return (next === 0n && b < 64) || (next === -1n && b >= 64) ? [b] : [b | 128, ...sleb(next)];
  };
  const constant = (n: number | bigint): number[] => [typeof n === 'bigint' ? 0x42 : 0x41, ...sleb(BigInt(n))];
  const call = (name: string, ...args: (number | bigint)[]): number[] => [
    ...args.flatMap(constant),
    0x10,
    name === 'ss_js_reg_put' ? imports.length : imports.findIndex(([n]) => n === name),
  ];
  const entry = pthread ? [0, ...pthread({ constant, call }), 0x0b] : [];
  const malloc = [0, ...constant(8192), 0x0b];
  const regPut = imports.length;
  return new WebAssembly.Module(
    Uint8Array.from([
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      ...sec(1, [
        imports.length + 2,
        ...imports.flatMap(([, p]) => [0x60, p.length, ...p, 1, i32]),
        0x60,
        2,
        i32,
        i32,
        0, // reg_put
        0x60,
        1,
        i32,
        0, // pthread entry
      ]),
      ...sec(2, [
        imports.length + 2,
        ...imports.flatMap(([name], i) => [...str('env'), ...str(name), 0, i]),
        ...str('env'),
        ...str('ss_js_reg_put'),
        0,
        regPut,
        ...str('env'),
        ...str('memory'),
        2,
        3,
        2,
        4,
      ]),
      ...sec(3, pthread ? [2, 1, imports.length + 1] : [1, 1]),
      ...sec(7, [
        imports.length + (pthread ? 2 : 1),
        ...imports.flatMap(([name], i) => [...str(name), 0, i]),
        ...str('malloc'),
        0,
        imports.length + 1,
        ...(pthread ? [...str('ss_os_thread_entry'), 0, imports.length + 2] : []),
      ]),
      ...sec(
        10,
        pthread ? [2, malloc.length, ...malloc, ...uleb(entry.length), ...entry] : [1, malloc.length, ...malloc],
      ),
    ]),
  );
}

it.skipIf(!hasJspi())(
  'registers a large selection and streams it through the wasm imports, including write faults',
  async () => {
    const offset = 5n * 1024n ** 3n + 2n;
    const calls: number[] = [];
    let value = 0;
    let refuseWrite = true;
    const handle: OpfsSyncHandle = {
      getSize: () => Number(offset) + 1,
      read(buf, { at }) {
        calls.push(at);
        expect(buf.buffer).not.toBeInstanceOf(SharedArrayBuffer);
        buf[0] = value;
        return 1;
      },
      write(buf, { at }) {
        calls.push(at);
        if (refuseWrite) throw new DOMException('disk full', 'QuotaExceededError');
        value = buf[0]!;
        return 1;
      },
      truncate() {},
      flush() {},
      close() {},
    };
    const open = vi.fn(async () => handle);
    const root: OpfsDirLike = {
      getDirectoryHandle: async () => root,
      getFileHandle: async () => ({ createSyncAccessHandle: open }),
      removeEntry: async () => {},
    };
    const files = new OpfsUserFiles(
      {
        ...opfsStreamStore(async () => root),
        stage: async () => 'stage',
        publish: async () => false,
      },
      { exists: async () => false, move: async () => '' },
    );
    const storageFault = vi.fn();
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log() {},
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { memory, instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const pick = ex.ss_filedlg_host_pick as (p: number) => number;
    const poll = wrapPromising(ex.ss_filedlg_host_poll as () => number);
    const io = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, at: bigint, ptr: number, n: number) => number,
    );
    const heap = new Uint8Array(memory.buffer);
    heap.set(new TextEncoder().encode('{}\0'), 64);
    expect(pick(64)).toBe(0);
    expect(
      rt.answerFileDlg(1, {
        ok: true,
        items: Array.from({ length: 600 }, (_, i) => ({
          role: i === 0 ? 'R' : 'E',
          path: `C:\\Users\\user\\Downloads\\f${i}.wav`,
          opfs: { path: `/Users/user/Downloads/f${i}.wav`, size: Number(offset) + 1, modified: 1234 },
        })),
      }),
    ).toBe(true);
    const result = await poll();
    expect(result).toBe(8192);
    const lines = new TextDecoder().decode(heap.slice(result, heap.indexOf(0, result))).split('\n');
    expect(lines).toHaveLength(601);
    expect(lines[1]).toBe(`R\t1\t${offset + 1n}\t116444736012340000\tC:\\Users\\user\\Downloads\\f0.wav`);
    expect(lines[600]).toMatch(/^E\t600\t/);
    expect(open).not.toHaveBeenCalled();

    heap[4096] = 42;
    expect(await io(1, 1, offset, 4096, 1)).toBe(0);
    expect(storageFault).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(value).toBe(0);
    refuseWrite = false;
    expect(await io(1, 1, offset, 4096, 1)).toBe(1);
    expect(await io(0, 1, offset, 4097, 1)).toBe(1);
    expect(heap[4097]).toBe(42);
    expect(calls).toEqual([Number(offset), Number(offset), Number(offset)]);
    expect(open).toHaveBeenCalledOnce();
    // the refused write poisoned this save: the later write does not publish it, so the commit is refused
    expect(await io(4, 1, 1n, 0, 0)).toBe(0);
    expect(storageFault).toHaveBeenLastCalledWith(expect.stringContaining('the save failed'));
  },
);

it.skipIf(!hasJspi())(
  'a malformed file dialog answer is refused and only logged: it is not a storage write, so no storage notice is queued and no entry is registered (WEB-07)',
  async () => {
    const storageFault = vi.fn();
    const log = vi.fn();
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async () => false,
        move: async () => '',
      },
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log,
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { memory, instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const pick = ex.ss_filedlg_host_pick as (p: number) => number;
    const poll = wrapPromising(ex.ss_filedlg_host_poll as () => number);
    const heap = new Uint8Array(memory.buffer);
    heap.set(new TextEncoder().encode('{}\0'), 64);
    const answers = [
      {
        ok: true,
        items: [
          {
            role: 'R',
            path: 'C:\\Users\\user\\bad:name.wav',
            opfs: { path: '/Users/user/bad.wav', size: 1, modified: 1 },
          },
        ],
      },
      { ok: true, items: [{ role: 'E', path: 'C:\\Users\\user\\Documents\\nometa.flp' }] },
    ];
    for (const [i, answer] of answers.entries()) {
      expect(pick(64)).toBe(0);
      expect(rt.answerFileDlg(i + 1, answer)).toBe(true);
      const result = await poll();
      expect(new TextDecoder().decode(heap.slice(result, heap.indexOf(0, result)))).toBe('CANCEL');
    }
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('file dialog answer refused'));
    expect(storageFault).not.toHaveBeenCalled();
    expect(files.byGuestPath('C:\\Users\\user\\bad:name.wav')).toBeUndefined();
  },
);

/** the guest's create and move of user files on a WasmRuntime over `files`: the names are written as UTF-16 by `put` (the guest's strings) */
async function opfsNameCalls(
  files: OpfsUserFiles,
  log: (level: 'info' | 'warn' | 'error', text: string) => void,
  storageFault: (message: string) => void,
) {
  const rt = new WasmRuntime({
    args: [],
    env: {},
    hostFiles: new HostFiles(() => null),
    xmod: new XmodLoader(
      '/',
      [],
      () => null,
      () => null,
    ),
    stdout() {},
    stderr() {},
    log,
    onExit() {},
    onRuntimeInitialized() {},
    onIdle() {},
    onThreadFailed() {},
    memoryOptions: { initial: 2, maximum: 4, shared: true },
    userFiles: files,
    storageFault,
    fileDlg() {},
  });
  const { memory, instance } = await rt.instantiate(opfsModule());
  const heap = new Uint8Array(memory.buffer);
  const put = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) {
      heap[at + 2 * i] = text.charCodeAt(i) & 0xff;
      heap[at + 2 * i + 1] = text.charCodeAt(i) >> 8;
    }
  };
  const ex = instance.exports as Record<string, (...args: never[]) => number>;
  return {
    put,
    create: wrapPromising(ex.ss_js_opfs_create as (ptr: number, len: number) => number),
    move: wrapPromising(ex.ss_js_opfs_move as (src: number, srcLen: number, ptr: number, len: number) => number),
  };
}

it.skipIf(!hasJspi())(
  'the engine reports the first item with role R of an Open answer only when it takes the answer: a refused answer reports nothing (WEB-05)',
  async () => {
    const project = {
      role: 'R',
      path: 'C:\\Users\\user\\Documents\\Song.flp',
      opfs: { path: '/Users/user/Documents/Song.flp', size: 1, modified: 1 },
    };
    const wav = {
      role: 'R',
      path: 'C:\\Users\\user\\Documents\\Kick.wav',
      opfs: { path: '/Users/user/Documents/Kick.wav', size: 1, modified: 1 },
    };
    const cases = [
      { withFiles: false, failsStorage: false, answer: { ok: true, items: [project] } },
      { withFiles: true, failsStorage: false, answer: { ok: true, items: [{ ...project, role: 'X' }] } },
      { withFiles: true, failsStorage: true, answer: { ok: true, items: [project] } },
      { withFiles: true, failsStorage: false, answer: { ok: true, items: [wav, project] } },
      { withFiles: true, failsStorage: false, answer: { ok: true, items: [project] } },
    ];
    const outcomes: { text: string; opened: unknown[][] }[] = [];
    for (const { withFiles, failsStorage, answer } of cases) {
      const opened = vi.fn();
      const files = new OpfsUserFiles(
        opfsStreamStore(async () => ({}) as OpfsDirLike),
        {
          exists: async () => false,
          move: async () => '',
        },
      );
      if (failsStorage) Object.assign(files, { mutate: () => Promise.reject(new Error('quota exceeded')) });
      const rt = new WasmRuntime({
        args: [],
        env: {},
        hostFiles: new HostFiles(() => null),
        xmod: new XmodLoader(
          '/',
          [],
          () => null,
          () => null,
        ),
        stdout() {},
        stderr() {},
        log() {},
        onExit() {},
        onRuntimeInitialized() {},
        onIdle() {},
        onThreadFailed() {},
        memoryOptions: { initial: 2, maximum: 4, shared: true },
        userFiles: withFiles ? files : undefined,
        storageFault() {},
        fileDlg() {},
        fileDlgOpened: opened,
      });
      const { memory, instance } = await rt.instantiate(opfsModule());
      const ex = instance.exports as Record<string, (...args: never[]) => number>;
      const pick = ex.ss_filedlg_host_pick as (p: number) => number;
      const poll = wrapPromising(ex.ss_filedlg_host_poll as () => number);
      const heap = new Uint8Array(memory.buffer);
      heap.set(new TextEncoder().encode('{}\0'), 64);
      expect(pick(64)).toBe(0);
      expect(rt.answerFileDlg(1, answer)).toBe(true);
      const result = await poll();
      outcomes.push({
        text: new TextDecoder().decode(heap.slice(result, heap.indexOf(0, result))).split('\n')[0] ?? '',
        opened: opened.mock.calls,
      });
    }
    expect(outcomes).toEqual([
      { text: 'CANCEL', opened: [] },
      { text: 'CANCEL', opened: [] },
      { text: 'CANCEL', opened: [] },
      { text: 'OK', opened: [[wav.path]] },
      { text: 'OK', opened: [[project.path]] },
    ]);
  },
);

it.skipIf(!hasJspi())(
  'an Open answer loads its project only when the engine reads the file: the registration does not confirm the load (WEB-05)',
  async () => {
    const project = {
      role: 'R',
      path: 'C:\\Users\\user\\Documents\\Song.flp',
      opfs: { path: '/Users/user/Documents/Song.flp', size: 1, modified: 1 },
    };
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async () => false,
        move: async () => '',
      },
    );
    // the bytes are not stored here: the engine's read of the registered file is answered as a read of an open file
    const transfer = vi.fn(() => true);
    Object.assign(files, { ioPath: (p: string) => p, transfer });
    Object.assign(files.pool, { isOpen: () => true });
    const opened = vi.fn();
    const projectLoaded = vi.fn();
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log() {},
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault() {},
      fileDlg() {},
      fileDlgOpened: opened,
      projectLoaded,
    });
    const { memory, instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const pick = ex.ss_filedlg_host_pick as (p: number) => number;
    const poll = wrapPromising(ex.ss_filedlg_host_poll as () => number);
    const read = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, offset: bigint, ptr: number, len: number) => number,
    );
    const heap = new Uint8Array(memory.buffer);
    heap.set(new TextEncoder().encode('{}\0'), 64);
    expect(pick(64)).toBe(0);
    expect(rt.answerFileDlg(1, { ok: true, items: [project] })).toBe(true);
    const result = await poll();
    const lines = new TextDecoder().decode(heap.slice(result, heap.indexOf(0, result))).split('\n');
    expect(lines[0]).toBe('OK');
    expect(opened).toHaveBeenCalledWith(project.path);
    expect(projectLoaded).not.toHaveBeenCalled();
    const fileId = Number(lines.find((l) => l.startsWith('R\t'))?.split('\t')[1]);
    expect(await read(0, fileId, 0n, 1024, 0)).toBe(1);
    expect(projectLoaded).not.toHaveBeenCalled();
    transfer.mockReturnValueOnce(false);
    expect(await read(0, fileId, 0n, 1024, 1)).toBe(0);
    expect(projectLoaded).not.toHaveBeenCalled();
    expect(await read(0, fileId, 0n, 1024, 1)).toBe(1);
    expect(projectLoaded.mock.calls).toEqual([[1]]);
    expect(await read(0, fileId, 0n, 1024, 1)).toBe(1);
    expect(projectLoaded.mock.calls).toEqual([[1]]);

    const mutate = vi.spyOn(files, 'mutate');
    for (const [i, refused] of [
      { ok: false, reason: 'cancelled' },
      { ok: true, items: [{ ...project, role: 'X' }] },
      { ok: true, items: [project] },
    ].entries()) {
      const id = 2 + i * 2;
      expect(pick(64)).toBe(0);
      expect(rt.answerFileDlg(id, { ok: true, items: [project] })).toBe(true);
      const accepted = await poll();
      const reply = new TextDecoder().decode(heap.slice(accepted, heap.indexOf(0, accepted)));
      expect(reply).toMatch(/^OK\n/);
      const unreadId = Number(
        reply
          .split('\n')
          .find((l) => l.startsWith('R\t'))
          ?.split('\t')[1],
      );

      if (i === 2) mutate.mockRejectedValueOnce(new Error('quota exceeded'));
      expect(pick(64)).toBe(0);
      expect(rt.answerFileDlg(id + 1, refused)).toBe(true);
      const rejected = await poll();
      expect(new TextDecoder().decode(heap.slice(rejected, heap.indexOf(0, rejected)))).toBe('CANCEL');
      expect(await read(0, unreadId, 0n, 1024, 1)).toBe(1);
      expect(projectLoaded.mock.calls).toEqual([[1]]);
    }
  },
);

it.skipIf(!hasJspi())(
  'a create of a name that is taken is refused (-1) and only logged: the browser storage worked, so it is not a storage write (WEB-07)',
  async () => {
    // the folder holds a file of that name: every lookup finds it
    const taken: OpfsDirLike = {
      getDirectoryHandle: async () => taken,
      getFileHandle: async () => ({ createSyncAccessHandle: async () => ({}) as OpfsSyncHandle }),
      removeEntry: async () => {},
    };
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => taken),
      {
        exists: async () => true,
        move: async () => '',
      },
    );
    const log = vi.fn();
    const storageFault = vi.fn();
    const { put, create } = await opfsNameCalls(files, log, storageFault);
    const path = 'C:\\Users\\user\\Documents\\taken.flp';
    put(1024, path);
    expect(await create(1024, path.length)).toBe(-1);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('already exists'));
    expect(storageFault).not.toHaveBeenCalled();
    expect(files.byGuestPath(path)).toBeUndefined();
  },
);

it.skipIf(!hasJspi())(
  'a move onto a name that is taken is refused (0) and only logged, and the source stays where it was (WEB-07)',
  async () => {
    const src = 'C:\\Users\\user\\Documents\\a.flp';
    const dst = 'C:\\Users\\user\\Documents\\b.flp';
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => ({}) as OpfsDirLike),
      {
        exists: async (path) => path === '/Users/user/Documents/b.flp',
        move: async () => '',
      },
    );
    files.register({ guestPath: src, path: 'Users/user/Documents/a.flp', size: 3, modified: 0 });
    const log = vi.fn();
    const storageFault = vi.fn();
    const { put, move } = await opfsNameCalls(files, log, storageFault);
    put(1024, src);
    put(1152, dst);
    expect(await move(1024, src.length, 1152, dst.length)).toBe(0);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('already exists'));
    expect(storageFault).not.toHaveBeenCalled();
    expect(files.byGuestPath(src)?.path).toBe('Users/user/Documents/a.flp');
  },
);

it.skipIf(!hasJspi())(
  'a create the browser cannot open is a storage write: the page is told through the storage fault path (WEB-07)',
  async () => {
    const store = opfsStreamStore(async () => ({}) as OpfsDirLike);
    const files = new OpfsUserFiles(
      {
        ...store,
        create: async () => {
          throw new DOMException('disk full', 'QuotaExceededError');
        },
        remove: async () => {},
      },
      { exists: async () => false, move: async () => '' },
    );
    const log = vi.fn();
    const storageFault = vi.fn();
    const { put, create } = await opfsNameCalls(files, log, storageFault);
    const path = 'C:\\Users\\user\\Documents\\full.flp';
    put(1024, path);
    expect(await create(1024, path.length)).toBe(-1);
    expect(storageFault).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(files.byGuestPath(path)).toBeUndefined();
  },
);

it.skipIf(!hasJspi())(
  'a read that opens a file and evicts another whose commit fails gets its bytes; the failed commit is reported to the person once',
  async () => {
    const root: OpfsDirLike = {
      getDirectoryHandle: async () => root,
      getFileHandle: async (name) => ({
        createSyncAccessHandle: async (): Promise<OpfsSyncHandle> => ({
          getSize: () => 1,
          read(buf) {
            buf[0] = 7;
            return 1;
          },
          write: () => 1,
          truncate() {},
          flush() {},
          close() {
            if (name === 'f0.wav') throw new DOMException('commit refused', 'QuotaExceededError');
          },
        }),
      }),
      removeEntry: async () => {},
    };
    const storageFault = vi.fn();
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => root),
      {
        exists: async () => false,
        move: async () => '',
      },
      storageFault,
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log() {},
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { memory, instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const io = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, at: bigint, ptr: number, n: number) => number,
    );
    const ids = Array.from({ length: MAX_OPEN_HANDLES + 1 }, (_, i) =>
      files.register({ guestPath: `C:\\Users\\user\\f${i}.wav`, path: `Users/user/f${i}.wav`, size: 1, modified: 1 }),
    );
    const heap = new Uint8Array(memory.buffer);
    for (let i = 0; i < MAX_OPEN_HANDLES; i++) expect(await io(0, ids[i]!, 0n, 4096, 1)).toBe(1);
    expect(storageFault).not.toHaveBeenCalled();

    heap[4096] = 0;
    expect(await io(0, ids[MAX_OPEN_HANDLES]!, 0n, 4096, 1)).toBe(1);
    expect(heap[4096]).toBe(7);
    expect(storageFault).toHaveBeenCalledOnce();
    expect(storageFault).toHaveBeenCalledWith(expect.stringContaining('commit refused'));
    expect(files.pool.isOpen('Users/user/f0.wav')).toBe(false);
  },
);

it.skipIf(!hasJspi())(
  'a read that fails is refused to the guest (0) and only logged, not a storage write (WEB-07), and the other files still read',
  async () => {
    const root: OpfsDirLike = {
      getDirectoryHandle: async () => root,
      getFileHandle: async (name) => ({
        createSyncAccessHandle: async (): Promise<OpfsSyncHandle> => ({
          getSize: () => 1,
          read(buf) {
            if (name === 'bad.wav') throw new DOMException('the file is gone', 'NotFoundError');
            buf[0] = 7;
            return 1;
          },
          write: () => 1,
          truncate() {},
          flush() {},
          close() {},
        }),
      }),
      removeEntry: async () => {},
    };
    const storageFault = vi.fn();
    const log = vi.fn();
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => root),
      { exists: async () => false, move: async () => '' },
      storageFault,
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log,
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { memory, instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const io = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, at: bigint, ptr: number, n: number) => number,
    );
    const bad = files.register({
      guestPath: 'C:\\Users\\user\\bad.wav',
      path: 'Users/user/bad.wav',
      size: 1,
      modified: 1,
    });
    const good = files.register({
      guestPath: 'C:\\Users\\user\\good.wav',
      path: 'Users/user/good.wav',
      size: 1,
      modified: 1,
    });
    const heap = new Uint8Array(memory.buffer);
    expect(await io(0, bad, 0n, 4096, 1)).toBe(0);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('OPFS file I/O failed'));
    expect(storageFault).not.toHaveBeenCalled();
    heap[4096] = 0;
    expect(await io(0, good, 0n, 4096, 1)).toBe(1);
    expect(heap[4096]).toBe(7);
    expect(storageFault).not.toHaveBeenCalled();
  },
);

it.skipIf(!hasJspi())(
  'a read whose file is still not open after three opens is refused (0) and only logged, not a storage write (WEB-07)',
  async () => {
    const root: OpfsDirLike = {
      getDirectoryHandle: async () => root,
      getFileHandle: async () => {
        throw new DOMException('the file is gone', 'NotFoundError');
      },
      removeEntry: async () => {},
    };
    const storageFault = vi.fn();
    const log = vi.fn();
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => root),
      { exists: async () => false, move: async () => '' },
      storageFault,
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log,
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const io = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, at: bigint, ptr: number, n: number) => number,
    );
    const id = files.register({
      guestPath: 'C:\\Users\\user\\gone.wav',
      path: 'Users/user/gone.wav',
      size: 1,
      modified: 1,
    });
    // each open reports success but leaves no handle open, so the read tries the open three times and then refuses
    const open = vi.spyOn(files.pool, 'open').mockResolvedValue(undefined);
    expect(await io(0, id, 0n, 4096, 1)).toBe(0);
    expect(open).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('is not open'));
    expect(storageFault).not.toHaveBeenCalled();
  },
);

it.skipIf(!hasJspi())(
  'a flush the browser refuses is a storage write: the page is told through the storage fault path (WEB-07)',
  async () => {
    const root: OpfsDirLike = {
      getDirectoryHandle: async () => root,
      getFileHandle: async () => ({
        createSyncAccessHandle: async (): Promise<OpfsSyncHandle> => ({
          getSize: () => 1,
          read: () => 1,
          write: () => 1,
          truncate() {},
          flush() {
            throw new DOMException('disk full', 'QuotaExceededError');
          },
          close() {},
        }),
      }),
      removeEntry: async () => {},
    };
    const storageFault = vi.fn();
    const files = new OpfsUserFiles(
      opfsStreamStore(async () => root),
      { exists: async () => false, move: async () => '' },
      storageFault,
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log() {},
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed() {},
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault,
      fileDlg() {},
    });
    const { instance } = await rt.instantiate(opfsModule());
    const ex = instance.exports as Record<string, (...args: never[]) => number>;
    const io = wrapPromising(
      ex.ss_js_opfs_io as (op: number, id: number, at: bigint, ptr: number, n: number) => number,
    );
    const id = files.register({
      guestPath: 'C:\\Users\\user\\flushed.wav',
      path: 'Users/user/flushed.wav',
      size: 1,
      modified: 1,
    });
    expect(await io(3, id, 0n, 0, 0)).toBe(0);
    expect(storageFault).toHaveBeenCalledOnce();
    expect(storageFault).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  },
);

it.skipIf(!hasJspi())(
  'serves real pthread wasm imports while the engine awaits the thread, with the same results and storage faults',
  async () => {
    const src = 'C:\\Users\\user\\test.flp';
    const dst = 'C:\\Users\\user\\moved.flp';
    const invalid = 'C:\\Users\\user\\NUL';
    const reserved = 'C:\\Projects\\Save.flp';
    const resident = 'C:\\Projects\\other.flp';
    const paths = [src, dst, invalid, reserved, resident];
    const offset = 300n * 1024n ** 2n;
    const rec = encodeRecord(REG_OP.dirMake, 'C:\\Users\\user\\Projects', '', 0, new Uint8Array(0));
    const module = opfsModule(({ constant: c, call }) => {
      let result = 100;
      const save = (code: number[]): number[] => [...c((result += 4) - 4), ...code, 0x36, 2, 0]; // i32.store
      const create = (i: number): number[] => save(call('ss_js_opfs_create', 1024 + 128 * i, paths[i]!.length));
      return [
        ...call('ss_js_reg_put', 512, rec.length),
        ...create(0),
        ...create(2),
        ...create(3),
        ...create(4),
        ...save(call('ss_js_opfs_entry', 1, 2048, 2112, 2120)),
        ...save(call('ss_js_opfs_io', 1, 1, offset, 4096, 1)),
        ...save(call('ss_js_opfs_io', 0, 1, offset, 4097, 1)),
        ...save(call('ss_js_opfs_io', 1, 1, offset + 1n, 4096, 1)),
        ...save(call('ss_js_opfs_move', 1024, src.length, 1152, dst.length)),
        ...save(call('ss_js_opfs_io', 5, 1, 0n, 0, 0)),
        ...save(call('ss_js_opfs_entry', 1, 2048, 2112, 2120)),
      ];
    });
    const started = deferred();
    const proceed = deferred();
    const creating = deferred();
    const fault = vi.fn();
    const failed = vi.fn();
    let value = 0;
    const move = vi.fn(async () => '');
    const remove = vi.fn(async () => {});
    const files = new OpfsUserFiles(
      {
        async create(path) {
          return this.open(path, true);
        },
        async open() {
          return {
            getSize: () => (value ? Number(offset) + 1 : 0),
            read(b, { at }) {
              expect(at).toBe(Number(offset));
              b[0] = value;
              return 1;
            },
            write(b, { at }) {
              if (at === Number(offset) + 1) throw new DOMException('disk full', 'QuotaExceededError');
              expect(at).toBe(Number(offset));
              value = b[0]!;
              return 1;
            },
            truncate() {},
            flush() {},
            close() {},
          };
        },
        remove,
        stage: async () => 'stage',
        publish: async () => false,
        forget() {},
      },
      { exists: async () => false, move },
    );
    files.reserveSave(reserved, 'Projects/Save.flp');

    // A Node worker supplies the browser Worker transport; the imports are those of
    // pthread-worker.ts itself, with a real shared wasm memory and Atomics.wait.
    const worker = new NodeWorker(new URL('./helpers/pthread-node-worker.ts', import.meta.url));
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: { data: unknown }) => void;
        onerror?: (event: { message: string; error: Error }) => void;
        constructor() {
          worker.on('message', (data: { name?: string }) => {
            this.onmessage?.({ data });
            if (data.name === 'ss_js_opfs_create') creating.resolve();
          });
          worker.on('error', (e) => {
            const error = e instanceof Error ? e : new Error(String(e));
            this.onerror?.({ message: error.message, error });
          });
        }
        postMessage(data: unknown) {
          worker.postMessage(data);
        }
        terminate() {
          void worker.terminate();
        }
      },
    );
    const rt = new WasmRuntime({
      args: [],
      env: {},
      hostFiles: new HostFiles(() => null),
      xmod: new XmodLoader(
        '/',
        [],
        () => null,
        () => null,
      ),
      stdout() {},
      stderr() {},
      log() {},
      onExit() {},
      onRuntimeInitialized() {},
      onIdle() {},
      onThreadFailed: failed,
      memoryOptions: { initial: 2, maximum: 4, shared: true },
      userFiles: files,
      storageFault: fault,
      regPut(record) {
        expect(record).toEqual(rec);
        void files.mutate(async () => {
          started.resolve();
          await proceed.promise;
        });
      },
    });
    try {
      const { instance, memory } = await rt.instantiate(module);
      const heap = new Uint8Array(memory.buffer);
      const dv = new DataView(memory.buffer);
      paths.forEach((path, i) => {
        for (let j = 0; j < path.length; j++) dv.setUint16(1024 + 128 * i + 2 * j, path.charCodeAt(j), true);
      });
      heap.set(rec, 512);
      heap[4096] = 42;
      const env = rt.imports.env as Record<string, (...args: number[]) => number>;
      expect(env.ss_wasm_os_thread_spawn!(1, 0, 0, 0, 64)).toBe(1);
      await started.promise;
      await creating.promise;
      // There is an outstanding request while the engine waits on the guest join.
      expect(files.entry(1)).toBeUndefined();
      const wait = wrapPromising(
        instance.exports.ss_js_coop_futex_wait as (ptr: number, expected: number, ns: bigint) => number,
      );
      const joined = wait(64, 0, 1_000_000_000n);
      proceed.resolve();
      expect(await joined).toBe(0);
      expect(dv.getInt32(64, true)).toBe(2);
      expect([...new Int32Array(memory.buffer, 100, 11)]).toEqual([1, 0, 2, 0, 1, 1, 1, 0, 1, 1, 0]);
      expect(new TextDecoder('utf-16le').decode(heap.slice(2048, 2048 + 2 * src.length))).toBe(src);
      expect(heap[4097]).toBe(42);
      expect(files.byGuestPath(reserved)).toMatchObject({ path: 'Projects/Save.flp' });
      expect(move).toHaveBeenCalledWith('/Users/user/test.flp', '/Users/user', 'moved.flp');
      expect(remove).toHaveBeenCalledWith('Users/user/moved.flp');
      expect(fault).toHaveBeenCalledWith(expect.stringContaining('disk full'));
      expect(failed).not.toHaveBeenCalled();
    } finally {
      proceed.resolve();
      await worker.terminate();
      vi.unstubAllGlobals();
    }
  },
);

describe('guest path components (the volume refuses what Windows refuses)', () => {
  it.each([
    ['Sampler.flp', true],
    ['SHP_Sawing Synth.wav', true],
    ['\u30d7\u30ed\u30b8\u30a7\u30af\u30c8.flp', true],
    ['a'.repeat(255), true],
    ['a'.repeat(256), false],
    ['', false],
    ['.', false],
    ['..', false],
    ['a.', false],
    ['a ', false],
    ['a<b', false],
    ['a>b', false],
    ['a:b', false],
    ['a"b', false],
    ['a|b', false],
    ['a?b', false],
    ['a*b', false],
    ['a/b', false],
    ['a\\b', false],
    ['a\u0001b', false],
    ['CON', false],
    ['con.txt', false],
    ['NUL', false],
    ['aux', false],
    ['COM1', false],
    ['com9.flp', false],
    ['LPT3', false],
    ['COM\u00b2', false],
    ['COM0', true],
    ['CONSOLE', true],
    ['COM10', true],
    ['LPT', true],
    ['NUL ', false],
    ['x\ud800', false],
    ['\udc00x', false],
    ['x\ud83d\ude00.flp', true],
  ])('isValidComponent(%j) = %s', (c, ok) => expect(isValidComponent(c)).toBe(ok));

  it('sanitizeComponent always gives a valid component and keeps a valid name as it is', () => {
    for (const n of ['Sampler.flp', 'a b.wav', '\u30d7\u30ed.flp']) expect(sanitizeComponent(n)).toBe(n);
    for (const n of [
      'a<b>c.flp',
      'a:b',
      'con',
      'NUL.txt',
      'trailing. ',
      '...',
      '',
      'x\ud800y',
      'q\u0000r',
      'a'.repeat(400) + '.flp',
      'COM3.wav',
      '  ',
    ])
      expect(isValidComponent(sanitizeComponent(n)), n).toBe(true);
    expect(sanitizeComponent('a<b>c.flp')).toBe('a_b_c.flp');
    expect(sanitizeComponent('con')).toBe('_con');
    expect(sanitizeComponent('trailing. ')).toBe('trailing');
    expect(sanitizeComponent('a'.repeat(400) + '.flp')).toBe('a'.repeat(251) + '.flp');
    expect(sanitizeComponent('x\ud800y')).toBe('x_y');
  });
});

describe('guest paths', () => {
  it('isValidGuestPath: drive C only, absolute, valid components, at most 259 units', () => {
    expect(isValidGuestPath('C:\\Users\\user\\Downloads\\Sampler.flp')).toBe(true);
    expect(isValidGuestPath('c:\\a')).toBe(true);
    for (const p of [
      'C:',
      'C:\\',
      'D:\\a',
      'a\\b',
      '\\a',
      'C:a',
      'C:\\a\\',
      'C:\\a\\\\b',
      'C:\\a\\..\\b',
      'C:\\a\\con',
      'C:\\a\\b?',
    ])
      expect(isValidGuestPath(p), p).toBe(false);
    expect(isValidGuestPath('C:\\' + 'a'.repeat(MAX_PATH_UNITS - 3))).toBe(false); // one component over 255
    expect(isValidGuestPath('C:\\' + 'a'.repeat(100) + '\\' + 'b'.repeat(MAX_PATH_UNITS - 3 - 101))).toBe(true);
    expect(isValidGuestPath('C:\\' + 'a'.repeat(100) + '\\' + 'b'.repeat(MAX_PATH_UNITS - 3 - 100))).toBe(false);
  });
});

describe('file types', () => {
  it("extensionsOfSpec reads the engine's specs", () => {
    expect(extensionsOfSpec('*.flp;*.zip;*.mid;*.midi')).toEqual(['.flp', '.zip', '.mid', '.midi']);
    expect(extensionsOfSpec('*.FLP')).toEqual(['.flp']);
    expect(extensionsOfSpec('*.*')).toEqual([]);
    expect(extensionsOfSpec(null)).toEqual([]);
  });
});

describe("parseRequest: the Worker's message is checked before the page uses it", () => {
  const good = {
    save: 0,
    options: 4096,
    filterIndex: 1,
    title: 'Open',
    okLabel: null,
    fileName: null,
    defaultExt: null,
    folder: 'C:\\x',
    filters: [
      ['A', '*.a'],
      [null, null],
    ],
  };
  it('accepts the shape the C side writes (save as 0/1)', () => {
    expect(parseRequest(good)).toEqual({
      save: false,
      options: 4096,
      filterIndex: 1,
      title: 'Open',
      okLabel: null,
      fileName: null,
      defaultExt: null,
      folder: 'C:\\x',
      filters: [
        ['A', '*.a'],
        [null, null],
      ],
    });
    expect(parseRequest({ ...good, save: 1 })?.save).toBe(true);
  });
  it('rejects the rest', () => {
    for (const x of [
      null,
      3,
      'x',
      {},
      { ...good, options: 'a' },
      { ...good, filters: 3 },
      { ...good, filters: [3] },
      { ...good, save: 'yes' },
    ])
      expect(parseRequest(x), JSON.stringify(x)).toBeNull();
    expect(parseRequest({ ...good, title: 5 })?.title).toBeNull();
  });
});

describe('the protocol between the page and the Worker', () => {
  class FakeWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: unknown = null;
    onmessageerror: unknown = null;
    static sent: ToWorker[] = [];
    postMessage(m: ToWorker): void {
      FakeWorker.sent.push(m);
    }
    terminate(): void {
      /* nothing */
    }
  }
  const g = globalThis as unknown as { Worker?: unknown };
  const manifest = { engine: { kind: 'signature-studio-v1', env: {} } } as never;
  const assets = {
    module: {} as WebAssembly.Module,
    seed: { kind: 'memory' as const, bytes: new Uint8Array(0) },
    dll: { kind: 'memory' as const, bytes: new Uint8Array(0) },
    lazy: [],
    lazyShared: makeLazyShared(0),
    vfsTree: null,
  };
  const base = {
    deskCanvas: () => ({ transferControlToOffscreen: () => ({}) }) as unknown as HTMLCanvasElement,
    exit: () => undefined,
    error: () => undefined,
  };

  it('a request from the Worker reaches fileDlg() parsed; the answer goes back as a filedlg-answer message with the same id', () => {
    const saved = g.Worker;
    g.Worker = FakeWorker;
    FakeWorker.sent.length = 0;
    try {
      const got: { id: number; req: FileDlgRequest }[] = [];
      const c = new EngineClient({ ...base, log: () => undefined, fileDlg: (id, req) => got.push({ id, req }) });
      void c.init(manifest, assets);
      const w = (c as unknown as { worker: FakeWorker }).worker;
      w.onmessage?.({
        data: {
          t: 'filedlg-request',
          id: 7,
          request: {
            save: 0,
            options: 1,
            filterIndex: 1,
            title: null,
            okLabel: null,
            fileName: null,
            defaultExt: null,
            folder: null,
            filters: [],
          },
        },
      });
      expect(got).toHaveLength(1);
      expect(got[0]?.id).toBe(7);
      c.answerFileDlg(7, { ok: false, reason: 'x' });
      expect(FakeWorker.sent.at(-1)).toEqual({ cmd: 'filedlg-answer', id: 7, answer: { ok: false, reason: 'x' } });
    } finally {
      g.Worker = saved;
    }
  });
  it('a request the page cannot parse, or one with nobody to ask, is answered with a cancel at once (the engine is never left waiting)', () => {
    const saved = g.Worker;
    g.Worker = FakeWorker;
    FakeWorker.sent.length = 0;
    const logs: string[] = [];
    try {
      const c = new EngineClient({ ...base, log: (_l, t) => logs.push(t) }); // no fileDlg handler
      void c.init(manifest, assets);
      const w = (c as unknown as { worker: FakeWorker }).worker;
      w.onmessage?.({
        data: {
          t: 'filedlg-request',
          id: 1,
          request: {
            save: 0,
            options: 1,
            filterIndex: 1,
            title: null,
            okLabel: null,
            fileName: null,
            defaultExt: null,
            folder: null,
            filters: [],
          },
        },
      });
      expect(FakeWorker.sent.at(-1)).toMatchObject({ cmd: 'filedlg-answer', id: 1, answer: { ok: false } });
      w.onmessage?.({ data: { t: 'filedlg-request', id: 2, request: 5 } });
      expect(FakeWorker.sent.at(-1)).toMatchObject({ cmd: 'filedlg-answer', id: 2, answer: { ok: false } });
      expect(logs.some((l) => /file dialog 2/.test(l))).toBe(true);
    } finally {
      g.Worker = saved;
    }
  });
  it('SigEngine: file dialog host hook is optional; pollSaved is null for an engine without the export', async () => {
    const mk = (withDlg: boolean) => {
      const host = {
        mark: () => undefined,
        stdout: () => undefined,
        stderr: () => undefined,
        log: () => undefined,
        idle: () => undefined,
        ...(withDlg ? { fileDlg: () => undefined } : {}),
      };
      const m = {
        schema: 1,
        bundle: { name: 'f', version: '1' },
        engine: {
          kind: 'signature-studio-v1',
          wasm: { url: '/e', size: 1, sha256: 'a'.repeat(64), compression: 'identity' },
          args: [],
          env: {},
          options: { root: '/data', hostFilesAbi: 'crucible-wasm-v1' },
        },
        seedPack: null,
        dllPack: null,
      };
      return WebAssembly.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])).then((module) =>
        SigEngine.create(
          m as never,
          { module, seed: hostPackFromBytes(buildPack([])), dll: hostPackFromBytes(buildPack([])) },
          host,
        ),
      );
    };
    const a = await mk(true),
      b = await mk(false);
    expect(typeof (a.runtime.imports.env as Record<string, unknown>).ss_filedlg_host_pick).toBe('function');
    expect(typeof (b.runtime.imports.env as Record<string, unknown>).ss_filedlg_host_pick).toBe('function');
    expect(a.pollSaved()).toBeNull();
    expect(a.answerFileDlg(1, { ok: false })).toBe(false);
  });
});
