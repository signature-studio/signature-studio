// The engine calls each separate plugin's xmod_call through env.ss_xmod_table.
// On the guest's first LoadLibrary, ss_xmod_load reads the lazy wasm in place
// and instantiates it with the current engine instance's C exports.
import type { LazyFileMeta, LazyFileSource, LazyShared } from './lazy-file.ts';

/** a plugin module compiled on some worker, keyed by its lazy file index */
export interface CompiledXmodModule {
  lazyIdx: number;
  module: WebAssembly.Module;
}

/** the message that gives a compiled plugin module to another worker */
export interface XmodModuleMessage {
  t: 'xmod-module';
  lazyIdx: number;
  module: WebAssembly.Module;
}

/** what an OS worker needs to mirror the loaded xmod plugins: the lazy files' metadata, the shared state/byte block (no file data), and the modules already compiled */
export interface XmodSyncDescriptor {
  root: string;
  lazy: LazyFileMeta[];
  lazyShared: LazyShared | null;
  syncSab: SharedArrayBuffer;
  compiledModules: CompiledXmodModule[];
}

const XMOD_SYNC_WORDS = 1024;
/** how long a worker waits for a plugin module another worker is sending; after this it compiles the module itself */
const XMOD_WAIT_MS = 500;

export class XmodLoader {
  private dispatchTable: WebAssembly.Table | null = null;
  private readonly loaded = new Set<string>();
  private readonly root: string;
  private readonly lazy: LazyFileSource[];
  private readonly engineExports: () => Record<string, unknown> | null;
  private readonly memory: () => WebAssembly.Memory | null;
  private readonly syncSab: SharedArrayBuffer;
  private readonly syncView: Int32Array;
  private readonly compiled = new Map<number, WebAssembly.Module>();
  private readonly arrivals: Array<() => void> = [];
  private localSynced = 0;
  /** set by the owner to pass each module this loader compiles itself to the other workers */
  onModuleCompiled: ((lazyIdx: number, module: WebAssembly.Module) => void) | null = null;

  constructor(
    root: string,
    lazy: LazyFileSource[],
    engineExports: () => Record<string, unknown> | null,
    memory: () => WebAssembly.Memory | null,
    syncSab?: SharedArrayBuffer,
    compiledModules: ReadonlyArray<CompiledXmodModule> = [],
  ) {
    this.root = root;
    this.lazy = lazy;
    this.engineExports = engineExports;
    this.memory = memory;
    this.syncSab = syncSab ?? new SharedArrayBuffer(XMOD_SYNC_WORDS * 4);
    this.syncView = new Int32Array(this.syncSab);
    for (const { lazyIdx, module } of compiledModules) this.compiled.set(lazyIdx, module);
  }

  /** Shared descriptor handed to dedicated OS Web Worker pthreads so they can mirror every loaded xmod without compiling it again. */
  getSyncDescriptor(): XmodSyncDescriptor {
    return {
      root: this.root,
      lazy: this.lazy.map((f) => f.meta),
      lazyShared: this.lazy[0]?.shared ?? null,
      syncSab: this.syncSab,
      compiledModules: [...this.compiled].map(([lazyIdx, module]) => ({ lazyIdx, module })),
    };
  }

  /** Takes a plugin module that another worker compiled. false when this loader already has it (so it is not passed on again). */
  receiveCompiledModule(lazyIdx: number, module: WebAssembly.Module): boolean {
    if (this.compiled.has(lazyIdx)) return false;
    this.storeCompiled(lazyIdx, module);
    return true;
  }

  private storeCompiled(lazyIdx: number, module: WebAssembly.Module): void {
    this.compiled.set(lazyIdx, module);
    // a waiter that is done removes itself, so the loop runs over a copy
    for (const arrived of this.arrivals.slice()) arrived();
  }

