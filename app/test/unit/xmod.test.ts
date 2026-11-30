import { expect, it } from 'vitest';
import { installXmod, XmodLoader } from '../../src/engine/xmod.ts';
import { LazyFileFeed, LazyFileSource, makeLazyFileShared } from '../../src/engine/lazy-file.ts';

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

// Each defined function calls one import. The engine calls the lazy plugin,
// which calls back into the engine's wait function, which suspends asynchronously.
function fixture(imports: [string, string][], exports: [string, number][]): Uint8Array<ArrayBuffer> {
  const bodies = exports.flatMap(([, target]) => {
    const body = [0, 0x10, ...u32(target), 0x0b];
    return [...u32(body.length), ...body];
  });
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [...u32(imports.length), ...imports.flatMap(([m, n]) => [...str(m), ...str(n), 0, 0])]),
    ...section(3, [...u32(exports.length), ...exports.map(() => 0)]),
    ...section(7, [
      ...u32(exports.length),
      ...exports.flatMap(([name], i) => [...str(name), 0, ...u32(imports.length + i)]),
    ]),
    ...section(10, [...u32(exports.length), ...bodies]),
  ]);
}

it('resumes a lazy plugin call that suspends through an engine callback', async () => {
  const jspi = WebAssembly as typeof WebAssembly & {
    Suspending: new (fn: () => Promise<void>) => WebAssembly.ImportValue;
    promising: (fn: WebAssembly.ExportValue) => () => Promise<void>;
  };
  const plugin = fixture([['c', 'wait']], [['f_10', 0]]);
  const shared = makeLazyFileShared('demo.wasm', 'demo.wasm', plugin.length);
  new LazyFileFeed(shared).deliver(plugin);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/demo.dll\0'), 16);
  let engine: WebAssembly.Instance | null = null;
  const loader = new XmodLoader(
    '/data',
    [new LazyFileSource(shared)],
    () => engine?.exports ?? null,
    () => memory,
  );
  const events: string[] = [];
  const imports: WebAssembly.Imports = {
    env: {
      pause: new jspi.Suspending(async () => {
        events.push('suspend');
        await Promise.resolve();
        events.push('resume');
      }),
    },
  };
  const module = new WebAssembly.Module(
    fixture(
      [
        ['env', 'f_10'],
        ['env', 'pause'],
      ],
      [
        ['run', 0],
        ['wait', 1],
      ],
    ),
  );
  installXmod(imports, module, loader);
  engine = new WebAssembly.Instance(module, imports);
  expect(() => (engine!.exports.run as () => void)()).toThrow();
  expect(loader.loadAt(16)).toBe(1);
  expect(loader.loadAt(16)).toBe(1);
  await expect(jspi.promising(engine.exports.run)()).resolves.toBeUndefined();
  expect(events).toEqual(['suspend', 'resume']);
});

it('refuses an engine import name that is not ASCII (the forwarders are written as bytes of the names)', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const loader = new XmodLoader(
    '/data',
    [],
    () => ({}),
    () => memory,
  );
  const name = [...new TextEncoder().encode('f_é')];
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
      ...section(2, [1, ...str('env'), ...u32(name.length), ...name, 0, 0]),
    ]),
  );
  expect(() => installXmod({}, module, loader)).toThrow('not ASCII');
});

