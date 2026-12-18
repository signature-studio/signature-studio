import type { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { installXmod, XmodLoader } from '../../src/engine/xmod.ts';
import {
  LazyByteClient,
  LazyFileFeed,
  LazyFileSource,
  makeLazyShared,
  type LazyFileMeta,
  type LazyShared,
} from '../../src/engine/lazy-file.ts';
import { startLazyServer } from './helpers/lazy-server.ts';
import { dispatchState, engineFixture, engineWorker, section, str, xmodPluginFixture } from './helpers/xmod-fixture.ts';

// the plugins are read from the page's stored copies through the byte server (a thread of its own, as in the page)
const servers: Worker[] = [];
afterEach(async () => {
  for (const w of servers.splice(0)) await w.terminate();
});
const meta = (name: string, size: number, slot: number): LazyFileMeta => ({ name, path: name, size, slot });
const readyFiles = async (files: Uint8Array[]): Promise<{ shared: LazyShared; client: LazyByteClient }> => {
  const shared = makeLazyShared(files.length);
  servers.push(await startLazyServer(shared, files));
  files.forEach((_, slot) => new LazyFileFeed(shared, slot).ready());
  return { shared, client: new LazyByteClient(shared) };
};
/** a plugin file that imports env.f_10, which the engine does not supply */
const foreignPlugin = (): Uint8Array =>
  new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [1, ...str('env'), ...str('f_10'), 0, 0]),
  ]);

it('rejects out-of-bounds and unterminated module paths without scanning forever', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const loader = new XmodLoader(
    '/data',
    [],
    () => ({}),
    () => memory,
  );
  new Uint8Array(memory.buffer)[65535] = 120;
  for (const ptr of [65535, 65536, -1]) expect(() => loader.loadAt(ptr)).toThrow('no terminated module path');
});

it('supplies no env.f_<va> import: an engine that imports one fails to instantiate', () => {
  const loader = new XmodLoader(
    '/data',
    [],
    () => ({}),
    () => new WebAssembly.Memory({ initial: 1 }),
  );
  const module = new WebAssembly.Module(
    new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [1, 0x60, 0, 0]),
      ...section(2, [1, ...str('env'), ...str('f_10'), 0, 0]),
    ]),
  );
  const imports: WebAssembly.Imports = { env: {} };
  installXmod(imports, WebAssembly.Module.imports(module), loader);
  expect(imports.env).toEqual({});
  expect(() => new WebAssembly.Instance(module, imports)).toThrow(WebAssembly.LinkError);
});

it('answers -1 for a module file shorter than its manifest, logs it, and loads the file once it is whole', async () => {
  const p1 = xmodPluginFixture(0x7000);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const src = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  vi.spyOn(src, 'readInto').mockReturnValueOnce(p1.length - 1);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const w = engineWorker(engineFixture('cb_host'), [src], memory);
  expect(w.loader.loadAt(16)).toBe(-1);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('/data/p1.wasm is not loaded: the file is shorter than its manifest size'),
  );
  expect(w.loader.loadAt(16)).toBe(1);
  expect(callXmod(w.inst(), 0x7000, 1)).toBe(1);
  log.mockRestore();
});

it('answers -1 for a module file that does not compile, and does not load it', async () => {
  const bad = new Uint8Array([0, 97, 115, 109, 2, 0, 0, 0]);
  const { client } = await readyFiles([bad]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const src = new LazyFileSource(meta('p1.wasm', bad.length, 0), client);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const w = engineWorker(engineFixture('cb_host'), [src], memory);
  expect(w.loader.loadAt(16)).toBe(-1);
  expect(w.loader.stageOf(0)).toBe(3);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('/data/p1.wasm is not loaded: '));
  log.mockRestore();
});

it('answers -1 for a module whose download failed, and logs it: the guest sees the file as missing and the engine keeps running', () => {
  const shared = makeLazyShared(1);
  new LazyFileFeed(shared, 0).fail({ code: 'http', status: 404 });
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const src = new LazyFileSource(meta('p1.wasm', 0x100, 0), new LazyByteClient(shared));
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const w = engineWorker(engineFixture('cb_host'), [src], memory);
  expect(w.loader.loadAt(16)).toBe(-1);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('/data/p1.wasm is not loaded: p1.wasm: the download failed (HTTP 404)'),
  );
  expect(w.loader.stageOf(0)).toBe(3);
  log.mockRestore();
});

