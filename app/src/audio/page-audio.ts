// The page's side of the audio output (decision 0175; always on since decision 0211 and decision 0243). It owns the AudioContext, the 'ss-out' AudioWorkletNode and the SharedArrayBuffer ring, hands the ring to the engine Worker
// (worker-hook.ts) and keeps the numbers the worklet and the engine report. It never changes what the engine writes into the ring: the worklet plays the frames as they are.
import {
  DATA_OFFSET,
  IN_DATA_OFFSET,
  IN_DEFAULT_CAP,
  IN_W,
  IN_WORDS,
  makeInputRingBuffer,
  makeRingBuffer,
  readCounters,
  readWorkletTelemetry,
  W,
  type RingCounters,
} from './ring-layout.ts';
import { UnderrunStats } from './underrun.ts';
import { SoftSink } from './soft-sink.ts';
import type { AsioStatsSnapshot } from './worker-hook.ts';

export interface PageAudioOptions {
  /** ring capacity in frames (power of two); the engine's own ring is 32,768 (S-audio-ring). The rate is the AudioContext's own (the browser's default, read after it is made): the worklet consumes one frame per output frame, so the engine runs at that rate too (S-ur-rate) */
  capFrames?: number;
  /** how often the Worker reports its own counters, ms (0: never) */
  workerReportMs?: number;
  workletUrl: string;
}

export interface WorkletSample {
  frame: number;
  time: number;
  rd: number;
  wr: number;
  state: number;
  peak: number;
  sumSq: number;
  n: number;
  nonSilent: number;
  fmin: number | null;
  page: number;
}
export interface Capture {
  frames: Float32Array;
  valid: boolean;
  firstFrame: number;
  validFrames: number;
  page: number;
}
export interface EnginePulse {
  real: number;
  epoch: number;
  virt: number;
  consumed: number;
  written: number;
  threads: number[][];
  mixer: number;
  unlockCompute: { n: number; sumMs: number; maxMs: number; over78: number };
  page: number;
}
export interface WorkerReport {
  at: number;
  unlocks: { first: number; n: number; t: number }[];
  waits: number;
  publishes: number;
  skipped: number;
  gapFrames: number;
  maxWaitDrift: number;
  pace: Record<string, number> | null;
  rewrite?: { events: number; applied: number; lost: number } | null;
  asio?: AsioStatsSnapshot | null;
  page: number;
}

/** decision 0211: what the page can say about the state of the audio output (the status line and the beacon carry it); 'idle' = no AudioContext yet (no engine Worker yet) */
export type AudioStatusKind =
  | 'idle'
  | 'starting'
  | 'needs-gesture'
  | 'resuming'
  | 'running'
  | 'blocked'
  | 'error'
  | 'closed';
/** one resume() call: when (page ms), what asked for it, how it ended within RESUME_WAIT_MS ('running' = the context runs, 'pending' = the promise has not settled, 'rejected' = it threw, 'suspended' = it settled but the context is not running), how long that took */
export interface ResumeRecord {
  at: number;
  trigger: string;
  result: 'running' | 'pending' | 'rejected' | 'suspended' | 'no-context';
  ms: number;
  stateAfter: string;
  error?: string;
}
export const RESUME_WAIT_MS = 1500;

