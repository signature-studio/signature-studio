import { describe, expect, it } from 'vitest';
import {
  MidiBridge,
  requestMidiAccess,
  type MidiBridgeSink,
  type MidiOutputLike,
  type MidiPortLike,
} from '../../src/midi/bridge.ts';
import { MidiHost, MIDI_IN_LIMIT } from '../../src/engine/midi-host.ts';

// a fake Web MIDI port: `emit` is the browser's delivery of a message; `sent` holds what send() was given
interface FakePort extends MidiPortLike {
  sent: Uint8Array[];
  emit(data: Uint8Array | null, at?: number): void;
}
const port = (
  id: string,
  name: string,
  state: 'connected' | 'disconnected' = 'connected',
  failSend = false,
): FakePort => {
  const p: FakePort = {
    id,
    name,
    manufacturer: 'Vendor',
    state,
    onmidimessage: null,
    sent: [],
    emit(data, at = 0) {
      p.onmidimessage?.({ data, timeStamp: at });
    },
  };
  Object.assign(p, {
    send(data: Uint8Array) {
      if (failSend) throw new Error('InvalidStateError');
      p.sent.push(data);
    },
  });
  return p;
};
const output = (p: FakePort): MidiOutputLike => p as unknown as MidiOutputLike;

/** a MIDIAccess with mutable port maps; `setPorts` is what the browser does on a plug or an unplug (then it fires onstatechange) */
function fakeAccess(inputs: FakePort[], outputs: FakePort[] = []) {
  const access = {
    inputs: new Map(inputs.map((p) => [p.id, p])),
    outputs: new Map(outputs.map((p) => [p.id, output(p)])),
    onstatechange: null as ((ev: unknown) => void) | null,
    plug(ins: FakePort[], outs: FakePort[] = []) {
      access.inputs = new Map(ins.map((p) => [p.id, p]));
      access.outputs = new Map(outs.map((p) => [p.id, output(p)]));
      access.onstatechange?.({});
    },
  };
  return access;
}

/** the sink records the port lists and the input messages */
function recorder() {
  const lists: { id: string; direction: string; connected: boolean }[][] = [];
  const inputs: { port: string; data: number[]; at: number }[] = [];
  const sink: MidiBridgeSink = {
    ports: (ports) => lists.push(ports.map((p) => ({ id: p.id, direction: p.direction, connected: p.connected }))),
    input: (p, data, at) => inputs.push({ port: p, data: [...data], at }),
  };
  return { sink, lists, inputs };
}

describe('requestMidiAccess (the page without Web MIDI, or a refused permission)', () => {
  it('no requestMIDIAccess: null, so the engine has no device', async () => {
    expect(await requestMidiAccess({})).toBeNull();
  });
  it('the SysEx request is refused: the request without SysEx is made, and its access is used', async () => {
    const asked: boolean[] = [];
    const access = fakeAccess([]);
    const nav = {
      requestMIDIAccess: async (o: { sysex: boolean }) => {
        asked.push(o.sysex);
        if (o.sysex) throw new Error('SecurityError');
        return access;
      },
    };
    expect(await requestMidiAccess(nav)).toBe(access);
    expect(asked).toEqual([true, false]);
  });
  it('every request is refused: null, and nothing throws', async () => {
    const nav = {
      requestMIDIAccess: async () => {
        throw new Error('NotAllowedError');
      },
    };
    expect(await requestMidiAccess(nav)).toBeNull();
  });
});

describe('MidiBridge: the ports', () => {
  it('no access (the page refuses MIDI): the engine is told of zero devices, once', () => {
    const r = recorder();
    const b = new MidiBridge(r.sink);
    b.start(null);
    expect(r.lists).toEqual([[]]);
  });
  it('the inputs and the outputs are listed with their state; a disconnected port is listed as not connected', () => {
    const r = recorder();
    const keys = port('in-1', 'Keys');
    const pad = port('in-2', 'Pad', 'disconnected');
    const synth = port('out-1', 'Synth');
    const b = new MidiBridge(r.sink);
    b.start(fakeAccess([keys, pad], [synth]));
    expect(r.lists).toEqual([
      [
        { id: 'in-1', direction: 'input', connected: true },
        { id: 'in-2', direction: 'input', connected: false },
        { id: 'out-1', direction: 'output', connected: true },
      ],
    ]);
  });
  it('a plug and an unplug (onstatechange) are followed; the list is reported only when it changed', () => {
    const r = recorder();
    const keys = port('in-1', 'Keys');
    const access = fakeAccess([keys]);
    const b = new MidiBridge(r.sink);
    b.start(access);
    access.onstatechange?.({});
    expect(r.lists.length).toBe(1);
    const pad = port('in-2', 'Pad');
    access.plug([keys, pad]);
    expect(r.lists.at(-1)?.map((p) => p.id)).toEqual(['in-1', 'in-2']);
    access.plug([pad]);
    expect(r.lists.at(-1)?.map((p) => p.id)).toEqual(['in-2']);
    expect(keys.onmidimessage).toBeNull();
  });
});

