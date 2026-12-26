// The engine's side of the audio SharedArrayBuffer transport, shared by the main Worker (engine/wasm-runtime.ts) and the dedicated OS Worker (engine/pthread-worker.ts). Both write the same ring with the same cursors and counters, so both run this code.
// A frame the output has already passed is skipped (W.SKIPPED_FRAMES). A frame between the write cursor and the position published is not published in time and is flagged as a hole (markRange) in either state, so the worklet counts it as an underrun when the output plays it (decision 0175, S-ur-hole). While the output is playing it is also written as silence and counted in W.GAP_FRAMES; while it is not, the write cursor only moves. Both counters are read by the page's telemetry from the SAB, whichever thread wrote them.
import { IN_W, IN_WORDS, STATE_PLAYING, W, WORDS } from './ring-layout.ts';

export interface AudioSabInit {
  sab: SharedArrayBuffer;
  cap: number;
  dataOffset: number;
  inSab?: SharedArrayBuffer;
  inCap?: number;
  inDataOffset?: number;
}

export interface AudioSabState {
  h: Int32Array;
  d: Float32Array;
  cap: number;
  mask: number;
  /** the high part of the 64-bit frame counters: the SAB words are modulo 2^32 */
  rdHi: number;
  rdPrev: number;
  rdAt: number;
  /** the write cursor in frames, as this thread knows it */
  wr: number;
  lastPub: number;
  maxPubGap: number;
  rdPub: number;
  runPub: boolean;
  /** one flag per frame (ring-layout.ts): 1 = a hole the output plays (see markRange) */
  hole: Uint8Array;
  ih: Int32Array | null;
  inL: Float32Array | null;
  inR: Float32Array | null;
  inCap: number;
  inMask: number;
  inRd: number;
  inStart: number;
}

export function makeAudioSabState(g: AudioSabInit): AudioSabState {
  const h = new Int32Array(g.sab, 0, WORDS);
  const hasIn =
    g.inSab instanceof SharedArrayBuffer && typeof g.inCap === 'number' && typeof g.inDataOffset === 'number';
  const ih = hasIn ? new Int32Array(g.inSab!, 0, IN_WORDS) : null;
  const inStart = ih ? Atomics.load(ih, IN_W.CAPTURE_START) >>> 0 : 0;
  const inRd = ih ? Atomics.load(ih, IN_W.RD) >>> 0 : 0;
  return {
    h,
    d: new Float32Array(g.sab, g.dataOffset, g.cap * 2),
    cap: g.cap,
    mask: g.cap - 1,
    rdHi: 0,
    rdPrev: Atomics.load(h, W.RD) >>> 0,
    rdAt: 0,
    wr: Atomics.load(h, W.WR) >>> 0,
    lastPub: 0,
    maxPubGap: 0,
    rdPub: 0,
    runPub: false,
    hole: new Uint8Array(g.sab, g.dataOffset + g.cap * 2 * 4, g.cap),
    ih,
    inL: hasIn ? new Float32Array(g.inSab!, g.inDataOffset!, g.inCap!) : null,
    inR: hasIn ? new Float32Array(g.inSab!, g.inDataOffset! + g.inCap! * 4, g.inCap!) : null,
    inCap: hasIn ? g.inCap! : 0,
    inMask: hasIn ? g.inCap! - 1 : 0,
    inRd: ((inRd - inStart) | 0) < 0 ? inStart : inRd,
    inStart,
  };
}

/** ss_js_consumed: the output's read cursor in frames */
export function consumedFrames(A: AudioSabState): number {
  const lo = Atomics.load(A.h, W.RD) >>> 0;
  if (lo < A.rdPrev) A.rdHi += 4294967296;
  if (lo !== A.rdPrev) A.rdAt = performance.now();
  A.rdPrev = lo;
  return A.rdHi + lo;
}

/** ss_js_rd_age_ms: how long ago the output's read cursor last moved, at most 2.6 ms */
export function rdAgeMs(A: AudioSabState): number {
  if (!A.rdAt) return 0;
  const d = performance.now() - A.rdAt;
  return d < 0 ? 0 : d > 2.6 ? 2.6 : d;
}

