// The page's side of the audio output (decision 0175; always on since decision 0211 and decision 0243). It owns the AudioContext, the 'ss-out' AudioWorkletNode and the SharedArrayBuffer ring, hands the ring to the engine Worker
// (worker-hook.ts) and keeps the numbers the worklet and the engine report. It never changes what the engine writes into the ring: the worklet plays the frames as they are.
import {
  DATA_OFFSET,
  IN_DATA_OFFSET,
  IN_DEFAULT_CAP,
  IN_W,
  IN_WORDS,
  MIC_REPLY,
  type MicReply,
  makeInputRingBuffer,
  makeRingBuffer,
  readCounters,
  readWorkletTelemetry,
  W,
  type RingCounters,
} from './ring-layout.ts';
import { UnderrunStats } from './underrun.ts';
import { SoftSink } from './soft-sink.ts';
import {
  DEFAULT_OUTPUT_ID,
  LISTING_WAIT_MS,
  OUTPUT_FAILURE,
  isDefaultGuid,
  listAudioOutputs,
  outputForGuid,
  routeOutput,
  withinMs,
  type AudioOutputDevice,
  type OutputResult,
  type SinkContextLike,
} from './output-device.ts';
import type { AsioStatsSnapshot } from './worker-hook.ts';

export interface PageAudioOptions {
  /** ring capacity in frames (power of two); the engine's own ring is 32,768 (S-audio-ring) */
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

/** decision 0211: what the page can say about the state of the audio output (the status line and the beacon carry it); 'idle' = start() has not run yet (the AudioContext may exist already: openContext makes it with the engine Worker) */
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
  /** decision 0211: what the ENGINE says it lost (its latest 1 Hz report, cumulative; null before the first report): frames of silence it wrote for a hole between two publishes (it was too late to publish them), frames it dropped because the output had passed them. A gap the engine filled with silence while playing is counted here only: the worklet counts it as an underrun only when the output reaches it before that fill. A frame the engine skipped while the device was not playing (an output delay: the output starts after the engine has published ahead) is counted in underrunQuanta when the output plays it (S-ur-hole) */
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

/** how long a trusted press or key stays a user activation (the browsers' transient activation, 5 s) */
export const TRANSIENT_ACTIVATION_MS = 5000;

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
  /** The guest enumerates this browser list in order, but selects by GUID, not by index. */
  outputs: AudioOutputDevice[] = [{ id: DEFAULT_OUTPUT_ID, label: 'Default' }];
  /** the number of the latest refreshOutputs call: an older call that finishes later does not replace the list */
  private outputsGen = 0;
  /** the latest refreshOutputs call: a guest selection waits for the list it names its device in */
  private listing: Promise<void> = Promise.resolve();
  /** the context's waiters: a guest selection that comes before start() waits for the context */
  private contextWaiters: (() => void)[] = [];
  /** the request number (signed: + on success, - on failure), the failure's reason (OUTPUT_FAILURE) and whether the default device is in use after it (1), read by the engine Worker without a Worker event-loop turn */
  private readonly outputReply = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  private outputSeq = 0;
  private worker: Worker | null = null;
  /** the switches of setOutput run one after another, so a later choice is never undone by an earlier switch's fall-back */
  private outputTurn: Promise<unknown> = Promise.resolve();
  micActive = false;
  micError: string | null = null;
  private micPending: Promise<MicReply> | null = null;
  private micDriverRunning = false;
  /** Last trusted activation event, for browsers without navigator.userActivation. */
  private lastGestureAt: number | null = null;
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

  /** the AudioContext's rate as the browser chose it (the device's default); 0 until openContext made the context, and attachContext then writes the rate into both rings */
  get sampleRate(): number {
    return this.opts.sampleRate;
  }

