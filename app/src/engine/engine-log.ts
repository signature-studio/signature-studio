// Reads what the lifted engine prints (stdout and stderr lines, in the order they were printed) into the few things the UI shows: why and how it stopped, the guest's windows,
// the guest's threads, and the surfaces it reported with their SHA-256. The line formats are those of lift/harness/sigengine.c (the "sigengine:" lines), lift/runtime (window and thread
// tables) and lift/harness/sigengine_surface.c ("wf1-surface:"), as captured in decision 0134's Chrome runs. A line that does not match is ignored: nothing here can fail.

export interface EngineWindow {
  handle: string;
  lid: number;
  className: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  enabled: boolean;
  /** 'parent' / 'owner' handle, or '' for a top-level window without an owner */
  relation: string;
  z: number;
}

export interface EngineThread {
  index: number;
  id: string;
  state: string;
}
export interface EngineSurfaceReport {
  event: string;
  lid: number;
  width: number;
  height: number;
  stride: number;
  nonzero: number;
  rgbaSha256: string;
}

export interface EngineLogSummary {
  /** "sigengine: == stop: ..." */
  stopLine: string;
  /** the engine's own words for why it stopped ("fle: RaiseException: ... stopped here"), without a "sigengine: runtime message: " prefix */
  runtimeMessage: string;
  exitCode: number | null;
  threadSummary: string;
  threads: EngineThread[];
  windows: EngineWindow[];
  surfaces: EngineSurfaceReport[];
}

const stripStream = (l: string): string => l.replace(/^\[err\] ?/, '');

const WINDOW_HEADER = /^\s*window table: (\d+) entries, (\d+) live/;
const WINDOW_LINE =
  /^\s*handle (0x[0-9a-f]+) lid (\d+) class "(.*?)" title "(.*?)" rect \((-?\d+), (-?\d+), (-?\d+) x (-?\d+)\) style (?:0x[0-9a-f]+|\d+) exstyle (?:0x[0-9a-f]+|\d+) (?:(parent|owner) (0x[0-9a-f]+|0) )?visible (\d) enabled (\d) z (-?\d+) thread \d+\s*$/;
const THREADS_HEADER = /^\s*threads: (\d+) \(running index (-?\d+)\)/;
const THREAD_LINE = /^\s*thread (\d+): id (0x[0-9a-f]+) handle \S+ (.+?) start \S+/;
const SURFACE_LINE =
  /^wf1-surface: event=(\S+) lid=(\d+) size=(\d+)x(\d+) stride=(\d+) pixels=\S+ nonzero=(\d+) rgba_sha256=([0-9a-f]{64})/;

export function summarizeEngineLog(lines: readonly string[]): EngineLogSummary {
  const out: EngineLogSummary = {
    stopLine: '',
    runtimeMessage: '',
    exitCode: null,
    threadSummary: '',
    threads: [],
    windows: [],
    surfaces: [],
  };
  let windows: EngineWindow[] | null = null;
  let threads: EngineThread[] | null = null;
  for (const raw of lines) {
    const l = stripStream(raw);
    let m: RegExpExecArray | null;
    if (l.startsWith('sigengine: == stop:')) {
      out.stopLine = l.slice('sigengine: '.length);
      continue;
    }
    if (l.startsWith('sigengine: runtime message: ')) {
      out.runtimeMessage = l.slice('sigengine: runtime message: '.length);
      continue;
    }
    // decision 0197: the wasm harness' abort path (trace_sigengine.c __wrap_abort, e.g. ss_pruned()) writes these two lines without the "sigengine: " prefix
    if (l.startsWith('== stop:') && !out.stopLine) {
      out.stopLine = l;
      continue;
    }
    if (l.startsWith('runtime message: ') && !out.runtimeMessage) {
      out.runtimeMessage = l.slice('runtime message: '.length);
      continue;
    }
    if ((m = /^sigengine: exit code (-?\d+)/.exec(l))) {
      out.exitCode = Number(m[1]);
      continue;
    }
    if ((m = SURFACE_LINE.exec(l))) {
      out.surfaces.push({
        event: m[1] as string,
        lid: Number(m[2]),
        width: Number(m[3]),
        height: Number(m[4]),
        stride: Number(m[5]),
        nonzero: Number(m[6]),
        rgbaSha256: m[7] as string,
      });
      continue;
    }
    if (WINDOW_HEADER.test(l)) {
      windows = [];
      out.windows = windows;
      continue;
    }
    if ((m = WINDOW_LINE.exec(l))) {
      if (!windows) {
        windows = [];
        out.windows = windows;
      }
      windows.push({
        handle: m[1] as string,
        lid: Number(m[2]),
        className: m[3] as string,
        title: m[4] as string,
        x: Number(m[5]),
        y: Number(m[6]),
        width: Number(m[7]),
        height: Number(m[8]),
        relation: m[9] ? `${m[9]} ${m[10]}` : '',
        visible: m[11] === '1',
        enabled: m[12] === '1',
        z: Number(m[13]),
      });
      continue;
    }
    if (THREADS_HEADER.test(l)) {
      out.threadSummary = l.trim();
      threads = [];
      out.threads = threads;
      continue;
    }
    if ((m = THREAD_LINE.exec(l)) && threads)
      threads.push({ index: Number(m[1]), id: m[2] as string, state: m[3] as string });
  }
  return out;
}