  /** true while a plugin that another worker published is not compiled here yet */
  private hasMissingModules(): boolean {
    const count = Atomics.load(this.syncView, 0);
    for (let i = this.localSynced; i < count; i++) {
      const lazyIdx = Atomics.load(this.syncView, 1 + i);
      if (lazyIdx >= 0 && lazyIdx < this.lazy.length && !this.compiled.has(lazyIdx)) return true;
    }
    return false;
  }

  /** Resolves once the plugins that other workers published are compiled here, or after timeoutMs: syncFromShared then compiles any module that did not arrive. */
  waitForPendingModules(timeoutMs = XMOD_WAIT_MS): Promise<void> {
    if (!this.hasMissingModules()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onArrival = (): void => {
        if (!this.hasMissingModules()) finish();
      };
      const finish = (): void => {
        clearTimeout(timer);
        const at = this.arrivals.indexOf(onArrival);
        if (at >= 0) this.arrivals.splice(at, 1);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      this.arrivals.push(onArrival);
    });
  }

  private instantiateLazyIndex(lazyIdx: number): boolean {
    const src = this.lazy[lazyIdx];
    if (!src) return false;
    const wasmPath = `${this.root}/${src.path}`;
    if (this.loaded.has(wasmPath)) return false;
    const ex = this.engineExports();
    if (!ex) throw new Error('xmod: the engine has no exports yet');
    const table = this.dispatchTable;
    const { ss_xmod_pages: pages, ss_xmod_count: count, ss_xmod_unindexed: unindexed } = ex;
    if (
      !table ||
      !(pages instanceof WebAssembly.Memory) ||
      !(count instanceof WebAssembly.Global) ||
      !(unindexed instanceof WebAssembly.Global)
    )
      throw new Error('xmod: the engine has no dispatch state');

    let mod = this.compiled.get(lazyIdx);
    if (!mod) {
      const code = new Uint8Array(src.size);
      if (src.readInto(code, 0) !== src.size) throw new Error(`xmod: ${wasmPath} is shorter than its manifest size`);
      mod = new WebAssembly.Module(code);
      this.storeCompiled(lazyIdx, mod);
      this.onModuleCompiled?.(lazyIdx, mod);
    }
    const c: Record<string, unknown> = {};
    for (const i of WebAssembly.Module.imports(mod)) {
      if (i.module !== 'c')
        throw new Error(
          `xmod: ${wasmPath} imports ${i.module}.${i.name}; only the engine's exports (module c) are supplied`,
        );
      // the link wraps some imports (link.rsp --wrap): a reference to the name goes to its __wrap_ function, as in the engine
      const v = ex[i.name] ?? ex[`__wrap_${i.name}`];
      if (v === undefined) throw new Error(`xmod: ${wasmPath} imports c.${i.name}, which the engine does not export`);
      c[i.name] = v;
    }
    const inst = new WebAssembly.Instance(mod, { c } as WebAssembly.Imports);
    const xmodCall = inst.exports.xmod_call;
    if (typeof xmodCall !== 'function') throw new Error(`xmod: ${wasmPath} does not export xmod_call`);
    const idx = count.value as number;
    if (idx >= table.length) table.grow(Math.max(256, table.length));
    table.set(idx, xmodCall);
    count.value = idx + 1;
    const mem = this.memory();
    if (!mem || !this.indexPluginPages(wasmPath, idx, new Uint8Array(mem.buffer), new Uint16Array(pages.buffer))) {
      unindexed.value = (unindexed.value as number) + 1;
    }
    this.loaded.add(wasmPath);
    return true;
  }

  /** Synchronizes any xmod plugins loaded on Worker #1 since the last check (single relaxed atomic load on the fast path). */
  syncFromShared(): number {
    const count = Atomics.load(this.syncView, 0);
    if (count <= this.localSynced) return 0;
    let added = 0;
    while (this.localSynced < count) {
      const lazyIdx = Atomics.load(this.syncView, 1 + this.localSynced);
      this.localSynced++;
      if (lazyIdx >= 0 && lazyIdx < this.lazy.length && this.instantiateLazyIndex(lazyIdx)) {
        added++;
      }
    }
    return added;
  }

