import { describe, expect, it, vi } from 'vitest';
import {
  WebMidi,
  type MidiAccessLike,
  type MidiHandlers,
  type MidiMessageLike,
  type MidiPorts,
} from '../../src/audio/web-midi.ts';

type Listener<E> = (ev: E) => void;

// A fake MIDIInput or MIDIOutput: the events it fires are sent to the listeners the bridge added.
class FakePort {
  state: 'connected' | 'disconnected' = 'connected';
  readonly id: string;
  readonly name: string;
  readonly manufacturer = 'Test Co';
  private readonly listeners = new Map<string, Set<Listener<MidiMessageLike>>>();
  constructor(id: string) {
    this.id = id;
    this.name = `Port ${id}`;
  }
  addEventListener(type: 'midimessage', fn: Listener<MidiMessageLike>): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: 'midimessage', fn: Listener<MidiMessageLike>): void {
    this.listeners.get(type)?.delete(fn);
  }
  emit(bytes: number[], timeStamp = 1000): void {
    for (const fn of this.listeners.get('midimessage') ?? []) fn({ data: new Uint8Array(bytes), timeStamp });
  }
  listenerCount(): number {
    return this.listeners.get('midimessage')?.size ?? 0;
  }
}

class FakeOutput extends FakePort {
  readonly sent: number[][] = [];
  send(data: Uint8Array): void {
    if (this.state !== 'connected') throw new TypeError('InvalidStateError: the port is not connected');
    this.sent.push([...data]);
  }
}

// MIDIInputMap and MIDIOutputMap are maplike: values(), get(id).
function portMap<T extends { id: string }>(items: T[]) {
  return {
    values: () => items.values(),
    get: (id: string) => items.find((p) => p.id === id),
  };
}

// A fake MIDIAccess. The statechange listeners are fired by `changed()`, after the caller edited the ports.
function fakeAccess(inputs: FakePort[], outputs: FakeOutput[]) {
  const listeners = new Set<() => void>();
  const access = {
    inputs: portMap(inputs),
    outputs: portMap(outputs),
    addEventListener: (_type: 'statechange', fn: () => void) => {
      listeners.add(fn);
    },
    removeEventListener: (_type: 'statechange', fn: () => void) => {
      listeners.delete(fn);
    },
  };
  return {
    access: access as unknown as MidiAccessLike,
    changed: () => {
      for (const fn of listeners) fn();
    },
    statechangeListeners: () => listeners.size,
  };
}

function handlers() {
  const onPorts = vi.fn<(ports: MidiPorts) => void>();
  const onInput = vi.fn<(portId: string, bytes: Uint8Array, timeMs: number) => void>();
  const h: MidiHandlers = { onPorts, onInput };
  return { h, onPorts, onInput };
}

