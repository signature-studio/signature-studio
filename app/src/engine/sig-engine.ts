// Adapter for the lifted Signature Studio WebAssembly engine (Project Crucible M2: zero Emscripten glue).
// Instantiates the compiled WebAssembly.Module directly through WasmRuntime (app/src/engine/wasm-runtime.ts):
//   1. validates the manifest's hostFilesAbi and checks unsupportedImports(module);
//   2. mounts the seed pack, DLL pack, and lazy files into HostFiles under `root`;
//   3. creates WebAssembly.Memory directly (shared, 1,347,420,160 B initial / 4 GiB max) with zero 0x0 stack-cookie scribble;
//   4. wires all env.* / wasi_snapshot_preview1.* / xmod / JSPI imports and calls __wasm_call_ctors + __main_argc_argv.
// Display: the runtime composes the windows into one picture (ss_desk_compose / ss_desk_scene) and the render Worker draws it.

import type { EngineOptions, Manifest } from '../bundle/manifest.ts';
import { type AppView, readAppView } from './appview.ts';
import { type CursorPictureRead, readCursorPicture } from './cursor-picture.ts';
import type { DeskApi } from './desk.ts';
import {
  type ByteSource,
  HostFiles,
  type HostFileStats,
  type HostPack,
  isSupportedHostFilesAbi,
  SUPPORTED_HOST_FILES_ABI,
  unsupportedImports,
} from './hostfiles.ts';
import type { EngineInput } from './idle-driver.ts';
import type { LazyFileSource } from './lazy-file.ts';
import { mountLazyTree, type LazyTreeSync } from './lazy-tree.ts';
import type { ChunkClient } from './chunk-io.ts';
import type { DetachedWindowInfo } from './detached-report.ts';
import type { SavedRecords } from './regstore.ts';
import type { OpfsUserFiles } from './opfs-stream.ts';
import { directEntry, hasJspi } from './jspi.ts';
import { WasmRuntime, type WasmMemoryOptions } from './wasm-runtime.ts';
import { XmodLoader } from './xmod.ts';

/** decision 0234: TextDecoder and Blob refuse a view of a SharedArrayBuffer (Chrome 156, Firefox 158); a view of a shared memory is copied first (nothing happens for an ordinary memory) */
export function unshared<T extends Uint8Array>(v: T): T {
  return typeof SharedArrayBuffer !== 'undefined' && v.buffer instanceof SharedArrayBuffer ? (v.slice() as T) : v;
}

export interface EngineHost {
  /** a named instant of the start-up (wasm_instantiated, files_ready, main_start, idle, exit ...) */
  mark(name: string, detail?: Record<string, unknown>): void;
  stdout(line: string): void;
  stderr(line: string): void;
  log(level: 'info' | 'warn' | 'error', text: string): void;
  idle(n: number, nowTicks: number, nextTicks: number): void;
  progress?(entries: number): void;
  /** L-129: a guest thread failed (the engine goes on without it); absent = nobody to tell */
  threadFailed?(tid: number, message: string): void;
  /** decision 0193: absent = the engine's file dialogs are cancelled at once (nobody to ask) */
  fileDlg?(id: number, request: unknown): void;
  /** #1389: the text of the engine's Copy; the operating system's clipboard text is asked by clipRead(id) and answered with answerClipRead */
  clipWrite?(text: string): void;
  /** the engine's Copy of a bitmap (SetClipboardData, CF_DIB), made a PNG by the engine; the page writes the PNG to the operating system's clipboard */
  clipWritePng?(png: Uint8Array): void;
  clipRead?(id: number): void;
  /** #1406: a question about the formats (whether the clipboard holds text); answered with answerClipProbe */
  clipProbe?(id: number): void;
  /** the engine's Paste of a bitmap (CF_DIB) asks for the operating system's image; answered with answerClipReadPng */
  clipReadPng?(id: number): void;
  /** the engine asks whether the operating system's clipboard holds an image; answered with answerClipProbe */
  clipProbePng?(id: number): void;
  /** AUD-01: the number of MIDI ports the page has connected (dir 0 inputs, 1 outputs); absent = zero devices */
  midiPortCount?(dir: number): number;
  /** AUD-01: the token of the port at this index of the list of dir (0 when none); a guest handle keeps it */
  midiPort?(dir: number, index: number): number;
  /** AUD-01: the name the page gives the port at this index of dir (empty when it has none; the guest then shows "Web MIDI n") */
  midiPortName?(dir: number, index: number): string;
  /** AUD-01: the bytes of one message that the guest sends to the output port with this token */
  midiSend?(token: number, bytes: Uint8Array): void;
  /** AUD-01: the messages of the inputs the page has received and the engine has not taken yet (at most max): the port token and the packed message */
  midiTake?(max: number): { token: number; msg: number }[];
  /** AUD-01: the page's MIDI ports as the OS pthreads read them (midi-ports.ts); absent = a pthread sees zero devices */
  midiTable?: SharedArrayBuffer;
  /** decision 0280: scheduler-point input ring polling; absent = input is taken at idle only */
  inputPoll?(ptr: number, max: number): number;
  inputDone?(ptr: number, n: number): void;
  /** Issue #1578: a slice end of the engine inside a callback offers the desk's compose */
  deskPoll?(): void;
  /** Issue #1383: the page's keeping of the registry's HKCU tree (regstore.ts): the saved records (null: none), and the change of one record; absent = nothing is kept */
  regSaved?(): SavedRecords | null;
  userFiles?: OpfsUserFiles;
  storageFault?(message: string): void;
  fileDlgOpened?(path: string): void;
  /** WEB-05: the engine read the project that an Open answer opened (its first read) */
  projectLoaded?(dialogId: number): void;
  /** Issue #1816: the saved records have been replayed (the guest has its copy, or the engine reached its first idle): the page lets them go */
  regSavedDone?(): void;
  regPut?(record: Uint8Array): void;
  /** M3-B: wake the idle Worker #1 when a dedicated OS Web Worker signals an event, posts a message, or exits */
  onOsWake?(): void;
}

