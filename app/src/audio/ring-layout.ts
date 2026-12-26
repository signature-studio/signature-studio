// The layout of the SharedArrayBuffer ring between the engine's Worker (producer, written by the engine's own EM_JS in lift/runtime/ss_audio_ring.c) and the AudioWorklet (consumer), decision 0139 version 1, plus the words
// that this front end adds for its own counting (decision 0175). The engine never reads or writes words 17 and up. All counters are Int32 words read and written with Atomics; the frame counters are modulo 2^32.
// Float32 data follows at DATA_OFFSET: interleaved L R, `cap` frames. After it, one hole flag byte per frame (decision 0175, S-ur-hole): 1 = the frame was not published in time (skipped while the device was not playing, or a gap filled with silence while it was playing), so the output plays what is in the ring there and the worklet counts it.
export const W = {
  RD: 0,
  WR: 1,
  STATE: 2,
  RATE: 3,
  CAP: 4,
  MAGIC: 5,
  VERSION: 6,
  Q_TOTAL: 8,
  Q_PLAYING: 9,
  UR_QUANTA: 10,
  UR_FRAMES: 11,
  FILL_MIN: 12,
  FILL_MAX: 13,
  PUBLISHES: 14,
  PUBLISHED_FRAMES: 15,
  SKIPPED_FRAMES: 16,
  /** decision 0175: episodes (maximal runs of consecutive underrun quanta) */
  UR_RUNS: 17,
  /** the longest run, in quanta */
  UR_MAXRUN: 18,
  /** the length of the run that is going on (0: the last quantum was complete) */
  UR_CURRUN: 19,
  /** quanta (while playing) whose output held at least one non-zero sample */
  NONSILENT_Q: 20,
  /** underrun quanta before the first complete quantum of the playing state (warm-up) */
  UR_STARTUP: 21,
  /** 1 once a complete quantum has been played in the playing state */
  WARM: 22,
  /** the quantum number (Q_PLAYING) of the first underrun after warm-up, 0 when there was none */
  UR_FIRST_AFTER_WARM: 23,
  /** underrun quanta after warm-up */
  UR_STEADY: 24,
  /** episodes after warm-up */
  UR_STEADY_RUNS: 25,
  /** longest run after warm-up */
  UR_STEADY_MAXRUN: 26,
  /** atomic RD owner guard: 0 = none, 1 = AudioWorklet, 2 = SoftSink */
  RD_OWNER: 27,
  /** monotonic wake sequence notified by AudioWorklet whenever fill < ASIO_LEAD */
  ASIO_WAKE: 28,
  /** target ring fill (frames) for dedicated OS Web Worker ASIO wakeups (0 = disabled) */
  ASIO_LEAD: 29,
  /** frames the engine's side filled with silence because they were not published in time (the gap), cumulative; written by both the main Worker and the OS Worker */
  GAP_FRAMES: 30,
} as const;
export const MAGIC_VALUE = 0x52414c46;
export const VERSION_VALUE = 1;
export const WORDS = 32;
/** Zero-allocation worklet telemetry block in bytes 128..255 (separate cache lines from RD/WR, before DATA_OFFSET = 256) */
export const TELEM_OFFSET = 128;
export const TELEM_F64_OFFSET = 160;
export const DATA_OFFSET = 256;
export const STATE_CLOSED = 0;
export const STATE_OPEN = 1;
export const STATE_PLAYING = 2;
/** one render quantum of the Web Audio API */
export const QUANTUM = 128;

export const ringBytes = (capFrames: number): number => DATA_OFFSET + capFrames * 2 * 4 + capFrames;

export function makeRingBuffer(capFrames: number, rate: number): SharedArrayBuffer {
  if (capFrames < 1024 || (capFrames & (capFrames - 1)) !== 0)
    throw new Error(`the ring capacity must be a power of two of at least 1024 frames (got ${capFrames})`);
  const sab = new SharedArrayBuffer(ringBytes(capFrames));
  const h = new Int32Array(sab, 0, WORDS);
  h[W.CAP] = capFrames;
  h[W.RATE] = rate;
  h[W.MAGIC] = MAGIC_VALUE;
  h[W.VERSION] = VERSION_VALUE;
  h[W.FILL_MIN] = 0x7fffffff;
  const ti = new Int32Array(sab, TELEM_OFFSET, 8);
  ti[0] = 0x7fffffff; // window fmin
  return sab;
}

export interface WorkletTelemetry {
  seq: number;
  peak: number;
  sumSq: number;
  samplesN: number;
  frame: number;
  time: number;
  fmin: number | null;
}

