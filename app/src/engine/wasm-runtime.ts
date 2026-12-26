// Direct TypeScript WebAssembly runtime loader for the lifted engine (Project Crucible M2).
// Directly instantiates engine.wasm with strict >>> 0 unsigned-pointer safety up to 4 GiB shared memory.

import { validateUpstreamUrl } from '../../shared/net-proxy.ts';
import { IN_W, MIC_REPLY, noteInputDriverState, W } from '../audio/ring-layout.ts';
import { guestGuid, writeUtf16Units } from '../audio/output-device.ts';
import {
  audioOutputFallback,
  audioOutputResult,
  audioOutputs,
  selectAudioOutput,
  waitAudioOutput,
} from '../audio/worker-hook.ts';
import {
  capturePlanar,
  consumedFrames,
  makeAudioSabState,
  markRange,
  publishInterleaved,
  publishPlanar,
  rdAgeMs,
  type AudioSabState,
} from '../audio/transport-sab.ts';
import { resizeHeap, WASM_PAGE_BYTES } from './heap-grow.ts';
import { installHostFiles, type HostFiles } from './hostfiles.ts';
import { directEntry, hasJspi, wrapPromising, wrapSuspending } from './jspi.ts';
import type { SavedRecords } from './regstore.ts';
import { isValidGuestPath, openedPath, type FileDlgAnswer, type FileDlgItem } from './filedlg.ts';
import { LongMidiMessage, shortMidiBytes } from './midi-ports.ts';
import { guestPathToOpfsParts } from './reg-journal.ts';
import { userFileFailure, type UserFileImports, type UserFileRequest } from './guest-user-files.ts';
import { OpfsDroppedOpenError, OpfsNameConflictError, type OpfsUserFiles } from './opfs-stream.ts';
import type { PthreadAudioSab, PthreadWorkerInit } from './pthread-worker.ts';
import { releaseThreadJoin } from './thread-done.ts';
import { installXmod, type XmodLoader, type XmodModuleMessage, type XmodReleasedMessage } from './xmod.ts';

export type WebView2OpKind = 'navigate' | 'nav-html' | 'exec' | 'add-script' | 'post';
export interface WebView2EngineOp {
  id: number;
  op: WebView2OpKind;
  seq: number;
  data: string;
}
export type WebView2ReplyKind = 'message' | 'exec-result' | 'new-window' | 'host-set';
export interface WebView2PageReply {
  id: number;
  kind: WebView2ReplyKind;
  seq: number;
  payload: string;
}

interface HttpSlot {
  state: 'pending' | 'done' | 'error';
  status: number;
  errorCode: number;
  headersBytes: Uint8Array;
  bodyBytes: Uint8Array;
}

const WV2_OP_NAMES: Readonly<Record<number, WebView2OpKind>> = {
  1: 'navigate',
  2: 'nav-html',
  3: 'exec',
  4: 'add-script',
  5: 'post',
};

const WV2_REPLY_CODES: Readonly<Record<WebView2ReplyKind, number>> = {
  message: 1,
  'exec-result': 2,
  'new-window': 3,
  'host-set': 4,
};

function parseRawHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const k = line.slice(0, colon).trim();
    const v = line.slice(colon + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function decodeNetHeaders(b64: string | null): Uint8Array {
  if (!b64) return new Uint8Array(0);
  try {
    const bin = atob(b64);
    const raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
    const pairs = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    if (!Array.isArray(pairs)) return new Uint8Array(0);
    let text = '';
    for (const pair of pairs) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        text += `${pair[0]}: ${pair[1]}\r\n`;
      }
    }
    return new TextEncoder().encode(text);
  } catch {
    return new Uint8Array(0);
  }
}

export const DEFAULT_INITIAL_PAGES = 20560; // 1,347,420,160 B: GLOBAL_BASE + 128 MiB, the --initial-memory of lift/harness/web/link.rsp
export const DEFAULT_MAX_PAGES = 65536; // 4.0 GiB (4294967296 / 65536)
const DEFAULT_STACK_SIZE = 8 * 1024 * 1024;
const EBADF = 8;
const ESPIPE = 70;
const ENOTTY = 59;
const ENOSYS = 52;
const TIOCGWINSZ = 0x5413;
const CLIP_TIMEOUT_MS = 3000;
const CLIP_MAX_UNITS = 65536;
const fileTime = (ms: number): bigint => (BigInt(Math.trunc(ms)) + 11644473600000n) * 10000n;
/** WEB-07: whether a failed ss_js_opfs_io op is a storage write the person is told of (storage-notice.ts). Only the read (0) and the size query (7) leave the files as they are */
const opfsIoWrites = (op: number): boolean => op !== 0 && op !== 7;
/** WEB-07: whether a failed user-file request is a storage write (the listing, ss_js_opfs_entry, only reads) */
function userFileWrites(request: UserFileRequest): boolean {
  if (request.name === 'ss_js_opfs_entry') return false;
  if (request.name === 'ss_js_opfs_io') return opfsIoWrites(request.args[0]);
  return true;
}
const THREAD_YIELD_MS = 4;