export interface AudioDetail {
  /** decision 0211 */
  status: AudioStatusKind;
  /** the AudioWorkletNode exists (addModule finished): false with a running context means the worklet is still loading or failed to load */
  nodeReady: boolean;
  ctxState: string | null;
  sampleRate: number | null;
  baseLatencyMs: number | null;
  outputLatencyMs: number | null;
  autoplayPolicy: string | null;
  gestures: number;
  resumeAttempts: number;
  lastResume: ResumeRecord | null;
  softSinkFrames: number;
  capFrames: number;
  error: string | null;
  /** decision 0211: what the ENGINE says it lost (its latest 1 Hz report, cumulative; null before the first report): frames of silence it wrote for a hole between two publishes (it was too late to publish them), frames it dropped because the output had passed them. The worklet counts a hole as an underrun only when it reaches it before the engine has filled it with silence, so with an output delay (audiodelay) a hole can be audible and not counted in underrunQuanta */
  engineGapFrames: number | null;
  engineSkippedFrames: number | null;
  engineGapFramesLast60s: number | null;
  /** decision 0241: Unlocks of the guest that wrote into frames the engine had already handed to the output (events), the frames of them that were still in time and were handed over again (applied), and the ones too near to the read position to be changed (lost); null before the first report */
  engineLateWrites: number | null;
  engineLateWriteApplied: number | null;
  engineLateWriteLost: number | null;
  /** Per-quantum ASIO callback render time as % of quantum duration (null before first ASIO stats report) */
  asioQuanta: number | null;
  asioCpuPctAvg: number | null;
  asioCpuPctP95: number | null;
  asioCpuPctMax: number | null;
  asioOver50: number | null;
  asioOver80: number | null;
  asioOver100: number | null;
  deviceState: 'closed' | 'open' | 'playing';
  quantaWhileOpen: number;
  quantaWhilePlaying: number;
  playingSeconds: number;
  underrunQuanta: number;
  underrunQuantaSinceFirstIdle: number | null;
  underrunQuantaSinceFirstSound: number | null;
  underrunQuantaLast60s: number | null;
  episodes: number;
  longestRunQuanta: number;
  secondsSinceLastUnderrun: number | null;
  nonSilentQuanta: number;
  peak: number;
  rms: number;
  fillFrames: number;
  fillMinFrames: number;
}

/** decision 0211: the audio output is on in every session now, so the logs the page keeps for diagnosis are bounded (the newest entries stay): 10 minutes of the engine's 2 Hz pulses and 1 Hz reports, 4 minutes of unlock times */
export const KEEP_PULSES = 1200;
export const KEEP_REPORTS = 1200;
export const KEEP_UNLOCKS = 2400;
function keepLast<T>(list: T[], x: T, max: number): void {
  list.push(x);
  if (list.length > max) list.splice(0, list.length - max);
}

/** navigator.getAutoplayPolicy (Firefox 112+, Safari 16.4+; Chrome has none): 'allowed' | 'allowed-muted' | 'disallowed', else null */
function autoplayPolicyOf(ctx: AudioContext | null): string | null {
  try {
    const nav = globalThis.navigator as (Navigator & { getAutoplayPolicy?: (t: unknown) => string }) | undefined;
    return ctx && typeof nav?.getAutoplayPolicy === 'function' ? nav.getAutoplayPolicy(ctx) : null;
  } catch {
    return null;
  }
}

export class PageAudio {
  readonly opts: Required<Omit<PageAudioOptions, 'workletUrl'>> & { workletUrl: string; sampleRate: number };
  readonly sab: SharedArrayBuffer;
  readonly header: Int32Array;
  readonly inSab: SharedArrayBuffer;
  readonly inHeader: Int32Array;
  ctx: AudioContext | null = null;
  node: AudioWorkletNode | null = null;
  micActive = false;
  micError: string | null = null;
  /** the guest's input request as the page last acted on it; a refused request is not asked again until the guest withdraws it and raises it again */
  private micWanted = false;
  /** bumped by disableMicInput: a getUserMedia that resolves after that is let go at once */
  private micEpoch = 0;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  state: 'idle' | 'starting' | 'running' | 'suspended' | 'error' = 'idle';
  error: string | null = null;
  readonly samples: WorkletSample[] = [];
  readonly pulses: EnginePulse[] = [];
  readonly reports: WorkerReport[] = [];
  readonly workerUnlocks: { first: number; n: number; t: number }[] = [];
  /** stretches the worklet copied on request (armCapture): the engine's own output from its first non-zero sample on */
  readonly captures: Capture[] = [];
  /** performance.now() of the page when the context first ran, and the context's baseLatency / outputLatency then */
  startedAt: number | null = null;
  latency: { base: number; output: number } | null = null;
  /** decision 0211: gestures seen (pointerdown, keydown, ...), the resume() calls and the last one's outcome, listeners told when the status can have changed */
  gestures = 0;
  resumeAttempts = 0;
  lastResume: ResumeRecord | null = null;
  readonly sink: SoftSink;
  private sinkTimer: ReturnType<typeof setInterval> | null = null;
  private telemTimer: ReturnType<typeof setInterval> | null = null;
  private lastTelemSeq = 0;
  private lastTelemNonSilent = 0;
  private lastTelemSumSq = 0;
  private lastTelemN = 0;
  private readonly listeners = new Set<() => void>();
  /** counter snapshots at named events of the session ('first-idle': the engine's first idle) */
  readonly marks: Record<string, { page: number; c: RingCounters }> = {};
  /** periodic snapshots: when (page ms), the playing quanta and the underrun quanta so far */
  readonly history: { page: number; playing: number; ur: number }[] = [];
  private peak = 0;
  private sumSq = 0;
  private samplesN = 0;
  maxSamplesKept = 12000;