  constructor(o: PageAudioOptions) {
    this.opts = {
      capFrames: o.capFrames ?? 32768,
      workerReportMs: o.workerReportMs ?? 1000,
      workletUrl: o.workletUrl,
      // set by attachContext; tools/p3-audio-probe/waveform.mjs sizes its capture from it
      sampleRate: 0,
    };
    this.sab = makeRingBuffer(this.opts.capFrames, 0);
    this.header = new Int32Array(this.sab, 0, 32);
    this.inSab = makeInputRingBuffer(IN_DEFAULT_CAP, 0);
    this.inHeader = new Int32Array(this.inSab, 0, IN_WORDS);
    // the ring's rate word: the guest writes its device rate with its state (ss_js_state), which is the context's rate, or the guest's default when there is no context
    this.sink = new SoftSink(
      this.header,
      () => Atomics.load(this.header, W.RATE),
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
    if (this.state === 'idle') return 'idle'; // start() has not run yet (install.ts calls it after openContext); a page without an engine makes no context
    const ctx = this.ctx;
    if (!ctx) return 'starting';
    if (ctx.state === 'closed') return 'closed';
    if (ctx.state === 'running') return this.node ? 'running' : 'starting';
    if (this.gestures === 0) return 'needs-gesture';
    const r = this.lastResume;
    return r && r.result !== 'running' && now - r.at >= RESUME_WAIT_MS ? 'blocked' : 'resuming';
  }

  /** the message that gives the ring and the context's rate (the guest's device rate) to the engine Worker: post it after openContext and before the engine's init (messages of one Worker are in order) */
  initMessage(): {
    cmd: 'audio-init';
    sab: SharedArrayBuffer;
    cap: number;
    dataOffset: number;
    sampleRate: number;
    inSab: SharedArrayBuffer;
    inCap: number;
    inDataOffset: number;
    reportMs: number;
    outputReply: SharedArrayBuffer;
  } {
    return {
      cmd: 'audio-init',
      sab: this.sab,
      cap: this.opts.capFrames,
      dataOffset: DATA_OFFSET,
      sampleRate: this.sampleRate,
      inSab: this.inSab,
      inCap: IN_DEFAULT_CAP,
      inDataOffset: IN_DATA_OFFSET,
      reportMs: this.opts.workerReportMs,
      outputReply: this.outputReply.buffer,
    };
  }

  /** wires the Worker's messages (the engine's audio-pulse and the hook's aud2-worker) */
  watch(worker: Worker): void {
    this.worker = worker;
    void this.refreshOutputs();
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    md?.addEventListener?.('devicechange', () => void this.refreshOutputs());
    worker.addEventListener('message', (ev: MessageEvent) => {
      const m = ev.data as {
        type?: string;
        t?: string;
        guid?: Uint8Array | null;
        seq?: number;
        on?: boolean;
        at?: number;
      } | null;
      if (!m || typeof m !== 'object') return;
      if (m.t === 'idle' && !this.marks['first-idle']) this.mark('first-idle');
      if (m.type === 'audio-output-select' && m.seq) void this.chooseOutput(m.guid ?? null, m.seq);
      else if (m.type === 'audio-record-input' && typeof m.on === 'boolean' && typeof m.at === 'number')
        void this.recordInput(m.on, m.at - performance.timeOrigin);
      else if (m.type === 'audio-pulse')
        keepLast(this.pulses, { ...(m as unknown as EnginePulse), page: performance.now() }, KEEP_PULSES);
      else if (m.type === 'aud2-worker') {
        const r = m as unknown as WorkerReport;
        keepLast(this.reports, { ...r, page: performance.now() }, KEEP_REPORTS);
        for (const u of r.unlocks) keepLast(this.workerUnlocks, u, KEEP_UNLOCKS);
      }
    });
  }

  /** creates the context (unless openContext made it) and the node; a context made before any gesture is suspended by the browser's autoplay policy, resume() (from the first gesture, see resume) starts it. The software sink keeps the transport going meanwhile, and keeps going when there is no context at all (the state is 'error' then). */
  async start(): Promise<void> {
    // before the state guard: openContext leaves the state 'error' when it cannot make the context, and the engine still needs its consumer
    if (this.sinkTimer === null) {
      this.sinkTimer = setInterval(() => {
        this.sink.tick(performance.now());
      }, 10);
      this.telemTimer = setInterval(() => {
        this.pollInputDriver();
        this.pollTelemetry(performance.now());
      }, 250);
    }
    if (this.state !== 'idle') return;
    this.state = 'starting';
    try {
      const ctx = this.ctx ?? new AudioContext({ latencyHint: 'interactive' });
      this.attachContext(ctx);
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
      this.contextWaiters.splice(0).forEach((wake) => wake());
      this.changed();
    }
  }

  /** asks the worklet to copy `frames` frames starting at the first non-zero output sample (once); the result arrives in `captures`. `timeline` (decision 0211): the frames the engine had not delivered are copied as silence, so the copy keeps the output's time axis through under-runs (valid is still false then) */
  armCapture(frames: number, timeline = false): void {
    this.node?.port.postMessage({ cmd: 'capture', frames, ...(timeline ? { timeline: true } : {}) });
  }

  /** lists the browser's output devices (entry 0 the default) and sends them to the engine Worker, which the guest reads when it enumerates its DirectSound devices. A list that a later refresh has overtaken is dropped, so the Worker never gets an older list after a newer one. */
  async refreshOutputs(): Promise<void> {
    const gen = ++this.outputsGen;
    this.listing = listAudioOutputs(typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined).then(
      (outputs) => {
        if (gen !== this.outputsGen) return;
        this.outputs = outputs;
        this.worker?.postMessage({ cmd: 'audio-outputs', outputs: this.outputs });
      },
    );
    return this.listing;
  }

  /** makes the AudioContext at the browser's default rate (the device's, no sampleRate option) before the engine's audio-init, which carries that rate to the guest; a failure is the output's error state and the engine runs without one */
  openContext(): void {
    if (this.ctx) return;
    try {
      this.attachContext(new AudioContext({ latencyHint: 'interactive' }));
    } catch (e) {
      this.state = 'error';
      this.error = String((e as Error)?.stack ?? e);
      this.contextWaiters.splice(0).forEach((wake) => wake());
      this.changed();
    }
  }

  /** the context openContext or start() made: the rings take its rate, and the selections of the guest that waited for it are let through */
  attachContext(ctx: AudioContext): void {
    this.ctx = ctx;
    this.opts.sampleRate = ctx.sampleRate;
    Atomics.store(this.header, W.RATE, ctx.sampleRate);
    Atomics.store(this.inHeader, IN_W.RATE, ctx.sampleRate);
    this.contextWaiters.splice(0).forEach((wake) => wake());
  }

  /** Wait for context creation, or let the request report failure if start() could not create it. */
  private whenContext(): Promise<void> {
    if (this.ctx || this.state === 'error') return Promise.resolve();
    return new Promise((wake) => this.contextWaiters.push(wake));
  }

  /** Resolve a saved or newly selected GUID on the page, leaving the Worker free to mix. */
  private async chooseOutput(guid: Uint8Array | null, seq: number): Promise<void> {
    this.outputSeq = seq;
    const isDefault = guid === null || isDefaultGuid(guid);
    // start() makes the context before the guest selects a device; the wait is bounded anyway, and a context that comes later is not used for this selection (it is answered as no context).
    // The answer is bounded by ANSWER_WAIT_MS: the context and the list wait at most LISTING_WAIT_MS each, the switch and its fallback at most SWITCH_WAIT_MS each.
    await withinMs(this.whenContext(), LISTING_WAIT_MS).catch(() => undefined);
    if (!isDefault) {
      const deadline = performance.now() + LISTING_WAIT_MS;
      let listing: Promise<void>;
      do {
        listing = this.listing;
        try {
          await withinMs(listing, Math.max(0, deadline - performance.now()));
        } catch {
          break; // the list did not arrive in time: the device is not listed
        }
      } while (listing !== this.listing && seq === this.outputSeq);
    }
    if (seq !== this.outputSeq) return;
    const dev = guid && !isDefault ? outputForGuid(this.outputs, guid) : null;
    const r = await this.setOutput(dev?.id ?? DEFAULT_OUTPUT_ID);
    if (seq !== this.outputSeq) return;
    const failed = !isDefault && dev === null ? OUTPUT_FAILURE.unlisted : r.ok ? 0 : this.switchFailure();
    Atomics.store(this.outputReply, 2, r.ok || r.fallback ? 1 : 0);
    Atomics.store(this.outputReply, 1, failed);
    Atomics.store(this.outputReply, 0, failed ? -seq : seq);
    Atomics.notify(this.outputReply, 0);
  }

  /** why a switch failed, from the state of the page (OUTPUT_FAILURE) */
  private switchFailure(): number {
    if (!this.ctx) return OUTPUT_FAILURE.noContext;
    return typeof (this.ctx as SinkContextLike).setSinkId === 'function'
      ? OUTPUT_FAILURE.refused
      : OUTPUT_FAILURE.noSinkId;
  }

  /** Route the existing context in place, attempting the default sink if the selected sink fails. */
  async setOutput(id: string): Promise<OutputResult> {
    const ctx = this.ctx;
    if (!ctx) return { ok: false, id, reason: 'the audio context is not started', fallback: false };
    const turn = this.outputTurn.then(() => routeOutput(ctx, id));
    this.outputTurn = turn.catch(() => undefined);
    return turn;
  }

  /** a user gesture (pointerdown, keydown, ...): resume() when the browser started the context suspended. Returns when resume() settled or RESUME_WAIT_MS passed; the outcome is in lastResume (and in the beacon). */
  async resume(trigger = 'gesture', trustedActivation = false): Promise<ResumeRecord | null> {
    if (trigger !== 'start') this.gestures++;
    if (trustedActivation) this.lastGestureAt = performance.now();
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

  /** A driver stop cancels capture, even while permission is pending. A start never opens a stream. */
  private pollInputDriver(): void {
    const running = Atomics.load(this.inHeader, IN_W.DRIVER_RUNNING) !== 0;
    const stopped = this.micDriverRunning && !running;
    this.micDriverRunning = running;
    if (stopped && (this.micActive || this.micPending)) {
      const pending = this.micPending;
      this.micPending = null;
      this.disableMicInput();
      if (pending) Atomics.store(this.inHeader, IN_W.RECORD_REPLY, MIC_REPLY.unavailable);
    }
  }

  /** Handle the guest's native Record action once, never on an unrelated later gesture. */
  private async recordInput(on: boolean, at: number): Promise<void> {
    if (!on) {
      this.disableMicInput();
      return;
    }
    if (!this.userActivated(at)) {
      Atomics.store(this.inHeader, IN_W.RECORD_REPLY, MIC_REPLY.unavailable);
      return;
    }
    this.micDriverRunning = Atomics.load(this.inHeader, IN_W.DRIVER_RUNNING) !== 0;
    const pending = this.enableMicInput();
    this.micPending = pending;
    const reply = await pending;
    // A cancelled prompt can still resolve after the guest receives its reply and re-arms.
    if (pending !== this.micPending) return;
    this.micPending = null;
    Atomics.store(this.inHeader, IN_W.RECORD_REPLY, reply);
  }

  /** Do not borrow activation from a gesture that arrived while the message was in flight. */
  private userActivated(at: number): boolean {
    const now = performance.now();
    if (now - at >= TRANSIENT_ACTIVATION_MS || (this.lastGestureAt !== null && this.lastGestureAt > at)) return false;
    const ua = typeof navigator !== 'undefined' ? navigator.userActivation : undefined;
    if (ua) return ua.isActive === true;
    return this.lastGestureAt !== null && now - this.lastGestureAt < TRANSIENT_ACTIVATION_MS;
  }

  /** Connect a live microphone to the worklet; failures never activate the input ring. */
  async enableMicInput(): Promise<MicReply> {
    if (this.micActive) return MIC_REPLY.ready;
    const ctx = this.ctx;
    const node = this.node;
    if (!ctx || ctx.state === 'closed' || !node) {
      this.micError = 'audio context not ready';
      return MIC_REPLY.unavailable;
    }
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md || typeof md.getUserMedia !== 'function') {
      this.micError = 'getUserMedia unavailable';
      return MIC_REPLY.unavailable;
    }
    const epoch = this.micEpoch;
    let stream: MediaStream | null = null;
    try {
      stream = await md.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
      });
      const driverRunning = Atomics.load(this.inHeader, IN_W.DRIVER_RUNNING) !== 0;
      if (epoch !== this.micEpoch || (this.micPending && this.micDriverRunning && !driverRunning)) {
        for (const tr of stream.getTracks()) tr.stop();
        return MIC_REPLY.unavailable;
      }
      const src = ctx.createMediaStreamSource(stream);
      src.connect(node);
      this.micStream = stream;
      this.micSource = src;
      this.micActive = true;
      this.micError = null;
      this.micDriverRunning = driverRunning;
      Atomics.store(this.inHeader, IN_W.CAPTURE_START, Atomics.load(this.inHeader, IN_W.WR));
      Atomics.store(this.inHeader, IN_W.ACTIVE, 1);
      this.changed();
      return MIC_REPLY.ready;
    } catch (e) {
      for (const tr of stream?.getTracks() ?? []) tr.stop();
      if (epoch !== this.micEpoch) return MIC_REPLY.unavailable;
      this.micError = String((e as Error)?.message ?? e).slice(0, 120);
      this.changed();
      const name = (e as { name?: string } | null)?.name;
      if (name === 'NotAllowedError') return MIC_REPLY.denied;
      if (name === 'NotFoundError') return MIC_REPLY.noDevice;
      return MIC_REPLY.unavailable;
    }
  }

  disableMicInput(): void {
    this.micEpoch++;
    Atomics.store(this.inHeader, IN_W.ACTIVE, 0);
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
    this.changed();
  }

  close(): void {
    this.micPending = null;
    this.disableMicInput();
    Atomics.store(this.inHeader, IN_W.RECORD_REPLY, MIC_REPLY.unavailable);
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