  /** 1 when a plugin loaded on another worker is not synchronized here yet (the non-suspending check before syncFromShared) */
  hasPendingSync(): number {
    return Atomics.load(this.syncView, 0) > this.localSynced ? 1 : 0;
  }

  /** Each worker imports its own initially empty plugin table (minimum declared in xmod.wat). */
  bindTable(): WebAssembly.Table {
    if (this.dispatchTable) throw new Error('xmod: engine dispatch is already bound');
    this.dispatchTable = new WebAssembly.Table({ element: 'anyfunc', initial: 512 });
    return this.dispatchTable;
  }

  private indexPluginPages(wasmPath: string, slot: number, bytes: Uint8Array, pageMap: Uint16Array): boolean {
    if (slot >= 0xfffe) return false;
    const m = /\.([0-9a-f]+)\.wasm$/i.exec(wasmPath);
    if (!m) return false;
    const base = parseInt(m[1]!, 16) >>> 0;
    if ((base & 0xffff) !== 0 || base + 0x100 > bytes.length) return false;
    if (bytes[base] !== 0x4d || bytes[base + 1] !== 0x5a) return false;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const lfanew = dv.getUint32(base + 0x3c, true);
    const pe = base + lfanew;
    if (lfanew > 0x1000 || pe + 24 + 60 > bytes.length) return false;
    if (dv.getUint32(pe, true) !== 0x00004550) return false;
    const sizeOfImage = dv.getUint32(pe + 24 + 56, true);
    const end = base + sizeOfImage;
    if (sizeOfImage === 0 || end > 0x80000000) return false;
    const loPage = base >>> 16;
    const hiPage = (end - 1) >>> 16;
    for (let p = loPage; p <= hiPage; p++) {
      if (pageMap[p] !== 0) return false;
    }
    const entry = slot + 1;
    for (let p = loPage; p <= hiPage; p++) pageMap[p] = entry;
    return true;
  }

  /** ss_xmod_load: the C string at ptr is the DLL's path. 1 when the separate module of that DLL is instantiated (now, or before), 0 when the DLL has none */
  loadAt(ptr: number): number {
    const mem = this.memory();
    const ex = this.engineExports();
    if (!mem || !ex) throw new Error('xmod: the engine has no memory or exports yet');
    const bytes = new Uint8Array(mem.buffer);
    ptr >>>= 0;
    const end = bytes.indexOf(0, ptr);
    if (end < 0) throw new Error(`xmod: no terminated module path at ${ptr}`);
    const dll = new TextDecoder().decode(bytes.slice(ptr, end));
    const wasmPath = dll.replace(/\.dll$/i, '.wasm');
    if (wasmPath === dll) return 0;
    const lazyIdx = this.lazy.findIndex((f) => `${this.root}/${f.path}` === wasmPath);
    if (lazyIdx < 0) return 0;
    if (this.loaded.has(wasmPath)) return 1;
    this.instantiateLazyIndex(lazyIdx);
    const count = Atomics.load(this.syncView, 0);
    if (count + 1 < XMOD_SYNC_WORDS) {
      Atomics.store(this.syncView, 1 + count, lazyIdx);
      Atomics.store(this.syncView, 0, count + 1);
      this.localSynced = Math.max(this.localSynced, count + 1);
    }
    return 1;
  }
}

export function installXmod(
  imports: WebAssembly.Imports,
  moduleImports: WebAssembly.ModuleImportDescriptor[],
  loader: XmodLoader,
): void {
  if (moduleImports.some((i) => i.module === 'env' && i.kind === 'table' && i.name === 'ss_xmod_table')) {
    (imports.env ??= {}).ss_xmod_table = loader.bindTable();
  }
}
