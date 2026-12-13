// The engine Worker's MIDI state (Issue #1948): the ports the page reports, and the input messages in the order they came. The queue is bounded: when it is
// full the oldest message goes and `dropped` counts it, so a Worker that does not read the queue keeps a fixed memory.
import type { MidiPortInfo } from '../midi/bridge.ts';

/** the most input messages kept (a short message is 3 bytes: the queue stays small) */
export const MIDI_IN_LIMIT = 4096;

/** one input message of a port: its bytes and the page's time (ms) */
export interface MidiInMessage {
  port: string;
  data: Uint8Array;
  at: number;
}

export class MidiHost {
  private ports: MidiPortInfo[] = [];
  private readonly queue: MidiInMessage[] = [];
  dropped = 0;

  /** the page's port list (the whole list, each time it changes) */
  setPorts(ports: MidiPortInfo[]): void {
    this.ports = ports;
  }

  /** the connected ports of one direction (the engine sees a device only when it is connected) */
  count(direction: 'input' | 'output'): number {
    return this.ports.filter((p) => p.direction === direction && p.connected).length;
  }

  /** the ports of one direction, in the page's order */
  portsOf(direction: 'input' | 'output'): MidiPortInfo[] {
    return this.ports.filter((p) => p.direction === direction);
  }

  /** an input message goes to the end of the queue (the oldest is dropped when the queue is full) */
  push(m: MidiInMessage): void {
    if (this.queue.length >= MIDI_IN_LIMIT) {
      this.queue.shift();
      this.dropped++;
    }
    this.queue.push(m);
  }

  /** the oldest messages, up to `max`, in order; they leave the queue */
  take(max: number): MidiInMessage[] {
    return this.queue.splice(0, Math.max(0, max));
  }

  /** the messages waiting */
  get pending(): number {
    return this.queue.length;
  }
}
