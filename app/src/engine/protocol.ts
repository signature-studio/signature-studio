// Messages between the page and the engine Worker (module worker). Plain structured-clone data plus the transferables named in the comments.
import type { PackLocation, StoredPackLocation } from '../bundle/loader.ts';
import type { Manifest } from '../bundle/manifest.ts';
import type { RawInput } from '../input/events.ts';
import type { DriverStats, ResumeWhy } from './idle-driver.ts';
import type { FileDlgAnswer, FileDlgRequest } from './filedlg.ts';
import type { CpuLoadHistory } from './guest-cpu-load.ts';
import type { FrameRateView } from './guest-frame-rate.ts';
import type { HostFileStats } from './hostfiles.ts';
import type { LazyFileMeta, LazyShared } from './lazy-file.ts';
import type { CursorPictureMsg } from './cursor-picture.ts';
import type { DetachedWindowInfo } from './detached-report.ts';
import type { MidiPortName } from './midi-ports.ts';

/** decision 0223: what the page hands the engine Worker for the desktop: the input ring (shared), the handshake block with the render Worker (desk-link.ts) and the port to the render Worker. The engine composes; it does not draw. */
export interface DeskHandover {
  ring: SharedArrayBuffer;
  ctl: SharedArrayBuffer;
  port: MessagePort;
}
/** C-2: what the page hands the render Worker: the ONE canvas of the desktop (transferred), the port to the engine Worker and the handshake block (desk-link.ts). It draws the picture the engine composed. */
export interface RenderHandover {
  canvas: OffscreenCanvas;
  port: MessagePort;
  ctl: SharedArrayBuffer;
}

/** #1358 (a test aid): a text the engine's memory holds, the one with the most lines: the marker it was found by, its encoding (ASCII, or UTF-16LE), the place (byte offset in the memory), and its non-empty lines */
export interface GuestTextBest {
  marker: string;
  enc: 'ascii' | 'utf16le';
  offset: number;
  lineCount: number;
  lines: string[];
}
/** #1358 (a test aid): the printable runs (of at least two characters) within the radius of a place a marker was found at */
export interface GuestTextNear {
  marker: string;
  enc: 'ascii' | 'utf16le';
  offset: number;
  runs: string[];
}

export interface InterpStatsEntry {
  va: string;
  calls: number;
  insns: number;
}
export interface InterpStats {
  calls: number;
  insns: number;
  top: InterpStatsEntry[];
}

/** What the page loaded and verified for the engine (transferred to the Worker). The packs are where they are (loader.ts PackLocation): a stored copy the Worker opens in the OPFS, or bytes that are transferred. `lazy`: the manifest's lazy files, in its order (possibly none), and `lazyShared`: the state block they are read through (lazy-file.ts); their bytes come later, from the stored copies, so they are not transferred.
 * `vfsTree`: the manifest's lazy install tree (decision 0314): its verified index and the absolute URL prefix of its chunks; null when the bundle has no tree. */
export interface BundleAssets {
  module: WebAssembly.Module;
  seed: PackLocation;
  dll: PackLocation;
  lazy: LazyFileMeta[];
  lazyShared: LazyShared;
  vfsTree: { index: Uint8Array; chunkPrefix: string } | null;
}