describe('MidiBridge: input messages', () => {
  it('Note On/Off, CC, Pitch Bend, Sustain and a SysEx message go to the sink as their bytes, with the page time', () => {
    const r = recorder();
    const keys = port('in-1', 'Keys');
    const b = new MidiBridge(r.sink);
    b.start(fakeAccess([keys]));
    keys.emit(new Uint8Array([0x90, 60, 100]), 10);
    keys.emit(new Uint8Array([0x80, 60, 0]), 20);
    keys.emit(new Uint8Array([0xb0, 64, 127]), 30); // sustain pedal on (CC 64)
    keys.emit(new Uint8Array([0xb0, 7, 90]), 40); // CC 7, volume
    keys.emit(new Uint8Array([0xe0, 0, 64]), 50); // pitch bend centre
    keys.emit(new Uint8Array([0xf0, 0x7e, 0x7f, 0x09, 0x01, 0xf7]), 60); // SysEx: F0 .. F7
    expect(r.inputs).toEqual([
      { port: 'in-1', data: [0x90, 60, 100], at: 10 },
      { port: 'in-1', data: [0x80, 60, 0], at: 20 },
      { port: 'in-1', data: [0xb0, 64, 127], at: 30 },
      { port: 'in-1', data: [0xb0, 7, 90], at: 40 },
      { port: 'in-1', data: [0xe0, 0, 64], at: 50 },
      { port: 'in-1', data: [0xf0, 0x7e, 0x7f, 0x09, 0x01, 0xf7], at: 60 },
    ]);
  });
  it('an empty message is not sent; a removed port no longer delivers', () => {
    const r = recorder();
    const keys = port('in-1', 'Keys');
    const access = fakeAccess([keys]);
    const b = new MidiBridge(r.sink);
    b.start(access);
    keys.emit(new Uint8Array([]));
    keys.emit(null);
    access.plug([]);
    keys.emit(new Uint8Array([0x90, 60, 100]));
    expect(r.inputs).toEqual([]);
  });
});

describe('MidiBridge: output', () => {
  it("a connected output gets the engine's message; an unknown or disconnected port does not", () => {
    const r = recorder();
    const synth = port('out-1', 'Synth');
    const pad = port('out-2', 'Pad', 'disconnected');
    const b = new MidiBridge(r.sink);
    b.start(fakeAccess([], [synth, pad]));
    expect(b.send('out-1', new Uint8Array([0x90, 60, 100]))).toBe(true);
    expect(b.send('out-2', new Uint8Array([0x90, 60, 100]))).toBe(false);
    expect(b.send('nope', new Uint8Array([0x90, 60, 100]))).toBe(false);
    expect(synth.sent).toEqual([new Uint8Array([0x90, 60, 100])]);
    expect(pad.sent).toEqual([]);
  });
  it('a send the browser refuses is reported as false, not thrown', () => {
    const r = recorder();
    const synth = port('out-1', 'Synth', 'connected', true);
    const b = new MidiBridge(r.sink);
    b.start(fakeAccess([], [synth]));
    expect(b.send('out-1', new Uint8Array([0x90, 60, 100]))).toBe(false);
  });
});

describe('MidiBridge: stop', () => {
  it('after stop no handler is left on a port and no change is reported', () => {
    const r = recorder();
    const keys = port('in-1', 'Keys');
    const access = fakeAccess([keys]);
    const b = new MidiBridge(r.sink);
    b.start(access);
    b.stop();
    expect(keys.onmidimessage).toBeNull();
    expect(access.onstatechange).toBeNull();
    const before = r.lists.length;
    access.plug([keys, port('in-2', 'Pad')]);
    expect(r.lists.length).toBe(before);
  });
  it('a start after stop does nothing', () => {
    const r = recorder();
    const b = new MidiBridge(r.sink);
    b.stop();
    b.start(fakeAccess([port('in-1', 'Keys')]));
    expect(r.lists).toEqual([]);
  });
});

describe("MidiHost: the engine Worker's state", () => {
  it("counts only the connected ports of one direction, in the page's order", () => {
    const h = new MidiHost();
    h.setPorts([
      { id: 'in-1', name: 'Keys', manufacturer: '', direction: 'input', connected: true },
      { id: 'in-2', name: 'Pad', manufacturer: '', direction: 'input', connected: false },
      { id: 'out-1', name: 'Synth', manufacturer: '', direction: 'output', connected: true },
    ]);
    expect(h.count('input')).toBe(1);
    expect(h.count('output')).toBe(1);
    expect(h.portsOf('input').map((p) => p.id)).toEqual(['in-1', 'in-2']);
  });
  it('the input messages leave in the order they came', () => {
    const h = new MidiHost();
    h.push({ port: 'in-1', data: new Uint8Array([0x90, 60, 100]), at: 1 });
    h.push({ port: 'in-1', data: new Uint8Array([0x80, 60, 0]), at: 2 });
    h.push({ port: 'in-2', data: new Uint8Array([0xb0, 64, 127]), at: 3 });
    expect(h.pending).toBe(3);
    expect(h.take(2).map((m) => m.at)).toEqual([1, 2]);
    expect(h.take(10).map((m) => m.at)).toEqual([3]);
    expect(h.pending).toBe(0);
  });
  it('a full queue drops the oldest message and counts it (the memory stays bounded)', () => {
    const h = new MidiHost();
    for (let i = 0; i < MIDI_IN_LIMIT + 5; i++) h.push({ port: 'in-1', data: new Uint8Array([0x90, 60, 1]), at: i });
    expect(h.pending).toBe(MIDI_IN_LIMIT);
    expect(h.dropped).toBe(5);
    expect(h.take(1)[0]?.at).toBe(5);
  });
});