/** ss_js_publish: `nRaw` interleaved stereo frames at `p` in `buf`, published at frame `first` */
export function publishInterleaved(
  A: AudioSabState,
  buf: ArrayBufferLike,
  p: number,
  nRaw: number,
  first: number,
): void {
  const n = nRaw >>> 0;
  if (n === 0) return;
  const src = new Float32Array(buf, p >>> 0, n * 2);
  const k0 = begin(A, first, n);
  if (k0 >= n) return;
  const cnt = n - k0;
  const dst = (first + k0) & A.mask;
  const c1 = Math.min(cnt, A.cap - dst);
  A.d.set(src.subarray(k0 * 2, (k0 + c1) * 2), dst * 2);
  if (c1 < cnt) A.d.set(src.subarray((k0 + c1) * 2, n * 2), 0);
  markRange(A, first + k0, cnt, 0);
  commit(A, first, n, cnt);
}

/** ss_js_publish_planar: `nRaw` frames of L at `pL` and of R at `pR` in `buf`, published at frame `first` */
export function publishPlanar(
  A: AudioSabState,
  buf: ArrayBufferLike,
  pL: number,
  pR: number,
  nRaw: number,
  first: number,
): void {
  const n = nRaw >>> 0;
  if (n === 0) return;
  const srcL = new Float32Array(buf, pL >>> 0, n);
  const srcR = new Float32Array(buf, pR >>> 0, n);
  const k0 = begin(A, first, n);
  if (k0 >= n) return;
  const cnt = n - k0;
  const dst = A.d;
  const mask = A.mask;
  for (let k = k0; k < n; k++) {
    const p = ((first + k) & mask) * 2;
    dst[p] = srcL[k]!;
    dst[p + 1] = srcR[k]!;
  }
  markRange(A, first + k0, cnt, 0);
  commit(A, first, n, cnt);
}

/** ss_js_capture_planar: `nRaw` frames of the input ring into the planar buffers at `pL` and `pR` (0: not wanted); silence while the input is not active */
export function capturePlanar(
  A: AudioSabState | null,
  buf: ArrayBufferLike,
  pL: number,
  pR: number,
  nRaw: number,
): void {
  const n = nRaw >>> 0;
  if (n === 0) return;
  const ptrL = pL >>> 0;
  const ptrR = pR >>> 0;
  const dstL = ptrL !== 0 ? new Float32Array(buf, ptrL, n) : null;
  const dstR = ptrR !== 0 ? new Float32Array(buf, ptrR, n) : null;
  if (!A || !A.ih || !A.inL || !A.inR || Atomics.load(A.ih, IN_W.ACTIVE) === 0) {
    dstL?.fill(0);
    dstR?.fill(0);
    return;
  }
  const start = Atomics.load(A.ih, IN_W.CAPTURE_START) >>> 0;
  if (A.inStart !== start) {
    A.inStart = start;
    A.inRd = start;
    Atomics.store(A.ih, IN_W.RD, start | 0);
  }
  const wr = Atomics.load(A.ih, IN_W.WR) >>> 0;
  let avail = (wr - A.inRd) >>> 0;
  if (avail > A.inCap) {
    A.inRd = (wr - n) >>> 0;
    avail = n;
    Atomics.add(A.ih, IN_W.OVERRUNS, 1);
  }
  if (avail >= n) {
    const src = A.inRd & A.inMask;
    const c1 = Math.min(n, A.inCap - src);
    if (dstL) {
      dstL.set(A.inL.subarray(src, src + c1), 0);
      if (c1 < n) dstL.set(A.inL.subarray(0, n - c1), c1);
    }
    if (dstR) {
      dstR.set(A.inR.subarray(src, src + c1), 0);
      if (c1 < n) dstR.set(A.inR.subarray(0, n - c1), c1);
    }
    A.inRd = (A.inRd + n) >>> 0;
    Atomics.store(A.ih, IN_W.RD, A.inRd | 0);
  } else {
    const pad = n - avail;
    dstL?.fill(0, 0, pad);
    dstR?.fill(0, 0, pad);
    if (avail > 0) {
      const src = A.inRd & A.inMask;
      const c1 = Math.min(avail, A.inCap - src);
      if (dstL) {
        dstL.set(A.inL.subarray(src, src + c1), pad);
        if (c1 < avail) dstL.set(A.inL.subarray(0, avail - c1), pad + c1);
      }
      if (dstR) {
        dstR.set(A.inR.subarray(src, src + c1), pad);
        if (c1 < avail) dstR.set(A.inR.subarray(0, avail - c1), pad + c1);
      }
      A.inRd = wr;
      Atomics.store(A.ih, IN_W.RD, A.inRd | 0);
    }
  }
}