/** Thrown by proc_exit / exit to unwind the active JSPI stack cleanly without triggering a trap. */
export class WasmExitStatus extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Program terminated with exit(${status})`);
    this.name = 'ExitStatus';
    this.status = status | 0;
  }
}

export interface WasmMemoryOptions {
  initial?: number;
  maximum?: number;
  shared?: boolean;
}

export interface WasmRuntimeOptions {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  hostFiles: HostFiles;
  xmod: XmodLoader;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  log: (level: 'info' | 'warn' | 'error', text: string) => void;
  /** the run has ended with `code`; `fatal` is the failure that ended it (a cooperative thread failed), absent for an exit of the guest */
  onExit: (code: number, fatal?: string) => void;
  onRuntimeInitialized: () => void;
  onIdle: (n: number, nowTicks: number, nextTicks: number) => void;
  onThreadFailed: (idx: number, err: unknown, msg: string) => void;
  onOsWake?: () => void;
  onProgress?: (entries: number) => void;
  onDeskPoll?: () => void;
  onSurfaceEvent?: (kind: number, lid: number, pixels: number, w: number, h: number, stride: number) => void;
  inputPoll?: (ptr: number, max: number) => number;
  inputDone?: (ptr: number, n: number) => void;
  regSaved?: () => SavedRecords | null;
  userFiles?: OpfsUserFiles;
  storageFault?: (message: string) => void;
  fileDlgOpened?: (path: string) => void;
  /** WEB-05: the engine read the project that an Open answer opened (its first read): the page may take the project as saved */
  projectLoaded?: (dialogId: number) => void;
  /** Issue #1816: called once the guest has its copy of the saved records (ss_js_reg_saved's second call) */
  regSavedCopied?: () => void;
  regPut?: (record: Uint8Array) => void;
  fileDlg?: (id: number, request: unknown) => void;
  clipWrite?: (text: string) => void;
  /** the engine's Copy of a bitmap (CF_DIB), made a PNG by the engine: the PNG's bytes, copied out of the guest's memory */
  clipWritePng?: (png: Uint8Array) => void;
  clipRead?: (id: number) => void;
  clipProbe?: (id: number) => void;
  /** the engine's Paste of a bitmap (CF_DIB) asks for the operating system's image as a PNG: answered with answerClipReadPng */
  clipReadPng?: (id: number) => void;
  /** the engine asks whether the operating system's clipboard holds an image: answered with answerClipProbe */
  clipProbePng?: (id: number) => void;
  midiPortCount?: (dir: number) => number;
  midiPort?: (dir: number, index: number) => number;
  /** AUD-01: the name the page gives the port at this index of dir (empty when it has none) */
  midiPortName?: (dir: number, index: number) => string;
  midiSend?: (token: number, bytes: Uint8Array) => void;
  midiTake?: (max: number) => { token: number; msg: number }[];
  /** AUD-01: the page's MIDI ports as the OS pthreads read them (midi-ports.ts) */
  midiTable?: SharedArrayBuffer;
  memoryOptions?: WasmMemoryOptions;
}

export interface ThreadStats {
  switches: number;
  starts: number;
  ends: number;
  failed: { idx: number; exit?: number; error?: string } | null;
}

interface AudioState extends AudioSabState {
  unlocks: { first: number; n: number; t: number }[];
  waits: number;
  maxWaitDrift: number;
  waitIa: Int32Array | null;
}

interface FileDlgPending {
  id: number;
  result: number;
  answered: boolean;
}

interface AudioGlobalScope {
  ssAudioSab?: {
    sab: SharedArrayBuffer;
    cap: number;
    dataOffset: number;
    sampleRate: number;
    inSab?: SharedArrayBuffer;
    inCap?: number;
    inDataOffset?: number;
  };
  fleAudioWorkerState?: () => {
    unlocks: { first: number; n: number; t: number }[];
    waits: number;
    publishes: number;
    skipped: number;
    gapFrames: number;
    maxWaitDrift: number;
    maxPubGapMs: number;
  };
  fleAudioRewrite?: () => Record<string, number>;
  fleAudioPace?: () => Record<string, number>;
  postMessage?: (msg: unknown) => void;
}

export class WasmRuntime {
  memory: WebAssembly.Memory | null = null;
  instance: WebAssembly.Instance | null = null;
  readonly imports: WebAssembly.Imports;

  private readonly opts: WasmRuntimeOptions;
  private readonly enc = new TextEncoder();
  private readonly decOut = new TextDecoder();
  private readonly decErr = new TextDecoder();
  private readonly decUtf8 = new TextDecoder();
  private readonly decUtf16 = new TextDecoder('utf-16le');
  /** AUD-01: the bytes of the long MIDI message the guest is sending (ss_midi_host_long_byte, then ss_midi_host_long_send) */
  private readonly midiLong = new LongMidiMessage();
  private readonly collators = new Map<string, Intl.Collator>();
  private readonly maxPages: number;
  private readonly initialPages: number;
  private readonly sharedMemory: boolean;

  private cachedBuf: ArrayBufferLike | null = null;
  private cachedU8: Uint8Array = new Uint8Array(0);
  private cachedDv: DataView = new DataView(new ArrayBuffer(0));
  private stdoutBuf = '';
  private stderrBuf = '';
  private tlsInitialized = false;
  private exitNotified = false;

  // Idle suspension state (ss_idle_wait)
  private idleCount = 0;
  private idleResolve: ((code: number) => void) | null = null;

  // Cooperative JSPI thread switcher state (ss_thread_wasm.c)
  private readonly thrSp: number[] = [];
  private readonly thrResume: ((() => void) | null)[] = [];
  private readonly thrStarted: boolean[] = [];
  private thrEntry: ((idx: number) => Promise<void>) | null = null;
  private thrSwitches = 0;
  private thrStarts = 0;
  private thrEnds = 0;
  private thrFailed: { idx: number; exit?: number; error?: unknown } | null = null;
  private thrLastYield = 0;
  private thrCh: MessageChannel | null = null;
  private thrPendingTo = -1;
  private thrPendingSp = 0;

  // Clipboard async state
  private clipCount = 0;
  private readonly clipPending = new Map<number, { finish: (text: string | null) => void }>();
  private readonly clipProbes = new Map<number, { finish: (has: boolean) => void }>();
  private readonly clipPngPending = new Map<number, { finish: (png: Uint8Array | null) => void }>();

  // File dialog async state
  private fileDlgCount = 0;
  private fileDlgPending: FileDlgPending | null = null;
  private fileDlgAnswerFn: ((id: number, answer: unknown) => boolean) | null = null;
  /** WEB-05: the file of the project an Open answer registered, until the engine reads it (null: no load is waiting) */
  private loadingProject: { dialogId: number; fileId: number } | null = null;

  // Audio SAB transport state (undefined = uninitialized, null = no SAB)
  private audState: AudioState | null | undefined = undefined;
  // Dedicated OS Web Worker pthread pool (M3-B)
  private compiledModule: WebAssembly.Module | null = null;
  private readonly osWorkers = new Map<number, Worker>();
  private readonly userFileImports: UserFileImports;
  /** the xmod owner id each OS worker was given, so that its compile claims are released when it ends */
  private readonly osWorkerOwners = new Map<Worker, number>();
  private osWorkerSpawns = 0;

  // Non-blocking WinINet /_net HTTP relay state (L-106)
  private httpNextId = 0;
  private readonly httpSlots = new Map<number, HttpSlot>();

  // Bidirectional untruncated WebView2 bridge state (L-106)
  private wv2Handler: ((ev: WebView2EngineOp) => void) | null = null;
  private readonly wv2Replies: WebView2PageReply[] = [];

  constructor(opts: WasmRuntimeOptions) {
    this.opts = opts;
    opts.xmod.onModuleCompiled = (lazyIdx, module) => this.shareXmodModule(lazyIdx, module);
    opts.xmod.onClaimFailed = () => this.postToOsWorkers({ t: 'xmod-released' });
    this.initialPages = opts.memoryOptions?.initial ?? DEFAULT_INITIAL_PAGES;
    this.maxPages = opts.memoryOptions?.maximum ?? DEFAULT_MAX_PAGES;
    this.sharedMemory = opts.memoryOptions?.shared ?? true;
    ({ imports: this.imports, userFiles: this.userFileImports } = this.buildImports());
  }

  private views(): { buf: ArrayBufferLike; u8: Uint8Array; dv: DataView } {
    const mem = this.memory;
    if (!mem) throw new Error('wasm-runtime: memory is not attached yet');
    const buf = mem.buffer;
    if (buf !== this.cachedBuf || this.cachedU8.byteLength !== buf.byteLength) {
      this.cachedBuf = buf;
      this.cachedU8 = new Uint8Array(buf);
      this.cachedDv = new DataView(buf);
    }
    return { buf, u8: this.cachedU8, dv: this.cachedDv };
  }

  private exports(): Record<string, unknown> {
    if (!this.instance) throw new Error('wasm-runtime: instance is not attached yet');
    return this.instance.exports as Record<string, unknown>;
  }

  /** Give the render worker the shared GL queue, independent of the GDI scene gate. */
  glQueue(): { memory: WebAssembly.Memory; ptr: number } | null {
    const memory = this.memory;
    const state = this.instance?.exports.ss_gl_queue_state;
    if (typeof state !== 'function') throw new Error('wasm-runtime: export ss_gl_queue_state is missing');
    if (!memory || !(memory.buffer instanceof SharedArrayBuffer)) return null;
    const ptr = (state() as number) >>> 0;
    return ptr ? { memory, ptr } : null;
  }

  private callMalloc(size: number): number {
    const fn = this.exports().malloc as ((n: number) => number) | undefined;
    if (typeof fn !== 'function') throw new Error('wasm-runtime: export malloc is missing');
    return directEntry('malloc', () => fn(size >>> 0) >>> 0);
  }

  private stackRestore(sp: number): void {
    const ex = this.exports();
    const fn = ex._emscripten_stack_restore as ((p: number) => void) | undefined;
    if (typeof fn === 'function') {
      fn(sp >>> 0);
      return;
    }
    const g = ex.__stack_pointer;
    if (g instanceof WebAssembly.Global) {
      g.value = sp >>> 0;
      return;
    }
    throw new Error('wasm-runtime: neither _emscripten_stack_restore nor __stack_pointer export is available');
  }

  /** AUD-01: writes the page's queued input messages at buf (2 words each: the port token, then the packed message) and returns how many; the runtime reads them at its scheduler points (ss_winmm_midi_in_poll) */
  private midiPoll(buf: number, max: number): number {
    const take = (this.opts.midiTake?.(max) ?? []).slice(0, max);
    const { dv } = this.views();
    take.forEach((m, i) => {
      dv.setUint32(buf + 8 * i, m.token >>> 0, true);
      dv.setUint32(buf + 8 * i + 4, m.msg >>> 0, true);
    });
    return take.length;
  }

  private readCStr(ptr: number): string {
    const p = ptr >>> 0;
    if (p === 0) return '';
    const { u8 } = this.views();
    let end = p;
    while (end < u8.length && u8[end] !== 0) end++;
    return this.decUtf8.decode(u8.slice(p, end));
  }

  private opfsGuestPath(ptr: number, len: number): string {
    const { dv } = this.views();
    let path = '';
    for (let i = 0; i < len; i++) path += String.fromCharCode(dv.getUint16((ptr >>> 0) + 2 * i, true));
    return path;
  }

  /** WEB-07: a failed file call is logged; a failed write is also told to the page, except a refused name (the browser's storage worked) */
  private opfsFailure(e: unknown, write: boolean): 0 {
    const message = `OPFS file I/O failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    this.opts.log('warn', message);
    if (write && !(e instanceof OpfsNameConflictError)) this.opts.storageFault?.(message);
    return 0;
  }

  private putRecord(buf: number, len: number): void {
    if (!this.opts.regPut) return;
    const p = buf >>> 0;
    this.opts.regPut(this.views().u8.slice(p, p + (len >>> 0)));
  }

  private async answerUserFile(request: UserFileRequest): Promise<void> {
    const ops = this.userFileImports;
    let result = userFileFailure(request.name);
    try {
      switch (request.name) {
        case 'ss_js_opfs_entry':
          result = ops.ss_js_opfs_entry(...request.args);
          break;
        case 'ss_js_opfs_create':
          result = await ops.ss_js_opfs_create(...request.args);
          break;
        case 'ss_js_opfs_io':
          result = await ops.ss_js_opfs_io(...request.args);
          break;
        case 'ss_js_opfs_move':
          result = await ops.ss_js_opfs_move(...request.args);
          break;
        case 'profile-record':
          this.putRecord(...request.args);
          break;
      }
    } catch (e) {
      this.opfsFailure(e, userFileWrites(request));
    } finally {
      Atomics.store(request.reply, 1, result);
      Atomics.store(request.reply, 0, 1);
      Atomics.notify(request.reply, 0);
    }
  }

  private writeCStringMalloc(text: string): number {
    const encoded = this.enc.encode(text);
    const p = this.callMalloc(encoded.length + 1);
    if (!p) return 0;
    const { u8 } = this.views();
    u8.set(encoded, p);
    u8[p + encoded.length] = 0;
    return p;
  }

  private notifyExit(code: number, fatal?: string): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.flushStreams();
    this.opts.onExit(code | 0, fatal);
  }

  private triggerExit(code: number): never {
    const status = code | 0;
    this.notifyExit(status);
    throw new WasmExitStatus(status);
  }

  flushStreams(): void {
    if (this.stdoutBuf.length > 0) {
      const rest = this.stdoutBuf;
      this.stdoutBuf = '';
      this.opts.stdout(rest);
    }
    if (this.stderrBuf.length > 0) {
      const rest = this.stderrBuf;
      this.stderrBuf = '';
      this.opts.stderr(rest);
    }
  }

  /** Instantiates `module` directly via WebAssembly.instantiate with zero Emscripten glue. */
  async instantiate(
    module: WebAssembly.Module,
  ): Promise<{ instance: WebAssembly.Instance; memory: WebAssembly.Memory }> {
    this.compiledModule = module;
    const modImports = WebAssembly.Module.imports(module);
    const importsMemory = modImports.some((i) => i.module === 'env' && i.name === 'memory' && i.kind === 'memory');
    const env = this.imports.env as Record<string, unknown>;
    if (importsMemory) {
      const mem = new WebAssembly.Memory({
        initial: this.initialPages,
        maximum: this.maxPages,
        shared: this.sharedMemory,
      });
      this.memory = mem;
      env.memory = mem;
    }
    installHostFiles(this.imports, this.opts.hostFiles);
    installXmod(this.imports, modImports, this.opts.xmod);
    const instance = await WebAssembly.instantiate(module, this.imports);
    const ex = instance.exports as Record<string, unknown>;
    const mem = this.memory ?? (ex.memory instanceof WebAssembly.Memory ? ex.memory : null);
    if (!mem) throw new Error('the engine wasm neither imports nor exports a WebAssembly.Memory');
    this.instance = instance;
    this.memory = mem;
    return { instance, memory: mem };
  }

  /** Runs stack/TLS init, global constructors, and main() under WebAssembly.promising. */
  async run(): Promise<number> {
    const ex = this.exports();
    const stackInit = ex.emscripten_stack_init as (() => void) | undefined;
    if (typeof stackInit === 'function') stackInit();

    const ctors = ex.__wasm_call_ctors as (() => void) | undefined;
    if (typeof ctors === 'function') ctors();

    // Bare wasm-ld fallback when libc-mt's _emscripten_init_main_thread_js was not invoked by ctors.
    if (!this.tlsInitialized && typeof ex.__wasm_init_tls === 'function') {
      const sizeGlobal = ex.__tls_size;
      const alignGlobal = ex.__tls_align;
      const tlsSize = sizeGlobal instanceof WebAssembly.Global ? Number(sizeGlobal.value) >>> 0 : 0;
      const tlsAlign = alignGlobal instanceof WebAssembly.Global ? Math.max(16, Number(alignGlobal.value) >>> 0) : 16;
      if (tlsSize > 0) {
        const raw = this.callMalloc(tlsSize + tlsAlign);
        const aligned = ((raw + tlsAlign - 1) & ~(tlsAlign - 1)) >>> 0;
        (ex.__wasm_init_tls as (p: number) => void)(aligned);
        this.tlsInitialized = true;
      }
    }

    this.opts.onRuntimeInitialized();

    const mainExport = (ex.__main_argc_argv ?? ex.main) as ((argc: number, argv: number) => number) | undefined;
    if (typeof mainExport !== 'function') {
      this.flushStreams();
      return 0;
    }

    const argvList = ['./this.program', ...this.opts.args];
    const stackAlloc = ex._emscripten_stack_alloc as ((n: number) => number) | undefined;
    const hasAlloc = typeof stackAlloc === 'function' || typeof ex.malloc === 'function';
    let argc = 0;
    let argvPtr = 0;
    if (hasAlloc) {
      const allocArg = (n: number): number =>
        typeof stackAlloc === 'function' ? stackAlloc(n) >>> 0 : this.callMalloc(n);
      argvPtr = allocArg((argvList.length + 1) * 4);
      for (let i = 0; i < argvList.length; i++) {
        const encoded = this.enc.encode(`${argvList[i]}\0`);
        const p = allocArg(encoded.length);
        const { u8, dv } = this.views();
        u8.set(encoded, p);
        dv.setUint32(argvPtr + i * 4, p, true);
      }
      this.views().dv.setUint32(argvPtr + argvList.length * 4, 0, true);
      argc = argvList.length;
    }

    const promisingMain = wrapPromising(mainExport);
    try {
      const rc = await promisingMain(argc, argvPtr);
      const fflush = ex.fflush as ((s: number) => number) | undefined;
      if (typeof fflush === 'function') {
        try {
          fflush(0);
        } catch {
          /* ignore */
        }
      }
      this.flushStreams();
      return rc | 0;
    } finally {
      this.dispose();
    }
  }

  enterIdle(nowTicks: number, nextTicks: number): Promise<number> {
    this.idleCount++;
    const n = this.idleCount;
    return new Promise<number>((resolve) => {
      this.idleResolve = resolve;
      this.opts.onIdle(n, nowTicks, nextTicks);
    });
  }

  deliverIdle(code: number): boolean {
    if (this.exitNotified) return false; // the run has ended: a timer of the idle that was pending must not resume it
    const r = this.idleResolve;
    this.idleResolve = null;
    if (r) {
      r(code);
      return true;
    }
    return false;
  }

  isIdleWaiting(): boolean {
    return this.idleResolve !== null;
  }

  answerFileDlg(id: number, answer: unknown): boolean {
    return this.fileDlgAnswerFn ? this.fileDlgAnswerFn(id, answer) : false;
  }

  answerClipRead(id: number, text: string | null): void {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const pending = this.clipPending.get(id);
    if (pending && typeof pending.finish === 'function') pending.finish(text);
  }

  answerClipReadPng(id: number, png: Uint8Array | null): void {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const pending = this.clipPngPending.get(id);
    if (pending && typeof pending.finish === 'function') pending.finish(png);
  }

  answerClipProbe(id: number, has: boolean): void {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const pending = this.clipProbes.get(id);
    if (pending && typeof pending.finish === 'function') pending.finish(has);
  }

  threadStats(): ThreadStats {
    return {
      switches: this.thrSwitches,
      starts: this.thrStarts,
      ends: this.thrEnds,
      failed: this.thrFailed
        ? {
            idx: this.thrFailed.idx,
            ...(this.thrFailed.exit !== undefined ? { exit: this.thrFailed.exit } : {}),
            ...(this.thrFailed.error !== undefined
              ? {
                  error:
                    this.thrFailed.error instanceof Error
                      ? this.thrFailed.error.message
                      : typeof this.thrFailed.error === 'string'
                        ? this.thrFailed.error
                        : JSON.stringify(this.thrFailed.error),
                }
              : {}),
          }
        : null,
    };
  }

  dispose(): void {
    for (const w of this.osWorkers.values()) {
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
    }
    this.osWorkers.clear();
    this.osWorkerOwners.clear();
    if (this.thrCh) {
      this.thrCh.port1.onmessage = null;
      this.thrCh.port1.close();
      this.thrCh.port2.close();
      this.thrCh = null;
    }
  }

  get osThreadSpawns(): number {
    return this.osWorkerSpawns;
  }

  /** The OS Web Workers that are alive now (a worker leaves the pool when it reports done or fails). */
  get osThreadsAlive(): number {
    return this.osWorkers.size;
  }

  /** Registers the host callback that forwards untruncated WebView2 operations to the page. */
  setWebView2Handler(fn: ((ev: WebView2EngineOp) => void) | null): void {
    this.wv2Handler = fn;
  }

  /** Queues an inbound page->engine WebView2 event (WebMessageReceived, ExecuteScript result, NewWindowRequested). */
  deliverWebView2Reply(reply: WebView2PageReply): void {
    this.wv2Replies.push(reply);
    this.opts.onOsWake?.();
  }

  private spawnOsWorker(
    tid: number,
    cStackTop: number,
    tlsPtr: number,
    pthreadPtr: number,
    doneFutexPtr: number,
  ): number {
    if (
      typeof Worker !== 'function' ||
      !this.compiledModule ||
      !this.memory ||
      !(this.memory.buffer instanceof SharedArrayBuffer)
    ) {
      return 0;
    }
    const prev = this.osWorkers.get(tid);
    if (prev) this.releaseOsWorker(tid, prev);
    const memory = this.memory;
    const scope = globalThis as unknown as AudioGlobalScope;
    const g = scope.ssAudioSab;
    const audioSab: PthreadAudioSab | null = g
      ? {
          sab: g.sab,
          cap: g.cap,
          dataOffset: g.dataOffset,
          sampleRate: g.sampleRate,
          ...(g.inSab ? { inSab: g.inSab } : {}),
          ...(typeof g.inCap === 'number' ? { inCap: g.inCap } : {}),
          ...(typeof g.inDataOffset === 'number' ? { inDataOffset: g.inDataOffset } : {}),
        }
      : null;
    // NOTE (decision 0189): keep `new Worker(new URL('./pthread-worker.ts', import.meta.url), ...)` as ONE expression for Vite worker bundling.
    const w = new Worker(new URL('./pthread-worker.ts', import.meta.url), {
      type: 'module',
      name: `fl-pthread-${tid}`,
    });
    w.onmessage = (
      ev: MessageEvent<
        | UserFileRequest
        | {
            t?: 'wake' | 'xmod-module' | 'xmod-released' | 'stdout' | 'stderr' | 'done' | 'error' | 'midi-out';
            line?: string;
            message?: string;
            lazyIdx?: number;
            module?: unknown;
            token?: number;
            bytes?: unknown;
          }
      >,
    ) => {
      const m = ev.data;
      if (!m || typeof m !== 'object') return;
      if (m.t === 'user-file') {
        void this.answerUserFile(m);
      } else if (m.t === 'wake') {
        this.opts.onOsWake?.();
      } else if (m.t === 'xmod-module') {
        // a module this worker compiled: the other workers take it from here (a module the pool already holds is not passed on again)
        if (
          typeof m.lazyIdx === 'number' &&
          m.module instanceof WebAssembly.Module &&
          this.opts.xmod.receiveCompiledModule(m.lazyIdx, m.module)
        ) {
          this.shareXmodModule(m.lazyIdx, m.module, w);
        }
      } else if (m.t === 'xmod-released') {
        // a compile of this worker failed: the waiters, here and in the pool, check again and take the file over
        this.opts.xmod.wake();
        this.postToOsWorkers({ t: 'xmod-released' }, w);
      } else if (m.t === 'stdout' && typeof m.line === 'string') {
        this.opts.stdout(m.line);
      } else if (m.t === 'stderr' && typeof m.line === 'string') {
        this.opts.stderr(m.line);
      } else if (m.t === 'midi-out' && typeof m.token === 'number' && m.bytes instanceof Uint8Array) {
        // AUD-01: a guest thread on this pthread sent a message to a MIDI output; it goes to the page as this Worker's own sends do
        this.opts.midiSend?.(m.token >>> 0, m.bytes);
      } else if (m.t === 'done') {
        this.releaseOsWorker(tid, w);
      } else if (m.t === 'error') {
        const msg = typeof m.message === 'string' ? m.message : 'OS pthread error';
        this.opts.stderr(`[os-pthread ${tid}] ${msg}`);
        this.opts.onThreadFailed(tid, new Error(msg), msg);
      }
    };
    w.onerror = (ev: ErrorEvent) => {
      const msg = ev.message || `OS pthread ${tid} worker error`;
      this.opts.stderr(`[os-pthread ${tid}] ${msg}`);
      this.releaseOsWorker(tid, w);
      // the Worker died without saying so: the thread that joins it is released here (A-03), and the engine's Worker is woken to see it
      releaseThreadJoin(memory, doneFutexPtr);
      this.opts.onThreadFailed(tid, ev.error ?? new Error(msg), msg);
      this.opts.onOsWake?.();
    };
    this.osWorkers.set(tid, w);
    this.osWorkerSpawns++;
    const xmod = this.opts.xmod.getSyncDescriptor();
    this.osWorkerOwners.set(w, xmod.owner);
    const initMsg: PthreadWorkerInit = {
      module: this.compiledModule,
      memory: this.memory,
      tid,
      cStackTop,
      tlsPtr,
      pthreadPtr,
      doneFutexPtr,
      maxPages: this.maxPages,
      audioSab,
      xmod,
      midi: this.opts.midiTable ?? null,
    };
    w.postMessage(initMsg);
    return 1;
  }

  /** Gives a compiled plugin module to every live OS worker except `from`, the worker it came from. A worker in guest code receives it when that code next waits for a plugin (ss_js_xmod_wait), so it need not compile the plugin itself. */
  private shareXmodModule(lazyIdx: number, module: WebAssembly.Module, from?: Worker): void {
    const msg: XmodModuleMessage = { t: 'xmod-module', lazyIdx, module };
    this.postToOsWorkers(msg, from);
  }

  private postToOsWorkers(msg: XmodModuleMessage | XmodReleasedMessage, except?: Worker): void {
    for (const w of this.osWorkers.values()) {
      if (w === except) continue;
      try {
        w.postMessage(msg);
      } catch {
        /* a worker that is ending does not take the message */
      }
    }
  }

  /** Drops the pool's reference to an OS worker that finished, failed, or was replaced, and terminates it (a worker that already closed itself ignores it). */
  private releaseOsWorker(tid: number, w: Worker): void {
    if (this.osWorkers.get(tid) === w) this.osWorkers.delete(tid);
    const owner = this.osWorkerOwners.get(w);
    if (owner !== undefined) {
      this.osWorkerOwners.delete(w);
      // a plugin this worker was compiling is free again: the workers waiting for it take it over
      if (this.opts.xmod.releaseOwner(owner) > 0) this.postToOsWorkers({ t: 'xmod-released' });
    }
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
  }

  // ---- Internal helpers for cooperative JSPI threads ----

  private threadHandover(to: number, spNew: number): void {
    if (this.thrFailed) return;
    const sp = spNew >>> 0;
    if (!this.thrStarted[to]) {
      this.thrStarted[to] = true;
      this.thrStarts++;
      this.stackRestore(sp);
      const entry = this.thrEntry;
      if (!entry) {
        this.threadFail(to, new Error('ss_wasm_thread_entry is not initialized'));
        return;
      }
      entry(to).then(
        () => this.threadFail(to, new Error('ss_wasm_thread_entry returned (a thread body never returns)')),
        (e: unknown) => this.threadEnded(to, e),
      );
    } else {
      const r = this.thrResume[to];
      this.thrResume[to] = null;
      if (!r) {
        this.threadFail(to, new Error(`hand-over to thread ${to}, which is not suspended in a switch`));
        return;
      }
      this.stackRestore(this.thrSp[to] ?? 0);
      r();
    }
  }

  private threadEnded(idx: number, e: unknown): void {
    const ex = e as { fleThreadExit?: boolean; to?: number; sp?: number } | null;
    if (ex && ex.fleThreadExit) {
      this.thrEnds++;
      this.threadHandover(ex.to ?? 0, ex.sp ?? 0);
      return;
    }
    this.threadFail(idx, e);
  }

  private threadFail(idx: number, e: unknown): void {
    const ex = e as { name?: string; status?: number; stack?: string } | null;
    if (ex && ex.name === 'ExitStatus') {
      const status = typeof ex.status === 'number' ? ex.status : 0;
      if (!this.thrFailed) this.thrFailed = { idx, exit: status };
      this.notifyExit(status);
      return;
    }
    if (!this.thrFailed) this.thrFailed = { idx, error: e };
    const msg = `fle thread ${idx} failed: ${ex?.stack ? ex.stack.split('\n').slice(0, 3).join(' | ') : String(e)}`;
    this.opts.onThreadFailed(idx, e, msg);
    // A-03: a cooperative thread that failed leaves the threads and the main execution that wait for its switch waiting for good: the run ends here as a failure (not as an exit of the guest), so that the page is told and nothing waits
    this.notifyExit(1, msg);
  }

  // ---- Internal helper for audio SAB transport ----

  private audioInit(): number {
    if (this.audState !== undefined) return this.audState ? 1 : 0;
    const scope = globalThis as unknown as AudioGlobalScope;
    const g = scope.ssAudioSab;
    if (!g) {
      this.audState = null;
      return 0;
    }
    const A: AudioState = {
      ...makeAudioSabState(g),
      unlocks: [],
      waits: 0,
      maxWaitDrift: 0,
      waitIa: typeof SharedArrayBuffer !== 'undefined' ? new Int32Array(new SharedArrayBuffer(4)) : null,
    };
    this.audState = A;
    scope.fleAudioWorkerState = () => ({
      unlocks: A.unlocks,
      waits: A.waits,
      publishes: Atomics.load(A.h, W.PUBLISHES) >>> 0,
      skipped: Atomics.load(A.h, W.SKIPPED_FRAMES) >>> 0,
      gapFrames: Atomics.load(A.h, W.GAP_FRAMES) >>> 0,
      maxWaitDrift: A.maxWaitDrift,
      maxPubGapMs: A.maxPubGap,
    });
    scope.fleAudioRewrite = () => {
      const f = this.instance?.exports.ss_audio_rewrite_stat as ((i: number) => number) | undefined;
      const names = ['events', 'applied', 'lost'] as const;
      const o: Record<string, number> = {};
      if (typeof f === 'function') for (let i = 0; i < names.length; i++) o[names[i]!] = f(i);
      return o;
    };
    scope.fleAudioPace = () => {
      const f = this.instance?.exports.ss_audio_pace_stat as ((i: number) => number) | undefined;
      const names = [
        'waits',
        'waitMs',
        'late',
        'lateMs',
        'lateMaxMs',
        'stretchMaxMs',
        'stretchOver20',
        'stretchOver50',
        'stretchOver78',
      ] as const;
      const o: Record<string, number> = {};
      if (typeof f === 'function') for (let i = 0; i < names.length; i++) o[names[i]!] = f(i);
      return o;
    };
    return 1;
  }

  // ---- Build full WebAssembly.Imports object (env + wasi_snapshot_preview1) ----

  private buildImports(): { imports: WebAssembly.Imports; userFiles: UserFileImports } {
    const envEntries = (): Uint8Array[] =>
      Object.entries(this.opts.env).map(([k, v]) => this.enc.encode(`${k}=${v}\0`));
    const argEntries = (): Uint8Array[] => ['./this.program', ...this.opts.args].map((a) => this.enc.encode(`${a}\0`));

    // 6 JSPI WebAssembly.Suspending imports
    const fleWasmThreadSwitch = wrapSuspending(
      (from: number, to: number, spNow: number, spNew: number): Promise<void> => {
        this.thrSp[from] = spNow >>> 0;
        this.thrSwitches++;
        const nextSp = spNew >>> 0;
        return new Promise<void>((resolve) => {
          this.thrResume[from] = resolve;
          const now = performance.now();
          if (this.thrCh && this.thrPendingTo < 0 && now - this.thrLastYield >= THREAD_YIELD_MS) {
            this.thrLastYield = now;
            this.thrPendingTo = to;
            this.thrPendingSp = nextSp;
            (this.thrCh.port1 as unknown as { ref?: () => void }).ref?.();
            this.thrCh.port2.postMessage(0);
          } else {
            queueMicrotask(() => this.threadHandover(to, nextSp));
          }
        });
      },
    );

    // called only while a plugin another worker compiled is still on its way (ss_xmod_sync checks ss_js_xmod_pending first):
    // the guest suspends here so that the event loop can deliver the module instead of compiling it again
    // without JSPI the guest cannot wait here, so the modules still missing are compiled by the sync that follows
    const fleXmodWait = hasJspi()
      ? wrapSuspending(async (): Promise<number> => {
          await this.opts.xmod.waitForPendingModules();
          return 0;
        })
      : (): number => {
          this.opts.xmod.forceMissing();
          return 0;
        };

    const fleIdleWait = wrapSuspending((nowTicks: number, nextTicks: number): Promise<number> =>
      this.enterIdle(nowTicks, nextTicks),
    );

    const fleClipHostRead = wrapSuspending((): Promise<number> => {
      const id = ++this.clipCount;
      return new Promise<number>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (text: string | null): void => {
          if (!this.clipPending.has(id)) return;
          this.clipPending.delete(id);
          if (timer !== null) clearTimeout(timer);
          if (typeof text !== 'string' || text.length === 0) {
            resolve(0);
            return;
          }
          const t = text.length > CLIP_MAX_UNITS ? text.slice(0, CLIP_MAX_UNITS) : text;
          const p = this.callMalloc(2 * (t.length + 1));
          if (!p) {
            resolve(0);
            return;
          }
          const { u8 } = this.views();
          for (let i = 0; i < t.length; i++) {
            const c = t.charCodeAt(i);
            u8[p + 2 * i] = c & 0xff;
            u8[p + 2 * i + 1] = c >>> 8;
          }
          u8[p + 2 * t.length] = 0;
          u8[p + 2 * t.length + 1] = 0;
          resolve(p);
        };
        this.clipPending.set(id, { finish: done });
        timer = setTimeout(() => done(null), CLIP_TIMEOUT_MS);
        if (this.opts.clipRead) this.opts.clipRead(id);
        else done(null);
      });
    });

    const fleClipHostProbe = wrapSuspending((): Promise<number> => {
      const id = ++this.clipCount;
      return new Promise<number>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (has: boolean): void => {
          if (!this.clipProbes.has(id)) return;
          this.clipProbes.delete(id);
          if (timer !== null) clearTimeout(timer);
          resolve(has === true ? 1 : 0);
        };
        this.clipProbes.set(id, { finish: done });
        timer = setTimeout(() => done(false), CLIP_TIMEOUT_MS);
        if (this.opts.clipProbe) this.opts.clipProbe(id);
        else done(false);
      });
    });

    // the operating system's image (a paste of CF_DIB): the page's PNG is copied into the guest's memory, and its count written to *bytes (0: no image)
    const fleClipHostReadPng = wrapSuspending((bytes: number): Promise<number> => {
      const id = ++this.clipCount;
      return new Promise<number>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (png: Uint8Array | null): void => {
          if (!this.clipPngPending.has(id)) return;
          this.clipPngPending.delete(id);
          if (timer !== null) clearTimeout(timer);
          if (!png || png.length === 0) {
            resolve(0);
            return;
          }
          const p = this.callMalloc(png.length);
          if (!p) {
            resolve(0);
            return;
          }
          const { u8 } = this.views();
          u8.set(png, p);
          const b = bytes >>> 0;
          u8[b] = png.length & 0xff;
          u8[b + 1] = (png.length >>> 8) & 0xff;
          u8[b + 2] = (png.length >>> 16) & 0xff;
          u8[b + 3] = png.length >>> 24;
          resolve(p);
        };
        this.clipPngPending.set(id, { finish: done });
        timer = setTimeout(() => done(null), CLIP_TIMEOUT_MS);
        if (this.opts.clipReadPng) this.opts.clipReadPng(id);
        else done(null);
      });
    });

    const fleClipHostProbePng = wrapSuspending((): Promise<number> => {
      const id = ++this.clipCount;
      return new Promise<number>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (has: boolean): void => {
          if (!this.clipProbes.has(id)) return;
          this.clipProbes.delete(id);
          if (timer !== null) clearTimeout(timer);
          resolve(has === true ? 1 : 0);
        };
        this.clipProbes.set(id, { finish: done });
        timer = setTimeout(() => done(false), CLIP_TIMEOUT_MS);
        if (this.opts.clipProbePng) this.opts.clipProbePng(id);
        else done(false);
      });
    });

    const fleFiledlgHostPoll = wrapSuspending(async (): Promise<number> => {
      if (this.fileDlgPending && !this.fileDlgPending.result) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (!this.fileDlgPending || !this.fileDlgPending.result) return 0;
      const p = this.fileDlgPending.result >>> 0;
      this.fileDlgPending = null;
      return p;
    });

    const fleJsWait = wrapSuspending(async (ms: number): Promise<number> => {
      const A = this.audState;
      const delay = ms > 0 ? ms : 0;
      const t0 = performance.now();
      if (A) A.waits++;
      const waitAsync = (
        Atomics as unknown as {
          waitAsync?: (
            ia: Int32Array,
            idx: number,
            val: number,
            ms?: number,
          ) => { async: boolean; value: Promise<string> };
        }
      ).waitAsync;
      if (A?.waitIa && typeof waitAsync === 'function') {
        const r = waitAsync(A.waitIa, 0, 0, delay);
        if (r.async) await r.value;
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      if (A) {
        const drift = performance.now() - t0 - delay;
        if (drift > A.maxWaitDrift) A.maxWaitDrift = drift;
      }
      return 2;
    });

    const env = {
      // ---- Cooperative JSPI thread switcher ----
      ss_wasm_thread_init: (): void => {
        if (this.thrEntry) return;
        const rawEntry = this.exports().ss_wasm_thread_entry as ((idx: number) => void) | undefined;
        if (typeof rawEntry !== 'function') throw new Error('wasm-runtime: export ss_wasm_thread_entry is missing');
        this.thrEntry = wrapPromising(rawEntry);
        this.thrStarted[0] = true;
        this.thrLastYield = performance.now();
        if (typeof MessageChannel === 'function') {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            (ch.port1 as unknown as { unref?: () => void }).unref?.();
            const to = this.thrPendingTo;
            const sp = this.thrPendingSp;
            this.thrPendingTo = -1;
            if (to >= 0) this.threadHandover(to, sp);
          };
          const p1 = ch.port1 as unknown as { unref?: () => void };
          const p2 = ch.port2 as unknown as { unref?: () => void };
          p1.unref?.();
          p2.unref?.();
          this.thrCh = ch;
        }
      },
      ss_wasm_thread_switch: fleWasmThreadSwitch,
      ss_wasm_thread_slot_new: (idx: number): void => {
        this.thrStarted[idx] = false;
        this.thrResume[idx] = null;
      },
      ss_wasm_thread_exit: (to: number, spNew: number): never => {
        throw { fleThreadExit: true, to, sp: spNew >>> 0 };
      },
      ss_wasm_os_thread_spawn: (
        idx: number,
        cstackTop: number,
        tlsPtr: number,
        pthreadPtr: number,
        doneFutexPtr: number,
      ): number => this.spawnOsWorker(idx >>> 0, cstackTop >>> 0, tlsPtr >>> 0, pthreadPtr >>> 0, doneFutexPtr >>> 0),
      ss_wasm_os_wake_main: (): void => {
        this.opts.onOsWake?.();
      },
      ss_js_coop_futex_wait: wrapSuspending((ptr: number, expected: number, ns: bigint): number | Promise<number> => {
        const buf = this.views().buf;
        if (!(buf instanceof SharedArrayBuffer)) return 2;
        const words = new Int32Array(buf);
        const ms = ns < 0n ? Infinity : Number(ns) / 1e6;
        const code = (value: 'ok' | 'not-equal' | 'timed-out'): number =>
          value === 'ok' ? 0 : value === 'not-equal' ? 1 : 2;
        // A guest thread can wait for an OPFS answer from this Worker at any time, including before this wait starts.
        // Under JSPI this Worker therefore always yields, so the request is served; without JSPI it cannot yield.
        if (!hasJspi()) return code(Atomics.wait(words, ptr >>> 2, expected, ms));
        const wait = (
          Atomics as unknown as {
            waitAsync(
              words: Int32Array,
              index: number,
              expected: number,
              ms: number,
            ): { async: true; value: Promise<'ok' | 'timed-out'> } | { async: false; value: 'not-equal' | 'timed-out' };
          }
        ).waitAsync(words, ptr >>> 2, expected, ms);
        return wait.async ? wait.value.then(code) : code(wait.value);
      }),

      // ---- Idle, input ring, registry, locale, xmod, progress, surface ----
      ss_idle_wait: fleIdleWait,
      ss_js_input_poll: (buf: number, max: number): number =>
        this.opts.inputPoll ? this.opts.inputPoll(buf >>> 0, max) : 0,
      ss_js_input_done: (buf: number, n: number): void => {
        this.opts.inputDone?.(buf >>> 0, n);
      },
      ss_js_xmod_load: (ptr: number): number => this.opts.xmod.loadAt(ptr >>> 0),
      ss_js_xmod_pending: (): number => this.opts.xmod.hasPendingSync(),
      ss_js_xmod_wait: fleXmodWait,
      ss_js_xmod_sync: (): number => this.opts.xmod.syncFromShared(),
      ss_js_reg_put: (buf: number, len: number): void => this.putRecord(buf, len),
      ss_js_reg_saved: (buf: number, cap: number): number => {
        const d = this.opts.regSaved?.() ?? null;
        if (!d) return 0;
        // The guest compares the two returned lengths; the callback may release the image.
        const len = d.length;
        const p = buf >>> 0;
        const c = cap >>> 0;
        if (p !== 0 && c >= len) {
          d.copyTo(this.views().u8, p);
          this.opts.regSavedCopied?.();
        }
        return len;
      },
      ss_js_opfs_entry: (id: number, path: number, size: number, modified: number): number => {
        const entry = this.opts.userFiles?.entry(id >>> 0);
        if (!entry) return 0;
        const { dv } = this.views();
        for (let i = 0; i < entry.guestPath.length; i++) {
          dv.setUint16((path >>> 0) + 2 * i, entry.guestPath.charCodeAt(i), true);
        }
        dv.setUint16((path >>> 0) + 2 * entry.guestPath.length, 0, true);
        dv.setBigUint64(size >>> 0, BigInt(entry.size ?? 0), true);
        dv.setBigUint64(modified >>> 0, fileTime(entry.modified), true);
        return entry.size === null ? 2 : 1;
      },
      ss_js_opfs_create: (ptr: number, len: number): number | Promise<number> => {
        const files = this.opts.userFiles;
        const guestPath = this.opfsGuestPath(ptr, len);
        const parts = guestPathToOpfsParts(guestPath);
        if (!files?.canCreate(guestPath) || !parts || !isValidGuestPath(guestPath)) return 0;
        return files
          .mutate(() =>
            files.create({
              guestPath,
              path: files.pathFor(guestPath, parts),
              size: 0,
              modified: Date.now(),
            }),
          )
          .then(
            (id) => id,
            (e: unknown) => {
              this.opfsFailure(e, true);
              return -1;
            },
          );
      },
      ss_js_opfs_move: (src: number, srcLen: number, ptr: number, len: number): number | Promise<number> => {
        const files = this.opts.userFiles;
        if (!files) return 0;
        const oldGuest = this.opfsGuestPath(src, srcLen);
        const oldParts = guestPathToOpfsParts(oldGuest);
        const guestPath = this.opfsGuestPath(ptr, len);
        const parts = guestPathToOpfsParts(guestPath);
        if (!oldParts || !parts || !isValidGuestPath(guestPath)) return 0;
        return files
          .mutate(() => {
            const old = files.byGuestPath(oldGuest) ?? {
              guestPath: oldGuest,
              path: files.pathFor(oldGuest, oldParts),
              size: null,
              modified: 0,
            };
            return files.move(old, guestPath, files.pathFor(guestPath, parts));
          })
          .then(
            (moved) => (moved ? 1 : 0),
            (e: unknown) => this.opfsFailure(e, true),
          );
      },
      ss_js_opfs_io: (op: number, id: number, offset: bigint, ptr: number, len: number): number | Promise<number> => {
        const files = this.opts.userFiles;
        if (!files) return 0;
        // WEB-07: a failed change to a file (write, truncate, flush, commit, remove, move) is a storage write: the page is told and the person is notified. A failed read or size query is refused to the guest and only logged. A read that opens a file may close another one (the pool's cap): that file's failed commit is reported by the pool (onFault), not here
        const failed = (e: unknown): 0 => this.opfsFailure(e, opfsIoWrites(op));
        try {
          if (op === 5)
            return files
              .mutate(async () => {
                if (!files.entry(id >>> 0)) return 0;
                await files.remove(id >>> 0);
                return 1;
              })
              .catch(failed);
          if (op === 6) {
            const guestPath = this.opfsGuestPath(ptr, len);
            const parts = guestPathToOpfsParts(guestPath);
            if (!parts || !isValidGuestPath(guestPath)) return 0;
            return files
              .mutate(async () => {
                const entry = files.entry(id >>> 0);
                return entry && (await files.move(entry, guestPath, files.pathFor(guestPath, parts))) ? 1 : 0;
              })
              .catch(failed);
          }
          const entry = files.entry(id >>> 0);
          if (!entry) return 0;
          const { path } = entry;
          if (op === 4)
            return files
              .mutateFile(path, async () => {
                await files.close(path, offset !== 0n);
                return 1;
              })
              .catch(failed);
          // a new file whose bytes are in RAM is flushed by writing them to OPFS: the flush waits for the file's background save
          if (op === 3 && files.hasRam(path))
            return files.mutateFile(path, () => files.flushRam(path)).then(() => 1, failed);
          const at = Number(offset);
          const n = len >>> 0;
          const writes = op === 1 || op === 2 || op === 8;
          // a refused write marks its save failed whatever the cause, so the save is never published after it
          const refused = (e: unknown): 0 => {
            if (writes) files.markFailed(path);
            return failed(e);
          };
          if (at < 0 || !Number.isSafeInteger(at + n)) return refused(new Error('file offset is out of range'));
          // An asynchronous read must not confirm a newer answer, even if it registered the same file ID.
          const load = this.loadingProject;
          const io = (ioPath: string): number => {
            if (op === 2) files.truncate(ioPath, at);
            else if (op === 3) files.flush(path, ioPath);
            else if (op === 7) this.views().dv.setBigUint64(ptr >>> 0, BigInt(files.size(ioPath)), true);
            else {
              const bytes = this.views().u8.subarray(ptr >>> 0, (ptr >>> 0) + n);
              if (bytes.length !== n || !files.transfer(ioPath, at, bytes, op === 1 || op === 8)) return 0;
              if (op === 0 && n > 0 && load && load.fileId === id >>> 0 && load === this.loadingProject) {
                this.loadingProject = null;
                this.opts.projectLoaded?.(load.dialogId);
              }
            }
            return 1;
          };
          if (writes)
            return files
              .mutateFile(path, async () => {
                const stage = await files.stage(path, op === 8 || (op === 2 && at === 0));
                const done = await files.pool.using(stage, () => io(stage));
                return done === 1 ? 1 : refused(new Error('the guest buffer is out of range'));
              })
              .catch(refused);
          const read = (tries: number): number | Promise<number> => {
            const current = files.entry(id >>> 0);
            if (!current) return 0;
            const pending = files.pendingFileMutation(current.path);
            if (pending)
              return pending
                .then(
                  () => read(tries),
                  () => read(tries),
                )
                .catch(failed);
            const ioPath = files.ioPath(current.path);
            if (files.pool.isOpen(ioPath) || files.hasRam(ioPath)) return io(ioPath);
            if (tries === 0) return failed(new Error(`${current.path} is not open`));
            return files.pool
              .open(ioPath)
              .then(
                () => read(tries - 1),
                (e: unknown) => (e instanceof OpfsDroppedOpenError ? read(tries - 1) : failed(e)),
              )
              .catch(failed);
          };
          return read(3);
        } catch (e) {
          return failed(e);
        }
      },
      ss_js_collate: (flags: number, p1: number, n1: number, p2: number, n2: number): number => {
        const ic = (flags & 1) !== 0;
        const ins = (flags & 2) !== 0;
        const opt: Intl.CollatorOptions = {
          usage: 'sort',
          sensitivity: ic && ins ? 'base' : ic ? 'accent' : ins ? 'case' : 'variant',
          ignorePunctuation: (flags & 4) !== 0,
          numeric: (flags & 8) !== 0,
        };
        const key = `${opt.sensitivity}|${opt.ignorePunctuation ? 1 : 0}|${opt.numeric ? 1 : 0}`;
        let coll = this.collators.get(key);
        if (!coll) {
          coll = new Intl.Collator('en-US', opt);
          this.collators.set(key, coll);
        }
        const { u8 } = this.views();
        const a1 = p1 >>> 0;
        const a2 = p2 >>> 0;
        const l1 = n1 >>> 0;
        const l2 = n2 >>> 0;
        const s1 = this.decUtf16.decode(u8.slice(a1, a1 + 2 * l1));
        const s2 = this.decUtf16.decode(u8.slice(a2, a2 + 2 * l2));
        const cmp = coll.compare(s1, s2);
        return cmp < 0 ? 1 : cmp > 0 ? 3 : 2;
      },
      ss_js_normalize: (form: number, srcPtr: number, srcLen: number, dstPtr: number, dstCap: number): number => {
        const name = form === 1 ? 'NFC' : form === 2 ? 'NFD' : form === 5 ? 'NFKC' : form === 6 ? 'NFKD' : null;
        if (!name) return 0;
        const sp = srcPtr >>> 0;
        const sl = srcLen >>> 0;
        if (sl === 0) return 0;
        const { u8 } = this.views();
        let s = '';
        for (let i = 0; i < sl; i++) {
          const o = sp + i * 2;
          s += String.fromCharCode((u8[o] ?? 0) | ((u8[o + 1] ?? 0) << 8));
        }
        const out = s.normalize(name);
        const ol = out.length;
        const dp = dstPtr >>> 0;
        const dc = dstCap >>> 0;
        if (dp !== 0 && dc > 0) {
          if (ol > dc) return -(ol | 0);
          for (let i = 0; i < ol; i++) {
            const ch = out.charCodeAt(i);
            const o = dp + i * 2;
            u8[o] = ch & 0xff;
            u8[o + 1] = ch >>> 8;
          }
        }
        return ol | 0;
      },
      ss_js_progress: (entries: number): void => {
        this.opts.onProgress?.(entries);
      },
      ss_js_desk_poll: (): void => {
        this.opts.onDeskPoll?.();
      },
      ss_js_surface_event: (kind: number, lid: number, pixels: number, w: number, h: number, stride: number): void => {
        this.opts.onSurfaceEvent?.(kind, lid >>> 0, pixels >>> 0, w >>> 0, h >>> 0, stride >>> 0);
      },

      // ---- Online WinINet HTTP relay (POST /_net, L-106) ----
      ss_js_online: (): number => (typeof navigator === 'undefined' || navigator.onLine !== false ? 1 : 0),
      ss_js_http_start: (
        methodPtr: number,
        methodLen: number,
        urlPtr: number,
        urlLen: number,
        hdrPtr: number,
        hdrLen: number,
        bodyPtr: number,
        bodyLen: number,
      ): number => {
        const { u8 } = this.views();
        const mp = methodPtr >>> 0;
        const ml = methodLen >>> 0;
        const up = urlPtr >>> 0;
        const ul = urlLen >>> 0;
        const hp = hdrPtr >>> 0;
        const hl = hdrLen >>> 0;
        const bp = bodyPtr >>> 0;
        const bl = bodyLen >>> 0;
        const method = ml > 0 ? this.decUtf8.decode(u8.slice(mp, mp + ml)) : 'GET';
        const url = ul > 0 ? this.decUtf8.decode(u8.slice(up, up + ul)) : '';
        const rawHdrs = hl > 0 ? this.decUtf8.decode(u8.slice(hp, hp + hl)) : '';
        const bodyBase64 = bp !== 0 && bl > 0 ? bytesToBase64(u8.slice(bp, bp + bl)) : undefined;
        const id = ++this.httpNextId;
        const slot: HttpSlot = {
          state: 'pending',
          status: 0,
          errorCode: 0,
          headersBytes: new Uint8Array(0),
          bodyBytes: new Uint8Array(0),
        };
        this.httpSlots.set(id, slot);
        if (!validateUpstreamUrl(url)) {
          slot.errorCode = -2;
          slot.state = 'error';
          this.opts.onOsWake?.();
          return id | 0;
        }
        const payload = {
          method,
          url,
          headers: parseRawHeaders(rawHdrs),
          ...(bodyBase64 ? { bodyBase64 } : {}),
        };
        void (async () => {
          try {
            const res = await fetch('/_net', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            if (!res.ok) {
              slot.errorCode = res.status === 403 ? -2 : -1;
              slot.state = 'error';
              return;
            }
            const upStatus = Number(res.headers.get('X-Net-Status') ?? '0');
            if (!Number.isFinite(upStatus) || upStatus <= 0) {
              slot.errorCode = Number(res.headers.get('X-Net-Error-Code') ?? '-1') === -2 ? -2 : -1;
              slot.state = 'error';
              return;
            }
            slot.status = upStatus;
            slot.headersBytes = decodeNetHeaders(res.headers.get('X-Net-Headers'));
            slot.bodyBytes = new Uint8Array(await res.arrayBuffer());
            slot.state = 'done';
          } catch {
            slot.errorCode = -1;
            slot.state = 'error';
          } finally {
            this.opts.onOsWake?.();
          }
        })();
        return id | 0;
      },
      ss_js_http_poll: (
        handle: number,
        statusOutPtr: number,
        bodyLenOutPtr: number,
        hdrBufPtr: number,
        hdrCap: number,
        hdrLenOutPtr: number,
      ): number => {
        const slot = this.httpSlots.get(handle | 0);
        if (!slot) return -1;
        if (slot.state === 'pending') return 0;
        if (slot.state === 'error') return slot.errorCode | 0;
        const { u8, dv } = this.views();
        if (statusOutPtr !== 0) dv.setUint32(statusOutPtr >>> 0, slot.status >>> 0, true);
        if (bodyLenOutPtr !== 0) dv.setUint32(bodyLenOutPtr >>> 0, slot.bodyBytes.byteLength >>> 0, true);
        const copyLen = Math.min(hdrCap >>> 0, slot.headersBytes.byteLength);
        if (hdrBufPtr !== 0 && copyLen > 0) {
          u8.set(slot.headersBytes.subarray(0, copyLen), hdrBufPtr >>> 0);
        }
        if (hdrLenOutPtr !== 0) dv.setUint32(hdrLenOutPtr >>> 0, copyLen >>> 0, true);
        return 1;
      },
      ss_js_http_read: (handle: number, offset: number, dstPtr: number, cap: number): number => {
        const slot = this.httpSlots.get(handle | 0);
        if (!slot || slot.state !== 'done') return -1;
        const off = offset >>> 0;
        const want = cap >>> 0;
        if (off >= slot.bodyBytes.byteLength || want === 0) return 0;
        const n = Math.min(want, slot.bodyBytes.byteLength - off);
        this.views().u8.set(slot.bodyBytes.subarray(off, off + n), dstPtr >>> 0);
        return n | 0;
      },
      ss_js_http_close: (handle: number): void => {
        this.httpSlots.delete(handle | 0);
      },

      // ---- Bidirectional untruncated WebView2 host bridge (L-106) ----
      ss_js_wv2_op: (id: number, opCode: number, seq: number, dataPtr: number, len: number): void => {
        const op = WV2_OP_NAMES[opCode >>> 0];
        if (!op || !this.wv2Handler) return;
        const p = dataPtr >>> 0;
        const n = len >>> 0;
        const data = p !== 0 && n > 0 ? this.decUtf8.decode(this.views().u8.slice(p, p + n)) : '';
        this.wv2Handler({ id: id >>> 0, op, seq: seq >>> 0, data });
      },
      ss_js_wv2_poll: (metaPtr: number, bufPtr: number, cap: number): number => {
        const next = this.wv2Replies.shift();
        if (!next) return -1;
        const { u8, dv } = this.views();
        const mp = metaPtr >>> 0;
        if (mp !== 0) {
          dv.setUint32(mp, next.id >>> 0, true);
          dv.setUint32(mp + 4, WV2_REPLY_CODES[next.kind] >>> 0, true);
          dv.setUint32(mp + 8, next.seq >>> 0, true);
        }
        const encoded = this.enc.encode(next.payload);
        const n = Math.min(cap >>> 0, encoded.byteLength);
        if (bufPtr !== 0 && n > 0) u8.set(encoded.subarray(0, n), bufPtr >>> 0);
        return n | 0;
      },

      // ---- Clipboard ----
      ss_clip_host_write: (units: number, bytes: number): void => {
        if (!this.opts.clipWrite) return;
        const u = units >>> 0;
        const b = bytes >>> 0;
        this.opts.clipWrite(this.decUtf16.decode(this.views().u8.slice(u, u + b)));
      },
      ss_clip_host_write_png: (png: number, bytes: number): void => {
        if (!this.opts.clipWritePng) return;
        const p = png >>> 0;
        this.opts.clipWritePng(this.views().u8.slice(p, p + (bytes >>> 0)));
      },
      ss_clip_host_read: fleClipHostRead,
      ss_clip_host_probe: fleClipHostProbe,
      ss_clip_host_read_png: fleClipHostReadPng,
      ss_clip_host_probe_png: fleClipHostProbePng,

      // ---- MIDI (AUD-01): the ports of the page; a handle keeps the token (ss_midi_host_port) of the port it was opened on ----
      ss_midi_host_count: (dir: number): number => (this.opts.midiPortCount?.(dir >>> 0) ?? 0) >>> 0,
      ss_midi_host_port: (dir: number, index: number): number =>
        (this.opts.midiPort?.(dir >>> 0, index >>> 0) ?? 0) >>> 0,
      ss_midi_host_name: (dir: number, index: number, dst: number, cap: number): number =>
        writeUtf16Units(this.views().u8, dst >>> 0, cap >>> 0, this.opts.midiPortName?.(dir >>> 0, index >>> 0) ?? ''),
      ss_midi_host_send: (token: number, msg: number, n: number): void => {
        this.opts.midiSend?.(token >>> 0, shortMidiBytes(msg, n));
      },
      ss_midi_host_long_byte: (b: number): void => {
        this.midiLong.add(b);
      },
      ss_midi_host_long_send: (token: number): void => {
        this.opts.midiSend?.(token >>> 0, this.midiLong.take());
      },
      ss_js_midi_poll: (buf: number, max: number): number => this.midiPoll(buf >>> 0, max >>> 0),
      // the browser's output devices (audio/worker-hook.ts): entry k is DirectSound device k (runtime/ss_dsound.c)
      ss_js_audio_output_count: (): number => audioOutputs().length,
      ss_js_audio_output_name: (k: number, dst: number, cap: number): number =>
        writeUtf16Units(this.views().u8, dst >>> 0, cap >>> 0, audioOutputs()[k >>> 0]?.label ?? ''),
      ss_js_audio_output_guid: (k: number, dst: number): void => {
        const g = audioOutputs()[k >>> 0]?.guid;
        if (g) this.views().u8.set(g, dst >>> 0);
      },
      ss_js_audio_output_route: (guid: number): void => selectAudioOutput(guestGuid(this.views().u8, guid >>> 0)),
      ss_js_audio_output_result: audioOutputResult,
      ss_js_audio_output_fallback: audioOutputFallback,
      ss_js_audio_output_wait: (ms: number): number => waitAudioOutput(ms >>> 0),

      // ---- File dialog ----
      ss_filedlg_host_pick: (requestJsonPtr: number): number => {
        const request: unknown = JSON.parse(this.readCStr(requestJsonPtr));
        if (this.fileDlgPending) return this.writeCStringMalloc('CANCEL');
        // A new dialog supersedes an unread Open answer, even if its own answer is cancelled or refused.
        this.loadingProject = null;
        const id = ++this.fileDlgCount;
        const pending: FileDlgPending = { id, result: 0, answered: false };
        const done = (text: string): void => {
          pending.result = this.writeCStringMalloc(text);
        };
        this.fileDlgPending = pending;
        this.fileDlgAnswerFn = (answerId: number, rawAnswer: unknown): boolean => {
          if (this.fileDlgPending !== pending || pending.id !== answerId || pending.answered) return false;
          pending.answered = true;
          const answer = rawAnswer as FileDlgAnswer | null;
          void (async () => {
            if (!answer || !answer.ok || !Array.isArray(answer.items) || answer.items.length === 0) {
              done('CANCEL');
              return;
            }
            const lines = ['OK'];
            if (typeof answer.typeIndex === 'number' && Number.isInteger(answer.typeIndex) && answer.typeIndex >= 1) {
              lines.push(`TYPE\t${answer.typeIndex}`);
            }
            const files = this.opts.userFiles;
            if (!files) {
              done('CANCEL');
              return;
            }
            let checked: { it: FileDlgItem; parts: string[] }[];
            try {
              // every item is checked before the first one is registered or reserved: a refused answer leaves no entry and no Save path behind
              checked = answer.items.map((it) => {
                if (
                  !it ||
                  !['R', 'E', 'S', 'D'].includes(it.role) ||
                  ((it.path !== 'C:\\' || it.role !== 'D') && !isValidGuestPath(it.path))
                ) {
                  throw new Error('invalid file dialog answer');
                }
                const parts = guestPathToOpfsParts(it.path);
                if (it.role === 'D') {
                  if (!parts && it.path !== 'C:\\') throw new Error('invalid folder');
                  return { it, parts: parts ?? [] };
                }
                if (!parts) throw new Error('reserved file path');
                if (it.role !== 'S' && !it.opfs) throw new Error('missing file metadata');
                return { it, parts };
              });
            } catch (e) {
              // the page's answer is malformed, not the storage: logged only, no storage notice (WEB-07)
              this.opts.log('warn', `file dialog answer refused: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
              done('CANCEL');
              return;
            }
            try {
              const opened = openedPath(answer);
              let openedFileId: number | null = null;
              await files.mutate(async () => {
                for (const { it, parts } of checked) {
                  if (it.role === 'D') {
                    lines.push(`D\t0\t0\t0\t${it.path}`);
                    continue;
                  }
                  const path = it.opfs?.path.replace(/^\//, '') ?? files.pathFor(it.path, parts);
                  if (it.role === 'S') {
                    files.reserveSave(it.path, path);
                    if (it.replace && it.opfs) {
                      const { size, modified } = it.opfs;
                      const fileId = files.register({ guestPath: it.path, path, size, modified });
                      lines.push(`S\t${fileId}\t${size}\t${fileTime(modified)}\t${it.path}`);
                    } else lines.push(`S\t0\t0\t0\t${it.path}`);
                    continue;
                  }
                  const meta = it.opfs;
                  if (!meta) throw new Error('missing file metadata');
                  const entry = { guestPath: it.path, path, size: meta.size, modified: meta.modified };
                  const fileId = files.register(entry);
                  if (it.role === 'R' && it.path === opened) openedFileId ??= fileId;
                  lines.push(`${it.role}\t${fileId}\t${entry.size}\t${fileTime(entry.modified)}\t${it.path}`);
                }
                if (opened !== undefined) this.opts.fileDlgOpened?.(opened);
              });
              done(lines.join('\n'));
              if (pending.result && openedFileId !== null && opened?.toLowerCase().endsWith('.flp')) {
                this.loadingProject = { dialogId: id, fileId: openedFileId };
              }
            } catch (e) {
              this.opfsFailure(e, true);
              done('CANCEL');
            }
          })().catch(() => done('CANCEL'));
          return true;
        };
        if (this.opts.fileDlg) this.opts.fileDlg(id, request);
        else done('CANCEL');
        return 0;
      },
      ss_filedlg_host_poll: fleFiledlgHostPoll,

      // ---- Audio SAB transport ----
      ss_js_init: (): number => this.audioInit(),
      // the output rate the page gave the ring (audio-init.sampleRate); 0 without a page (ss_tp_sample_rate then takes the default)
      ss_js_sample_rate: (): number => (globalThis as unknown as AudioGlobalScope).ssAudioSab?.sampleRate ?? 0,
      ss_js_consumed: (): number => {
        const A = this.audState;
        return A ? consumedFrames(A) : 0;
      },
      ss_js_rd_age_ms: (): number => {
        const A = this.audState;
        return A ? rdAgeMs(A) : 0;
      },
      ss_js_publish: (p: number, nRaw: number, first: number, _rate: number): void => {
        const A = this.audState;
        if (A) publishInterleaved(A, this.views().buf, p, nRaw, first);
      },
      ss_js_publish_planar: (pL: number, pR: number, nRaw: number, first: number, _rate: number): void => {
        const A = this.audState;
        if (A) publishPlanar(A, this.views().buf, pL, pR, nRaw, first);
      },
      ss_js_capture_planar: (pL: number, pR: number, nRaw: number): void => {
        capturePlanar(this.audState ?? null, this.views().buf, pL, pR, nRaw);
      },
      ss_js_rewrite: (p: number, nRaw: number, first: number, guardRaw: number): void => {
        const A = this.audState;
        if (!A) return;
        const n = nRaw >>> 0;
        const guard = guardRaw >>> 0;
        const rd = A.rdHi + (Atomics.load(A.h, W.RD) >>> 0);
        const from = first > rd + guard ? first : rd + guard;
        const end = first + n < A.wr ? first + n : A.wr;
        if (end <= from) return;
        const src = new Float32Array(this.views().buf, p >>> 0, n * 2);
        const cnt = end - from;
        const sOff = (from - first) * 2;
        const dst = from & A.mask;
        const c1 = Math.min(cnt, A.cap - dst);
        A.d.set(src.subarray(sOff, sOff + c1 * 2), dst * 2);
        if (c1 < cnt) A.d.set(src.subarray(sOff + c1 * 2, sOff + cnt * 2), 0);
        markRange(A, from, cnt, 0);
      },
      ss_js_state: (state: number, rate: number): void => {
        const A = this.audState;
        if (!A) return;
        Atomics.store(A.h, W.RATE, rate >>> 0);
        Atomics.store(A.h, W.STATE, state >>> 0);
      },
      ss_js_now: (): number => performance.now(),
      ss_js_unlock: (first: number, n: number): void => {
        const A = this.audState;
        if (!A) return;
        if (A.unlocks.length < 4000)
          A.unlocks.push({ first, n: n >>> 0, t: performance.timeOrigin + performance.now() });
      },
      ss_js_pulse: (
        real: number,
        virt: number,
        consumed: number,
        written: number,
        nthr: number,
        tot: number,
        mx: number,
        cnt: number,
        mixer: number,
        ucN: number,
        ucSum: number,
        ucMax: number,
        ucOver78: number,
      ): void => {
        const A = this.audState;
        if (!A) return;
        const count = Math.min(nthr >>> 0, 32);
        const { buf } = this.views();
        const fTot = new Float64Array(buf, tot >>> 0, count);
        const fMx = new Float64Array(buf, mx >>> 0, count);
        const fCnt = new Float64Array(buf, cnt >>> 0, count);
        const t: [number, number, number][] = [];
        for (let i = 0; i < count; i++) t.push([fTot[i] ?? 0, fMx[i] ?? 0, fCnt[i] ?? 0]);
        const scope = globalThis as unknown as AudioGlobalScope;
        scope.postMessage?.({
          type: 'audio-pulse',
          real,
          epoch: performance.timeOrigin + real,
          virt,
          consumed,
          written,
          threads: t,
          mixer,
          unlockCompute: { n: ucN, sumMs: ucSum, maxMs: ucMax, over78: ucOver78 },
        });
      },
      ss_js_wait: fleJsWait,
      __asyncjs__ss_js_wait: fleJsWait,
      ss_js_asio_wait: (leadRaw: number, timeoutMsRaw: number): void => {
        const A = this.audState;
        if (!A) return;
        const lead = leadRaw >>> 0;
        const timeoutMs = timeoutMsRaw >>> 0;
        Atomics.store(A.h, W.ASIO_LEAD, lead | 0);
        const seen = Atomics.load(A.h, W.ASIO_WAKE);
        const rd = Atomics.load(A.h, W.RD) >>> 0;
        const wr = Atomics.load(A.h, W.WR) >>> 0;
        if (((wr - rd) | 0) < (lead | 0)) return;
        Atomics.wait(A.h, W.ASIO_WAKE, seen, timeoutMs);
      },
      ss_js_asio_input: (on: number): void => {
        noteInputDriverState(this.audState?.ih, on);
      },
      ss_js_record_input: (on: number): number => {
        const ih = this.audState?.ih;
        const scope = globalThis as unknown as AudioGlobalScope;
        if (!ih || !scope.postMessage) return MIC_REPLY.unavailable;
        // Only a request owns the reply slot: a disarm (on = 0) leaves it alone, so it cannot overwrite the reply of the request that follows.
        const armed = on !== 0;
        if (armed) Atomics.store(ih, IN_W.RECORD_REPLY, MIC_REPLY.pending);
        scope.postMessage({ type: 'audio-record-input', on: armed, at: performance.timeOrigin + performance.now() });
        return armed ? MIC_REPLY.pending : MIC_REPLY.unavailable;
      },
      ss_js_record_input_poll: wrapSuspending((): number | Promise<number> => {
        const ih = this.audState?.ih;
        if (!ih) return MIC_REPLY.unavailable;
        const reply = Atomics.load(ih, IN_W.RECORD_REPLY);
        if (reply !== MIC_REPLY.pending) return reply;
        return new Promise((resolve) => setTimeout(() => resolve(Atomics.load(ih, IN_W.RECORD_REPLY)), 0));
      }),
      ss_js_asio_wake: (leadRaw: number): void => {
        const A = this.audState;
        if (!A) return;
        Atomics.store(A.h, W.ASIO_LEAD, (leadRaw >>> 0) | 0);
        Atomics.add(A.h, W.ASIO_WAKE, 1);
        Atomics.notify(A.h, W.ASIO_WAKE, 0x7fffffff);
      },

      // ---- Minimal libc / Emscripten runtime shims ----
      exit: (code: number): never => this.triggerExit(code),
      _abort_js: (): never => {
        throw new Error('wasm abort');
      },
      abort: (): never => {
        throw new Error('wasm abort');
      },
      __assert_fail: (cond: number, file: number, line: number, func: number): never => {
        throw new Error(
          `Assertion failed: ${this.readCStr(cond)}, at: ${this.readCStr(file)}:${line} (${this.readCStr(func)})`,
        );
      },
      emscripten_get_now: (): number => performance.now(),
      emscripten_date_now: (): number => Date.now(),
      emscripten_get_heap_max: (): number => Math.min(this.maxPages * WASM_PAGE_BYTES, 4294901760),
      emscripten_resize_heap: (requestedSize: number): number =>
        this.memory ? resizeHeap(this.memory, requestedSize, this.maxPages) : 0,
      emscripten_notify_memory_growth: (_idx: number): void => {
        /* views refresh lazily in views() */
      },
      _emscripten_throw_longjmp: (): never => {
        throw new Error('wasm longjmp: unexpected JS unwind');
      },
      emscripten_exit_with_live_runtime: (): never => this.triggerExit(0),
      emscripten_num_logical_cores: (): number =>
        typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4,
      emscripten_check_blocking_allowed: (): void => {
        /* dedicated Worker allows Atomics.wait */
      },
      _emscripten_init_main_thread_js: (tb: number): void => {
        const ex = this.exports();
        const initThread = ex._emscripten_thread_init as
          | ((tb: number, isMain: number, isRt: number, canBlock: number, stackSize: number, prof: number) => void)
          | undefined;
        if (typeof initThread === 'function') initThread(tb >>> 0, 0, 1, 1, DEFAULT_STACK_SIZE, 0);
        const initTls = ex._emscripten_tls_init as (() => void) | undefined;
        if (typeof initTls === 'function') initTls();
        this.tlsInitialized = true;
      },
      _emscripten_thread_set_strongref: (_thread: number, _isStrong: number): void => {
        /* no-op */
      },
      _emscripten_thread_mailbox_await: (_pthreadPtr: number): void => {
        /* no-op */
      },
      _emscripten_receive_on_main_thread_js: (): number => 0,
      _emscripten_notify_mailbox_postmessage: (_target: number, _curr: number): void => {
        /* no-op */
      },
      __pthread_create_js: (): number => ENOSYS,
      _emscripten_thread_cleanup: (_thread: number): void => {
        /* no-op */
      },
      __syscall_fcntl64: (): number => 0,
      __syscall_ioctl: (fd: number, op: number): number =>
        (fd === 1 || fd === 2) && op >>> 0 === TIOCGWINSZ ? 0 : -ENOTTY,
      __syscall_fstat64: (fd: number, buf: number): number => {
        if (fd < 0 || fd > 2) return -EBADF;
        const { dv } = this.views();
        const p = buf >>> 0;
        for (let i = 0; i < 96; i += 4) dv.setUint32(p + i, 0, true);
        dv.setUint32(p + 4, 0o020620, true); // S_IFCHR | 0620
        dv.setUint32(p + 8, 1, true);
        dv.setInt32(p + 32, 4096, true);
        return 0;
      },
    };

    const wasi: Record<string, unknown> = {
      proc_exit: (code: number): never => this.triggerExit(code),
      clock_time_get: (id: number, _precision: bigint, ptime: number): number => {
        const ns =
          id === 0
            ? BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6))
            : BigInt(Math.round(performance.now() * 1e6));
        this.views().dv.setBigUint64(ptime >>> 0, ns, true);
        return 0;
      },
      fd_write: (fd: number, iov: number, iovcnt: number, pnum: number): number => {
        if (fd !== 1 && fd !== 2) return EBADF;
        const { u8, dv } = this.views();
        const base = iov >>> 0;
        const dec = fd === 1 ? this.decOut : this.decErr;
        let written = 0;
        let chunk = '';
        for (let i = 0; i < iovcnt; i++) {
          const p = dv.getUint32(base + i * 8, true);
          const l = dv.getUint32(base + i * 8 + 4, true);
          if (l > 0) {
            chunk += dec.decode(u8.slice(p, p + l), { stream: true });
            written += l;
          }
        }
        if (fd === 1) {
          this.stdoutBuf += chunk;
          for (let nl = this.stdoutBuf.indexOf('\n'); nl >= 0; nl = this.stdoutBuf.indexOf('\n')) {
            const line = this.stdoutBuf.slice(0, nl);
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
            this.opts.stdout(line);
          }
        } else {
          this.stderrBuf += chunk;
          for (let nl = this.stderrBuf.indexOf('\n'); nl >= 0; nl = this.stderrBuf.indexOf('\n')) {
            const line = this.stderrBuf.slice(0, nl);
            this.stderrBuf = this.stderrBuf.slice(nl + 1);
            this.opts.stderr(line);
          }
        }
        dv.setUint32(pnum >>> 0, written, true);
        return 0;
      },
      fd_read: (): number => EBADF,
      fd_pread: (): number => EBADF,
      fd_seek: (): number => ESPIPE,
      fd_close: (fd: number): number => (fd >= 0 && fd < 3 ? 0 : EBADF),
      environ_sizes_get: (pcount: number, pbufSize: number): number => {
        const list = envEntries();
        const bytes = list.reduce((acc, b) => acc + b.length, 0);
        const { dv } = this.views();
        dv.setUint32(pcount >>> 0, list.length, true);
        dv.setUint32(pbufSize >>> 0, bytes, true);
        return 0;
      },
      environ_get: (penviron: number, pbuf: number): number => {
        const list = envEntries();
        const { u8, dv } = this.views();
        const pp = penviron >>> 0;
        let b = pbuf >>> 0;
        for (let i = 0; i < list.length; i++) {
          const bytes = list[i]!;
          dv.setUint32(pp + i * 4, b, true);
          u8.set(bytes, b);
          b += bytes.length;
        }
        return 0;
      },
      args_sizes_get: (pcount: number, pbufSize: number): number => {
        const list = argEntries();
        const bytes = list.reduce((acc, b) => acc + b.length, 0);
        const { dv } = this.views();
        dv.setUint32(pcount >>> 0, list.length, true);
        dv.setUint32(pbufSize >>> 0, bytes, true);
        return 0;
      },
      args_get: (pargv: number, pbuf: number): number => {
        const list = argEntries();
        const { u8, dv } = this.views();
        const pp = pargv >>> 0;
        let b = pbuf >>> 0;
        for (let i = 0; i < list.length; i++) {
          const bytes = list[i]!;
          dv.setUint32(pp + i * 4, b, true);
          u8.set(bytes, b);
          b += bytes.length;
        }
        return 0;
      },
    };

    // Without JSPI the wasm caller cannot wait for the Promise these imports return, so they refuse before any file work starts.
    const userFileImport = <T extends (...args: never[]) => number | Promise<number>>(
      name: 'ss_js_opfs_create' | 'ss_js_opfs_move' | 'ss_js_opfs_io',
      fn: T,
    ): T =>
      hasJspi()
        ? wrapSuspending(fn)
        : (((): number => {
            this.opts.log('warn', `${name} is refused: stack switching (JSPI) is unavailable`);
            return userFileFailure(name);
          }) as unknown as T);

    return {
      userFiles: env,
      imports: {
        env: {
          ...env,
          ss_js_opfs_create: userFileImport('ss_js_opfs_create', env.ss_js_opfs_create),
          ss_js_opfs_move: userFileImport('ss_js_opfs_move', env.ss_js_opfs_move),
          ss_js_opfs_io: userFileImport('ss_js_opfs_io', env.ss_js_opfs_io),
        } as WebAssembly.ModuleImports,
        wasi_snapshot_preview1: wasi as WebAssembly.ModuleImports,
      },
    };
  }
}
