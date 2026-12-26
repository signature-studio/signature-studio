// Dedicated OS Web Worker pthread for real-time Virtual ASIO and TIME_CRITICAL FL mixer threads (Crucible M3-B).
// Shares engine.wasm WebAssembly.Memory (SharedArrayBuffer) with Worker #1, runs its own C shadow stack +
// __wasm_init_tls block + musl struct pthread, mirrors loaded xmod plugins via shared SAB, and wakes directly
// from AudioWorklet Atomics.notify on W.ASIO_WAKE with zero UI-thread involvement.

import { validateUpstreamUrl } from '../../shared/net-proxy.ts';
import { MIC_REPLY, noteInputDriverState, W } from '../audio/ring-layout.ts';
import { OUTPUT_FAILURE } from '../audio/output-device.ts';
import {
  capturePlanar,
  consumedFrames,
  makeAudioSabState,
  publishInterleaved,
  publishPlanar,
  rdAgeMs,
} from '../audio/transport-sab.ts';
import { resizeHeap, WASM_PAGE_BYTES } from './heap-grow.ts';
import { guestUserFiles } from './guest-user-files.ts';
import { HostFiles, installHostFiles } from './hostfiles.ts';
import { hasJspi, wrapPromising, wrapSuspending } from './jspi.ts';
import { LazyByteClient, LazyFileSource } from './lazy-file.ts';
import { SabChunkClient } from './chunk-io.ts';
import { mountLazyTree } from './lazy-tree.ts';
import { MidiPortTable, pthreadMidiImports } from './midi-ports.ts';
import { isFileOp } from './reg-journal.ts';
import { releaseThreadJoin } from './thread-done.ts';
import {
  installXmod,
  XmodLoader,
  type XmodModuleMessage,
  type XmodReleasedMessage,
  type XmodSyncDescriptor,
} from './xmod.ts';