export type ToWorker =
  | {
      cmd: 'init';
      manifest: Manifest;
      assets: BundleAssets;
      /** the input ring and the link to the render Worker */ desk: DeskHandover;
    }
  | { cmd: 'start' }
  | { cmd: 'end-idle' }
  /** a raw input event (decision 0141). `seq` numbers the page's events; `tPage` is performance.timeOrigin + performance.now() of the page when the DOM event was handled */
  | { cmd: 'input'; seq: number; tPage: number; ev: RawInput }
  /** decision 0193: the person's answer to the engine's file dialog (the File objects are handed to the Worker, which reads them into the engine's memory) */
  | { cmd: 'filedlg-answer'; id: number; answer: FileDlgAnswer }
  /** decision 0223 (a test aid, any display method): the compositor draws the whole desktop from the window table as it is now and the Worker sends the picture (R, G, B, A bytes) */
  | { cmd: 'desk-dump' }
  /** decision 0223 (a test aid, display method D): the picture as the compositor holds it now, without composing (what the canvas has been given is compared with it) */
  | { cmd: 'desk-peek' }
  /** #1358 (a test aid, any display method): the text the engine's memory holds for the markers (read only; radius > 0 also lists the printable runs near each place, of at least minRun characters) */
  | { cmd: 'guest-text'; markers: string[]; radius: number; minRun: number }
  /** C-6 (#1310, a test aid): the engine's window-API trace (window-api: lines on its stderr) on or off; off at the start */
  | { cmd: 'window-api-trace'; on: boolean }
  /** Issue #1402: the rate the page measured for requestAnimationFrame (24..1000); the engine is paced at it from its next idle (IdleDriver.setHz) */
  | { cmd: 'hz'; hz: number }
  | { cmd: 'frame-rate'; fps: number }
  /** Issue #1816: a pack that the engine started from as bytes is stored in the OPFS now: from here the engine reads that stored copy (worker.ts packStored) */
  | { cmd: 'pack-stored'; which: 'seed' | 'dll'; location: StoredPackLocation }
  /** Issue #1362 / Multi-WebView2 isolation: the page's face for controller `id` has loaded the document of the navigation that the engine asked for */
  | { cmd: 'webview2-loaded'; id: number }
  /** Issue #1362: a message the page posted to the engine's WebView2 (window.chrome.webview.postMessage in the face's document) */
  | { cmd: 'webview2-message'; json: string }
  /** Bidirectional untruncated WebView2 reply from page to guest runtime */
  | {
      cmd: 'webview2-reply';
      id: number;
      kind: 'message' | 'exec-result' | 'new-window' | 'host-set';
      seq: number;
      payload: string;
    }
  /** Snapshot ss-interp fallback counters (calls, instructions, top-16 hot VAs) */
  | { cmd: 'interp-stats' }
  /** #1389: the page's answer to a clipboard-read request (the operating system's text, or null when the page could not read it) */
  | { cmd: 'clipboard-text'; id: number; text: string | null }
  /** Issue #1385: the page is left (pagehide): the engine asks the FL main window to close, so FL closes the files it keeps open (the Worker's onExitRequest) */
  | { cmd: 'exit-request' }
  /** #1406: the page's answer to a clipboard-probe request (whether the clipboard holds text; no content is read for it) */
  | { cmd: 'clipboard-probe-answer'; id: number; has: boolean }
  /** the page's answer to a clipboard-read-png request (the operating system's image as a PNG, or null when the page has none or could not read it) */
  | { cmd: 'clipboard-png-answer'; id: number; png: Uint8Array | null }
  /** AUD-01: the MIDI ports the page has connected now, by id and name (a guest device is an index into the list of its direction when it is opened) */
  | { cmd: 'midi-ports'; inputs: MidiPortName[]; outputs: MidiPortName[] }
  /** AUD-01: a message an input port of the page received (the bytes as the browser gives them, the port's id) */
  | { cmd: 'midi-in'; id: string; bytes: Uint8Array }
  /** Issue #2252 (prerequisite): files dropped on the page at the screen point (x, y), by name; the engine posts WM_DROPFILES to the window there (sig-engine.ts dropFiles) */
  | { cmd: 'drop-files'; x: number; y: number; names: string[] }
  | { cmd: 'ping'; id: number };

/** C-2: the messages the page sends the render Worker (the canvas is drawn only here) */
export type ToRender =
  | { cmd: 'init'; desk: RenderHandover }
  | { cmd: 'detached-add'; lid: number; id: number; canvas: OffscreenCanvas }
  | { cmd: 'detached-remove'; lid: number; id: number }
  | { cmd: 'opener-visibility'; hidden: boolean }
  | { cmd: 'readback'; key: string };