/** the notes of the manifest whose `contains` text is part of the engine's stop message */
export function matchStopNotes(
  runtimeMessage: string,
  notes: readonly { contains: string; note: string }[] | undefined,
): string[] {
  if (!notes || runtimeMessage === '') return [];
  return notes.filter((n) => runtimeMessage.includes(n.contains)).map((n) => n.note);
}

/** the engine's lines from position `from` on (positions count every line printed, from 0), out of the `kept` lines the page still holds (the last ones of the `total` printed), and how many lines before `from` the page no longer holds */
export function engineLogSince(
  kept: readonly string[],
  total: number,
  from: number,
): { lines: string[]; lost: number } {
  const first = total - kept.length;
  const start = Math.max(0, from);
  return { lines: kept.slice(Math.max(0, start - first)), lost: Math.max(0, first - start) };
}

/** the lines the page takes per stream between two posts (A-21): at most LOG_QUEUE_LINES, of which the last LOG_TAIL_LINES are the most recent ones */
export const LOG_QUEUE_LINES = 4096;
export const LOG_TAIL_LINES = 1024;
/** the bytes (UTF-16, 2 per character) per stream between two posts: at most LOG_QUEUE_BYTES, of which the last LOG_TAIL_BYTES are the most recent lines */
export const LOG_QUEUE_BYTES = 1 << 19;
export const LOG_TAIL_BYTES = 1 << 17;
const HEAD_LINES = LOG_QUEUE_LINES - LOG_TAIL_LINES;
const HEAD_BYTES = LOG_QUEUE_BYTES - LOG_TAIL_BYTES;

/** the most recent lines of a stream, in a ring of LOG_TAIL_LINES slots; a line that falls out of it (or is longer than the ring's bytes) is counted in `skipped` */
class RecentLines {
  private readonly slots: Array<string | undefined> = Array.from({ length: LOG_TAIL_LINES }, () => undefined);
  private start = 0;
  private count = 0;
  private bytes = 0;
  private skipped = 0;

  push(line: string): void {
    const size = line.length * 2;
    if (size > LOG_TAIL_BYTES) {
      this.skipped++;
      return;
    }
    while (this.count === LOG_TAIL_LINES || this.bytes + size > LOG_TAIL_BYTES) this.evict();
    this.slots[(this.start + this.count) % LOG_TAIL_LINES] = line;
    this.count++;
    this.bytes += size;
  }

  private evict(): void {
    const old = this.slots[this.start] as string;
    this.slots[this.start] = undefined;
    this.start = (this.start + 1) % LOG_TAIL_LINES;
    this.count--;
    this.bytes -= old.length * 2;
    this.skipped++;
  }

  /** the kept lines, oldest first, and the number not kept; the ring is empty afterwards */
  take(): { lines: string[]; skipped: number } {
    const lines: string[] = [];
    for (let i = 0; i < this.count; i++) lines.push(this.slots[(this.start + i) % LOG_TAIL_LINES] as string);
    const skipped = this.skipped;
    this.slots.fill(undefined);
    this.start = 0;
    this.count = 0;
    this.bytes = 0;
    this.skipped = 0;
    return { lines, skipped };
  }
}

interface StreamLog {
  head: string[];
  headBytes: number;
  /** once a line went to `recent`, no later line joins `head`: the batch keeps the order of the lines */
  headClosed: boolean;
  recent: RecentLines;
}

/**
 * The engine's stdout and stderr lines between two posts to the page (the Worker posts them batched). A flood of lines in one run cannot grow the queue or a message without limit:
 * a stream keeps its first lines (the start of the run) and its most recent ones (the end of the run, where the engine says why it stopped: its stop line, runtime message, window
 * and thread tables and exit code), and the batch says how many lines in between were not kept, as one line. Each stream has its own share, so a flood on stdout does not
 * drop the stderr lines of the run.
 */
export class EngineLogQueue {
  private readonly logs: Record<'out' | 'err', StreamLog> = {
    out: { head: [], headBytes: 0, headClosed: false, recent: new RecentLines() },
    err: { head: [], headBytes: 0, headClosed: false, recent: new RecentLines() },
  };

  push(stream: 'out' | 'err', line: string): void {
    const s = this.logs[stream];
    const size = line.length * 2;
    if (!s.headClosed && s.head.length < HEAD_LINES && s.headBytes + size <= HEAD_BYTES) {
      s.head.push(line);
      s.headBytes += size;
      return;
    }
    s.headClosed = true;
    s.recent.push(line);
  }

  /** the batches to post (out, then err; a stream with nothing is left out); the queue is empty afterwards */
  take(): Array<{ stream: 'out' | 'err'; lines: string[] }> {
    const out: Array<{ stream: 'out' | 'err'; lines: string[] }> = [];
    for (const stream of ['out', 'err'] as const) {
      const s = this.logs[stream];
      const recent = s.recent.take();
      const lines = s.head.splice(0);
      if (recent.skipped > 0)
        lines.push(
          `[${recent.skipped} lines of the engine's output were not kept (the page keeps the first ${HEAD_LINES} and the last ${LOG_TAIL_LINES} lines per stream)]`,
        );
      lines.push(...recent.lines);
      s.headBytes = 0;
      s.headClosed = false;
      if (lines.length > 0) out.push({ stream, lines });
    }
    return out;
  }
}