describe('WebMidi (AUD-01, WEB-14): the browser MIDI ports for the engine', () => {
  it('without the Web MIDI API there are zero devices, nothing throws, and the page is told the empty list once', async () => {
    const { h, onPorts } = handlers();
    const midi = await WebMidi.open({}, h);
    expect(midi.status).toBe('unsupported');
    expect(midi.ports()).toEqual({ inputs: [], outputs: [] });
    expect(onPorts).toHaveBeenCalledTimes(1);
    expect(onPorts).toHaveBeenCalledWith({ inputs: [], outputs: [] });
    expect(midi.send('x', new Uint8Array([0x90, 60, 100]))).toBe(false);
  });

  it('a refused or failed request (the person says no) is zero devices too, and asks for access without SysEx', async () => {
    const { h } = handlers();
    const request = vi.fn(() => Promise.reject(new DOMException('denied', 'SecurityError')));
    const midi = await WebMidi.open({ requestMIDIAccess: request }, h);
    expect(request).toHaveBeenCalledWith({ sysex: false });
    expect(midi.status).toBe('denied');
    expect(midi.ports()).toEqual({ inputs: [], outputs: [] });
  });

  it('lists the connected ports (inputs and outputs) and leaves the disconnected ones out', async () => {
    const keyboard = new FakePort('in-1');
    const unplugged = new FakePort('in-2');
    unplugged.state = 'disconnected';
    const synth = new FakeOutput('out-1');
    const { access } = fakeAccess([keyboard, unplugged], [synth]);
    const { h, onPorts } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(midi.status).toBe('ready');
    expect(midi.ports()).toEqual({
      inputs: [{ id: 'in-1', name: 'Port in-1', manufacturer: 'Test Co' }],
      outputs: [{ id: 'out-1', name: 'Port out-1', manufacturer: 'Test Co' }],
    });
    expect(onPorts).toHaveBeenLastCalledWith(midi.ports());
  });

  it('a Note On and a Note Off from the keyboard reach the page with their raw bytes, and a Note On of the guest reaches the synth unchanged', async () => {
    const keyboard = new FakePort('in-1');
    const synth = new FakeOutput('out-1');
    const { access } = fakeAccess([keyboard], [synth]);
    const { h, onInput } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);

    keyboard.emit([0x90, 60, 100], 1000);
    keyboard.emit([0x80, 60, 0], 1250);
    expect(onInput.mock.calls).toEqual([
      ['in-1', new Uint8Array([0x90, 60, 100]), 1000],
      ['in-1', new Uint8Array([0x80, 60, 0]), 1250],
    ]);

    expect(midi.send('out-1', new Uint8Array([0x90, 60, 100]))).toBe(true);
    expect(midi.send('out-1', new Uint8Array([0x80, 60, 0]))).toBe(true);
    expect(synth.sent).toEqual([
      [0x90, 60, 100],
      [0x80, 60, 0],
    ]);
  });

  // The Issue lists a "SysEx 送信" check, but it also asks for requestMIDIAccess({ sysex: false }), and the two conflict. The access is asked without SysEx,
  // so this check covers the refusal path: a SysEx to an output is refused, not sent, and not passed on as a short message.
  it('SysEx send check (refusal path, sysex: false): a SysEx to an output is refused, not sent, and not passed on as a short message', async () => {
    const keyboard = new FakePort('in-1');
    const synth = new FakeOutput('out-1');
    const { access } = fakeAccess([keyboard], [synth]);
    const { h } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(midi.send('out-1', new Uint8Array([0xf0, 0x7e, 0x7f, 0x09, 0x01, 0xf7]))).toBe(false);
    expect(midi.send('out-1', new Uint8Array([]))).toBe(false);
    expect(synth.sent).toEqual([]);
  });

  it('a send to a port that is gone or refuses the message returns false and does not throw', async () => {
    const synth = new FakeOutput('out-1');
    const { access } = fakeAccess([], [synth]);
    const { h } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(midi.send('no-such-port', new Uint8Array([0xb0, 7, 100]))).toBe(false);
    synth.state = 'disconnected';
    expect(midi.send('out-1', new Uint8Array([0xb0, 7, 100]))).toBe(false);
    expect(synth.sent).toEqual([]);
  });

  it('a port plugged in later is listed at the statechange and its messages are passed on; an unplugged one leaves the list', async () => {
    const keyboard = new FakePort('in-1');
    const inputs: FakePort[] = [];
    const outputs: FakeOutput[] = [];
    const { access, changed } = fakeAccess(inputs, outputs);
    const { h, onPorts, onInput } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(midi.ports().inputs).toEqual([]);

    inputs.push(keyboard);
    changed();
    expect(midi.ports().inputs.map((p) => p.id)).toEqual(['in-1']);
    expect(onPorts).toHaveBeenLastCalledWith(midi.ports());
    keyboard.emit([0x90, 64, 90]);
    expect(onInput).toHaveBeenCalledWith('in-1', new Uint8Array([0x90, 64, 90]), 1000);

    keyboard.state = 'disconnected';
    changed();
    expect(midi.ports().inputs).toEqual([]);
    expect(onPorts).toHaveBeenLastCalledWith({ inputs: [], outputs: [] });
  });

  it('a port that is listed again at a statechange gets one listener, not two (no message is passed twice)', async () => {
    const keyboard = new FakePort('in-1');
    const { access, changed } = fakeAccess([keyboard], []);
    const { h, onInput } = handlers();
    await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    changed();
    changed();
    expect(keyboard.listenerCount()).toBe(1);
    keyboard.emit([0x90, 60, 100]);
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it('an input that is unplugged loses its listener at the statechange, and a plug back in gets one new listener', async () => {
    const keyboard = new FakePort('in-1');
    const inputs = [keyboard];
    const { access, changed } = fakeAccess(inputs, []);
    const { h, onInput } = handlers();
    await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(keyboard.listenerCount()).toBe(1);

    keyboard.state = 'disconnected';
    changed();
    expect(keyboard.listenerCount()).toBe(0);
    keyboard.emit([0x90, 60, 100]);
    expect(onInput).not.toHaveBeenCalled();

    keyboard.state = 'connected';
    changed();
    expect(keyboard.listenerCount()).toBe(1);
    keyboard.emit([0x90, 61, 100]);
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it('close removes the listeners the bridge added and leaves zero devices', async () => {
    const keyboard = new FakePort('in-1');
    const { access, statechangeListeners } = fakeAccess([keyboard], []);
    const { h, onInput } = handlers();
    const midi = await WebMidi.open({ requestMIDIAccess: async () => access }, h);
    expect(keyboard.listenerCount()).toBe(1);
    expect(statechangeListeners()).toBe(1);
    midi.close();
    expect(keyboard.listenerCount()).toBe(0);
    expect(statechangeListeners()).toBe(0);
    keyboard.emit([0x90, 60, 100]);
    expect(onInput).not.toHaveBeenCalled();
    expect(midi.ports()).toEqual({ inputs: [], outputs: [] });
  });
});