interface PthreadWorkerScope {
  onmessage: ((ev: MessageEvent<PthreadWorkerInit | XmodModuleMessage | XmodReleasedMessage>) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}
declare const self: PthreadWorkerScope;

const EBADF = 8;
const ESPIPE = 70;
const ENOTTY = 59;
const ENOSYS = 52;
const TIOCGWINSZ = 0x5413;

export interface PthreadAudioSab {
  sab: SharedArrayBuffer;
  cap: number;
  dataOffset: number;
  sampleRate: number;
  inSab?: SharedArrayBuffer;
  inCap?: number;
  inDataOffset?: number;
}

export interface PthreadWorkerInit {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  tid: number;
  cStackTop: number;
  tlsPtr: number;
  pthreadPtr: number;
  doneFutexPtr: number;
  maxPages: number;
  audioSab: PthreadAudioSab | null;
  /** AUD-01: the page's MIDI ports (midi-ports.ts) */
  midi: SharedArrayBuffer | null;
  xmod: XmodSyncDescriptor;
}

let activeXmod: XmodLoader | null = null;
/** Decision 0314: the decoded chunks one OS thread keeps for the lazy install tree (the engine thread keeps the default budget) */
const PTHREAD_TREE_CACHE_BYTES = 16 * 1024 * 1024;

self.onmessage = (ev: MessageEvent<PthreadWorkerInit | XmodModuleMessage | XmodReleasedMessage>) => {
  const msg = ev.data;
  // runPthread sets activeXmod before its first await, and the init message is always the first one this worker gets
  if ('t' in msg) {
    if (msg.t === 'xmod-released') activeXmod?.wake();
    else activeXmod?.receiveCompiledModule(msg.lazyIdx, msg.module);
    return;
  }
  // a failure before the guest runs is reported to the page as the guest's own errors are (runPthread's try), so the page is never left waiting for this thread
  runPthread(msg).catch((err: unknown) => {
    releaseThreadJoin(msg.memory, msg.doneFutexPtr);
    self.postMessage({ t: 'error', tid: msg.tid, message: String((err as Error)?.stack ?? err) });
    self.postMessage({ t: 'done', tid: msg.tid });
    self.close();
  });
};

async function runPthread(init: PthreadWorkerInit): Promise<void> {
  const {
    module,
    memory,
    tid,
    cStackTop,
    tlsPtr,
    pthreadPtr,
    doneFutexPtr,
    maxPages,
    audioSab,
    midi: midiSab,
    xmod: xmodDesc,
  } = init;
  const aud = audioSab ? makeAudioSabState(audioSab) : null;
  const userFiles = guestUserFiles((request) => self.postMessage(request));
  const decOut = new TextDecoder();
  const decErr = new TextDecoder();
  const decUtf8 = new TextDecoder();
  const decUtf16 = new TextDecoder('utf-16le');
  const collators = new Map<string, Intl.Collator>();
  let httpNextId = 0;
  const httpSlots = new Map<
    number,
    { ok: boolean; errorCode: number; status: number; headersBytes: Uint8Array; bodyBytes: Uint8Array }
  >();
  let stdoutBuf = '';
  let stderrBuf = '';

  let cachedBuf: ArrayBufferLike | null = null;
  let cachedU8 = new Uint8Array(0);
  let cachedDv = new DataView(new ArrayBuffer(0));
  const views = (): { buf: ArrayBufferLike; u8: Uint8Array; dv: DataView } => {
    const buf = memory.buffer;
    if (buf !== cachedBuf || cachedU8.byteLength !== buf.byteLength) {
      cachedBuf = buf;
      cachedU8 = new Uint8Array(buf);
      cachedDv = new DataView(buf);
    }
    return { buf, u8: cachedU8, dv: cachedDv };
  };

  const readCStr = (ptr: number): string => {
    const p = ptr >>> 0;
    if (p === 0) return '';
    const { u8 } = views();
    let end = p;
    while (end < u8.length && u8[end] !== 0) end++;
    return decUtf8.decode(u8.slice(p, end));
  };

  const flushStreams = (): void => {
    if (stdoutBuf.length > 0) {
      self.postMessage({ t: 'stdout', line: stdoutBuf });
      stdoutBuf = '';
    }
    if (stderrBuf.length > 0) {
      self.postMessage({ t: 'stderr', line: stderrBuf });
      stderrBuf = '';
    }
  };

  let instance: WebAssembly.Instance | null = null;
  const hostFiles = new HostFiles(() => memory);
  if (xmodDesc.lazy.length > 0 && !xmodDesc.lazyShared)
    throw new Error('the lazy files came without their shared block');
  const lazyClient = xmodDesc.lazyShared ? new LazyByteClient(xmodDesc.lazyShared) : null;
  const lazySources = lazyClient ? xmodDesc.lazy.map((l) => new LazyFileSource(l, lazyClient)) : [];
  for (const lf of lazySources) hostFiles.addPersistent(`${xmodDesc.root}/${lf.path}`, lf);
  // Decision 0314: the lazy install tree of the bundle, read by this thread through the same channel (each thread keeps its own chunk cache)
  if (xmodDesc.vfs)
    mountLazyTree(
      hostFiles,
      xmodDesc.root,
      xmodDesc.vfs.index,
      new SabChunkClient(xmodDesc.vfs.shared),
      PTHREAD_TREE_CACHE_BYTES,
    );
  const xmodLoader = new XmodLoader(
    xmodDesc.root,
    lazySources,
    () => (instance?.exports ?? null) as Record<string, unknown> | null,
    () => memory,
    xmodDesc.syncSab,
    xmodDesc.compiledModules,
    xmodDesc.owner,
  );
  xmodLoader.onModuleCompiled = (lazyIdx, module) => self.postMessage({ t: 'xmod-module', lazyIdx, module });
  xmodLoader.onClaimFailed = () => self.postMessage({ t: 'xmod-released' });
  activeXmod = xmodLoader;

  let audioOutputResult = 0;
  const env: Record<string, unknown> = {
    memory,

    // ---- Cooperative JSPI hooks (unused on OS workers, required for module linking) ----
    ss_wasm_thread_init: (): void => {},
    ss_wasm_thread_switch: (): void => {},
    ss_wasm_thread_slot_new: (): void => {},
    ss_wasm_thread_exit: (): never => {
      throw new Error('ss_wasm_thread_exit called on OS worker');
    },

    // ---- OS worker spawn / wake / xmod sync ----
    ss_wasm_os_thread_spawn: (): number => 0,
    // no direct entry (the page's calls into the engine) runs on an OS worker: its guest waits always block synchronously
    ss_js_direct_entry: (): number => 0,
    ss_js_coop_futex_wait: (ptr: number, expected: number, ns: bigint): number => {
      const result = Atomics.wait(
        new Int32Array(memory.buffer),
        ptr >>> 2,
        expected,
        ns < 0n ? Infinity : Number(ns) / 1e6,
      );
      return result === 'ok' ? 0 : result === 'not-equal' ? 1 : 2;
    },
    ss_wasm_os_wake_main: (): void => {
      self.postMessage({ t: 'wake' });
    },
    ss_js_xmod_pending: (): number => xmodLoader.hasPendingSync(),
    // called only while a plugin published by another worker is still on its way (ss_xmod_sync checks ss_js_xmod_pending first),
    // so the guest suspends on a dispatch miss only; the event loop then delivers the module. Without JSPI the modules still missing are compiled here by the sync that follows.
    ss_js_xmod_wait: hasJspi()
      ? wrapSuspending(async (): Promise<number> => {
          await xmodLoader.waitForPendingModules();
          return 0;
        })
      : (): number => {
          xmodLoader.forceMissing();
          return 0;
        },
    ss_js_xmod_sync: (): number => xmodLoader.syncFromShared(),
    ss_js_xmod_load: (ptr: number): number => xmodLoader.loadAt(ptr >>> 0),

    // ---- UI/host stubs (UI threads stay on Worker #1) ----
    ss_idle_wait: (): number => 1,
    ss_js_desk_poll: (): void => {},
    ss_js_input_poll: (): number => 0,
    ss_js_input_done: (): void => {},
    ss_js_reg_put: (ptr: number, len: number): void => {
      const op = views().u8[ptr >>> 0];
      if (len > 0 && op !== undefined && isFileOp(op)) userFiles.profileRecord(ptr, len);
    },
    ss_js_reg_saved: (): number => 0,
    ss_js_progress: (): void => {},
    ss_js_surface_event: (): void => {},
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
      const { u8 } = views();
      const method =
        methodLen > 0 ? decUtf8.decode(u8.slice(methodPtr >>> 0, (methodPtr >>> 0) + (methodLen >>> 0))) : 'GET';
      const url = urlLen > 0 ? decUtf8.decode(u8.slice(urlPtr >>> 0, (urlPtr >>> 0) + (urlLen >>> 0))) : '';
      const rawHdrs = hdrLen > 0 ? decUtf8.decode(u8.slice(hdrPtr >>> 0, (hdrPtr >>> 0) + (hdrLen >>> 0))) : '';
      const headers: Record<string, string> = {};
      for (const line of rawHdrs.split(/\r?\n/)) {
        const c = line.indexOf(':');
        if (c > 0) headers[line.slice(0, c).trim()] = line.slice(c + 1).trim();
      }
      let bodyBase64: string | undefined;
      if (bodyPtr !== 0 && bodyLen > 0) {
        const slice = u8.slice(bodyPtr >>> 0, (bodyPtr >>> 0) + (bodyLen >>> 0));
        let bin = '';
        for (let i = 0; i < slice.length; i += 0x8000) bin += String.fromCharCode(...slice.subarray(i, i + 0x8000));
        bodyBase64 = btoa(bin);
      }
      const id = ++httpNextId;
      const slot = {
        ok: false,
        errorCode: -1,
        status: 0,
        headersBytes: new Uint8Array(0),
        bodyBytes: new Uint8Array(0),
      };
      if (!validateUpstreamUrl(url)) {
        slot.errorCode = -2;
        httpSlots.set(id, slot);
        return id | 0;
      }
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/_net', false);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.overrideMimeType('text/plain; charset=x-user-defined');
        xhr.send(JSON.stringify({ method, url, headers, ...(bodyBase64 ? { bodyBase64 } : {}) }));
        if (xhr.status >= 200 && xhr.status < 300) {
          const st = Number(xhr.getResponseHeader('X-Net-Status') ?? '0');
          if (!Number.isFinite(st) || st <= 0) {
            slot.errorCode = Number(xhr.getResponseHeader('X-Net-Error-Code') ?? '-1') === -2 ? -2 : -1;
          } else {
            slot.status = st;
            const b64Hdrs = xhr.getResponseHeader('X-Net-Headers');
            if (b64Hdrs) {
              const bin = atob(b64Hdrs);
              const raw = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
              const pairs = JSON.parse(decUtf8.decode(raw)) as [string, string][];
              let txt = '';
              for (const p of pairs) txt += `${p[0]}: ${p[1]}\r\n`;
              slot.headersBytes = new TextEncoder().encode(txt);
            }
            const respText = xhr.responseText ?? '';
            const body = new Uint8Array(respText.length);
            for (let i = 0; i < respText.length; i++) body[i] = respText.charCodeAt(i) & 0xff;
            slot.bodyBytes = body;
            slot.ok = true;
          }
        } else {
          slot.errorCode = xhr.status === 403 ? -2 : -1;
        }
      } catch {
        slot.errorCode = -1;
      }
      httpSlots.set(id, slot);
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
      const slot = httpSlots.get(handle | 0);
      if (!slot) return -1;
      if (!slot.ok) return slot.errorCode | 0;
      const { u8, dv } = views();
      if (statusOutPtr !== 0) dv.setUint32(statusOutPtr >>> 0, slot.status >>> 0, true);
      if (bodyLenOutPtr !== 0) dv.setUint32(bodyLenOutPtr >>> 0, slot.bodyBytes.byteLength >>> 0, true);
      const copyLen = Math.min(hdrCap >>> 0, slot.headersBytes.byteLength);
      if (hdrBufPtr !== 0 && copyLen > 0) u8.set(slot.headersBytes.subarray(0, copyLen), hdrBufPtr >>> 0);
      if (hdrLenOutPtr !== 0) dv.setUint32(hdrLenOutPtr >>> 0, copyLen >>> 0, true);
      return 1;
    },
    ss_js_http_read: (handle: number, offset: number, dstPtr: number, cap: number): number => {
      const slot = httpSlots.get(handle | 0);
      if (!slot || !slot.ok) return -1;
      const off = offset >>> 0;
      const want = cap >>> 0;
      if (off >= slot.bodyBytes.byteLength || want === 0) return 0;
      const n = Math.min(want, slot.bodyBytes.byteLength - off);
      views().u8.set(slot.bodyBytes.subarray(off, off + n), dstPtr >>> 0);
      return n | 0;
    },
    ss_js_http_close: (handle: number): void => {
      httpSlots.delete(handle | 0);
    },
    ss_js_wv2_op: (): void => {},
    ss_js_wv2_poll: (): number => -1,
    ss_clip_host_write: (): void => {},
    ss_clip_host_write_png: (): void => {},
    ss_clip_host_read: (): number => 0,
    ss_clip_host_probe: (): number => 0,
    ss_clip_host_read_png: (): number => 0,
    ss_clip_host_probe_png: (): number => 0,
    // AUD-01: the ports are read from the table the engine Worker writes; a message goes to the engine Worker, which sends it to the page
    ...pthreadMidiImports(
      midiSab ? new MidiPortTable(midiSab) : null,
      (token, bytes) => self.postMessage({ t: 'midi-out', token, bytes }),
      () => views().u8,
    ),
    // The browser's output list is held by the engine Worker only (audio/worker-hook.ts). A guest thread on a pthread can still call DirectSoundCreate (runtime/ss_dsound.c create), so a pthread lists no device and refuses a non-default GUID at once (OUTPUT_FAILURE.noOutputList). No switch is tried there, so there is no fallback either (-1: not attempted). A default route is taken as done: the engine Worker's own answer is the one that counts for the output.
    ss_js_audio_output_count: (): number => 0,
    ss_js_audio_output_name: (): number => 0,
    ss_js_audio_output_guid: (): void => {},
    ss_js_audio_output_route: (guid: number): void => {
      audioOutputResult = guid === 0 ? 1 : -OUTPUT_FAILURE.noOutputList;
    },
    ss_js_audio_output_result: (): number => audioOutputResult,
    ss_js_audio_output_fallback: (): number => -1,
    // never reached: the answer above is never 0 on a pthread, so await_route does not wait
    ss_js_audio_output_wait: (ms: number): number => ms,
    ss_filedlg_host_pick: (): number => 0,
    ss_filedlg_host_poll: (): number => 0,
    ...userFiles.imports,

