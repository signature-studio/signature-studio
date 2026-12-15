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

const u32 = (n: number): number[] => {
  const out = [];
  do {
    const b = n & 127;
    n >>>= 7;
    out.push(b | (n ? 128 : 0));
  } while (n);
  return out;
};
const str = (s: string): number[] => [...u32(s.length), ...new TextEncoder().encode(s)];
const section = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];
const dispatchState = () => ({
  ss_xmod_pages: new WebAssembly.Memory({ initial: 1, maximum: 1 }),
  ss_xmod_count: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
  ss_xmod_unindexed: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
});

function engineFixture(hostCallback: string): WebAssembly.Module {
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [3, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
      ...section(2, [
        2,
        ...str('env'),
        ...str('ss_xmod_table'),
        1,
        0x70,
        0,
        ...u32(512),
        ...str('env'),
        ...str(hostCallback),
        0,
        1,
      ]),
      ...section(3, [2, 0, 1]),
      ...section(7, [2, ...str('call_xmod'), 0, 1, ...str('cb'), 0, 2]),
      // call_xmod(va, cp, slot): call_indirect with the xmod_call type (2) in table 0.
      ...section(10, [2, 11, 0, 0x20, 0, 0x20, 1, 0x20, 2, 0x11, 2, 0, 0x0b, 6, 0, 0x20, 0, 0x10, 0, 0x0b]),
    ]),
  );
}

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

/** Separate-plugin fixture exporting pure-Wasm `xmod_call(va: i32, cp: i32) -> i32`: matches `targetVa`, calls `c.cb(cp)` and returns 1, else returns 0. */
function xmodPluginFixture(targetVa: number): Uint8Array<ArrayBuffer> {
  const s32 = (v: number): number[] => {
    const out: number[] = [];
    for (;;) {
      const b = v & 127;
      v >>= 7;
      if ((v === 0 && !(b & 64)) || (v === -1 && b & 64)) {
        out.push(b);
        return out;
      }
      out.push(b | 128);
    }
  };
  const body = [
    0,
    0x20,
    0x00, // local.get 0 (va)
    0x41,
    ...s32(targetVa), // i32.const targetVa
    0x46, // i32.eq
    0x04,
    0x40, // if
    0x20,
    0x01, //   local.get 1 (cp)
    0x10,
    0x00, //   call 0 (c.cb)
    0x41,
    0x01, //   i32.const 1
    0x0f, //   return
    0x0b, // end
    0x41,
    0x00, // i32.const 0
    0x0b, // end
  ];
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...section(2, [1, ...str('c'), ...str('cb'), 0, 0]),
    ...section(3, [1, 1]),
    ...section(7, [1, ...str('xmod_call'), 0, 1]),
    ...section(10, [1, ...u32(body.length), ...body]),
  ]);
}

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

  // Worker #1 loads p1.dll -> Worker #2 sees it as pending (the check does not synchronize), then syncs and dispatches into its OWN instance exports
  expect(loader1.loadAt(16)).toBe(1);
  expect(loader1.hasPendingSync()).toBe(0);
  expect(loader2.hasPendingSync()).toBe(1);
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

it('a worker that does not receive a published plugin module in time compiles it itself after the wait', async () => {
  const p1 = xmodPluginFixture(0x5000);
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

  expect(loader1.loadAt(16)).toBe(1);
  expect(loader2.hasPendingSync()).toBe(1);
  await loader2.waitForPendingModules(10);
  expect(reads2).not.toHaveBeenCalled();
  expect(loader2.syncFromShared()).toBe(1);
  expect(reads2).toHaveBeenCalledTimes(1);
  expect((inst2.exports.call_xmod as (a: number, b: number, slot: number) => number)(0x5000, 1, 0)).toBe(1);
  expect(w2Hits).toBe(1);
});