/** C-2: on the MessagePort, the engine Worker to the render Worker. `desk-ready`: the engine has the compositor (scene: the description is drawn with WebGL when the canvas can; glQueue: the plugin GL command queue, which the render Worker replays into each window's WebGL2 canvas, desk-gl.ts replayGl). `frame`: the picture was composed (changed) or the render Worker asked and nothing changed;
 *  `buffer` is the engine's shared memory (the picture and the window surfaces are read from it), `ptr` the address of the compositor's state (or of the scene); `answers`: the inputs this change answers; `read-pixels`: a test aid asks for the picture drawn again (WebGL) */
export type EngineToRender =
  | { t: 'desk-ready'; scene: boolean; glQueue?: { memory: WebAssembly.Memory; ptr: number } }
  | {
      t: 'frame';
      changed: boolean;
      gen: number;
      ptr: number;
      buffer?: SharedArrayBuffer;
      /** Replacement set of top-level windows with a compositor contrast frame; omitted when unchanged. */
      contrastFrameLids?: number[];
      composeMs: number;
      ringReads: number;
      wakes: number;
      answers?: number[];
    }
  | { t: 'read-pixels' };

/** C-2: on the same port, the render Worker to the engine Worker. `want`: compose now (the render Worker asks at its frame loop, or once in a while while the picture does not move); `resync`: the next compose reports the whole picture; `scene-mode`: the description is drawn with WebGL from now on; `pixels` / `pixels-error`: the answer to read-pixels */
export type RenderToEngine =
  | { cmd: 'want' }
  | { cmd: 'resync' }
  | { cmd: 'scene-mode' }
  | { cmd: 'pixels'; width: number; height: number; data: ArrayBuffer }
  | { cmd: 'pixels-error'; message: string };

