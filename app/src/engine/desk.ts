// Decision 0223 (desk1): the desktop picture. The runtime's compositor (lift/runtime/ss_desk.c) keeps ONE picture of the virtual screen in the engine's linear memory (R, G, B, A bytes, 1920 x 1080) and
// reports the rectangles that changed. This file reads that report (the layout is pinned to lift/runtime/ss_desk.h by test/unit/desk.test.ts). The rectangles are shown by the WebGL2 presenter (desk-gl.ts),
// which reads the picture in the engine's memory with no JS copy and no conversion of a pixel. The Worker knows nothing about windows here.
export const DESK_MAGIC = 0x4b534544; // bytes 'D' 'E' 'S' 'K'
export const DESK_VERSION = 1;
export const DESK_MAX_RECTS = 32;
export const DESK_HEADER_BYTES = 64; // 16 words: magic, version, width, height, stride, pixels, gen, n_rects, n_windows, flags, reserved[6]
export const DESK_RECT_BYTES = 16;
export const DESK_FLAG_WHOLE = 1;

export interface DeskRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface DeskState {
  width: number;
  height: number;
  stride: number;
  pixels: number;
  gen: number;
  nWindows: number;
  whole: boolean;
  rects: DeskRect[];
}

export function readDeskState(buffer: ArrayBufferLike, ptr: number): DeskState | null {
  if (ptr === 0) return null;
  const dv = new DataView(buffer, ptr, DESK_HEADER_BYTES + DESK_MAX_RECTS * DESK_RECT_BYTES);
  if (dv.getUint32(0, true) !== DESK_MAGIC || dv.getUint32(4, true) !== DESK_VERSION) return null;
  const n = Math.min(dv.getUint32(28, true), DESK_MAX_RECTS);
  const rects: DeskRect[] = [];
  for (let i = 0; i < n; i++) {
    const b = DESK_HEADER_BYTES + i * DESK_RECT_BYTES;
    rects.push({
      x0: dv.getInt32(b, true),
      y0: dv.getInt32(b + 4, true),
      x1: dv.getInt32(b + 8, true),
      y1: dv.getInt32(b + 12, true),
    });
  }
  return {
    width: dv.getUint32(8, true),
    height: dv.getUint32(12, true),
    stride: dv.getUint32(16, true),
    pixels: dv.getUint32(20, true),
    gen: dv.getUint32(24, true),
    nWindows: dv.getUint32(32, true),
    whole: (dv.getUint32(36, true) & DESK_FLAG_WHOLE) !== 0,
    rects,
  };
}

/** the generation of the picture at `ptr` (the header's gen word): the engine reads it to know whether a compose changed the picture (C-2) */
export function deskGen(buffer: ArrayBufferLike, ptr: number): number {
  return new DataView(buffer, ptr, DESK_HEADER_BYTES).getUint32(24, true);
}

/** the part of the engine's exports the compositor's users (the render Worker's presenter and the engine Worker) use */
export interface DeskApi {
  /** ss_desk_compose(): the address of the state */
  compose(): number;
  /** ss_desk_resync(): the next compose reports the whole picture */
  resync(): void;
  /** ss_desk_describe(): a line per window drawn at the last compose (diagnostics) */
  describe(): string;
  /** decision 0240: ss_desk_scene(), ss_desk_scene_mode(), and ss_desk_scene_dirty(), or absent when the wasm was built before them */
  scene?(): number;
  sceneMode?(on: number): void;
  sceneDirty?(): number;
  /** Multi-WebView2 isolation: ss_webview2_front_of(id), per-controller front rects (-1 word 0 when closed/destroyed) */
  frontOf?(id: number): number;
}

export interface DeskPresentStats {
  presents: number;
  rects: number;
  pixels: number;
  composeMs: number;
  putMs: number;
  whole: number;
}
