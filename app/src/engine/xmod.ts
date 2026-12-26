// The engine calls each separate plugin's xmod_call through env.ss_xmod_table.
// On the guest's first LoadLibrary, ss_xmod_load reads the lazy wasm in place
// and instantiates it with the current engine instance's C exports.
import { LazyDownloadError, type LazyFileMeta, type LazyFileSource, type LazyShared } from './lazy-file.ts';
import type { LazyTreeSync } from './lazy-tree.ts';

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

/** the message that tells the other workers that a compile claim was released (its worker ended while compiling), so that a waiting worker takes the file over */
export interface XmodReleasedMessage {
  t: 'xmod-released';
}

/** what an OS worker needs to mirror the loaded xmod plugins: the lazy files' metadata, the shared state/byte block (no file data), the modules already compiled, the worker's owner id, and the lazy install tree (decision 0314) when the bundle has one */
export interface XmodSyncDescriptor {
  root: string;
  lazy: LazyFileMeta[];
  lazyShared: LazyShared | null;
  syncSab: SharedArrayBuffer;
  compiledModules: CompiledXmodModule[];
  owner: number;
  vfs: LazyTreeSync | null;
}

/** a plugin file that this worker cannot load: its bytes are short, or its module does not match the engine (its imports or its exports). loadAt answers -1 for it. */
class XmodFileError extends Error {}

/** the faults that make a plugin file unloadable (its missing or broken content, its failed download): the file is skipped, and the guest sees it as missing (PIN-04). Any other error still throws. */
const isFileFault = (err: unknown): boolean =>
  err instanceof XmodFileError ||
  err instanceof LazyDownloadError ||
  err instanceof WebAssembly.CompileError ||
  err instanceof WebAssembly.LinkError ||
  err instanceof WebAssembly.RuntimeError;

const logFileFault = (wasmPath: string, err: unknown): void =>
  console.error(`xmod: ${wasmPath} is not loaded: ${(err as Error).message}`);

/** the engine's exports that a plugin module imports (module c), by name. A module that imports anything else, imports an export the engine does not have, or exports no xmod_call does not fit the engine: a file fault. */
function engineImports(mod: WebAssembly.Module, ex: Record<string, unknown>): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  for (const i of WebAssembly.Module.imports(mod)) {
    if (i.module !== 'c')
      throw new XmodFileError(
        `the module imports ${i.module}.${i.name}; only the engine's exports (module c) are supplied`,
      );
    // the link wraps some imports (link.rsp --wrap): a reference to the name goes to its __wrap_ function, as in the engine
    const v = ex[i.name] ?? ex[`__wrap_${i.name}`];
    if (v === undefined) throw new XmodFileError(`the module imports c.${i.name}, which the engine does not export`);
    c[i.name] = v;
  }
  if (!WebAssembly.Module.exports(mod).some((e) => e.name === 'xmod_call' && e.kind === 'function'))
    throw new XmodFileError('the module does not export xmod_call');
  return c;
}

const XMOD_SYNC_WORDS = 1024;
/** the owner counter word, placed after the list of loaded lazy indexes */
const XMOD_OWNER_WORD = XMOD_SYNC_WORDS;
/** the first per-file state word: the file's compile stage and its owner's id (see stateWord) */
const XMOD_STATE_BASE = XMOD_SYNC_WORDS + 1;

/** compile stages of a plugin file, in the low two bits of its state word */
const STAGE_IDLE = 0;
const STAGE_COMPILING = 1;
const STAGE_COMPILED = 2;
const STAGE_FAILED = 3;
const STAGE_BITS = 2;
const STAGE_MASK = (1 << STAGE_BITS) - 1;

