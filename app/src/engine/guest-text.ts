// #1358 (a test aid, any display method): the text the guest's memory holds for each marker. Read only. A marker is searched as ASCII and as UTF-16LE.
// Each place it is found at gives the printable run around it (forward and backward, TEXT_REACH bytes at most); the text with the most lines is the answer.
// The markers are tried in order, and the search stops at the first text of three lines or more. radius > 0 also lists the printable runs near every place.
// Pure: it reads the bytes it is given (worker.ts passes the engine's memory), so a test can run it on its own bytes.
import type { GuestTextBest, GuestTextNear } from './protocol.ts';

const TEXT_REACH = 0x100000;
const TEXT_HITS = 64;
const TEXT_LINES = 2000;
const TEXT_LINE_MAX = 400;
const NEAR_PLACES = 400;
const NEAR_RUNS = 200;

const textUnit = (wide: boolean): number => (wide ? 2 : 1);
const textChar = (b: Uint8Array, p: number, wide: boolean): number =>
  wide ? (b[p] ?? 0) | ((b[p + 1] ?? 0) << 8) : (b[p] ?? 0);
const isText = (c: number): boolean => (c >= 0x20 && c <= 0x7e) || c === 0x09 || c === 0x0a || c === 0x0d;

/** the places (byte offsets) of `s` in the memory, as ASCII or as UTF-16LE, at most `limit`: the first byte is found by indexOf and the rest compared */
function findPlaces(b: Uint8Array, s: string, wide: boolean, limit: number): number[] {
  const u = textUnit(wide);
  const pat = new Uint8Array(s.length * u);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    pat[i * u] = c & 0xff;
    if (wide) pat[i * u + 1] = c >> 8;
  }
  const out: number[] = [];
  const last = b.length - pat.length;
  const first = pat[0] ?? 0;
  let p = b.indexOf(first, 0);
  while (p >= 0 && p <= last && out.length < limit) {
    let k = 1;
    while (k < pat.length && b[p + k] === pat[k]) k++;
    if (k === pat.length) out.push(p);
    p = b.indexOf(first, p + 1);
  }
  return out;
}

/** the printable run [start, end) through the place [at, at + len), at most TEXT_REACH bytes each way */
function textBounds(b: Uint8Array, at: number, len: number, wide: boolean): [number, number] {
  const u = textUnit(wide);
  let s = at,
    e = at + len;
  while (at - s < TEXT_REACH && s - u >= 0 && isText(textChar(b, s - u, wide))) s -= u;
  while (e - at < TEXT_REACH && e + u <= b.length && isText(textChar(b, e, wide))) e += u;
  return [s, e];
}

function decodeText(b: Uint8Array, s: number, e: number, wide: boolean): string {
  let out = '';
  for (let p = s; p < e; p += textUnit(wide)) out += String.fromCharCode(textChar(b, p, wide));
  return out;
}

/** the printable runs (of at least `minRun` characters) within `radius` bytes of the place `at` */
function runsNear(b: Uint8Array, at: number, radius: number, wide: boolean, minRun: number): string[] {
  const u = textUnit(wide);
  const out: string[] = [];
  let cur = '';
  const to = Math.min(at + radius, b.length - u);
  for (let p = Math.max(0, at - radius); p <= to; p += u) {
    const c = textChar(b, p, wide);
    if (c >= 0x20 && c <= 0x7e) cur += String.fromCharCode(c);
    else {
      if (cur.length >= minRun && out.length < NEAR_RUNS) out.push(cur.slice(0, TEXT_LINE_MAX));
      cur = '';
    }
  }
  if (cur.length >= minRun && out.length < NEAR_RUNS) out.push(cur.slice(0, TEXT_LINE_MAX));
  return out;
}

/** the best text of the markers in `b` and, when radius > 0, the printable runs near each place (runs of at least minRun characters) */
export function readGuestText(
  b: Uint8Array,
  markers: string[],
  radius: number,
  minRun: number,
): { best: GuestTextBest | null; near: GuestTextNear[] } {
  let best = null as GuestTextBest | null;
  const near: GuestTextNear[] = [];
  for (const marker of markers) {
    for (const wide of [false, true]) {
      const enc = wide ? 'utf16le' : 'ascii';
      // #1391: the runs near a place are listed for up to NEAR_PLACES places per encoding (the top bar's "<n> MB" is not cut off by the lowest addresses); the best text still comes from the first TEXT_HITS places
      const places = findPlaces(b, marker, wide, radius > 0 ? NEAR_PLACES : TEXT_HITS);
      for (const [i, at] of places.entries()) {
        if (i < TEXT_HITS) {
          const [s, e] = textBounds(b, at, marker.length * textUnit(wide), wide);
          const lines = decodeText(b, s, e, wide)
            .split(/\r\n|\r|\n/)
            .filter((l) => l.length > 0);
          if (best === null || lines.length > best.lineCount)
            best = {
              marker,
              enc,
              offset: at,
              lineCount: lines.length,
              lines: lines.slice(0, TEXT_LINES).map((l) => l.slice(0, TEXT_LINE_MAX)),
            };
        }
        if (radius > 0) near.push({ marker, enc, offset: at, runs: runsNear(b, at, radius, wide, minRun) });
      }
    }
    if (best !== null && best.lineCount >= 3) break;
  }
  return { best, near };
}
