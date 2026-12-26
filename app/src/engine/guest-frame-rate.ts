// The guest counts FpsMeasurePaintBoxPaint calls against virtual GetTickCount (f_dcee30).
// Its toolbar update reads that count at 0x11fe669 and formats it into PolyDigiLabel.
// Feed the label's source at the engine's idle; don't change the guest clock or DWM pacing.
const FPS_SLOT = 0x15e4450;
const FPS_COUNTER = 0x16ba6ec;
const VIEW_FPS_SLOT = 0x15e3b10;
const VIEW_FPS_MODE = 0x193fbbd;
const TOOLBAR_SLOT = 0x15e2eb8;

// Guest addresses are identity mapped in the WASM memory. Check both the layout and
// live object before using offsets belonging to this guest image.
function pointer(mem: DataView, at: number): number {
  if (at < 0x10000 || at + 8 > mem.byteLength || mem.getUint32(at + 4, true) !== 0) return 0;
  const p = mem.getUint32(at, true);
  return p >= 0x10000 && p < mem.byteLength ? p : 0;
}

export function frameRateLabel(mem: DataView): number {
  if (pointer(mem, FPS_SLOT) !== FPS_COUNTER || pointer(mem, VIEW_FPS_SLOT) !== VIEW_FPS_MODE) return 0;
  if (mem.getUint8(VIEW_FPS_MODE) !== 1) return 0;
  const toolbar = pointer(mem, pointer(mem, TOOLBAR_SLOT));
  if (pointer(mem, toolbar) !== 0xdc66a8) return 0;
  const label = pointer(mem, toolbar + 0x818);
  return pointer(mem, label) === 0x7c4fc8 ? label : 0;
}

export function putGuestFrameRate(mem: DataView, fps: number): void {
  mem.setUint32(FPS_COUNTER, fps, true);
}

/** The existing control's UTF-16 caption (WM_SETTEXT), not the FPS counter feeding it. */
export function readFrameRateCaption(mem: DataView, label: number | null): string | null {
  if (!label) return null;
  const text = pointer(mem, label + 0x2a0);
  if (!text || text + 10 > mem.byteLength) return null;
  let s = '';
  for (let i = 0; i <= 4; i++) {
    const ch = mem.getUint16(text + 2 * i, true);
    if (ch === 0) return s || null;
    if (ch < 48 || ch > 57) return null;
    s += String.fromCharCode(ch);
  }
  return null;
}

export interface FrameRateView {
  /** the FPS counter (u32); null when the memory does not reach it */
  count: number | null;
  /** the View FPS display mode (u8); null when the memory does not reach it */
  mode: number | null;
  /** frameRateLabel's address; null when it is not resolved (frameRateLabel gives 0) */
  label: number | null;
  caption: string | null;
}

/** Reads only: the same values the guest's toolbar shows, for the page's idle report. */
export function readFrameRateView(mem: DataView): FrameRateView {
  const label = frameRateLabel(mem) || null;
  return {
    count: FPS_COUNTER + 4 <= mem.byteLength ? mem.getUint32(FPS_COUNTER, true) : null,
    mode: VIEW_FPS_MODE < mem.byteLength ? mem.getUint8(VIEW_FPS_MODE) : null,
    label,
    caption: readFrameRateCaption(mem, label),
  };
}