export type EngineExit =
  | { kind: 'exit'; code: number }
  | { kind: 'returned'; code: number | null }
  | { kind: 'trap'; message: string };

export interface EngineAssets {
  module: WebAssembly.Module;
  seed: HostPack;
  dll: HostPack;
  /** Issue #1314: the lazy files of the manifest (their bytes may still be on their way; lazy-file.ts). Each is a host file under the root for the whole run. */
  lazy?: LazyFileSource[];
  /** Decision 0314: the lazy install tree of the bundle (lazy-tree.ts): its index, the channel's shared block, and this thread's client of the channel */
  vfs?: (LazyTreeSync & { client: ChunkClient }) | null;
  /** Optional WebAssembly.Memory sizing override (primarily for synthetic unit tests). */
  memoryOptions?: WasmMemoryOptions;
}

export class SigEngine {
  readonly options: EngineOptions;
  memory: WebAssembly.Memory | null = null;
  instance: WebAssembly.Instance | null = null;
  readonly hostFiles: HostFiles;
  readonly runtime: WasmRuntime;
  private readonly assets: EngineAssets;
  private readonly host: EngineHost;
  private exitCode: number | null = null;
  private idleSince: number | null = null;
  private onExitHook: ((code: number, fatal?: string) => void) | null = null;
  /** #1347: the window-API trace as last asked (windowApiTrace); the start applies it */
  private traceOn = false;

