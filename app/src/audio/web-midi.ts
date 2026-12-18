// Web MIDI (AUD-01, WEB-14): the browser's MIDI ports for the engine. The page asks for access without SysEx (`sysex: false`), lists the connected ports, passes on the messages the inputs
// receive, and sends the messages the guest writes to an output. Without the API, or when the person refuses the permission, the list is empty and nothing throws: the engine sees zero devices.

export interface MidiPortInfo {
  id: string;
  name: string;
  manufacturer: string;
}
export interface MidiPorts {
  inputs: MidiPortInfo[];
  outputs: MidiPortInfo[];
}
export interface MidiHandlers {
  /** the connected ports: at the start, and at every connect or disconnect */
  onPorts(ports: MidiPorts): void;
  /** the raw bytes of one message an input port received, with the browser's time of it (ms) */
  onInput(portId: string, bytes: Uint8Array, timeMs: number): void;
}
/** `unsupported`: the browser has no Web MIDI API; `denied`: the request was refused or failed; `ready`: the access is open */
export type MidiStatus = 'ready' | 'unsupported' | 'denied';

/** the parts of MIDIPort, MIDIInput, MIDIOutput, MIDIAccess and Navigator this module uses (structural, so a test can pass a fake) */
interface PortLike {
  readonly id: string;
  readonly name: string | null;
  readonly manufacturer: string | null;
  readonly state: 'connected' | 'disconnected';
}
export interface MidiMessageLike {
  readonly data: Uint8Array | null;
  readonly timeStamp: number;
}
export interface MidiInputLike extends PortLike {
  addEventListener(type: 'midimessage', fn: (ev: MidiMessageLike) => void): void;
  removeEventListener(type: 'midimessage', fn: (ev: MidiMessageLike) => void): void;
}
export interface MidiOutputLike extends PortLike {
  send(data: Uint8Array): void;
}
interface PortMapLike<T> {
  values(): IterableIterator<T>;
  get(id: string): T | undefined;
}
export interface MidiAccessLike {
  readonly inputs: PortMapLike<MidiInputLike>;
  readonly outputs: PortMapLike<MidiOutputLike>;
  addEventListener(type: 'statechange', fn: () => void): void;
  removeEventListener(type: 'statechange', fn: () => void): void;
}
export interface MidiNavigatorLike {
  requestMIDIAccess?: (options: { sysex: boolean }) => Promise<MidiAccessLike>;
}

const NO_PORTS: MidiPorts = { inputs: [], outputs: [] };
const SYSEX_START = 0xf0;

function info(port: PortLike): MidiPortInfo {
  return { id: port.id, name: port.name ?? '', manufacturer: port.manufacturer ?? '' };
}

export class WebMidi {
  private access: MidiAccessLike | null = null;
  private state: MidiStatus = 'unsupported';
  private readonly attached = new Map<string, { input: MidiInputLike; listener: (ev: MidiMessageLike) => void }>();
  private readonly onStateChange = (): void => {
    this.refresh();
  };

  private readonly handlers: MidiHandlers;

  private constructor(handlers: MidiHandlers) {
    this.handlers = handlers;
  }

  /** Opens the access and reports the ports. Never rejects: an unsupported or refused access is the same as zero devices. */
  static async open(nav: MidiNavigatorLike | undefined, handlers: MidiHandlers): Promise<WebMidi> {
    const midi = new WebMidi(handlers);
    if (typeof nav?.requestMIDIAccess !== 'function') {
      handlers.onPorts(NO_PORTS);
      return midi;
    }
    try {
      midi.access = await nav.requestMIDIAccess({ sysex: false });
      midi.state = 'ready';
      midi.access.addEventListener('statechange', midi.onStateChange);
    } catch {
      midi.state = 'denied';
    }
    midi.refresh();
    return midi;
  }

  get status(): MidiStatus {
    return this.state;
  }

  /** the connected ports now (the same list the handlers were last given) */
  ports(): MidiPorts {
    const access = this.access;
    if (access === null) return NO_PORTS;
    return {
      inputs: [...access.inputs.values()].filter((p) => p.state === 'connected').map(info),
      outputs: [...access.outputs.values()].filter((p) => p.state === 'connected').map(info),
    };
  }

  /**
   * Sends one message to an output port. Returns false when the port is not connected, the message is empty, or the browser
   * refuses it. SysEx (a message that starts with 0xF0) is refused here: the access was asked without SysEx.
   */
  send(portId: string, bytes: Uint8Array): boolean {
    if (bytes.length === 0 || bytes[0] === SYSEX_START) return false;
    const output = this.access?.outputs.get(portId);
    if (output === undefined || output.state !== 'connected') return false;
    try {
      output.send(bytes);
      return true;
    } catch {
      return false;
    }
  }

  /** removes every listener the bridge added; the ports are empty afterwards */
  close(): void {
    for (const { input, listener } of this.attached.values()) input.removeEventListener('midimessage', listener);
    this.attached.clear();
    this.access?.removeEventListener('statechange', this.onStateChange);
    this.access = null;
  }

  private refresh(): void {
    const access = this.access;
    if (access !== null) {
      const connected = new Set<string>();
      for (const input of access.inputs.values()) {
        if (input.state !== 'connected') continue;
        connected.add(input.id);
        if (!this.attached.has(input.id)) this.attach(input);
      }
      for (const [id, { input, listener }] of this.attached) {
        if (connected.has(id)) continue;
        input.removeEventListener('midimessage', listener);
        this.attached.delete(id);
      }
    }
    this.handlers.onPorts(this.ports());
  }

  private attach(input: MidiInputLike): void {
    const listener = (ev: MidiMessageLike): void => {
      if (ev.data !== null) this.handlers.onInput(input.id, ev.data, ev.timeStamp);
    };
    input.addEventListener('midimessage', listener);
    this.attached.set(input.id, { input, listener });
  }
}