export class XmodLoader {
  private dispatchTable: WebAssembly.Table | null = null;
  private readonly loaded = new Set<string>();
  private readonly root: string;
  private readonly lazy: LazyFileSource[];
  private readonly engineExports: () => Record<string, unknown> | null;
  private readonly memory: () => WebAssembly.Memory | null;
  private readonly syncSab: SharedArrayBuffer;
  private readonly syncView: Int32Array;
  private readonly owner: number;
  private readonly vfs: LazyTreeSync | null;
  private readonly compiled = new Map<number, WebAssembly.Module>();
  /** plugins that another worker compiles or has compiled, and that this worker has not instantiated yet: the next sync instantiates them */
  private readonly deferred = new Set<number>();
  /** deferred plugins that this worker compiles itself, because it cannot wait for them (no JSPI) */
  private readonly forced = new Set<number>();
  private readonly arrivals: Array<() => void> = [];
  private localSynced = 0;
  /** set by the owner to pass each module this loader compiles itself to the other workers */
  onModuleCompiled: ((lazyIdx: number, module: WebAssembly.Module) => void) | null = null;
  /** set by the owner to tell the other workers that its compile failed (the claim ended without a module), so that they take the file over */
  onClaimFailed: (() => void) | null = null;

  constructor(
    root: string,
    lazy: LazyFileSource[],
    engineExports: () => Record<string, unknown> | null,
    memory: () => WebAssembly.Memory | null,
    syncSab?: SharedArrayBuffer,
    compiledModules: ReadonlyArray<CompiledXmodModule> = [],
    owner?: number,
    vfs: LazyTreeSync | null = null,
  ) {
    this.root = root;
    this.lazy = lazy;
    this.vfs = vfs;
    this.engineExports = engineExports;
    this.memory = memory;
    this.syncSab = syncSab ?? new SharedArrayBuffer((XMOD_STATE_BASE + lazy.length) * 4);
    this.syncView = new Int32Array(this.syncSab);
    this.owner = owner ?? this.allocateOwner();
    for (const { lazyIdx, module } of compiledModules) this.compiled.set(lazyIdx, module);
  }

  /** Shared descriptor handed to dedicated OS Web Worker pthreads so they can mirror every loaded xmod without compiling it again. Each descriptor carries a new owner id for the worker it is given to. */
  getSyncDescriptor(): XmodSyncDescriptor {
    return {
      root: this.root,
      lazy: this.lazy.map((f) => f.meta),
      lazyShared: this.lazy[0]?.shared ?? null,
      syncSab: this.syncSab,
      compiledModules: [...this.compiled].map(([lazyIdx, module]) => ({ lazyIdx, module })),
      owner: this.allocateOwner(),
      // the descriptor is posted to the OS workers: the tree's client (it holds a function) stays in this thread, and each worker makes its own
      vfs: this.vfs ? { root: this.vfs.root, index: this.vfs.index, shared: this.vfs.shared } : null,
    };
  }

  private allocateOwner(): number {
    return Atomics.add(this.syncView, XMOD_OWNER_WORD, 1) + 1;
  }

  private hasState(lazyIdx: number): boolean {
    return lazyIdx >= 0 && lazyIdx < this.lazy.length && XMOD_STATE_BASE + lazyIdx < this.syncView.length;
  }

  private stateWord(stage: number): number {
    return (this.owner << STAGE_BITS) | stage;
  }

  /** The compile stage of a plugin file as the workers share it: idle, compiling, compiled (its module is on its way to the other workers), or failed. */
  stageOf(lazyIdx: number): number {
    return this.hasState(lazyIdx) ? Atomics.load(this.syncView, XMOD_STATE_BASE + lazyIdx) & STAGE_MASK : STAGE_IDLE;
  }

  /**
   * Returns the compile claims of an owner that ended (an OS Worker that failed or was terminated) to idle, and wakes the waiters, so that a
   * waiting worker takes such a file over. A compiled file counts too while this loader does not hold its module: the module was lost on the
   * way from the ended owner. Returns how many claims were released.
   */
  releaseOwner(owner: number): number {
    let released = 0;
    for (let lazyIdx = 0; lazyIdx < this.lazy.length && this.hasState(lazyIdx); lazyIdx++) {
      const at = XMOD_STATE_BASE + lazyIdx;
      const was = Atomics.load(this.syncView, at);
      const stage = was & STAGE_MASK;
      const lost = stage === STAGE_COMPILING || (stage === STAGE_COMPILED && !this.compiled.has(lazyIdx));
      if (lost && was >>> STAGE_BITS === owner && Atomics.compareExchange(this.syncView, at, was, STAGE_IDLE) === was)
        released++;
    }
    if (released > 0) this.wake();
    return released;
  }