  private constructor(manifest: Manifest, assets: EngineAssets, host: EngineHost) {
    this.options = manifest.engine.options as unknown as EngineOptions;
    this.assets = assets;
    this.host = host;
    const root = this.options.root;
    const hostFiles = new HostFiles(() => this.memory);
    this.hostFiles = hostFiles;
    // Separate plugins are loaded via ss_js_xmod_load and called through env.ss_xmod_table.
    const xmod = new XmodLoader(
      root,
      assets.lazy ?? [],
      () => (this.instance?.exports ?? null) as Record<string, unknown> | null,
      () => this.memory,
      undefined,
      [],
      undefined,
      assets.vfs ?? null,
    );
    this.runtime = new WasmRuntime({
      args: [...manifest.engine.args],
      env: { ...manifest.engine.env },
      hostFiles,
      xmod,
      stdout: (line) => host.stdout(line),
      stderr: (line) => host.stderr(line),
      log: (level, text) => host.log(level, text),
      onExit: (code, fatal) => {
        this.exitCode = code;
        host.mark('exit', { code });
        this.onExitHook?.(code, fatal);
      },
      onRuntimeInitialized: () => host.mark('main_start'),
      onIdle: (n, now, next) => {
        this.idleSince = performance.now();
        if (n === 1) {
          host.mark('idle', { n, now, next, hostFiles: { ...hostFiles.stats } });
          hostFiles.release();
          host.mark('host_files_released', { ...hostFiles.stats });
          host.regSavedDone?.(); // the start-up replay is over whether or not the guest asked for the saved records
        }
        host.idle(n, now, next);
      },
      onThreadFailed: (idx, _e, msg) => {
        host.stderr(`[js] ${msg} (guest thread ${idx})`);
        host.threadFailed?.(idx, msg);
      },
      ...(host.onOsWake ? { onOsWake: () => host.onOsWake?.() } : {}),
      ...(host.progress ? { onProgress: (n: number) => host.progress?.(n) } : {}),
      ...(host.deskPoll ? { onDeskPoll: () => host.deskPoll?.() } : {}),
      ...(host.inputPoll ? { inputPoll: (ptr: number, max: number) => host.inputPoll?.(ptr, max) ?? 0 } : {}),
      ...(host.inputDone ? { inputDone: (ptr: number, n: number) => host.inputDone?.(ptr, n) } : {}),
      ...(host.regSaved ? { regSaved: () => host.regSaved?.() ?? null } : {}),
      ...(host.userFiles ? { userFiles: host.userFiles } : {}),
      ...(host.storageFault ? { storageFault: (message: string) => host.storageFault?.(message) } : {}),
      ...(host.fileDlgOpened ? { fileDlgOpened: (path: string) => host.fileDlgOpened?.(path) } : {}),
      ...(host.projectLoaded ? { projectLoaded: (dialogId) => host.projectLoaded?.(dialogId) } : {}),
      ...(host.regSavedDone ? { regSavedCopied: () => host.regSavedDone?.() } : {}),
      ...(host.regPut ? { regPut: (record: Uint8Array) => host.regPut?.(record) } : {}),
      ...(host.fileDlg ? { fileDlg: (id: number, request: unknown) => host.fileDlg?.(id, request) } : {}),
      ...(host.clipWrite ? { clipWrite: (text: string) => host.clipWrite?.(text) } : {}),
      ...(host.clipWritePng ? { clipWritePng: (png: Uint8Array) => host.clipWritePng?.(png) } : {}),
      ...(host.clipRead ? { clipRead: (id: number) => host.clipRead?.(id) } : {}),
      ...(host.clipProbe ? { clipProbe: (id: number) => host.clipProbe?.(id) } : {}),
      ...(host.clipReadPng ? { clipReadPng: (id: number) => host.clipReadPng?.(id) } : {}),
      ...(host.clipProbePng ? { clipProbePng: (id: number) => host.clipProbePng?.(id) } : {}),
      ...(host.midiPortCount ? { midiPortCount: (dir: number) => host.midiPortCount?.(dir) ?? 0 } : {}),
      ...(host.midiPort ? { midiPort: (dir: number, index: number) => host.midiPort?.(dir, index) ?? 0 } : {}),
      ...(host.midiPortName
        ? { midiPortName: (dir: number, index: number) => host.midiPortName?.(dir, index) ?? '' }
        : {}),
      ...(host.midiSend ? { midiSend: (token: number, bytes: Uint8Array) => host.midiSend?.(token, bytes) } : {}),
      ...(host.midiTake ? { midiTake: (max: number) => host.midiTake?.(max) ?? [] } : {}),
      ...(host.midiTable ? { midiTable: host.midiTable } : {}),
      ...(assets.memoryOptions ? { memoryOptions: assets.memoryOptions } : {}),
    });
  }

  /** Validates the bundle ABI & WASM imports and builds the direct WasmRuntime; nothing of the engine runs yet. */
  static async create(manifest: Manifest, assets: EngineAssets, host: EngineHost): Promise<SigEngine> {
    const o = manifest.engine.options as unknown as EngineOptions;
    const abi = o.hostFilesAbi;
    if (!isSupportedHostFilesAbi(abi)) {
      throw new Error(
        `This bundle's engine was linked by ${abi || 'an unknown ABI'}; the page's file calls (src/engine/hostfiles.ts) are written for ${SUPPORTED_HOST_FILES_ABI.join(', ')}. Rebuild the bundle or update hostfiles.ts.`,
      );
    }
    const bad = unsupportedImports(assets.module);
    if (bad.length) {
      throw new Error(
        `The engine wasm imports ${bad.join(', ')} from the system-call layer; src/engine/hostfiles.ts neither implements nor knows these to be harmless (it implements the read-only file calls only).`,
      );
    }
    return new SigEngine(manifest, assets, host);
  }