export type FromWorker =
  | { t: 'ready'; kind: string }
  | {
      t: 'mark';
      name: string;
      /** performance.timeOrigin + performance.now() of the Worker */ abs: number;
      detail?: Record<string, unknown>;
    }
  | { t: 'engine-log'; stream: 'out' | 'err'; lines: string[] }
  /** the engine entered its idle: its number, the virtual clock and its next deadline in ticks, how long it ran since it was last resumed (null: first idle), what the Worker did with the input so far */
  | {
      t: 'idle';
      n: number;
      now: number;
      next: number;
      busyMs: number | null;
      abs: number;
      stats: DriverStats;
      queued: number;
      caps: { input: boolean; appview: boolean; display?: boolean };
      trace?: { n: number; hash: number }[];
      memBytes?: number;
      /** Issue #1402: the number of DwmFlush calls so far (null: a build without the count) */ dwm?: number | null;
      /** decision 0221: what the engine has asked of its host files so far (a bundle of the current format; the reads all happen before the first idle) */ hostFiles?: HostFileStats;
      /** what the guest shows in its View FPS and CPU Load fields, read at this idle (only with guest memory; read only) */
      view?: { frameRate: FrameRateView; cpuLoad: CpuLoadHistory };
      /** decision 0187 (only with ?dedupe=1): rectangles omitted as unchanged / sent, pixels compared */ dedupe?: {
        omitted: number;
        sent: number;
        comparedPixels: number;
      };
    }
  /** the engine was resumed (it computes until its next idle) */
  | { t: 'resume'; abs: number; why: ResumeWhy }
  /** events the engine has processed (it is idle again): when the page made them, when the Worker gave them to the engine, when the engine was idle again (all performance.timeOrigin-based ms) */
  | { t: 'input-done'; items: { seq: number; tPage: number; tInject: number; tIdle: number }[] }
  | { t: 'input-dropped'; seq: number; reason: string }
  | { t: 'log'; level: 'info' | 'warn' | 'error'; text: string }
  | {
      t: 'exit';
      reason: 'finished' | 'stopped' | 'trap';
      code: number;
      message: string;
      presents: number;
      restart?: boolean;
    }
  /** `fatal`: the run cannot go on (the page ends the engine and shows the error). `fatal: false`: the engine goes on past it (a write to the storage that did not happen; the page only records it) */
  | { t: 'error'; phase: string; message: string; fatal: boolean }
  /** L-129: a guest thread (an operating system pthread Worker) failed; the engine goes on without it */
  | { t: 'thread-error'; tid: number; message: string }
  /** L-129: the desktop's WebGL context was lost again, or was not restored within 5 s (render Worker) */
  | { t: 'render-error'; where: 'webgl-context-lost'; message: string }
  | { t: 'readback'; key: string; width: number; height: number; sha256: string }
  | { t: 'readback-error'; key: string; message: string }
  /** decision 0193: the engine is suspended in IFileOpenDialog::Show / IFileSaveDialog::Show and asks the person at the page */
  | { t: 'filedlg-request'; id: number; request: FileDlgRequest }
  /** decision 0193: a file the engine saved (a Save dialog target the person named) is complete on its virtual volume; `data` is a copy of its bytes (transferred) */
  | { t: 'saved-file'; guestPath: string; name: string; size: number; opfsPath: string }
  /** WEB-05: the engine took the project the person opened in its Open dialog (the answer was accepted and the file registered); a refused answer sends nothing */
  | { t: 'project-loaded'; dialogId: number }
  | { t: 'pong'; id: number }
  | {
      t: 'desk-dump';
      width: number;
      height: number;
      data: ArrayBuffer;
      /** the compositor's line per window drawn */ windows: string;
    }
  | { t: 'desk-dump-error'; message: string }
  | { t: 'guest-text'; memBytes: number; best: GuestTextBest | null; near: GuestTextNear[] }
  | { t: 'frame-rate-label'; enabled: boolean; caption: string | null }
  | { t: 'cpu-load-label'; caption: string | null }
  /** decision 0223: what the operating system says that is not a picture: the cursor SetCursor chose (low 32 bits of the handle, standard cursor identifier, module cursor) and the title of the foreground (active) window; sent when it changed */
  | {
      t: 'osstate';
      cursor: number;
      cursorIdc: number;
      cursorShared: boolean;
      cursorMade: boolean;
      title: string;
      /** the size of the virtual screen the guest is told (0 from a build that does not report it) */ screenW: number;
      screenH: number;
      abs: number;
    }
  /** #1392: the picture of a cursor the guest loaded from one of its modules (the resource's own pixels) or made with CreateIconIndirect (its bitmaps), decision 0260; sent before each osstate that names the handle; `picture` is null when the engine has none (`why`) */
  | { t: 'cursorpic'; handle: number; why: string; picture: CursorPictureMsg | null }
  /** decision 0223: the desktop presenter's counters and the instants (performance.timeOrigin + performance.now() of the Worker) of the presents since the last report, at most every 100 ms; `windows` is the compositor's text (?debug=1 only) */
  /** decision 0272: the first minimized window that has a taskbar button, as the engine says it (ss_g3_taskbar_iconic; 0: none); sent when it changed, never by a build without the export */
  | { t: 'taskbar'; lid: number }
  /** Issue #1597: detached roots, including hidden ones; omitted roots were docked or destroyed. */
  | { t: 'detached'; windows: DetachedWindowInfo[] }
  | { t: 'detached-canvas'; lid: number; id: number; ready: boolean }
  /** Issue #1362 / Multi-WebView2 isolation: per-controller WebView2 messages keyed by unique 1-based controller `id` */
  | {
      t: 'webview2';
      id: number;
      op: 'bounds';
      left: number;
      top: number;
      right: number;
      bottom: number;
      originX: number | null;
      originY: number | null;
    }
  | { t: 'webview2'; id: number; op: 'visible'; visible: boolean }
  | { t: 'webview2'; id: number; op: 'navigate'; uri: string; resource: string | null }
  | { t: 'webview2'; id: number; op: 'post'; json: string }
  | { t: 'webview2'; id: number; op: 'exec'; script: string }
  | { t: 'webview2'; id: number; op: 'close' }
  /** Issue #1376: the windows painted over controller `id`'s face: rects is l, t, r, b per window on the guest's screen */
  | { t: 'webview2'; id: number; op: 'front'; rects: number[] }
  /** Untruncated WebView2 host operation delivered via WasmRuntime handler */
  | {
      t: 'webview2-op';
      id: number;
      op: 'navigate' | 'nav-html' | 'exec' | 'add-script' | 'post';
      seq: number;
      data: string;
    }
  /** Snapshot of ss-interp fallback counters (null when build lacks export or engine exited) */
  | { t: 'interp-stats'; stats: InterpStats | null }
  /** External browser bridge: ShellExecuteW / ShellExecuteA / ShellExecuteExW asked to open a validated http(s):// URL */
  | { t: 'open-url'; url: string }
  /** Issue #1848: the guest took its refresh rate (DwmGetCompositionTimingInfo) and its DwmFlush pace is fixed to it: later rate puts do not change it */
  | { t: 'dwm-latched'; hz: number }
  /** #1389: the engine's Copy (SetClipboardData, CF_UNICODETEXT): the text the page writes to the operating system's clipboard */
  | { t: 'clipboard-write'; text: string }
  /** the engine's Copy of a bitmap (SetClipboardData, CF_DIB): the PNG the engine made of it; the page writes the PNG to the operating system's clipboard */
  | { t: 'clipboard-write-png'; png: Uint8Array }
  /** #1389: the engine's Paste asks for the operating system's text (GetClipboardData); the page answers with {cmd: 'clipboard-text'} (the same id) */
  | { t: 'clipboard-read'; id: number }
  /** #1406: a question about the formats (IsClipboardFormatAvailable, CountClipboardFormats, EnumClipboardFormats) asks whether the clipboard holds text; the page answers with {cmd: 'clipboard-probe-answer'} (the same id) */
  | { t: 'clipboard-probe'; id: number }
  /** the engine's Paste of a bitmap (GetClipboardData, CF_DIB) asks for the operating system's image; the page answers with {cmd: 'clipboard-png-answer'} (the same id) */
  | { t: 'clipboard-read-png'; id: number }
  /** the engine asks whether the operating system's clipboard holds an image (IsClipboardFormatAvailable, CF_DIB); the page answers with {cmd: 'clipboard-probe-answer'} */
  | { t: 'clipboard-probe-png'; id: number }
  /** AUD-01: a short message the guest sent to the MIDI output port with this id (the first n bytes of bytes are sent) */
  | { t: 'midi-out'; id: string; bytes: Uint8Array }
  /** on-demand wake for a lazy file read before bulk lazy download reached it (e.g. non-English language files during boot or immediate plugin loads) */
  | { t: 'lazy-need'; path: string }
  | {
      t: 'desk';
      stats: {
        presents: number;
        rects: number;
        pixels: number;
        composeMs: number;
        putMs: number;
        whole: number;
        ringReads: number;
        ringFull: number;
        wakes: number;
        /** C-2: compose requests made by the render Worker's frame loop (its animation frames) / compose requests made while the picture did not move (its wake-up poll, render-worker.ts DESK_WAKE_MS) */ ticks: number;
        idleTicks: number;
        /** times the Worker stopped asking for animation frames because the picture did not change (desk2) */ sleeps: number;
        displayFrames?: number | null;
        drawMs?: number;
        uploads?: number;
        draws?: number;
        texAllocs?: number;
        uploadBytes?: number;
        drawPixels?: number;
        glCalls?: number;
      };
      at: number[];
      /** render-worker display timestamps (abs ms) */ displayAt?: number[];
      /** the inputs the present in this message answers (decision 0223: the Worker made it in the turn that processed them) */ answers?: number[];
      nWindows: number;
    };