  constructor(o: PageAudioOptions) {
    this.opts = {
      sampleRate: 0,
      capFrames: o.capFrames ?? 32768,
      workerReportMs: o.workerReportMs ?? 1000,
      workletUrl: o.workletUrl,
    };
    this.sab = makeRingBuffer(this.opts.capFrames);
    this.header = new Int32Array(this.sab, 0, 32);
    this.inSab = makeInputRingBuffer(IN_DEFAULT_CAP);
    this.inHeader = new Int32Array(this.inSab, 0, IN_WORDS);
    this.sink = new SoftSink(
      this.header,
      () => this.opts.sampleRate,
      () => this.ctx?.state === 'running' && this.node !== null,
    );
  }

  /** called when the status can have changed (context state, a resume() result, the node ready, an error) */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private changed(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* a listener must not stop the audio */
      }
    }
  }

  /** decision 0211: what to tell the user */
  statusKind(now: number = performance.now()): AudioStatusKind {
    if (this.state === 'error') return 'error';
    if (this.state === 'idle') return 'idle'; // not started: the AudioContext is made when the engine Worker is (install.ts); a page without an engine never makes one
    const ctx = this.ctx;
    if (!ctx) return 'starting';
    if (ctx.state === 'closed') return 'closed';
    if (ctx.state === 'running') return this.node ? 'running' : 'starting';
    if (this.gestures === 0) return 'needs-gesture';
    const r = this.lastResume;
    return r && r.result !== 'running' && now - r.at >= RESUME_WAIT_MS ? 'blocked' : 'resuming';
  }

  /** the message that gives the ring and the device rate to the engine Worker: post it after start() has made the context (the rate is 0 before) and before the engine's init (messages of one Worker are in order) */
  initMessage(): {
    cmd: 'audio-init';
    sab: SharedArrayBuffer;
    cap: number;
    dataOffset: number;
    rate: number;
    inSab: SharedArrayBuffer;
    inCap: number;
    inDataOffset: number;
    reportMs: number;
  } {
    return {
      cmd: 'audio-init',
      sab: this.sab,
      cap: this.opts.capFrames,
      dataOffset: DATA_OFFSET,
      rate: this.opts.sampleRate,
      inSab: this.inSab,
      inCap: IN_DEFAULT_CAP,
      inDataOffset: IN_DATA_OFFSET,
      reportMs: this.opts.workerReportMs,
    };
  }

  /** wires the Worker's messages (the engine's audio-pulse and the hook's aud2-worker) */
  watch(worker: Worker): void {
    worker.addEventListener('message', (ev: MessageEvent) => {
      const m = ev.data as { type?: string; t?: string } | null;
      if (!m || typeof m !== 'object') return;
      if (m.t === 'idle' && !this.marks['first-idle']) this.mark('first-idle');
      if (m.type === 'audio-pulse')
        keepLast(this.pulses, { ...(m as unknown as EnginePulse), page: performance.now() }, KEEP_PULSES);
      else if (m.type === 'aud2-worker') {
        const r = m as unknown as WorkerReport;
        keepLast(this.reports, { ...r, page: performance.now() }, KEEP_REPORTS);
        for (const u of r.unlocks) keepLast(this.workerUnlocks, u, KEEP_UNLOCKS);
      }
    });
  }

  /** creates the context and the node; a context made before any gesture is suspended by the browser's autoplay policy, resume() (from the first gesture, see resume) starts it. The software sink keeps the transport going meanwhile. The context is made at the browser's default rate, synchronously (before the first await), and its rate is written into both rings: the engine gets it with the init message (initMessage) */
  async start(): Promise<void> {
    if (this.state !== 'idle') return;
    this.state = 'starting';
    this.sinkTimer = setInterval(() => {
      this.sink.tick(performance.now());
    }, 10);
    this.telemTimer = setInterval(() => {
      this.pollInputRequest();
      this.pollTelemetry(performance.now());
    }, 250);
    try {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.ctx = ctx;
      this.opts.sampleRate = ctx.sampleRate;
      Atomics.store(this.header, W.RATE, this.opts.sampleRate >>> 0);
      Atomics.store(this.inHeader, IN_W.RATE, this.opts.sampleRate >>> 0);
      ctx.onstatechange = () => {
        if (ctx.state === 'running') {
          this.startedAt ??= performance.now();
          this.state = this.node ? 'running' : this.state;
        } else if (this.state === 'running') this.state = 'suspended';
        this.latency = { base: ctx.baseLatency, output: ctx.outputLatency };
        this.changed();
      };
      this.changed();
      void this.resume('start');
      await ctx.audioWorklet.addModule(this.opts.workletUrl);
      const node = new AudioWorkletNode(ctx, 'ss-out', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          sab: this.sab,
          cap: this.opts.capFrames,
          dataOffset: DATA_OFFSET,
          inSab: this.inSab,
          inCap: IN_DEFAULT_CAP,
          inDataOffset: IN_DATA_OFFSET,
        },
      });
      node.port.onmessage = (
        ev: MessageEvent<
          Omit<WorkletSample, 'page'> & {
            capture?: Float32Array;
            valid?: boolean;
            firstFrame?: number;
            validFrames?: number;
          }
        >,
      ) => {
        const m = ev.data;
        if (m.capture)
          this.captures.push({
            frames: m.capture,
            valid: m.valid === true,
            firstFrame: m.firstFrame ?? 0,
            validFrames: m.validFrames ?? 0,
            page: performance.now(),
          });
        else this.onSample(m);
      };
      node.onprocessorerror = () => {
        // L-129: a processor that throws ends the output; the page's listeners see the error state (main.ts reports it)
        this.state = 'error';
        this.error = 'the AudioWorklet processor ss-out failed';
        this.changed();
      };
      node.connect(ctx.destination);
      this.node = node;
      if (ctx.state === 'running') this.startedAt ??= performance.now();
      this.latency = { base: ctx.baseLatency, output: ctx.outputLatency };
      this.state = ctx.state === 'running' ? 'running' : 'suspended';
      this.changed();
    } catch (e) {
      this.state = 'error';
      this.error = String((e as Error)?.stack ?? e);
      this.changed();
    }
  }

  /** asks the worklet to copy `frames` frames starting at the first non-zero output sample (once); the result arrives in `captures`. `timeline` (decision 0211): the frames the engine had not delivered are copied as silence, so the copy keeps the output's time axis through under-runs (valid is still false then) */
  armCapture(frames: number, timeline = false): void {
    this.node?.port.postMessage({ cmd: 'capture', frames, ...(timeline ? { timeline: true } : {}) });
  }

  /** a user gesture (pointerdown, keydown, ...): resume() when the browser started the context suspended. Returns when resume() settled or RESUME_WAIT_MS passed; the outcome is in lastResume (and in the beacon). */
  async resume(trigger = 'gesture'): Promise<ResumeRecord | null> {
    if (trigger !== 'start') this.gestures++;
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'running') return null;
    const at = performance.now();
    this.resumeAttempts++;
    let result: ResumeRecord['result'] = 'pending';
    let error: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        ctx.resume().then(() => 'settled' as const),
        new Promise<'wait'>((res) => {
          timer = setTimeout(() => {
            res('wait');
          }, RESUME_WAIT_MS);
        }),
      ]);
      result = outcome === 'wait' ? 'pending' : (ctx.state as string) === 'running' ? 'running' : 'suspended';
    } catch (e) {
      result = 'rejected';
      error = String((e as Error)?.name ?? e).slice(0, 80);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const rec: ResumeRecord = {
      at,
      trigger,
      result,
      ms: Math.round((performance.now() - at) * 10) / 10,
      stateAfter: ctx.state,
      ...(error ? { error } : {}),
    };
    this.lastResume = rec;
    this.changed();
    return rec;
  }

  private pollTelemetry(now: number = performance.now()): void {
    const t = readWorkletTelemetry(this.sab, true);
    if (t.seq === this.lastTelemSeq) return;
    this.lastTelemSeq = t.seq;
    const c = this.counters();
    if (t.peak > this.peak) this.peak = t.peak;
    const dSumSq = Math.max(0, t.sumSq - this.lastTelemSumSq);
    const dN = Math.max(0, t.samplesN - this.lastTelemN);
    const dNonSilent = Math.max(0, c.nonSilent - this.lastTelemNonSilent);
    this.lastTelemSumSq = t.sumSq;
    this.lastTelemN = t.samplesN;
    this.lastTelemNonSilent = c.nonSilent;
    this.sumSq += dSumSq;
    this.samplesN += dN;
    if (c.nonSilent > 0 && !this.marks['first-sound']) this.mark('first-sound');
    if (this.samples.length < this.maxSamplesKept) {
      this.samples.push({
        frame: t.frame,
        time: t.time,
        rd: c.rd,
        wr: c.wr,
        state: c.state,
        peak: t.peak,
        sumSq: dSumSq,
        n: dN,
        nonSilent: dNonSilent,
        fmin: t.fmin,
        page: now,
      });
    }
    this.history.push({ page: now, playing: c.playing, ur: c.urQuanta });
    if (this.history.length > 20000) this.history.splice(0, this.history.length - 20000);
  }

  private onSample(s: Omit<WorkletSample, 'page'>): void {
    if (s.peak > this.peak) this.peak = s.peak;
    if (s.nonSilent > 0 && !this.marks['first-sound']) this.mark('first-sound');
    this.sumSq += s.sumSq;
    this.samplesN += s.n;
    if (this.samples.length < this.maxSamplesKept) this.samples.push({ ...s, page: performance.now() });
    const c = this.counters();
    this.history.push({ page: performance.now(), playing: c.playing, ur: c.urQuanta });
    if (this.history.length > 20000) this.history.splice(0, this.history.length - 20000);
  }

  counters(): RingCounters {
    return readCounters(this.header);
  }

  mark(name: string): void {
    this.marks[name] = { page: performance.now(), c: this.counters() };
  }

  /** the numbers the page shows and the beacon sends */
  underruns(): UnderrunStats {
    this.pollTelemetry();
    const c = this.counters();
    return new UnderrunStats(c, {
      peak: this.peak,
      rms: this.samplesN ? Math.sqrt(this.sumSq / (this.samplesN * 2)) : 0,
    });
  }

  /** starts a new measurement window of the margin: FILL_MIN / FILL_MAX of the ring are reset (the worklet's posts carry the margin per 50 ms anyway) */
  resetFill(): void {
    Atomics.store(this.header, W.FILL_MIN, 0x7fffffff);
    Atomics.store(this.header, W.FILL_MAX, 0);
  }

  /** the numbers behind the P3 row (decision 0175, S-ur-window): counted per state of the device, since the engine's first idle, and over the last minute; the guest's transport state is not visible to the page, so "playing" here is the DirectSound device, which the engine starts at its own start-up */
  detail(now: number = performance.now()): AudioDetail {
    const u = this.underruns();
    const c = u.c;
    const first = this.marks['first-idle']?.c;
    const sound = this.marks['first-sound']?.c;
    const winMs = 60000;
    let base = this.history.find((h) => h.page >= now - winMs) ?? null;
    if (!base) base = this.history[0] ?? null;
    let lastUr = 0;
    for (let i = this.history.length - 1; i > 0; i--) {
      const cur = this.history[i],
        prev = this.history[i - 1];
      if (cur && prev && cur.ur > prev.ur) {
        lastUr = cur.page;
        break;
      }
    }
    const ctx = this.ctx;
    const ms = (x: number | undefined): number | null =>
      typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10000) / 10 : null;
    return {
      status: this.statusKind(now),
      nodeReady: this.node !== null,
      ctxState: ctx ? ctx.state : null,
      sampleRate: ctx ? ctx.sampleRate : null,
      baseLatencyMs: ctx ? ms(ctx.baseLatency) : null,
      outputLatencyMs: ctx ? ms(ctx.outputLatency) : null,
      autoplayPolicy: autoplayPolicyOf(ctx),
      gestures: this.gestures,
      resumeAttempts: this.resumeAttempts,
      lastResume: this.lastResume ? { ...this.lastResume, at: Math.round(this.lastResume.at) } : null,
      softSinkFrames: this.sink.frames,
      capFrames: this.opts.capFrames,
      error: this.error === null ? null : this.error.slice(0, 200),
      ...this.engineLoss(now),
      deviceState: c.state === 2 ? 'playing' : c.state === 1 ? 'open' : 'closed',
      quantaWhileOpen: c.quanta - c.playing,
      quantaWhilePlaying: c.playing,
      playingSeconds: u.playingSeconds,
      underrunQuanta: c.urQuanta,
      underrunQuantaSinceFirstIdle: first ? c.urQuanta - first.urQuanta : null,
      underrunQuantaSinceFirstSound: sound ? c.urQuanta - sound.urQuanta : null,
      underrunQuantaLast60s: base ? c.urQuanta - base.ur : null,
      episodes: c.urRuns,
      longestRunQuanta: c.urMaxRun,
      secondsSinceLastUnderrun: lastUr > 0 ? (now - lastUr) / 1000 : null,
      nonSilentQuanta: c.nonSilent,
      peak: u.level.peak,
      rms: u.level.rms,
      fillFrames: this.fill(),
      fillMinFrames: c.fillMin,
    };
  }

  private engineLoss(now: number): {
    engineGapFrames: number | null;
    engineSkippedFrames: number | null;
    engineGapFramesLast60s: number | null;
    engineLateWrites: number | null;
    engineLateWriteApplied: number | null;
    engineLateWriteLost: number | null;
    asioQuanta: number | null;
    asioCpuPctAvg: number | null;
    asioCpuPctP95: number | null;
    asioCpuPctMax: number | null;
    asioOver50: number | null;
    asioOver80: number | null;
    asioOver100: number | null;
  } {
    const last = this.reports[this.reports.length - 1];
    if (!last)
      return {
        engineGapFrames: null,
        engineSkippedFrames: null,
        engineGapFramesLast60s: null,
        engineLateWrites: null,
        engineLateWriteApplied: null,
        engineLateWriteLost: null,
        asioQuanta: null,
        asioCpuPctAvg: null,
        asioCpuPctP95: null,
        asioCpuPctMax: null,
        asioOver50: null,
        asioOver80: null,
        asioOver100: null,
      };
    let base = this.reports[0] as WorkerReport;
    for (let i = this.reports.length - 1; i >= 0; i--) {
      const r = this.reports[i] as WorkerReport;
      if (r.page >= now - 60000) base = r;
      else break;
    }
    const asio = last.asio ?? null;
    const r2 = (v: number): number => Math.round(v * 100) / 100;
    return {
      engineGapFrames: last.gapFrames,
      engineSkippedFrames: last.skipped,
      engineGapFramesLast60s: last.gapFrames - base.gapFrames,
      engineLateWrites: last.rewrite?.events ?? null,
      engineLateWriteApplied: last.rewrite?.applied ?? null,
      engineLateWriteLost: last.rewrite?.lost ?? null,
      asioQuanta: asio ? Math.round(asio.quanta) : null,
      asioCpuPctAvg: asio ? r2(asio.avgPct) : null,
      asioCpuPctP95: asio ? r2(asio.p95Pct) : null,
      asioCpuPctMax: asio ? r2(asio.maxPct) : null,
      asioOver50: asio ? Math.round(asio.over50) : null,
      asioOver80: asio ? Math.round(asio.over80) : null,
      asioOver100: asio ? Math.round(asio.over100) : null,
    };
  }

  /** frames the ring holds that the engine published and the worklet has not read (negative: the engine is behind the output timeline) */
  fill(): number {
    return (Atomics.load(this.header, W.WR) - Atomics.load(this.header, W.RD)) | 0;
  }

  /** the guest's input request (IN_W.REQUEST, written by ss_js_asio_input): the microphone is opened while the guest's ASIO input stream runs and let go when it stops. Nothing is asked before the first request, so a boot or a plain playback never shows the permission prompt. */
  private pollInputRequest(): void {
    if (!this.node) return;
    const want = Atomics.load(this.inHeader, IN_W.REQUEST) !== 0;
    if (want === this.micWanted) return;
    this.micWanted = want;
    if (want) void this.enableMicInput();
    else this.disableMicInput();
  }

  /** Live microphone capture into the planar Float32 input ring, on the guest's request (pollInputRequest). A refused permission or a missing device leaves the ring silent (IN_W.ACTIVE stays 0): the engine keeps running and micError says why. */
  async enableMicInput(): Promise<boolean> {
    if (this.micActive) return true;
    const ctx = this.ctx;
    const node = this.node;
    if (!ctx || !node) {
      this.micError = 'audio context not ready';
      return false;
    }
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md || typeof md.getUserMedia !== 'function') {
      this.micError = 'getUserMedia unavailable';
      return false;
    }
    const epoch = this.micEpoch;
    try {
      const stream = await md.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
      });
      if (epoch !== this.micEpoch) {
        for (const tr of stream.getTracks()) tr.stop();
        return false;
      }
      const src = ctx.createMediaStreamSource(stream);
      src.connect(node);
      this.micStream = stream;
      this.micSource = src;
      this.micActive = true;
      this.micError = null;
      Atomics.store(this.inHeader, IN_W.ACTIVE, 1);
      this.changed();
      return true;
    } catch (e) {
      this.micError = String((e as Error)?.message ?? e).slice(0, 120);
      this.changed();
      return false;
    }
  }

  disableMicInput(): void {
    this.micEpoch++;
    try {
      this.micSource?.disconnect();
    } catch {
      /* ignore */
    }
    if (this.micStream) {
      for (const tr of this.micStream.getTracks()) tr.stop();
    }
    this.micSource = null;
    this.micStream = null;
    this.micActive = false;
    Atomics.store(this.inHeader, IN_W.ACTIVE, 0);
    this.changed();
  }

  close(): void {
    this.disableMicInput();
    if (this.sinkTimer !== null) {
      clearInterval(this.sinkTimer);
      this.sinkTimer = null;
    }
    if (this.telemTimer !== null) {
      clearInterval(this.telemTimer);
      this.telemTimer = null;
    }
    void this.ctx?.close();
  }
}