  /** what the engine has asked of the host files so far */
  get hostFileStats(): HostFileStats {
    return { ...this.hostFiles.stats };
  }

  get canSuspend(): boolean {
    return hasJspi();
  }

  /** the engine's exports for input (lift/harness/sigengine_idle.c) as a typed object, or null when the wasm does not export them (the idle scheduler is not linked in) */
  get inputApi(): EngineInput | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (
      !ex ||
      typeof ex.ss_g3_mouse !== 'function' ||
      typeof ex.ss_g3_key !== 'function' ||
      typeof ex.ss_g3_clock_to !== 'function' ||
      typeof ex.ss_g3_text !== 'function'
    )
      return null;
    const mouse = ex.ss_g3_mouse as (a: number, b: number, c: number, d: number) => number;
    const key = ex.ss_g3_key as (a: number, b: number, c: number, d: number) => number;
    const clk = ex.ss_g3_clock_to as (t: number) => void;
    const text = ex.ss_g3_text as (op: number, unit: number, first: number) => number;
    const display =
      typeof ex.ss_g3_display === 'function' ? (ex.ss_g3_display as (w: number, h: number) => number) : null;
    const syscmd =
      typeof ex.ss_g3_taskbar_iconic === 'function' && typeof ex.ss_g3_taskbar_syscommand === 'function'
        ? (ex.ss_g3_taskbar_syscommand as (lid: number, cmd: number) => number)
        : null;
    const hz = typeof ex.ss_g3_hz === 'function' ? (ex.ss_g3_hz as (hz: number) => number) : null;
    const detached = ex.ss_g3_detached_input as (hwnd: number, kind: number, a: number, b: number, c: number) => number;
    return {
      mouse: (k, x, y, d) => directEntry('ss_g3_mouse', () => mouse(k, x, y, d)),
      key: (k, vk, sc, e) => directEntry('ss_g3_key', () => key(k, vk, sc, e)),
      detached: (ev) => directEntry('ss_g3_detached_input', () => detached(ev.hwnd, ev.kind, ev.a, ev.b, ev.c)),
      clockTo: (t) => directEntry('ss_g3_clock_to', () => clk(t)),
      ...(display ? { display: (w: number, h: number) => directEntry('ss_g3_display', () => display(w, h)) } : {}),
      ...(syscmd
        ? { syscommand: (lid: number, cmd: number) => directEntry('ss_g3_taskbar_syscommand', () => syscmd(lid, cmd)) }
        : {}),
      ...(hz ? { hz: (v: number) => directEntry('ss_g3_hz', () => hz(v)) } : {}),
      text: (ev) => directEntry('ss_g3_text', () => text(ev.op, ev.unit, ev.first ? 1 : 0)),
    };
  }

  /** Issue #1402 (lift/harness/sigengine_idle.c ss_g3_dwm_count): the number of DwmFlush calls so far, or null when the wasm has no such export. Read at each idle (the rate the guest is paced at, as the page sees it). */
  dwmFlushes(): number | null {
    const f = (this.instance?.exports as Record<string, unknown> | undefined)?.ss_g3_dwm_count;
    if (typeof f !== 'function') return null;
    return (f as () => number)();
  }

  /** Issue #1548 (lift/harness/sigengine_idle.c ss_g3_wrote_count): the number of writes to the windows' surfaces so far, or null when the wasm lacks the export. Read at the first idle (start_counts). */
  deskWrites(): number | null {
    const f = (this.instance?.exports as Record<string, unknown> | undefined)?.ss_g3_wrote_count;
    if (typeof f !== 'function') return null;
    return (f as () => number)();
  }

  /** Issue #1548 (lift/harness/sigengine_idle.c ss_g3_write_site): the first writes to the windows' surfaces, each with the window procedure, the message and the API of the dispatch that made it, the guest's return address of that API, and the window (a record of 56 bytes: proc, ret, lid, msg, api). null when the wasm lacks the exports. */
  deskWriteSites(): Array<{ proc: number; ret: number; lid: number; msg: number; api: string }> | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    const count = ex?.ss_g3_write_sites,
      at = ex?.ss_g3_write_site;
    if (typeof count !== 'function' || typeof at !== 'function' || !this.memory) return null;
    const buf = this.memory.buffer;
    const out: Array<{ proc: number; ret: number; lid: number; msg: number; api: string }> = [];
    for (let i = 0, n = (count as () => number)(); i < n; i++) {
      const p = (at as (i: number) => number)(i) >>> 0;
      if (!p) break;
      const dv = new DataView(buf, p, 56);
      const name = new Uint8Array(buf, p + 24, 32);
      let api = '';
      for (let k = 0; k < 32 && name[k] !== 0; k++) api += String.fromCharCode(name[k] ?? 0); // not TextDecoder: the memory is shared, and TextDecoder refuses a shared view
      out.push({
        proc: Number(dv.getBigUint64(0, true)),
        ret: Number(dv.getBigUint64(8, true)),
        lid: dv.getUint32(16, true),
        msg: dv.getUint32(20, true),
        api,
      });
    }
    return out;
  }

  /**
   * Decision 0272 (lift/harness/sigengine_idle.c, decision 0267): the number of the first window that is minimized and has a taskbar button (0: none), or null when the wasm lacks the taskbar entry
   * (a bundle built before decision 0267: the page then shows nothing). Both exports are needed: a button that cannot act is not shown.
   */
  taskbarIconic(): number | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_g3_taskbar_iconic !== 'function' || typeof ex.ss_g3_taskbar_syscommand !== 'function')
      return null;
    return (ex.ss_g3_taskbar_iconic as () => number)() >>> 0;
  }

  /** Issue #1597 (lift/harness/sigengine_idle.c ss_g3_detached_scan / ss_g3_detached_table): the visible guest windows taken off their parent, in creation order. The window table is scanned once per call. */
  detachedWindows(): DetachedWindowInfo[] {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || !this.memory) throw new Error('the engine has no instance (detachedWindows)');
    // Detached-window reporting requires both exports.
    if (typeof ex.ss_g3_detached_scan !== 'function' || typeof ex.ss_g3_detached_table !== 'function') return [];
    const n = (ex.ss_g3_detached_scan as () => number)() >>> 0;
    if (n === 0) return [];
    const at = (ex.ss_g3_detached_table as () => number)() >>> 0;
    const words = new Int32Array(this.memory.buffer, at, n * 7);
    const out: DetachedWindowInfo[] = [];
    for (let i = 0; i < n * 7; i += 7)
      out.push({
        lid: words[i]! >>> 0,
        hwnd: words[i + 1]! >>> 0,
        x: words[i + 2]!,
        y: words[i + 3]!,
        w: words[i + 4]!,
        h: words[i + 5]!,
        visible: words[i + 6] !== 0,
      });
    return out;
  }

  /** Issue #1385 (lift/harness/sigengine_idle.c ss_g3_main_window): the lid of the FL Studio main window (0: none), or null when the wasm has no such export */
  mainWindow(): number | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_g3_main_window !== 'function') return null;
    return (ex.ss_g3_main_window as () => number)() >>> 0;
  }

  /** C-6 (#1310, a test aid): the engine's window-API trace on or off (ss_g3_window_api_trace, lift/harness/sigengine_idle.c); false when the wasm has no such export */
  windowApiTrace(on: boolean): boolean {
    this.traceOn = on; // kept for the start: a trace asked before the engine runs is on from its first instruction
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_g3_window_api_trace !== 'function') return false;
    (ex.ss_g3_window_api_trace as (on: number) => void)(on ? 1 : 0);
    return true;
  }

  /** Issue #2252 (prerequisite; lift/harness/sigengine_idle.c ss_g3_drop_files): a file drop of the page at the screen point (x, y). The list is written to a block of the wasm's malloc, given to the engine, and freed after the call (the engine copies it). true when the engine posted WM_DROPFILES; false when the wasm lacks the exports, the names are refused (dropFileList), or the engine refuses the drop. */
  dropFiles(x: number, y: number, names: readonly string[]): boolean {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (
      !ex ||
      typeof ex.ss_g3_drop_files !== 'function' ||
      typeof ex.malloc !== 'function' ||
      typeof ex.free !== 'function' ||
      !this.memory
    )
      return false;
    const list = dropFileList(names);
    if (!list) return false;
    const ptr = directEntry('malloc', () => (ex.malloc as (n: number) => number)(list.byteLength) >>> 0);
    if (ptr === 0) return false;
    const drop = ex.ss_g3_drop_files as (x: number, y: number, list: number, units: number) => number;
    try {
      new Uint16Array(this.memory.buffer, ptr, list.length).set(list); // after malloc: the memory may have grown
      return directEntry('ss_g3_drop_files', () => drop(x, y, ptr, list.length)) === 1;
    } finally {
      directEntry('free', () => (ex.free as (p: number) => void)(ptr));
    }
  }

  /** decision 0212: the wasm has the export that tells the guest the display changed (a bundle built before screen1 has none) */
  get hasDisplay(): boolean {
    return typeof (this.instance?.exports as Record<string, unknown> | undefined)?.ss_g3_display === 'function';
  }

  /** Issue #1362 / Multi-WebView2 isolation: the page's face for controller `id` has loaded the document of a WebView2 navigation; the engine fires its events at its next idle. */
  wv2Loaded(id: number): boolean {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (typeof ex?.ss_g3_wv2_loaded_id !== 'function') return false;
    (ex.ss_g3_wv2_loaded_id as (id: number) => void)(id);
    return true;
  }

  /** WEB-07 (lift/harness/sigengine_idle.c ss_g3_storage_notice): the engine shows its notice of a storage write that was not kept; false when the wasm has no such export */
  storageNotice(): boolean {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (typeof ex?.ss_g3_storage_notice !== 'function') return false;
    (ex.ss_g3_storage_notice as () => void)();
    return true;
  }

  /** decision 0193: hands the person's answer to the suspended engine; false when the engine is not waiting for this dialog */
  answerFileDlg(id: number, answer: unknown): boolean {
    return this.runtime.answerFileDlg(id, answer);
  }

  /** #1389: hands the operating system's clipboard text (or null: none) to the suspended engine; the runtime ignores an id it does not wait for */
  answerClipRead(id: number, text: string | null): void {
    this.runtime.answerClipRead(id, text);
  }

  /** the operating system's image as a PNG (or null: none) for the engine's Paste of a bitmap, to the suspended engine */
  answerClipReadPng(id: number, png: Uint8Array | null): void {
    this.runtime.answerClipReadPng(id, png);
  }

  /** #1406: hands the answer to a question about the formats (whether the clipboard holds text) to the suspended engine */
  answerClipProbe(id: number, has: boolean): void {
    this.runtime.answerClipProbe(id, has);
  }

  /** The next OPFS Save target the engine has finished writing, or null. */
  pollSaved(): { guestPath: string; size: number } | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_filedlg_saved_poll !== 'function' || !this.memory) return null;
    const ptr = (ex.ss_filedlg_saved_poll as () => number)() >>> 0;
    if (ptr === 0) return null;
    const heap = new Uint8Array(this.memory.buffer);
    // A-19: the NUL is looked for inside the memory only; a string that is not terminated there is no answer
    let end = ptr;
    while (end < heap.length && heap[end] !== 0) end++;
    if (end >= heap.length) return null;
    const line = new TextDecoder().decode(unshared(heap.subarray(ptr, end)));
    const m = /^(\d+)\t(.+)$/.exec(line);
    if (!m) return null;
    const size = Number(m[1]);
    return Number.isSafeInteger(size) ? { guestPath: m[2]!, size } : null;
  }

  /** decision 0223: the desktop compositor's exports (lift/runtime/ss_desk.c), or null when the wasm has none */
  get deskApi(): DeskApi | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_desk_compose !== 'function' || typeof ex.ss_desk_resync !== 'function' || !this.memory)
      return null;
    const compose = ex.ss_desk_compose as () => number,
      resync = ex.ss_desk_resync as () => void;
    const describe = typeof ex.ss_desk_describe === 'function' ? (ex.ss_desk_describe as () => number) : null;
    const scene = typeof ex.ss_desk_scene === 'function' ? (ex.ss_desk_scene as () => number) : null;
    const sceneMode =
      typeof ex.ss_desk_scene_mode === 'function' ? (ex.ss_desk_scene_mode as (on: number) => void) : null;
    const sceneDirty = typeof ex.ss_desk_scene_dirty === 'function' ? (ex.ss_desk_scene_dirty as () => number) : null;
    const frontOf =
      typeof ex.ss_webview2_front_of === 'function' ? (ex.ss_webview2_front_of as (id: number) => number) : null;
    const mem = this.memory;
    const decoder = new TextDecoder('latin1');
    return {
      compose: () => directEntry('ss_desk_compose', () => compose() >>> 0),
      resync: () => directEntry('ss_desk_resync', () => resync()),
      ...(scene && sceneMode
        ? {
            scene: () => directEntry('ss_desk_scene', () => scene() >>> 0),
            sceneMode: (on: number) => directEntry('ss_desk_scene_mode', () => sceneMode(on)),
          }
        : {}),
      ...(sceneDirty ? { sceneDirty: () => directEntry('ss_desk_scene_dirty', () => sceneDirty()) } : {}),
      ...(frontOf ? { frontOf: (id: number) => directEntry('ss_webview2_front_of', () => frontOf(id) >>> 0) } : {}),
      describe: () => {
        if (!describe) return '';
        const p = directEntry('ss_desk_describe', () => describe() >>> 0),
          heap = new Uint8Array(mem.buffer);
        let e = p;
        while (e < heap.length && heap[e] !== 0) e++;
        if (e >= heap.length) return ''; // A-19: not terminated inside the memory (diagnostics only)
        return decoder.decode(unshared(heap.subarray(p, e)));
      },
    };
  }

  get hasAppView(): boolean {
    return typeof (this.instance?.exports as Record<string, unknown> | undefined)?.ss_av_poll === 'function';
  }

  /** what ss_av_poll() (lift/runtime/ss_appview.c, decision 0141) says now; null when the wasm has no such export or the structure does not match */
  readAppView(sinceSeq?: number): AppView | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_av_poll !== 'function' || !this.memory) return null;
    const ptr = directEntry('ss_av_poll', () => (ex.ss_av_poll as () => number)() >>> 0);
    return readAppView(this.memory.buffer, ptr, sinceSeq);
  }

  /** decision 0260 (#1392): the picture of the cursor with the low 32 bits `handle` that the guest loaded from a module (ss_cursor_picture_poll, lift/runtime/ss_appview.c); null when the wasm has no such export */
  cursorPicture(handle: number): CursorPictureRead | null {
    const ex = this.instance?.exports as Record<string, unknown> | undefined;
    if (!ex || typeof ex.ss_cursor_picture_poll !== 'function' || !this.memory) return null;
    const ptr = (ex.ss_cursor_picture_poll as (h: number) => number)(handle >>> 0) >>> 0;
    return readCursorPicture(this.memory.buffer, ptr, handle);
  }

  get idle(): boolean {
    return this.runtime.isIdleWaiting();
  }
  get idleStartedAt(): number | null {
    return this.idleSince;
  }

  /** Issue #1816: the pack `which` is read from `next` (a stored copy of the same bytes) from now on. The files already mounted from the old source are switched over, and the mount at the engine's start takes the new source;
   * the old source is closed, so its bytes can be freed whichever of the two comes first. */
  replacePackSource(which: 'seed' | 'dll', next: ByteSource): void {
    const pack = this.assets[which];
    try {
      this.hostFiles.replaceSource(pack.source, next);
    } catch (e) {
      next.close?.(); // refused (another size): the copy's access handle is given back, the pack stays as it was
      throw e;
    }
    pack.source = next;
  }

  /** resumes an idle engine: < 0 ends the session, 0 = input was queued (or only the clock moved), > 0 = move the virtual clock to that many ticks (decision 0136) */
  deliver(code: number): boolean {
    return this.runtime.deliverIdle(code);
  }

  /** ends an idle engine (ss_idle_wait returns < 0: the session ends; decision 0136 - decision 0128's 0 now means "events queued") */
  endIdle(): boolean {
    return this.deliver(-1);
  }

  run(): Promise<EngineExit> {
    return new Promise<EngineExit>((resolve) => {
      let settled = false;
      const finish = (x: EngineExit): void => {
        if (!settled) {
          settled = true;
          this.runtime.dispose();
          this.hostFiles.close();
          resolve(x);
        }
      };
      this.onExitHook = (code, fatal) => {
        // a failure that ended the run (a cooperative thread failed) is a trap, not an exit of the guest
        setTimeout(() => finish(fatal === undefined ? { kind: 'exit', code } : { kind: 'trap', message: fatal }), 0);
      };
      void (async () => {
        const { instance, memory } = await this.runtime.instantiate(this.assets.module);
        this.instance = instance;
        this.memory = memory;
        this.host.mark('wasm_instantiated', { memoryBytes: memory.buffer.byteLength });

        const t0 = performance.now();
        const root = this.options.root;
        // Issue #1357: the packs are persistent (hostfiles.ts release): the guest reads them after the first idle too (a seed file at its first read, a real module at its LoadLibrary)
        const dll = this.hostFiles.mountPack(root, this.assets.dll, true);
        const seed = this.hostFiles.mountPack(root, this.assets.seed, true);
        // Issue #1314: a lazy file is persistent (hostfiles.ts addPersistent), so the release at the first idle does not take it away
        for (const f of this.assets.lazy ?? []) this.hostFiles.addPersistent(`${root}/${f.path}`, f);
        // Decision 0314: the tree's index is an ordinary host file (read at the start by the C side), its streams are persistent ones read chunk by chunk
        if (this.assets.vfs) mountLazyTree(this.hostFiles, root, this.assets.vfs.index, this.assets.vfs.client);
        if (this.traceOn) this.windowApiTrace(true); // #1347: the trace asked before the start is on from the first instruction
        this.host.mark('files_ready', {
          how: 'packs-v1',
          dllFiles: dll.files,
          dllBytes: dll.bytes,
          seedFiles: seed.files,
          seedBytes: seed.bytes,
          lazyFiles: this.assets.lazy?.length ?? 0,
          ms: +(performance.now() - t0).toFixed(1),
        });

        await this.runtime.run();
        finish(this.exitCode === null ? { kind: 'returned', code: null } : { kind: 'exit', code: this.exitCode });
      })().catch((e: unknown) => {
        // exit() inside the first thread unwinds main with ExitStatus (onExit has run); anything else is a trap
        if ((e as { name?: string } | null)?.name === 'ExitStatus') {
          finish({ kind: 'exit', code: this.exitCode ?? Number((e as { status?: number }).status ?? -1) });
        } else {
          finish({ kind: 'trap', message: String((e as Error)?.stack ?? e) });
        }
      });
    });
  }
}

