// Web MIDI bridge (Issue #1948): the page's MIDI ports and their input messages go to the engine's Worker. The page has no MIDI UI of its own (L-106):
// the engine's MIDI Settings choose the devices. Without Web MIDI, with a refused permission, or with no device, the engine sees zero devices and nothing fails.

/** a MIDI port as the engine sees it: `direction` is the port's kind, `connected` is its state */
export interface MidiPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  direction: 'input' | 'output';
  connected: boolean;
}

/** the part of a MIDIPort the bridge reads and writes */
export interface MidiPortLike {
  readonly id: string;
  readonly name: string | null;
  readonly manufacturer: string | null;
  readonly state: 'connected' | 'disconnected';
  onmidimessage: ((ev: { data: Uint8Array | null; timeStamp: number }) => void) | null;
}

/** a MIDIOutput: the messages the engine sends go to its send() */
export interface MidiOutputLike extends MidiPortLike {
  send(data: Uint8Array): void;
}

/** the part of a MIDIAccess the bridge uses: the port maps and the change event */
export interface MidiAccessLike {
  readonly inputs: { values(): Iterable<MidiPortLike> };
  readonly outputs: { values(): Iterable<MidiOutputLike> };
  onstatechange: ((ev: unknown) => void) | null;
}

/** where the bridge reports: the port list whenever it changes, and each input message */
export interface MidiBridgeSink {
  ports(ports: MidiPortInfo[]): void;
  input(port: string, data: Uint8Array, at: number): void;
}

/** the navigator's Web MIDI entry point (absent where Web MIDI is not supported) */
export interface MidiNavigatorLike {
  requestMIDIAccess?: (options: { sysex: boolean }) => Promise<unknown>;
}

/**
 * the page's MIDI access: with SysEx when the page allows it, else without (a refused SysEx permission must not take the other messages with it).
 * null when Web MIDI is missing or refused: the engine then has no MIDI device.
 */
export async function requestMidiAccess(nav: MidiNavigatorLike): Promise<MidiAccessLike | null> {
  if (typeof nav.requestMIDIAccess !== 'function') return null;
  for (const sysex of [true, false]) {
    try {
      return (await nav.requestMIDIAccess({ sysex })) as MidiAccessLike;
    } catch {
      // refused or failed: the next form, then none
    }
  }
  return null;
}

/** a port's entry for the engine */
function infoOf(p: MidiPortLike, direction: 'input' | 'output'): MidiPortInfo {
  return {
    id: p.id,
    name: p.name ?? '',
    manufacturer: p.manufacturer ?? '',
    direction,
    connected: p.state === 'connected',
  };
}

/**
 * the bridge between the page's MIDI access and the sink. `start` takes the access (null: no device); the port changes (Web MIDI's onstatechange,
 * a plug or an unplug) are followed by `sync`, and the sink is told only when the list changed. A failing output `send` is not thrown (false is returned).
 */
export class MidiBridge {
  private access: MidiAccessLike | null = null;
  private readonly inputs = new Map<string, MidiPortLike>();
  private readonly outputs = new Map<string, MidiOutputLike>();
  private lastList = '';
  private stopped = false;
  private readonly sink: MidiBridgeSink;

  constructor(sink: MidiBridgeSink) {
    this.sink = sink;
  }

  /** takes the access (null: the page has none, so the engine sees no device) and reports the ports */
  start(access: MidiAccessLike | null): void {
    if (this.stopped) return;
    if (!access) {
      this.report([]);
      return;
    }
    this.access = access;
    access.onstatechange = () => this.sync();
    this.sync();
  }

  /** reads the ports again: the new inputs get the message handler, the gone ones lose it; the sink is told when the list differs */
  sync(): void {
    if (!this.access || this.stopped) return;
    const ports: MidiPortInfo[] = [];
    const seenIn = new Set<string>();
    for (const p of this.access.inputs.values()) {
      seenIn.add(p.id);
      this.inputs.set(p.id, p);
      p.onmidimessage = (ev) => {
        if (ev.data && ev.data.length > 0) this.sink.input(p.id, ev.data, ev.timeStamp);
      };
      ports.push(infoOf(p, 'input'));
    }
    for (const [id, p] of this.inputs) {
      if (!seenIn.has(id)) {
        p.onmidimessage = null;
        this.inputs.delete(id);
      }
    }
    const seenOut = new Set<string>();
    for (const p of this.access.outputs.values()) {
      seenOut.add(p.id);
      this.outputs.set(p.id, p);
      ports.push(infoOf(p, 'output'));
    }
    for (const id of this.outputs.keys()) if (!seenOut.has(id)) this.outputs.delete(id);
    this.report(ports);
  }

  /** the engine's message to an output port; false when there is no such connected port or the browser refuses the message */
  send(port: string, data: Uint8Array): boolean {
    const o = this.outputs.get(port);
    if (!o || o.state !== 'connected') return false;
    try {
      o.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /** the bridge lets go of the access: no more changes or messages reach the sink */
  stop(): void {
    this.stopped = true;
    if (this.access) this.access.onstatechange = null;
    for (const p of this.inputs.values()) p.onmidimessage = null;
    this.inputs.clear();
    this.outputs.clear();
    this.access = null;
  }

  private report(ports: MidiPortInfo[]): void {
    const list = JSON.stringify(ports);
    if (list === this.lastList) return;
    this.lastList = list;
    this.sink.ports(ports);
  }
}
