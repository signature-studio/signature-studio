// The top bar's CPU Load field shows the CPU gauge's ValueText. ss_hle_cpu_load_caption (lift/runtime/ss_hle.c) sets it from the newest CPU Load History sample,
// so the number is the same measurement as the graph. Read it at the engine's idle, as the View FPS caption is read (guest-frame-rate.ts).
const TOOLBAR_SLOT = 0x15e2eb8;
const TOOLBAR_CLASS = 0xdc66a8;
const GAUGE_SLOT = 0x808;
const GAUGE_CLASS = 0x7c6e60;
const GAUGE_SIZE = 0x3b8;
const UTF16 = 1200;

// Guest addresses are identity mapped in the WASM memory (guest-frame-rate.ts): a pointer is read as 8 bytes, and it must point into the memory.
function pointer(mem: DataView, at: number): number {
  if (at < 0x10000 || at + 8 > mem.byteLength || mem.getUint32(at + 4, true) !== 0) return 0;
  const p = mem.getUint32(at, true);
  return p >= 0x10000 && p < mem.byteLength ? p : 0;
}

// A Delphi UnicodeString: its header is 12 bytes before the text (codepage, element size, refcount, length), then the UTF-16 units.
// A value is an integer percent: 0 to 100, with or without the sign.
function percentText(mem: DataView, text: number): string | null {
  if (!text || text < 0x10000 || mem.getUint16(text - 12, true) !== UTF16 || mem.getUint16(text - 10, true) !== 2)
    return null;
  const n = mem.getUint32(text - 4, true);
  if (n < 1 || n > 4 || text + 2 * n > mem.byteLength) return null;
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(mem.getUint16(text + 2 * i, true));
  const m = /^(\d{1,3})%?$/.exec(s);
  return m && Number(m[1]) <= 100 ? s : null;
}

export function cpuLoadCaption(mem: DataView): string | null {
  const toolbar = pointer(mem, pointer(mem, TOOLBAR_SLOT));
  if (!toolbar || pointer(mem, toolbar) !== TOOLBAR_CLASS) return null;
  const gauge = pointer(mem, toolbar + GAUGE_SLOT);
  if (!gauge || pointer(mem, gauge) !== GAUGE_CLASS) return null;
  for (let at = 8; at + 8 <= GAUGE_SIZE; at += 8) {
    const s = percentText(mem, pointer(mem, gauge + at));
    if (s !== null) return s;
  }
  return null;
}

const HISTORY_SLOT = 0x193fbb0;
const HISTORY_NEXT = 0x193fb78;

// a 64-bit value that must fit in 32 bits (the high word is 0), as ss_hle_cpu_load_caption compares it
function qword(mem: DataView, at: number): number | null {
  if (at + 8 > mem.byteLength || mem.getUint32(at + 4, true) !== 0) return null;
  return mem.getUint32(at, true);
}

export interface CpuLoadHistory {
  /** the sample count, stored 8 bytes before the history array; null when unreadable */
  count: number | null;
  /** the write position: the index of the sample written next; null when unreadable */
  next: number | null;
  /** the newest sample (the one before the write position, or the last when that is 0); null unless count > 0 and next < count */
  sample: number | null;
  caption: string | null;
}

/** Reads only: the history the gauge's caption is taken from (ss_hle_cpu_load_caption), for the page's idle report. */
export function readCpuLoadHistory(mem: DataView): CpuLoadHistory {
  const history = pointer(mem, HISTORY_SLOT);
  const count = history >= 0x10008 ? qword(mem, history - 8) : null;
  const next = HISTORY_NEXT + 4 <= mem.byteLength ? mem.getUint32(HISTORY_NEXT, true) : null;
  let sample: number | null = null;
  if (count && next !== null && next < count && history + count * 4 <= mem.byteLength) {
    const value = mem.getFloat32(history + (next ? next - 1 : count - 1) * 4, true);
    sample = Number.isFinite(value) ? value : null;
  }
  return { count, next, sample, caption: cpuLoadCaption(mem) };
}