/** Issue #2252 (prerequisite): the names of a file drop as the engine's DROPFILES list (ss_drop_files_post, lift/runtime/ss_crash1_drag.c): UTF-16 code units, each name ended by NUL, the list ended by one more NUL. null when the engine cannot take the list: no name, an empty name (it would end the list), or a NUL inside a name. */
export function dropFileList(names: readonly string[]): Uint16Array | null {
  if (names.length === 0 || names.some((n) => n.length === 0 || n.includes('\0'))) return null;
  const list = new Uint16Array(names.reduce((units, n) => units + n.length + 1, 1));
  let at = 0;
  for (const n of names) {
    for (let i = 0; i < n.length; i++) list[at++] = n.charCodeAt(i);
    list[at++] = 0;
  }
  return list;
}

/** what a thrown error from the engine's start-up means for the user: out of memory is told apart from the rest */
export function classifyEngineError(message: string): {
  what: string;
  kind: 'oom' | 'jspi' | 'compile' | 'quota' | 'lazy' | 'other';
} {
  if (
    /out of memory|could not allocate memory|Array buffer allocation failed|WebAssembly\.Memory\(\)|RangeError: Invalid typed array length|memory access out of bounds.*grow|Cannot enlarge memory/i.test(
      message,
    )
  ) {
    return {
      kind: 'oom',
      what: `the browser ran out of memory while starting the engine (the engine needs about 1 GB of WebAssembly memory plus the compiled module): ${message.split('\n')[0]}`,
    };
  }
  if (/Suspending|promising|JSPI|suspendable/i.test(message))
    return { kind: 'jspi', what: `WebAssembly JSPI failed: ${message.split('\n')[0]}` };
  if (/CompileError|LinkError/.test(message))
    return { kind: 'compile', what: `the engine wasm could not be instantiated: ${message.split('\n')[0]}` };
  if (/QuotaExceededError|storage quota/.test(message))
    return {
      kind: 'quota',
      what: `the browser storage quota is full (a file of the bundle could not be stored): ${message.split('\n')[0]}`,
    };
  if (/LazyFileError/.test(message))
    return { kind: 'lazy', what: `a file of the bundle could not be read: ${message.split('\n')[0]}` };
  return { kind: 'other', what: message.split('\n')[0] ?? message };
}
