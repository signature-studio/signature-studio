// The engine Worker's side of the audio output (decision 0175). The page sends { cmd: 'audio-init', sab, cap, dataOffset, sampleRate } BEFORE the engine starts; the engine's own JavaScript (EM_JS in
// lift/runtime/ss_audio_ring.c, decision 0139) reads it as globalThis.ssAudioSab at its first audio call. Without the message nothing changes: the engine has no external consumer and uses its virtual clock.
// The page also sends { cmd: 'audio-outputs', outputs } (the browser's output devices): the guest reads them by index when it enumerates its DirectSound devices (wasm-runtime.ts).
// The same listener posts, every `reportMs`, the engine's own audio counters (fleAudioWorkerState / fleAudioPace of that EM_JS) with the Unlock times since the last post. It does not touch the engine's idle
// protocol: it only reads, from timer turns of the Worker's event loop. Imported by worker.ts for its side effect (the message listener) and by wasm-runtime.ts for the output functions.
import { OUTPUT_FAILURE, type AudioOutputDevice } from './output-device.ts';

export interface AsioStatsSnapshot {
  quanta: number;
  avgPct: number;
  p95Pct: number;
  maxPct: number;
  over50: number;
  over80: number;
  over100: number;
  quantumMs: number;
}

interface WorkerScope {
  ssAudioSab?: {
    sab: SharedArrayBuffer;
    cap: number;
    dataOffset: number;
    sampleRate: number;
    inSab?: SharedArrayBuffer;
    inCap?: number;
    inDataOffset?: number;
  };
  fleAudioWorkerState?: () => {
    unlocks: { first: number; n: number; t: number }[];
    waits: number;
    publishes: number;
    skipped: number;
    gapFrames: number;
    maxWaitDrift: number;
  };
  fleAudioPace?: () => Record<string, number>;
  fleAudioRewrite?: () => Record<string, number>;
  postMessage(m: unknown): void;
  addEventListener?(type: 'message', fn: (ev: MessageEvent) => void): void;
}
const scope = globalThis as unknown as WorkerScope;

export interface AudioInitMessage {
  cmd: 'audio-init';
  sab: SharedArrayBuffer;
  cap: number;
  dataOffset: number;
  sampleRate: number;
  inSab?: SharedArrayBuffer;
  inCap?: number;
  inDataOffset?: number;
  reportMs?: number;
  outputReply: SharedArrayBuffer;
}

let timer: ReturnType<typeof setInterval> | null = null;
let asioStats: (() => AsioStatsSnapshot | null) | null = null;

/** the engine Worker registers the reader of its ASIO counters (worker.ts); null: none is registered and the report says so */
export function setAsioStatsReader(read: (() => AsioStatsSnapshot | null) | null): void {
  asioStats = read;
}

export interface AudioOutputsMessage {
  cmd: 'audio-outputs';
  outputs: AudioOutputDevice[];
}
let outputs: AudioOutputDevice[] = [];
// Three atomic words: [0] is 0 while pending, +sequence on success, -sequence on failure; [1] is the failure's reason (OUTPUT_FAILURE) and [2] is 1 when the default device is in use after it, both written before [0].
let outputReply: Int32Array | null = null;
let selSeq = 0;
let noPageResult = 0;
/** the browser's output devices as the page listed them (entry 0 the default device): the guest enumerates entry k as DirectSound device k (runtime/ss_dsound.c) */
export function audioOutputs(): AudioOutputDevice[] {
  return outputs;
}

/** Submit the selection even before enumeration finishes. Never waits: the page answers in its own turn (waitAudioOutput blocks the engine Worker only while a listed device is switched). */
export function selectAudioOutput(guid: Uint8Array | null, s: WorkerScope = scope): void {
  if (!outputReply) {
    noPageResult = guid === null ? 1 : -OUTPUT_FAILURE.noContext;
    return;
  }
  selSeq = (selSeq % 0x7fffffff) + 1;
  Atomics.store(outputReply, 0, 0);
  s.postMessage({ type: 'audio-output-select', guid, seq: selSeq });
}