  /** Wakes the waiters, which check again which plugins are still missing: a module arrived, or a compile claim was released. */
  wake(): void {
    // a waiter that is done removes itself, so the loop runs over a copy
    for (const arrived of this.arrivals.slice()) arrived();
  }

  /** Takes a plugin module that another worker compiled. false when this loader already has it (so it is not passed on again). */
  receiveCompiledModule(lazyIdx: number, module: WebAssembly.Module): boolean {
    if (this.compiled.has(lazyIdx)) return false;
    this.storeCompiled(lazyIdx, module);
    return true;
  }

  private storeCompiled(lazyIdx: number, module: WebAssembly.Module): void {
    this.compiled.set(lazyIdx, module);
    this.wake();
  }

  /**
   * The plugin files this worker waits for: published by another worker or deferred here, not compiled here, and in flight (being compiled
   * or compiled by another worker). An idle or failed file has no compile to wait for: its sync claims and compiles it.
   */
  private missingModules(): number[] {
    const count = Atomics.load(this.syncView, 0);
    const wanted = new Set(this.deferred);
    for (let i = this.localSynced; i < count; i++) wanted.add(Atomics.load(this.syncView, 1 + i));
    const missing: number[] = [];
    for (const lazyIdx of wanted) {
      if (lazyIdx < 0 || lazyIdx >= this.lazy.length || this.compiled.has(lazyIdx)) continue;
      const stage = this.stageOf(lazyIdx);
      if (stage === STAGE_COMPILING || stage === STAGE_COMPILED) missing.push(lazyIdx);
    }
    return missing;
  }

