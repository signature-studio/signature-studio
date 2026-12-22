// AUD-01: the page's MIDI ports in a SharedArrayBuffer, so that a guest thread on an OS pthread (pthread-worker.ts) sees the same devices as the engine Worker.
// The engine Worker writes the table (MidiDevices.setPorts). A pthread reads it, because it cannot ask the page: Web MIDI is not in a worker, and a wait for the
// engine Worker could stop both. A port keeps its token for good (midi-devices.ts), so a token read from the table is always the token of one port.

/** the most ports of one direction the guest sees (a limit of this runtime; a longer list from the page is cut to it) */
export const MIDI_PORTS_MAX = 16;

/** word 0: the count of the inputs, word 1: the count of the outputs, then the tokens of the inputs and of the outputs (MIDI_PORTS_MAX words each) */
const TOKENS = 2;

export function makeMidiPortTable(): SharedArrayBuffer {
  return new SharedArrayBuffer(4 * (TOKENS + 2 * MIDI_PORTS_MAX));
}

/** the port table over a SharedArrayBuffer from makeMidiPortTable; dir 0 is the inputs, 1 the outputs */
export class MidiPortTable {
  private readonly words: Int32Array;

  constructor(sab: SharedArrayBuffer) {
    this.words = new Int32Array(sab);
  }

  /** replaces the tokens of a direction; the count is stored last, so a reader that sees the count sees the tokens of it */
  write(dir: number, tokens: readonly number[]): void {
    const n = Math.min(tokens.length, MIDI_PORTS_MAX);
    for (let i = 0; i < n; i++) Atomics.store(this.words, TOKENS + dir * MIDI_PORTS_MAX + i, tokens[i]!);
    Atomics.store(this.words, dir, n);
  }

  count(dir: number): number {
    return dir === 0 || dir === 1 ? Atomics.load(this.words, dir) : 0;
  }

  /** the token of the port at this index of the direction, or 0 when there is none */
  port(dir: number, index: number): number {
    if (index >= this.count(dir)) return 0;
    return Atomics.load(this.words, TOKENS + dir * MIDI_PORTS_MAX + index);
  }
}

/** the bytes of a short message: the message packed as one DWORD (the status in the low byte), its first n bytes (ss_midi_host_send) */
export function shortMidiBytes(msg: number, n: number): Uint8Array {
  const m = msg >>> 0;
  return Uint8Array.of(m & 0xff, (m >>> 8) & 0xff, (m >>> 16) & 0xff).slice(0, n >>> 0);
}

/** a long message, given one byte at a time (ss_midi_host_long_byte) and taken when the guest sends it (ss_midi_host_long_send) */
export class LongMidiMessage {
  private bytes: number[] = [];

  add(b: number): void {
    this.bytes.push(b & 0xff);
  }

  take(): Uint8Array {
    const out = Uint8Array.from(this.bytes);
    this.bytes = [];
    return out;
  }
}

export interface MidiHostImports {
  ss_midi_host_count(dir: number): number;
  ss_midi_host_port(dir: number, index: number): number;
  ss_midi_host_send(token: number, msg: number, n: number): void;
  ss_midi_host_long_byte(b: number): void;
  ss_midi_host_long_send(token: number): void;
  ss_js_midi_poll(buf: number, max: number): number;
}

/**
 * The MIDI imports of an OS pthread. The counts and the tokens come from the table (null: zero devices). A message goes to `send`, which posts it to the engine
 * Worker, the pthread's owner, and the engine sends it to the page as its own messages are sent. The inputs stay with the engine Worker, which holds their queue and
 * takes them at its scheduler points, so the poll gives none here.
 */
export function pthreadMidiImports(
  table: MidiPortTable | null,
  send: (token: number, bytes: Uint8Array) => void,
): MidiHostImports {
  const long = new LongMidiMessage();
  return {
    ss_midi_host_count: (dir) => table?.count(dir >>> 0) ?? 0,
    ss_midi_host_port: (dir, index) => table?.port(dir >>> 0, index >>> 0) ?? 0,
    ss_midi_host_send: (token, msg, n) => {
      send(token >>> 0, shortMidiBytes(msg, n));
    },
    ss_midi_host_long_byte: (b) => {
      long.add(b);
    },
    ss_midi_host_long_send: (token) => {
      send(token >>> 0, long.take());
    },
    ss_js_midi_poll: () => 0,
  };
}
