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