it('forwards slots beyond signed LEB boundaries in a large plugin', () => {
  const names = Array.from({ length: 8193 }, (_, i) => `f_${i.toString(16)}`);
  const plugin = fixture(
    [['c', 'mark']],
    names.map((name) => [name, 0]),
  );
  const shared = makeLazyFileShared('demo.wasm', 'demo.wasm', plugin.length);
  new LazyFileFeed(shared).deliver(plugin);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/demo.dll\0'), 16);
  let calls = 0;
  const loader = new XmodLoader(
    '/data',
    [new LazyFileSource(shared)],
    () => ({
      mark: () => {
        calls++;
      },
    }),
    () => memory,
  );
  const probes = [63, 64, 127, 8192];
  const module = new WebAssembly.Module(
    fixture(
      names.map((name) => ['env', name]),
      probes.map((i) => [`probe_${i}`, i]),
    ),
  );
  const imports: WebAssembly.Imports = {};
  installXmod(imports, module, loader);
  const engine = new WebAssembly.Instance(module, imports);
  loader.loadAt(16);
  for (const i of probes) (engine.exports[`probe_${i}`] as () => void)();
  expect(calls).toBe(probes.length);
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

it('dispatches across multiple xmod_call plugins with zero JS frames (JSPI-safe) and returns 0 on miss', async () => {
  const jspi = WebAssembly as typeof WebAssembly & {
    Suspending: new (fn: (cp: number) => Promise<void>) => WebAssembly.ImportValue;
    promising: (fn: WebAssembly.ExportValue) => (va: number, cp: number) => Promise<number>;
  };
  const p1 = xmodPluginFixture(0x1000);
  const p2 = xmodPluginFixture(0x2000);
  const s1 = makeLazyFileShared('p1.wasm', 'p1.wasm', p1.length);
  const s2 = makeLazyFileShared('p2.wasm', 'p2.wasm', p2.length);
  new LazyFileFeed(s1).deliver(p1);
  new LazyFileFeed(s2).deliver(p2);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p2.dll\0'), 64);
  let engine: WebAssembly.Instance | null = null;
  const loader = new XmodLoader(
    '/data',
    [new LazyFileSource(s1), new LazyFileSource(s2)],
    () => engine?.exports ?? null,
    () => memory,
  );
  const events: string[] = [];
  const engineBytes = new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0]),
    ...section(2, [2, ...str('env'), ...str('fle_xmod_dispatch_imp'), 0, 0, ...str('env'), ...str('pause'), 0, 1]),
    ...section(3, [2, 0, 1]),
    ...section(7, [2, ...str('call_xmod'), 0, 2, ...str('cb'), 0, 3]),
    ...section(10, [2, 8, 0, 0x20, 0, 0x20, 1, 0x10, 0, 0x0b, 6, 0, 0x20, 0, 0x10, 1, 0x0b]),
  ]);
  const imports: WebAssembly.Imports = {
    env: {
      fle_xmod_dispatch_imp: () => {
        throw new Error('emscripten stub must be replaced');
      },
      pause: new jspi.Suspending(async (cp: number) => {
        events.push(`suspend:${cp}`);
        await Promise.resolve();
        events.push(`resume:${cp}`);
      }),
    },
  };
  const mod = new WebAssembly.Module(engineBytes);
  installXmod(imports, mod, loader);
  engine = new WebAssembly.Instance(mod, imports);
  const callXmod = jspi.promising(engine.exports.call_xmod);
  expect(await callXmod(0x1000, 1)).toBe(0);
  expect(loader.loadAt(16)).toBe(1);
  expect(await callXmod(0x1000, 1)).toBe(1);
  expect(await callXmod(0x2000, 0)).toBe(0);
  expect(loader.loadAt(64)).toBe(1);
  expect(await callXmod(0x2000, 0)).toBe(1);
  expect(await callXmod(0x9999, 1)).toBe(0);
  expect(events).toEqual(['suspend:1', 'resume:1', 'suspend:0', 'resume:0']);
});