    // ---- Locale helpers ----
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
      let coll = collators.get(key);
      if (!coll) {
        coll = new Intl.Collator('en-US', opt);
        collators.set(key, coll);
      }
      const { u8 } = views();
      const a1 = p1 >>> 0;
      const a2 = p2 >>> 0;
      const l1 = n1 >>> 0;
      const l2 = n2 >>> 0;
      const s1 = decUtf16.decode(u8.slice(a1, a1 + 2 * l1));
      const s2 = decUtf16.decode(u8.slice(a2, a2 + 2 * l2));
      const cmp = coll.compare(s1, s2);
      return cmp < 0 ? 1 : cmp > 0 ? 3 : 2;
    },
    ss_js_normalize: (form: number, srcPtr: number, srcLen: number, dstPtr: number, dstCap: number): number => {
      const name = form === 1 ? 'NFC' : form === 2 ? 'NFD' : form === 5 ? 'NFKC' : form === 6 ? 'NFKD' : null;
      if (!name) return 0;
      const sp = srcPtr >>> 0;
      const sl = srcLen >>> 0;
      if (sl === 0) return 0;
      const { u8 } = views();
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

    // ---- Direct SharedArrayBuffer audio transport (zero-hop OS Worker <-> AudioWorklet) ----
    ss_js_init: (): number => (aud ? 1 : 0),
    // the output rate the page gave the ring (audio-init.sampleRate, passed on by the engine Worker); 0 without a page
    ss_js_sample_rate: (): number => audioSab?.sampleRate ?? 0,
    ss_js_consumed: (): number => (aud ? consumedFrames(aud) : 0),
    ss_js_rd_age_ms: (): number => (aud ? rdAgeMs(aud) : 0),
    ss_js_publish: (p: number, nRaw: number, first: number, _rate: number): void => {
      if (aud) publishInterleaved(aud, views().buf, p, nRaw, first);
    },
    ss_js_publish_planar: (pL: number, pR: number, nRaw: number, first: number, _rate: number): void => {
      if (aud) publishPlanar(aud, views().buf, pL, pR, nRaw, first);
    },
    ss_js_capture_planar: (pL: number, pR: number, nRaw: number): void => {
      capturePlanar(aud, views().buf, pL, pR, nRaw);
    },
    ss_js_rewrite: (): void => {},
    ss_js_state: (state: number, rate: number): void => {
      if (!aud) return;
      Atomics.store(aud.h, W.RATE, rate >>> 0);
      Atomics.store(aud.h, W.STATE, state >>> 0);
    },
    ss_js_now: (): number => performance.now(),
    ss_js_unlock: (): void => {},
    ss_js_pulse: (): void => {},
    ss_js_wait: (): number => 2,
    __asyncjs__ss_js_wait: (): number => 2,
    ss_js_asio_wait: (leadRaw: number, timeoutMsRaw: number): void => {
      if (!aud) return;
      const lead = leadRaw >>> 0;
      const timeoutMs = timeoutMsRaw >>> 0;
      Atomics.store(aud.h, W.ASIO_LEAD, lead | 0);
      const seen = Atomics.load(aud.h, W.ASIO_WAKE);
      const rd = Atomics.load(aud.h, W.RD) >>> 0;
      const wr = Atomics.load(aud.h, W.WR) >>> 0;
      if (((wr - rd) | 0) < (lead | 0)) return;
      Atomics.wait(aud.h, W.ASIO_WAKE, seen, timeoutMs);
    },
    ss_js_asio_input: (on: number): void => {
      noteInputDriverState(aud?.ih, on);
    },
    // The guest window thread owns the recording request and MessageBoxW.
    ss_js_record_input: (): number => MIC_REPLY.unavailable,
    ss_js_record_input_poll: (): number => MIC_REPLY.unavailable,
    ss_js_asio_wake: (leadRaw: number): void => {
      if (!aud) return;
      Atomics.store(aud.h, W.ASIO_LEAD, (leadRaw >>> 0) | 0);
      Atomics.add(aud.h, W.ASIO_WAKE, 1);
      Atomics.notify(aud.h, W.ASIO_WAKE, 0x7fffffff);
    },

    // ---- Minimal libc / Emscripten runtime shims ----
    exit: (code: number): never => {
      throw new Error(`OS worker exit(${code | 0})`);
    },
    _abort_js: (): never => {
      throw new Error('OS worker wasm abort');
    },
    abort: (): never => {
      throw new Error('OS worker wasm abort');
    },
    __assert_fail: (cond: number, file: number, line: number, func: number): never => {
      throw new Error(
        `OS worker assertion failed: ${readCStr(cond)}, at: ${readCStr(file)}:${line} (${readCStr(func)})`,
      );
    },
    emscripten_get_now: (): number => performance.now(),
    emscripten_date_now: (): number => Date.now(),
    emscripten_get_heap_max: (): number => Math.min(maxPages * WASM_PAGE_BYTES, 4294901760),
    emscripten_resize_heap: (requestedSize: number): number => resizeHeap(memory, requestedSize, maxPages),
    emscripten_notify_memory_growth: (): void => {},
    _emscripten_throw_longjmp: (): never => {
      throw new Error('OS worker wasm longjmp: unexpected JS unwind');
    },
    emscripten_exit_with_live_runtime: (): never => {
      throw new Error('OS worker exit_with_live_runtime');
    },
    emscripten_num_logical_cores: (): number =>
      typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4,
    emscripten_check_blocking_allowed: (): void => {},
    _emscripten_init_main_thread_js: (): void => {},
    _emscripten_thread_set_strongref: (): void => {},
    _emscripten_thread_mailbox_await: (): void => {},
    _emscripten_receive_on_main_thread_js: (): number => 0,
    _emscripten_notify_mailbox_postmessage: (): void => {},
    __pthread_create_js: (): number => ENOSYS,
    _emscripten_thread_cleanup: (): void => {},
    __syscall_fcntl64: (): number => 0,
    __syscall_ioctl: (fd: number, op: number): number =>
      (fd === 1 || fd === 2) && op >>> 0 === TIOCGWINSZ ? 0 : -ENOTTY,
    __syscall_fstat64: (fd: number, buf: number): number => {
      if (fd < 0 || fd > 2) return -EBADF;
      const { dv } = views();
      const p = buf >>> 0;
      for (let i = 0; i < 96; i += 4) dv.setUint32(p + i, 0, true);
      dv.setUint32(p + 4, 0o020620, true);
      dv.setUint32(p + 8, 1, true);
      dv.setInt32(p + 32, 4096, true);
      return 0;
    },
  };

  const wasi: Record<string, unknown> = {
    proc_exit: (code: number): never => {
      throw new Error(`OS worker proc_exit(${code | 0})`);
    },
    clock_time_get: (id: number, _precision: bigint, ptime: number): number => {
      const ns =
        id === 0
          ? BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6))
          : BigInt(Math.round(performance.now() * 1e6));
      views().dv.setBigUint64(ptime >>> 0, ns, true);
      return 0;
    },
    fd_write: (fd: number, iov: number, iovcnt: number, pnum: number): number => {
      if (fd !== 1 && fd !== 2) return EBADF;
      const { u8, dv } = views();
      const base = iov >>> 0;
      const dec = fd === 1 ? decOut : decErr;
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
        stdoutBuf += chunk;
        for (let nl = stdoutBuf.indexOf('\n'); nl >= 0; nl = stdoutBuf.indexOf('\n')) {
          self.postMessage({ t: 'stdout', line: stdoutBuf.slice(0, nl) });
          stdoutBuf = stdoutBuf.slice(nl + 1);
        }
      } else {
        stderrBuf += chunk;
        for (let nl = stderrBuf.indexOf('\n'); nl >= 0; nl = stderrBuf.indexOf('\n')) {
          self.postMessage({ t: 'stderr', line: stderrBuf.slice(0, nl) });
          stderrBuf = stderrBuf.slice(nl + 1);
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
      const { dv } = views();
      dv.setUint32(pcount >>> 0, 0, true);
      dv.setUint32(pbufSize >>> 0, 0, true);
      return 0;
    },
    environ_get: (): number => 0,
    args_sizes_get: (pcount: number, pbufSize: number): number => {
      const { dv } = views();
      dv.setUint32(pcount >>> 0, 0, true);
      dv.setUint32(pbufSize >>> 0, 0, true);
      return 0;
    },
    args_get: (): number => 0,
  };

  const imports: WebAssembly.Imports = {
    env: env as WebAssembly.ModuleImports,
    wasi_snapshot_preview1: wasi as WebAssembly.ModuleImports,
  };
  installHostFiles(imports, hostFiles);
  installXmod(imports, WebAssembly.Module.imports(module), xmodLoader);

  try {
    instance = await WebAssembly.instantiate(module, imports);
    const ex = instance.exports as Record<string, unknown>;
    const stackRestore = ex._emscripten_stack_restore as ((sp: number) => void) | undefined;
    if (typeof stackRestore === 'function') {
      stackRestore(cStackTop >>> 0);
    } else if (ex.__stack_pointer instanceof WebAssembly.Global) {
      ex.__stack_pointer.value = cStackTop >>> 0;
    }
    const threadInit = ex._emscripten_thread_init as
      | ((tb: number, isMain: number, isRt: number, canBlock: number, stackSize: number, prof: number) => void)
      | undefined;
    if (typeof threadInit === 'function') threadInit(pthreadPtr >>> 0, 0, 0, 1, 0, 0);
    const initTls = ex.__wasm_init_tls as ((p: number) => void) | undefined;
    if (typeof initTls === 'function') initTls(tlsPtr >>> 0);

    // Mirror the xmod plugin modules loaded on Worker #1 before entering guest code. The startup snapshot carries the compiled ones;
    // a plugin published after the snapshot arrives as a message, so the loop gets a turn first if one is still missing.
    await xmodLoader.waitForPendingModules();
    xmodLoader.syncFromShared();

    const entry = ex.ss_os_thread_entry as ((idx: number) => void) | undefined;
    if (typeof entry !== 'function') throw new Error('pthread-worker: export ss_os_thread_entry is missing');
    // promising: the guest may suspend in ss_js_xmod_wait, and the thread ends when its body returns
    await wrapPromising(entry)(tid >>> 0);
  } catch (err: unknown) {
    flushStreams();
    self.postMessage({ t: 'error', tid, message: String((err as Error)?.stack ?? err) });
  } finally {
    flushStreams();
    releaseThreadJoin(memory, doneFutexPtr);
    self.postMessage({ t: 'done', tid });
    self.close();
  }
}