it('answers -1 for a module that imports what the engine does not supply, and does not load it', async () => {
  const foreign = foreignPlugin();
  const { client } = await readyFiles([foreign]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const src = new LazyFileSource(meta('p1.wasm', foreign.length, 0), client);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const w = engineWorker(engineFixture('cb_host'), [src], memory);
  expect(w.loader.loadAt(16)).toBe(-1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('the module imports env.f_10'));
  expect(w.loader.loadAt(16)).toBe(-1);
  log.mockRestore();
});

it('registers lazy plugins in table order and calls them with zero JS frames (JSPI-safe)', async () => {
  const jspi = WebAssembly as typeof WebAssembly & {
    Suspending: new (fn: (cp: number) => Promise<void>) => WebAssembly.ImportValue;
    promising: (fn: WebAssembly.ExportValue) => (va: number, cp: number, slot: number) => Promise<number>;
  };
  const p1 = xmodPluginFixture(0x1000);
  const p2 = xmodPluginFixture(0x2000);
  const { client } = await readyFiles([p1, p2]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p2.dll\0'), 64);
  let engine: WebAssembly.Instance | null = null;
  const state = dispatchState();
  const loader = new XmodLoader(
    '/data',
    [
      new LazyFileSource(meta('p1.wasm', p1.length, 0), client),
      new LazyFileSource(meta('p2.wasm', p2.length, 1), client),
    ],
    () => engine && { ...engine.exports, ...state },
    () => memory,
  );
  const events: string[] = [];
  const imports: WebAssembly.Imports = {
    env: {
      pause: new jspi.Suspending(async (cp: number) => {
        events.push(`suspend:${cp}`);
        await Promise.resolve();
        events.push(`resume:${cp}`);
      }),
    },
  };
  const mod = engineFixture('pause');
  const descriptors = WebAssembly.Module.imports(mod);
  expect(descriptors.filter(({ name }) => name.startsWith('ss_xmod_'))).toEqual([
    { module: 'env', name: 'ss_xmod_table', kind: 'table' },
  ]);
  installXmod(imports, descriptors, loader);
  engine = new WebAssembly.Instance(mod, imports);
  const callXmod = jspi.promising(engine.exports.call_xmod);
  const table = imports.env?.ss_xmod_table as WebAssembly.Table;
  expect(table.get(0)).toBeNull();
  expect(loader.loadAt(16)).toBe(1);
  expect(await callXmod(0x1000, 1, 0)).toBe(1);
  expect(table.get(1)).toBeNull();
  expect(loader.loadAt(64)).toBe(1);
  expect(await callXmod(0x2000, 0, 1)).toBe(1);
  expect(await callXmod(0x9999, 1, 1)).toBe(0);
  expect(state.ss_xmod_unindexed.value).toBe(2);
  expect(events).toEqual(['suspend:1', 'resume:1', 'suspend:0', 'resume:0']);
});

it('syncs loaded xmod plugins across workers via SharedArrayBuffer descriptor bound to each worker exports', async () => {
  const p1 = xmodPluginFixture(0x3000);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);

  const mod = engineFixture('cb_host');
  const descriptors = WebAssembly.Module.imports(mod);

  // Worker #1
  let w1Hits = 0;
  let inst1: WebAssembly.Instance | null = null;
  const state1 = dispatchState();
  const loader1 = new XmodLoader(
    '/data',
    [new LazyFileSource(meta('p1.wasm', p1.length, 0), client)],
    () => inst1 && { ...inst1.exports, ...state1 },
    () => memory,
  );
  const imp1: WebAssembly.Imports = {
    env: {
      cb_host: () => {
        w1Hits++;
      },
    },
  };
  installXmod(imp1, descriptors, loader1);
  inst1 = new WebAssembly.Instance(mod, imp1);

  // Worker #2 (OS pthread) created from shared sync descriptor
  let w2Hits = 0;
  let inst2: WebAssembly.Instance | null = null;
  const state2 = dispatchState();
  const desc = loader1.getSyncDescriptor();
  // the worker's own client over the same shared block: no file data is sent to it, only the metadata and the block
  const client2 = new LazyByteClient(desc.lazyShared!);
  const loader2 = new XmodLoader(
    desc.root,
    desc.lazy.map((l) => new LazyFileSource(l, client2)),
    () => inst2 && { ...inst2.exports, ...state2 },
    () => memory,
    desc.syncSab,
  );
  const imp2: WebAssembly.Imports = {
    env: {
      cb_host: () => {
        w2Hits++;
      },
    },
  };
  installXmod(imp2, descriptors, loader2);
  inst2 = new WebAssembly.Instance(mod, imp2);

  // Nothing loaded yet: nothing is pending and syncFromShared is a 0-work no-op
  expect(loader2.hasPendingSync()).toBe(0);
  expect(loader2.syncFromShared()).toBe(0);
  expect((imp2.env!.ss_xmod_table as WebAssembly.Table).get(0)).toBeNull();

  // Worker #1 loads p1.dll and sends its module -> Worker #2 sees it as pending (the check does not synchronize)
  const sent: Array<[number, WebAssembly.Module]> = [];
  loader1.onModuleCompiled = (lazyIdx, module) => sent.push([lazyIdx, module]);
  expect(loader1.loadAt(16)).toBe(1);
  expect(loader1.hasPendingSync()).toBe(0);
  expect(loader2.hasPendingSync()).toBe(1);
  // the module is still on its way: the sync defers the plugin instead of compiling it again
  expect(loader2.syncFromShared()).toBe(0);
  expect(loader2.hasPendingSync()).toBe(1);
  for (const [lazyIdx, module] of sent) loader2.receiveCompiledModule(lazyIdx, module);
  // then it syncs and dispatches into its OWN instance exports
  expect(loader2.syncFromShared()).toBe(1);
  expect(loader2.hasPendingSync()).toBe(0);
  expect(loader2.syncFromShared()).toBe(0);
  expect((inst2.exports.call_xmod as (a: number, b: number, slot: number) => number)(0x3000, 1, 0)).toBe(1);
  expect(w1Hits).toBe(0);
  expect(w2Hits).toBe(1);
});

it('indexes PE image pages in the engine instance using slot + 1', async () => {
  const memory = new WebAssembly.Memory({ initial: 6 }); // 6 * 64 KiB = 0x60000
  const u8 = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const writePe = (base: number, sizeOfImage: number): void => {
    u8[base] = 0x4d;
    u8[base + 1] = 0x5a; // 'MZ'
    dv.setUint32(base + 0x3c, 0x80, true);
    dv.setUint32(base + 0x80, 0x00004550, true); // 'PE\0\0'
    dv.setUint32(base + 0x80 + 24 + 56, sizeOfImage, true);
  };
  writePe(0x20000, 0x18000); // pages 2..3
  writePe(0x40000, 0x10000); // page 4
  u8.set(new TextEncoder().encode('/data/a.20000.dll\0'), 16);
  u8.set(new TextEncoder().encode('/data/b.40000.dll\0'), 64);

  const pA = xmodPluginFixture(0x21234);
  const pB = xmodPluginFixture(0x45678);
  const { client } = await readyFiles([pA, pB]);

  const state = dispatchState();
  const loader = new XmodLoader(
    '/data',
    [
      new LazyFileSource(meta('a.20000.wasm', pA.length, 0), client),
      new LazyFileSource(meta('b.40000.wasm', pB.length, 1), client),
    ],
    () => ({ ...state, cb: () => {} }),
    () => memory,
  );
  const table = loader.bindTable();
  expect(loader.loadAt(16)).toBe(1);
  expect(loader.loadAt(64)).toBe(1);

  const pageMap = new Uint16Array(state.ss_xmod_pages.buffer);
  expect(pageMap.subarray(0, 6)).toEqual(Uint16Array.of(0, 0, 1, 1, 2, 0));
  expect(state.ss_xmod_count.value).toBe(2);
  expect(state.ss_xmod_unindexed.value).toBe(0);
  expect(table.get(0)).toBeTypeOf('function');
  expect(table.get(1)).toBeTypeOf('function');
});

it('starts a worker with the plugin modules already compiled: the startup snapshot carries them, so the file is neither read nor compiled again', async () => {
  const p1 = xmodPluginFixture(0x3100);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const descriptors = WebAssembly.Module.imports(mod);

  let inst1: WebAssembly.Instance | null = null;
  const state1 = dispatchState();
  const loader1 = new XmodLoader(
    '/data',
    [new LazyFileSource(meta('p1.wasm', p1.length, 0), client)],
    () => inst1 && { ...inst1.exports, ...state1 },
    () => memory,
  );
  const imp1: WebAssembly.Imports = { env: { cb_host: () => {} } };
  installXmod(imp1, descriptors, loader1);
  inst1 = new WebAssembly.Instance(mod, imp1);
  expect(loader1.loadAt(16)).toBe(1);

  const desc = loader1.getSyncDescriptor();
  expect(desc.compiledModules.map((c) => c.lazyIdx)).toEqual([0]);
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let inst2: WebAssembly.Instance | null = null;
  const state2 = dispatchState();
  const loader2 = new XmodLoader(
    desc.root,
    [src2],
    () => inst2 && { ...inst2.exports, ...state2 },
    () => memory,
    desc.syncSab,
    desc.compiledModules,
  );
  let w2Hits = 0;
  const imp2: WebAssembly.Imports = {
    env: {
      cb_host: () => {
        w2Hits++;
      },
    },
  };
  installXmod(imp2, descriptors, loader2);
  inst2 = new WebAssembly.Instance(mod, imp2);

  expect(loader2.hasPendingSync()).toBe(1);
  expect(loader2.syncFromShared()).toBe(1);
  expect(reads2).not.toHaveBeenCalled();
  expect(loader2.receiveCompiledModule(0, desc.compiledModules[0]!.module)).toBe(false);
  expect((inst2.exports.call_xmod as (a: number, b: number, slot: number) => number)(0x3100, 1, 0)).toBe(1);
  expect(w2Hits).toBe(1);
});

it('takes a plugin that another worker publishes while this worker is suspended in its wait, and does not compile it again (JSPI)', async () => {
  const jspi = WebAssembly as unknown as {
    Suspending: new (fn: (cp: number) => Promise<void>) => WebAssembly.ImportValue;
    promising: (fn: WebAssembly.ExportValue) => (...args: number[]) => Promise<unknown>;
  };
  const p1 = xmodPluginFixture(0x4000);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('pause');
  const descriptors = WebAssembly.Module.imports(mod);

  // Worker #1 loads the plugin and passes its module on by message; the message reaches worker #2 on a later turn of its loop
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads1 = vi.spyOn(src1, 'readInto');
  let inst1: WebAssembly.Instance | null = null;
  const state1 = dispatchState();
  const loader1 = new XmodLoader(
    '/data',
    [src1],
    () => inst1 && { ...inst1.exports, ...state1 },
    () => memory,
  );
  const imp1: WebAssembly.Imports = { env: { pause: () => {} } };
  installXmod(imp1, descriptors, loader1);
  inst1 = new WebAssembly.Instance(mod, imp1);

  // Worker #2 has no startup snapshot: it is created before the load
  const src2 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads2 = vi.spyOn(src2, 'readInto');
  let inst2: WebAssembly.Instance | null = null;
  const state2 = dispatchState();
  const loader2 = new XmodLoader(
    '/data',
    [src2],
    () => inst2 && { ...inst2.exports, ...state2 },
    () => memory,
    loader1.getSyncDescriptor().syncSab,
  );
  // the guest's miss path: synchronize, and suspend first only while a module is still on its way (as ss_xmod_sync does)
  const pause = new jspi.Suspending(async (cp: number) => {
    if (cp !== 1) return;
    if (loader2.hasPendingSync()) await loader2.waitForPendingModules();
    loader2.syncFromShared();
  });
  const imp2: WebAssembly.Imports = { env: { pause } };
  installXmod(imp2, descriptors, loader2);
  inst2 = new WebAssembly.Instance(mod, imp2);

  const delivered: Array<[number, WebAssembly.Module]> = [];
  loader1.onModuleCompiled = (lazyIdx, module) => {
    delivered.push([lazyIdx, module]);
    setTimeout(() => loader2.receiveCompiledModule(lazyIdx, module), 0);
  };
  expect(loader1.loadAt(16)).toBe(1);
  expect(reads1).toHaveBeenCalledTimes(1);
  expect(delivered.map(([lazyIdx]) => lazyIdx)).toEqual([0]);
  expect(loader2.hasPendingSync()).toBe(1);

  const enter = jspi.promising(inst2.exports.cb as WebAssembly.ExportValue);
  await enter(1);
  expect(loader2.hasPendingSync()).toBe(0);
  expect(reads2).not.toHaveBeenCalled();
  expect(await jspi.promising(inst2.exports.call_xmod as WebAssembly.ExportValue)(0x4000, 0, 0)).toBe(1);
});

it('a worker waits past the former 10 s budget for a plugin its owner compiled and has not yet sent: it does not compile the plugin again', async () => {
  const p1 = xmodPluginFixture(0x5000);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const read1 = src1.readInto.bind(src1);
  const reads1 = vi.spyOn(src1, 'readInto');
  const w1 = engineWorker(mod, [src1], memory);
  const desc = w1.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let hits = 0;
  const w2 = engineWorker(mod, [src2], memory, {
    syncSab: desc.syncSab,
    host: {
      cb_host: () => {
        hits++;
      },
    },
  });
  const sent: Array<[number, WebAssembly.Module]> = [];
  w1.loader.onModuleCompiled = (lazyIdx, module) => sent.push([lazyIdx, module]);
  let waiting: Promise<void> = Promise.resolve();
  let settled = false;
  reads1.mockImplementationOnce((dst, at) => {
    // worker 2 reaches the plugin while worker 1 compiles it, and waits: the module is on its way for a long time
    expect(w2.loader.loadAt(16)).toBe(1);
    waiting = w2.loader.waitForPendingModules().then(() => {
      settled = true;
    });
    return read1(dst, at);
  });

  expect(w1.loader.loadAt(16)).toBe(1);
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    expect(reads2).not.toHaveBeenCalled();
    for (const [lazyIdx, module] of sent) w2.loader.receiveCompiledModule(lazyIdx, module);
    await waiting;
    expect(w2.loader.syncFromShared()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
  expect(reads1).toHaveBeenCalledTimes(1);
  expect(reads2).not.toHaveBeenCalled();
  expect(callXmod(w2.inst(), 0x5000, 1)).toBe(1);
  expect(hits).toBe(1);
});

const callXmod = (inst: WebAssembly.Instance, va: number, cp: number): number =>
  (inst.exports.call_xmod as (a: number, b: number, slot: number) => number)(va, cp, 0);

it('waits for a module that reaches the worker late, past the former 500 ms budget, and does not compile the plugin again', async () => {
  const p1 = xmodPluginFixture(0x5100);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads1 = vi.spyOn(src1, 'readInto');
  const w1 = engineWorker(mod, [src1], memory);
  const desc = w1.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let hits = 0;
  const w2 = engineWorker(mod, [src2], memory, {
    syncSab: desc.syncSab,
    host: {
      cb_host: () => {
        hits++;
      },
    },
  });
  const sent: Array<[number, WebAssembly.Module]> = [];
  w1.loader.onModuleCompiled = (lazyIdx, module) => sent.push([lazyIdx, module]);
  expect(w1.loader.loadAt(16)).toBe(1);

  vi.useFakeTimers();
  try {
    let settled = false;
    const waiting = w2.loader.waitForPendingModules().then(() => {
      settled = true;
    });
    // the module is still on its way after the former 500 ms: the worker keeps waiting for it
    await vi.advanceTimersByTimeAsync(800);
    expect(settled).toBe(false);
    for (const [lazyIdx, module] of sent) w2.loader.receiveCompiledModule(lazyIdx, module);
    await waiting;
    expect(w2.loader.syncFromShared()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
  expect(reads1).toHaveBeenCalledTimes(1);
  expect(reads2).not.toHaveBeenCalled();
  expect(callXmod(w2.inst(), 0x5100, 1)).toBe(1);
  expect(hits).toBe(1);
});

it('compiles a plugin once for several waiting workers: each takes the module that that one compile sent', async () => {
  const p1 = xmodPluginFixture(0x5300);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads1 = vi.spyOn(src1, 'readInto');
  const owner = engineWorker(mod, [src1], memory);
  const desc = owner.loader.getSyncDescriptor();
  const pool = [0, 1].map(() => {
    const src = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
    const reads = vi.spyOn(src, 'readInto');
    let hits = 0;
    const worker = engineWorker(mod, [src], memory, {
      syncSab: desc.syncSab,
      host: {
        cb_host: () => {
          hits++;
        },
      },
    });
    return { ...worker, reads, hits: () => hits };
  });

  const sent: Array<[number, WebAssembly.Module]> = [];
  owner.loader.onModuleCompiled = (lazyIdx, module) => sent.push([lazyIdx, module]);
  expect(owner.loader.loadAt(16)).toBe(1);
  expect(owner.loader.stageOf(0)).toBe(2);
  // both waiting workers are still waiting when the module is sent to them, as the pool forwards it
  const waits = pool.map((w) => w.loader.waitForPendingModules());
  for (const [lazyIdx, module] of sent) for (const w of pool) w.loader.receiveCompiledModule(lazyIdx, module);
  await Promise.all(waits);
  for (const w of pool) {
    expect(w.loader.syncFromShared()).toBe(1);
    expect(w.reads).not.toHaveBeenCalled();
    expect(callXmod(w.inst(), 0x5300, 1)).toBe(1);
    expect(w.hits()).toBe(1);
  }
  expect(reads1).toHaveBeenCalledTimes(1);
});

it('a worker that reaches a plugin while another worker is compiling it claims nothing and reads nothing: it takes the module that arrives', async () => {
  const p1 = xmodPluginFixture(0x5500);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const read1 = src1.readInto.bind(src1);
  const reads1 = vi.spyOn(src1, 'readInto');
  const w1 = engineWorker(mod, [src1], memory);
  const desc = w1.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let hits = 0;
  const w2 = engineWorker(mod, [src2], memory, {
    syncSab: desc.syncSab,
    host: {
      cb_host: () => {
        hits++;
      },
    },
  });
  let raced = -1;
  reads1.mockImplementationOnce((dst, at) => {
    // worker 2 loads the plugin while worker 1 is reading it: the claim is taken, so worker 2 defers it
    raced = w2.loader.loadAt(16);
    expect(w2.loader.hasPendingSync()).toBe(1);
    return read1(dst, at);
  });

  const sent: Array<[number, WebAssembly.Module]> = [];
  w1.loader.onModuleCompiled = (lazyIdx, module) => sent.push([lazyIdx, module]);
  expect(w1.loader.loadAt(16)).toBe(1);
  expect(raced).toBe(1);
  expect(reads1).toHaveBeenCalledTimes(1);
  expect(reads2).not.toHaveBeenCalled();
  for (const [lazyIdx, module] of sent) w2.loader.receiveCompiledModule(lazyIdx, module);
  expect(w2.loader.syncFromShared()).toBe(1);
  expect(w2.loader.hasPendingSync()).toBe(0);
  expect(reads2).not.toHaveBeenCalled();
  expect(callXmod(w2.inst(), 0x5500, 1)).toBe(1);
  expect(hits).toBe(1);
});

it('a worker that waits for a plugin whose compiling worker ended takes the file over at once', async () => {
  const p1 = xmodPluginFixture(0x5600);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads1 = vi.spyOn(src1, 'readInto');
  const a = engineWorker(mod, [src1], memory, { owner: 7 });
  const desc = a.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let hits = 0;
  const b = engineWorker(mod, [src2], memory, {
    syncSab: desc.syncSab,
    owner: 8,
    host: {
      cb_host: () => {
        hits++;
      },
    },
  });
  let waiting: Promise<void> = Promise.resolve();
  reads1.mockImplementationOnce(() => {
    expect(b.loader.loadAt(16)).toBe(1);
    waiting = b.loader.waitForPendingModules();
    // worker 7 ends while it reads: its claim is released, which wakes the waiter, and its compile never completes
    expect(b.loader.releaseOwner(7)).toBe(1);
    throw new Error('worker ended');
  });
  expect(() => a.loader.loadAt(16)).toThrow('worker ended');
  await waiting;
  expect(b.loader.hasPendingSync()).toBe(1);
  expect(b.loader.syncFromShared()).toBe(1);
  expect(reads2).toHaveBeenCalledTimes(1);
  expect(callXmod(b.inst(), 0x5600, 1)).toBe(1);
  expect(hits).toBe(1);
  expect(reads1).toHaveBeenCalledTimes(1);
});

it('a compile that fails wakes the worker waiting for it at once: the waiter takes the file over and compiles it once', async () => {
  const p1 = xmodPluginFixture(0x5800);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const reads1 = vi.spyOn(src1, 'readInto');
  const a = engineWorker(mod, [src1], memory, { owner: 7 });
  const desc = a.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  let hits = 0;
  const b = engineWorker(mod, [src2], memory, {
    syncSab: desc.syncSab,
    owner: 8,
    host: {
      cb_host: () => {
        hits++;
      },
    },
  });
  // the owner passes its failure on to the pool, which wakes the waiters (as the OS worker's message does)
  const failed = vi.fn(() => b.loader.wake());
  a.loader.onClaimFailed = failed;
  let waiting: Promise<void> = Promise.resolve();
  reads1.mockImplementationOnce(() => {
    expect(b.loader.loadAt(16)).toBe(1);
    waiting = b.loader.waitForPendingModules();
    throw new Error('read failed');
  });
  expect(() => a.loader.loadAt(16)).toThrow('read failed');
  expect(failed).toHaveBeenCalledTimes(1);
  expect(a.loader.stageOf(0)).toBe(3);
  await waiting;
  expect(b.loader.hasPendingSync()).toBe(1);
  expect(b.loader.syncFromShared()).toBe(1);
  expect(reads2).toHaveBeenCalledTimes(1);
  expect(callXmod(b.inst(), 0x5800, 1)).toBe(1);
  expect(hits).toBe(1);
  expect(reads1).toHaveBeenCalledTimes(1);
});

it('a plugin that does not fit the engine is not passed on, and the other worker skips it at its sync without an error (PIN-04)', async () => {
  const bad = foreignPlugin();
  const { client } = await readyFiles([bad]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', bad.length, 0), client);
  const read1 = src1.readInto.bind(src1);
  const reads1 = vi.spyOn(src1, 'readInto');
  const a = engineWorker(mod, [src1], memory, { owner: 7 });
  const desc = a.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  const b = engineWorker(mod, [src2], memory, { syncSab: desc.syncSab, owner: 8 });
  const published = vi.fn();
  a.loader.onModuleCompiled = published;
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  reads1.mockImplementationOnce((dst, at) => {
    // worker b reaches the plugin while worker a compiles it: b defers it, as it does for any plugin in flight
    expect(b.loader.loadAt(16)).toBe(1);
    return read1(dst, at);
  });

  expect(a.loader.loadAt(16)).toBe(-1);
  expect(published).not.toHaveBeenCalled();
  expect(a.loader.stageOf(0)).toBe(3);
  expect(b.loader.hasPendingSync()).toBe(1);
  expect(b.loader.syncFromShared()).toBe(0);
  expect(b.loader.hasPendingSync()).toBe(0);
  expect(reads2).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('/data/p1.wasm is not loaded: the module imports env.f_10'));
  log.mockRestore();
});

it('without JSPI the guest cannot wait: the modules still missing are compiled by the sync that follows', async () => {
  const p1 = xmodPluginFixture(0x5700);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src1 = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const w1 = engineWorker(mod, [src1], memory);
  const desc = w1.loader.getSyncDescriptor();
  const src2 = new LazyFileSource(desc.lazy[0]!, new LazyByteClient(desc.lazyShared!));
  const reads2 = vi.spyOn(src2, 'readInto');
  const w2 = engineWorker(mod, [src2], memory, { syncSab: desc.syncSab });

  expect(w1.loader.loadAt(16)).toBe(1);
  expect(w2.loader.hasPendingSync()).toBe(1);
  expect(w2.loader.syncFromShared()).toBe(0);
  w2.loader.forceMissing();
  expect(w2.loader.syncFromShared()).toBe(1);
  expect(reads2).toHaveBeenCalledTimes(1);
  expect(callXmod(w2.inst(), 0x5700, 1)).toBe(1);
});

it('records the compile stage of a plugin in the shared block: compiling while it is read, compiled after, failed when the read throws', async () => {
  const p1 = xmodPluginFixture(0x5200);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const src = new LazyFileSource(meta('p1.wasm', p1.length, 0), client);
  const readInto = src.readInto.bind(src);
  const stages: number[] = [];
  const w = engineWorker(mod, [src], memory);
  vi.spyOn(src, 'readInto')
    .mockImplementationOnce(() => {
      throw new Error('read failed');
    })
    .mockImplementationOnce((dst, at) => {
      stages.push(w.loader.stageOf(0));
      return readInto(dst, at);
    });

  expect(w.loader.stageOf(0)).toBe(0);
  expect(() => w.loader.loadAt(16)).toThrow('read failed');
  expect(w.loader.stageOf(0)).toBe(3);
  expect(w.loader.loadAt(16)).toBe(1);
  expect(stages).toEqual([1]);
  expect(w.loader.stageOf(0)).toBe(2);
});

it('releases the compile claim of an owner that ended, and leaves the stage of files other owners compiled alone', async () => {
  const p1 = xmodPluginFixture(0x5400);
  const p2 = xmodPluginFixture(0x5401);
  const { client } = await readyFiles([p1, p2]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p2.dll\0'), 64);
  const mod = engineFixture('cb_host');
  const files = (c: LazyByteClient): LazyFileSource[] => [
    new LazyFileSource(meta('p1.wasm', p1.length, 0), c),
    new LazyFileSource(meta('p2.wasm', p2.length, 1), c),
  ];
  const a = engineWorker(mod, files(client), memory, { owner: 7 });
  expect(a.loader.loadAt(16)).toBe(1);
  expect(a.loader.stageOf(0)).toBe(2);

  const desc = a.loader.getSyncDescriptor();
  const observer = new XmodLoader(
    '/data',
    files(new LazyByteClient(desc.lazyShared!)),
    () => null,
    () => memory,
    desc.syncSab,
    [],
    99,
  );
  // a file that owner 7 compiled and sent keeps its stage when owner 7 ends
  observer.receiveCompiledModule(0, desc.compiledModules[0]!.module);
  expect(observer.releaseOwner(7)).toBe(0);
  expect(observer.stageOf(0)).toBe(2);

  // a worker that ends while it compiles the second plugin: its claim is released during its read, and the compile then finishes
  const lazy2 = files(new LazyByteClient(desc.lazyShared!));
  const readB = lazy2[1]!.readInto.bind(lazy2[1]!);
  const b = engineWorker(mod, lazy2, memory, { syncSab: desc.syncSab, owner: 8 });
  const seen: number[] = [];
  let released = -1;
  vi.spyOn(lazy2[1]!, 'readInto').mockImplementationOnce((dst, at) => {
    released = observer.releaseOwner(8);
    seen.push(observer.stageOf(1));
    return readB(dst, at);
  });
  expect(b.loader.loadAt(64)).toBe(1);
  expect(released).toBe(1);
  expect(seen).toEqual([0]);
  expect(observer.stageOf(1)).toBe(2);
});

it('frees a file that its owner compiled but lost before it reached the pool: a worker waiting for it does not wait forever', async () => {
  const p1 = xmodPluginFixture(0x5600);
  const { client } = await readyFiles([p1]);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  const mod = engineFixture('cb_host');
  const a = engineWorker(mod, [new LazyFileSource(meta('p1.wasm', p1.length, 0), client)], memory, { owner: 7 });
  expect(a.loader.loadAt(16)).toBe(1);
  expect(a.loader.stageOf(0)).toBe(2);

  const desc = a.loader.getSyncDescriptor();
  const observer = new XmodLoader(
    '/data',
    [new LazyFileSource(meta('p1.wasm', p1.length, 0), new LazyByteClient(desc.lazyShared!))],
    () => null,
    () => memory,
    desc.syncSab,
    [],
    99,
  );
  const arrived = observer.waitForPendingModules();
  expect(observer.releaseOwner(7)).toBe(1);
  await arrived;
  expect(observer.stageOf(0)).toBe(0);
});