  /**
   * Resolves once the plugin modules this worker waits for have arrived, or their compile claim ended (released by an owner that ended, or
   * failed): the sync then takes the file over. There is no timer: a compile in flight is never abandoned while its worker lives, so a module
   * delayed by CPU load is awaited and compiled only once, by the worker that claimed it.
   */
  waitForPendingModules(): Promise<void> {
    if (this.missingModules().length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onArrival = (): void => {
        if (this.missingModules().length === 0) finish();
      };
      const finish = (): void => {
        const at = this.arrivals.indexOf(onArrival);
        if (at >= 0) this.arrivals.splice(at, 1);
        resolve();
      };
      this.arrivals.push(onArrival);
    });
  }

  /** Ends the wait for the plugin modules still missing here: the next sync compiles them itself. Used only when the guest cannot suspend to wait (no JSPI). */
  forceMissing(): void {
    for (const lazyIdx of this.missingModules()) this.forced.add(lazyIdx);
  }

  /** Claims the compile of a plugin file for this worker: its stage goes from idle (or failed) to compiling. false when another worker is compiling the file or has compiled it, so its module comes from that worker. */
  private claim(lazyIdx: number): boolean {
    if (!this.hasState(lazyIdx)) return true;
    const at = XMOD_STATE_BASE + lazyIdx;
    for (;;) {
      const was = Atomics.load(this.syncView, at);
      const stage = was & STAGE_MASK;
      if (stage === STAGE_COMPILING || stage === STAGE_COMPILED) return false;
      if (Atomics.compareExchange(this.syncView, at, was, this.stateWord(STAGE_COMPILING)) === was) return true;
    }
  }

  /** Compiles a plugin file and records the stage in its shared state word when this worker claimed it: compiled (the module goes to the other workers) or failed (the waiters take the file over). The module is checked against the engine before it is recorded or passed on, so a module that does not fit is never sent to the other workers. */
  private compileFile(
    lazyIdx: number,
    src: LazyFileSource,
    claimed: boolean,
    ex: Record<string, unknown>,
  ): WebAssembly.Module {
    const at = XMOD_STATE_BASE + lazyIdx;
    const tracked = claimed && this.hasState(lazyIdx);
    let mod: WebAssembly.Module;
    try {
      const code = new Uint8Array(src.size);
      if (src.readInto(code, 0) !== src.size) throw new XmodFileError('the file is shorter than its manifest size');
      mod = new WebAssembly.Module(code);
      engineImports(mod, ex);
    } catch (err) {
      if (tracked) {
        Atomics.store(this.syncView, at, this.stateWord(STAGE_FAILED));
        this.wake();
        this.onClaimFailed?.();
      }
      throw err;
    }
    if (tracked) Atomics.store(this.syncView, at, this.stateWord(STAGE_COMPILED));
    this.storeCompiled(lazyIdx, mod);
    this.onModuleCompiled?.(lazyIdx, mod);
    return mod;
  }

  /** The module of a plugin file for this worker: one it holds, one it compiles as the claimant, or one it compiles when it cannot wait (forced). undefined while another worker holds the file, so that its module is awaited. */
  private moduleFor(lazyIdx: number, src: LazyFileSource, ex: Record<string, unknown>): WebAssembly.Module | undefined {
    const have = this.compiled.get(lazyIdx);
    if (have) return have;
    if (this.claim(lazyIdx)) return this.compileFile(lazyIdx, src, true, ex);
    if (this.forced.has(lazyIdx)) return this.compileFile(lazyIdx, src, false, ex);
    return undefined;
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

    const mod = this.moduleFor(lazyIdx, src, ex);
    if (!mod) {
      this.deferred.add(lazyIdx);
      return false;
    }
    this.deferred.delete(lazyIdx);
    this.forced.delete(lazyIdx);
    const inst = new WebAssembly.Instance(mod, { c: engineImports(mod, ex) } as WebAssembly.Imports);
    const xmodCall = inst.exports.xmod_call;
    if (typeof xmodCall !== 'function') throw new XmodFileError('the module does not export xmod_call');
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

  /** instantiateLazyIndex for the sync, which the guest's dispatch runs: a file fault is logged and the file is skipped, so that a plugin another worker loaded cannot end the dispatch (PIN-04) */
  private syncLazyIndex(lazyIdx: number): boolean {
    try {
      return this.instantiateLazyIndex(lazyIdx);
    } catch (err) {
      if (!isFileFault(err)) throw err;
      logFileFault(`${this.root}/${this.lazy[lazyIdx]!.path}`, err);
      return false;
    }
  }

  /** Synchronizes any xmod plugins loaded on another worker since the last check, and any deferred one whose module has arrived (single relaxed atomic load on the fast path). */
  syncFromShared(): number {
    const count = Atomics.load(this.syncView, 0);
    if (count <= this.localSynced && this.deferred.size === 0) return 0;
    let added = 0;
    const pending = Array.from(this.deferred);
    for (const lazyIdx of pending) {
      this.deferred.delete(lazyIdx);
      if (this.syncLazyIndex(lazyIdx)) added++;
    }
    while (this.localSynced < count) {
      const lazyIdx = Atomics.load(this.syncView, 1 + this.localSynced);
      this.localSynced++;
      if (lazyIdx >= 0 && lazyIdx < this.lazy.length && this.syncLazyIndex(lazyIdx)) {
        added++;
      }
    }
    return added;
  }

  /** 1 when a plugin loaded on another worker is not synchronized here yet (the non-suspending check before syncFromShared) */
  hasPendingSync(): number {
    return Atomics.load(this.syncView, 0) > this.localSynced || this.deferred.size > 0 ? 1 : 0;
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

  /**
   * ss_xmod_load: the C string at ptr is the DLL's path. 1 when the separate module of that DLL is instantiated (now, before, or once the module that another worker compiles arrives), 0 when the DLL has none.
   * -1 when the module file is short, its download failed, it does not compile, or it does not match the engine's imports and exports: it is logged and not loaded, so the guest's load answers not found (PIN-04).
   */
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
    if (this.loaded.has(wasmPath) || this.deferred.has(lazyIdx)) return 1;
    try {
      this.instantiateLazyIndex(lazyIdx);
    } catch (err) {
      if (!isFileFault(err)) throw err;
      logFileFault(wasmPath, err);
      return -1;
    }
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