it('syncs loaded xmod plugins across workers via SharedArrayBuffer descriptor bound to each worker exports', () => {
  const p1 = xmodPluginFixture(0x3000);
  const s1 = makeLazyFileShared('p1.wasm', 'p1.wasm', p1.length);
  new LazyFileFeed(s1).deliver(p1);
  const memory = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode('/data/p1.dll\0'), 16);

  const engineBytes = new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0]),
    ...section(2, [2, ...str('env'), ...str('fle_xmod_dispatch_imp'), 0, 0, ...str('env'), ...str('cb_host'), 0, 1]),
    ...section(3, [2, 0, 1]),
    ...section(7, [2, ...str('call_xmod'), 0, 2, ...str('cb'), 0, 3]),
    ...section(10, [2, 8, 0, 0x20, 0, 0x20, 1, 0x10, 0, 0x0b, 6, 0, 0x20, 0, 0x10, 1, 0x0b]),
  ]);
  const mod = new WebAssembly.Module(engineBytes);

  // Worker #1
  let w1Hits = 0;
  let inst1: WebAssembly.Instance | null = null;
  const loader1 = new XmodLoader(
    '/data',
    [new LazyFileSource(s1)],
    () => inst1?.exports ?? null,
    () => memory,
  );
  const imp1: WebAssembly.Imports = {
    env: {
      fle_xmod_dispatch_imp: () => 0,
      cb_host: () => {
        w1Hits++;
      },
    },
  };
  installXmod(imp1, mod, loader1);
  inst1 = new WebAssembly.Instance(mod, imp1);

  // Worker #2 (OS pthread) created from shared sync descriptor
  let w2Hits = 0;
  let inst2: WebAssembly.Instance | null = null;
  const desc = loader1.getSyncDescriptor();
  const loader2 = new XmodLoader(
    desc.root,
    desc.lazy.map((l) => new LazyFileSource(l)),
    () => inst2?.exports ?? null,
    () => memory,
    desc.syncSab,
  );
  const imp2: WebAssembly.Imports = {
    env: {
      fle_xmod_dispatch_imp: () => 0,
      cb_host: () => {
        w2Hits++;
      },
    },
  };
  installXmod(imp2, mod, loader2);
  inst2 = new WebAssembly.Instance(mod, imp2);

  // Nothing loaded yet: syncFromShared is a 0-work no-op
  expect(loader2.syncFromShared()).toBe(0);
  expect((inst2.exports.call_xmod as (a: number, b: number) => number)(0x3000, 1)).toBe(0);

  // Worker #1 loads p1.dll -> Worker #2 syncs and dispatches into its OWN instance exports
  expect(loader1.loadAt(16)).toBe(1);
  expect(loader2.syncFromShared()).toBe(1);
  expect(loader2.syncFromShared()).toBe(0);
  expect((inst2.exports.call_xmod as (a: number, b: number) => number)(0x3000, 1)).toBe(1);
  expect(w1Hits).toBe(0);
  expect(w2Hits).toBe(1);
});

it('dispatches PE-mapped plugins in O(1) via 64 KiB page table without touching unrelated plugins', () => {
  // Probe fixture: calls c.probe(va) on every entry so we can verify O(1) routing never scans earlier plugins.
  function countingPlugin(targetVa: number): Uint8Array<ArrayBuffer> {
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
      0x00,
      0x10,
      0x00, // call c.probe(va)
      0x20,
      0x00,
      0x41,
      ...s32(targetVa),
      0x46,
      0x04,
      0x40,
      0x41,
      0x01,
      0x0f,
      0x0b,
      0x41,
      0x00,
      0x0b,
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
      ...section(2, [1, ...str('c'), ...str('probe'), 0, 0]),
      ...section(3, [1, 1]),
      ...section(7, [1, ...str('xmod_call'), 0, 1]),
      ...section(10, [1, ...u32(body.length), ...body]),
    ]);
  }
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

  const pA = countingPlugin(0x21234);
  const pB = countingPlugin(0x45678);
  const sA = makeLazyFileShared('a.20000.wasm', 'a.20000.wasm', pA.length);
  const sB = makeLazyFileShared('b.40000.wasm', 'b.40000.wasm', pB.length);
  new LazyFileFeed(sA).deliver(pA);
  new LazyFileFeed(sB).deliver(pB);

  const probed: number[] = [];
  const loader = new XmodLoader(
    '/data',
    [new LazyFileSource(sA), new LazyFileSource(sB)],
    () => ({
      probe: (va: number) => {
        probed.push(va);
      },
    }),
    () => memory,
  );
  const dispatch = loader.bindDispatch();
  expect(loader.loadAt(16)).toBe(1);
  expect(loader.loadAt(64)).toBe(1);

  expect(dispatch(0x45678, 1)).toBe(1);
  expect(probed).toEqual([0x45678]); // ONLY plugin B called — never scanned plugin A!
  probed.length = 0;

  expect(dispatch(0x21234, 0)).toBe(1);
  expect(probed).toEqual([0x21234]); // ONLY plugin A called
  probed.length = 0;

  expect(dispatch(0x10000, 1)).toBe(0); // unmapped page -> 0 calls
  expect(dispatch(0x50000, 1)).toBe(0); // unmapped page -> 0 calls
  expect(dispatch(0x80001000 | 0, 1)).toBe(0); // >= 2 GiB -> 0 calls
  expect(probed).toEqual([]);
});