/** Nonblocking poll: 0 pending, 1 switched, -reason failed (after the fallback attempt; the reason is an OUTPUT_FAILURE code). */
export function audioOutputResult(): number {
  if (!outputReply) return noPageResult;
  const reply = Atomics.load(outputReply, 0);
  if (reply === 0 || Math.abs(reply) !== selSeq) return 0;
  return reply > 0 ? 1 : -(Atomics.load(outputReply, 1) || OUTPUT_FAILURE.refused);
}

/** 1 when the default device is in use after the failure audioOutputResult reports (the switch fell back to it), else 0 */
export function audioOutputFallback(): number {
  return outputReply && Atomics.load(outputReply, 2) === 1 ? 1 : 0;
}

/** Blocks the engine Worker for at most ms while the page has not answered the current selection (ss_dsound.c await_route), and returns the real time it waited. A reply of an earlier selection left in the cell does not end the wait: the wait blocks on the cell's current value, so it never spins on a stale reply. */
export function waitAudioOutput(ms: number): number {
  if (!outputReply) return ms;
  const t0 = performance.now();
  for (;;) {
    const seen = Atomics.load(outputReply, 0);
    const elapsed = performance.now() - t0;
    if (audioOutputResult() !== 0 || elapsed >= ms) return Math.round(elapsed);
    Atomics.wait(outputReply, 0, seen, ms - elapsed);
  }
}

export function onAudioMessage(m: unknown, s: WorkerScope = scope): boolean {
  const o = m as Partial<AudioOutputsMessage> | null;
  if (o && o.cmd === 'audio-outputs') {
    outputs = Array.isArray(o.outputs) ? o.outputs : [];
    return true;
  }
  const a = m as Partial<AudioInitMessage> | null;
  if (!a || a.cmd !== 'audio-init' || !(a.sab instanceof SharedArrayBuffer)) return false;
  outputReply = a.outputReply instanceof SharedArrayBuffer ? new Int32Array(a.outputReply) : null;
  const cfg: NonNullable<WorkerScope['ssAudioSab']> = {
    sab: a.sab,
    cap: a.cap as number,
    dataOffset: a.dataOffset as number,
    sampleRate: a.sampleRate as number,
  };
  if (a.inSab instanceof SharedArrayBuffer && typeof a.inCap === 'number' && typeof a.inDataOffset === 'number') {
    cfg.inSab = a.inSab;
    cfg.inCap = a.inCap;
    cfg.inDataOffset = a.inDataOffset;
  }
  s.ssAudioSab = cfg;
  if (timer === null && (a.reportMs ?? 0) > 0) timer = setInterval(() => report(s), a.reportMs);
  return true;
}

/** decision 0222 (optional): the engine returned (FL's main form was closed): its exports must not be called any more (the runtime aborts a call after exit), so the report ends with it */
export function stopAudioReport(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function report(s: WorkerScope): void {
  const st = s.fleAudioWorkerState?.();
  if (!st) return;
  // Drain in place so ss_audio_transport's 4,000-entry cap never freezes unlock telemetry after ~6 minutes.
  const fresh = st.unlocks.splice(0);
  s.postMessage({
    type: 'aud2-worker',
    at: performance.timeOrigin + performance.now(),
    unlocks: fresh,
    waits: st.waits,
    publishes: st.publishes,
    skipped: st.skipped,
    gapFrames: st.gapFrames,
    maxWaitDrift: st.maxWaitDrift,
    rewrite: s.fleAudioRewrite?.() ?? null,
    pace: s.fleAudioPace?.() ?? null,
    asio: asioStats?.() ?? null,
  });
}

scope.addEventListener?.('message', (ev: MessageEvent) => {
  onAudioMessage(ev.data);
});