/** Reads the worklet's zero-allocation SAB telemetry block; when `resetWindow` is true, atomically resets the window minimum fill. */
export function readWorkletTelemetry(sab: SharedArrayBuffer, resetWindow = false): WorkletTelemetry {
  const ti = new Int32Array(sab, TELEM_OFFSET, 8);
  const tf32 = new Float32Array(sab, TELEM_OFFSET, 8);
  const tf64 = new Float64Array(sab, TELEM_F64_OFFSET, 8);
  const seq = Atomics.load(ti, 1);
  const fminRaw = resetWindow ? Atomics.exchange(ti, 0, 0x7fffffff) : Atomics.load(ti, 0);
  return {
    seq,
    peak: tf32[2] ?? 0,
    sumSq: tf64[0] ?? 0,
    samplesN: tf64[1] ?? 0,
    frame: tf64[2] ?? 0,
    time: tf64[3] ?? 0,
    fmin: fminRaw === 0x7fffffff ? null : fminRaw,
  };
}

export interface RingCounters {
  rd: number;
  wr: number;
  state: number;
  rate: number;
  quanta: number;
  playing: number;
  urQuanta: number;
  urFrames: number;
  urRuns: number;
  urMaxRun: number;
  urCurRun: number;
  nonSilent: number;
  urStartup: number;
  warm: boolean;
  urFirstAfterWarm: number;
  urSteady: number;
  urSteadyRuns: number;
  urSteadyMaxRun: number;
  fillMin: number;
  fillMax: number;
  publishes: number;
  publishedFrames: number;
  skippedFrames: number;
}

export function readCounters(h: Int32Array): RingCounters {
  const g = (i: number): number => Atomics.load(h, i);
  const fmin = g(W.FILL_MIN);
  return {
    rd: g(W.RD) >>> 0,
    wr: g(W.WR) >>> 0,
    state: g(W.STATE),
    rate: g(W.RATE),
    quanta: g(W.Q_TOTAL),
    playing: g(W.Q_PLAYING),
    urQuanta: g(W.UR_QUANTA),
    urFrames: g(W.UR_FRAMES),
    urRuns: g(W.UR_RUNS),
    urMaxRun: g(W.UR_MAXRUN),
    urCurRun: g(W.UR_CURRUN),
    nonSilent: g(W.NONSILENT_Q),
    urStartup: g(W.UR_STARTUP),
    warm: g(W.WARM) === 1,
    urFirstAfterWarm: g(W.UR_FIRST_AFTER_WARM),
    urSteady: g(W.UR_STEADY),
    urSteadyRuns: g(W.UR_STEADY_RUNS),
    urSteadyMaxRun: g(W.UR_STEADY_MAXRUN),
    fillMin: fmin === 0x7fffffff ? 0 : fmin,
    fillMax: g(W.FILL_MAX),
    publishes: g(W.PUBLISHES),
    publishedFrames: g(W.PUBLISHED_FRAMES),
    skippedFrames: g(W.SKIPPED_FRAMES),
  };
}

/** Lock-free SPSC stereo planar Float32 input capture ring header words (Int32Array at offset 0). */
export const IN_W = {
  RD: 0,
  WR: 1,
  ACTIVE: 2,
  RATE: 3,
  CAP: 4,
  CHANNELS: 5,
  MAGIC: 6,
  OVERRUNS: 7,
  /** Advances on every ASIO input stop, including stops followed immediately by a restart. */
  DRIVER_STOP_EPOCH: 8,
  /** Page's response to the guest's recording action, independent of the ASIO lifecycle. */
  RECORD_REPLY: 9,
  /** The write position at which this microphone session started. */
  CAPTURE_START: 10,
} as const;
// ABI of the recording guard in lift/runtime/ss_audio_transport.c.
export const MIC_REPLY = { pending: 0, ready: 1, denied: -1, noDevice: -2, unavailable: -3 } as const;
export type MicReply = Exclude<(typeof MIC_REPLY)[keyof typeof MIC_REPLY], 0>;
export const IN_MAGIC_VALUE = 0x49414c46; // "FLAI"
export const IN_WORDS = 16;
export const IN_DATA_OFFSET = 64;
export const IN_DEFAULT_CAP = 8192;

export function noteInputDriverState(header: Int32Array | null | undefined, on: number): void {
  if (header && !on) Atomics.add(header, IN_W.DRIVER_STOP_EPOCH, 1);
}

export const inputRingBytes = (capFrames: number): number => IN_DATA_OFFSET + capFrames * 2 * 4;

export function makeInputRingBuffer(capFrames: number = IN_DEFAULT_CAP, rate = 44100): SharedArrayBuffer {
  if (capFrames < 512 || (capFrames & (capFrames - 1)) !== 0) {
    throw new Error(`the input ring capacity must be a power of two of at least 512 frames (got ${capFrames})`);
  }
  const sab = new SharedArrayBuffer(inputRingBytes(capFrames));
  const h = new Int32Array(sab, 0, IN_WORDS);
  h[IN_W.CAP] = capFrames;
  h[IN_W.RATE] = rate;
  h[IN_W.CHANNELS] = 2;
  h[IN_W.MAGIC] = IN_MAGIC_VALUE;
  return sab;
}