/** the write cursor the SAB words give, lifted to the 64-bit frame count the way the read cursor is */
function sharedWrite(A: AudioSabState, rdLo: number): number {
  const wrLo = Atomics.load(A.h, W.WR) >>> 0;
  return wrLo < rdLo && rdLo - wrLo > 0x80000000
    ? A.rdHi + 4294967296 + wrLo
    : wrLo > rdLo && wrLo - rdLo > 0x80000000
      ? Math.max(0, A.rdHi - 4294967296 + wrLo)
      : A.rdHi + wrLo;
}

/** returns how many of the `n` frames at `first` the output has already passed (they are skipped); the frames from the write cursor up to `first` are written as silence and counted as gap while the output is playing (otherwise the write cursor just moves to `first`) */
function begin(A: AudioSabState, first: number, n: number): number {
  const rdLo = Atomics.load(A.h, W.RD) >>> 0;
  const rd = A.rdHi + rdLo;
  const sharedWr = sharedWrite(A, rdLo);
  if (sharedWr > A.wr) A.wr = sharedWr;
  if (first + n <= rd) {
    Atomics.add(A.h, W.SKIPPED_FRAMES, n);
    return n;
  }
  let k0 = 0;
  let at = first;
  if (first < rd) {
    k0 = rd - first;
    at = rd;
    Atomics.add(A.h, W.SKIPPED_FRAMES, k0);
  }
  if (at > A.wr) {
    if (Atomics.load(A.h, W.STATE) === STATE_PLAYING) fillGap(A, at);
    else {
      markRange(A, A.wr, at - A.wr, 1);
      A.wr = at;
    }
  }
  return k0;
}

function fillGap(A: AudioSabState, at: number): void {
  const missing = at - A.wr;
  Atomics.add(A.h, W.GAP_FRAMES, missing);
  markRange(A, A.wr, missing, 1);
  const g = Math.min(missing, A.cap);
  const gStart = (at - g) & A.mask;
  const gFirst = Math.min(g, A.cap - gStart);
  A.d.fill(0, gStart * 2, (gStart + gFirst) * 2);
  if (gFirst < g) A.d.fill(0, 0, (g - gFirst) * 2);
}

/** sets the hole flag of the `len` frames from `from` (modulo the ring). 1 marks frames the engine did not publish in time: skipped while the device was not playing (never written: the output would play stale ring content there), or filled with silence while it was playing (the gap of fillGap; the output plays the silence, and it is an underrun all the same). The worklet counts a hole the output plays (S-ur-hole). 0 marks frames the engine wrote since */
export function markRange(A: AudioSabState, from: number, len: number, v: 0 | 1): void {
  if (len <= 0) return;
  if (len >= A.cap) {
    A.hole.fill(v);
    return;
  }
  const s = from & A.mask;
  const f = Math.min(len, A.cap - s);
  A.hole.fill(v, s, s + f);
  if (f < len) A.hole.fill(v, 0, len - f);
}

/** moves the write cursor past the `n` frames just written (`cnt` of them are in the ring) and updates the counters and the publish timing */
function commit(A: AudioSabState, first: number, n: number, cnt: number): void {
  A.wr = first + n;
  Atomics.store(A.h, W.WR, A.wr | 0);
  Atomics.add(A.h, W.PUBLISHES, 1);
  Atomics.add(A.h, W.PUBLISHED_FRAMES, cnt);
  const now = performance.now();
  const rdNow = A.rdHi + (Atomics.load(A.h, W.RD) >>> 0);
  const running = rdNow > A.rdPub;
  if (A.lastPub > 0 && running && A.runPub && now - A.lastPub > A.maxPubGap) A.maxPubGap = now - A.lastPub;
  A.runPub = running;
  A.rdPub = rdNow;
  A.lastPub = now;
}
