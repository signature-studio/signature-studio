import { describe, expect, it } from 'vitest';
import { MidiDevices } from '../../src/engine/midi-devices.ts';
import { MIDI_PORTS_MAX, type MidiPortName, MidiPortTable } from '../../src/engine/midi-ports.ts';

/** the ports of a list of ids, all without a name */
const ports = (...ids: string[]): MidiPortName[] => ids.map((id) => ({ id, name: '' }));

describe('MidiDevices (AUD-01): the guest handles keep the port they were opened on', () => {
  it("the page's ports reach the OS pthreads through the table: the counts and the tokens; past MIDI_PORTS_MAX the table stops, and the main thread keeps every port", () => {
    const d = new MidiDevices();
    const t = new MidiPortTable(d.table);
    d.setPorts(ports('in-a'), ports('out-a', 'out-b'));
    expect([t.count(0), t.count(1)]).toEqual([1, 2]);
    expect(t.port(0, 0)).toBe(d.port(0, 0));
    expect(t.port(1, 1)).toBe(d.port(1, 1));
    expect(t.port(1, 2)).toBe(0);

    const many = Array.from({ length: MIDI_PORTS_MAX + 4 }, (_, i) => `out-${i}`);
    d.setPorts([], ports(...many));
    expect(d.count(1)).toBe(MIDI_PORTS_MAX + 4);
    expect(d.idOf(d.port(1, MIDI_PORTS_MAX + 3))).toBe(`out-${MIDI_PORTS_MAX + 3}`);
    expect(t.count(1)).toBe(MIDI_PORTS_MAX);
    expect(t.port(1, MIDI_PORTS_MAX - 1)).toBe(d.port(1, MIDI_PORTS_MAX - 1));
    expect(d.idOf(t.port(1, MIDI_PORTS_MAX - 1))).toBe(`out-${MIDI_PORTS_MAX - 1}`);
    expect(t.port(1, MIDI_PORTS_MAX)).toBe(0);
  });

  it('with no port the count is zero, a port asked for is token 0, and no token names a port', () => {
    const d = new MidiDevices();
    expect(d.count(0)).toBe(0);
    expect(d.count(1)).toBe(0);
    expect(d.port(1, 0)).toBe(0);
    expect(d.idOf(0)).toBeUndefined();
  });

  it('the index of a direction picks its port, and the outputs and the inputs are counted apart', () => {
    const d = new MidiDevices();
    d.setPorts(ports('in-a'), ports('out-a', 'out-b'));
    expect(d.count(0)).toBe(1);
    expect(d.count(1)).toBe(2);
    expect(d.idOf(d.port(1, 1))).toBe('out-b');
    expect(d.idOf(d.port(0, 0))).toBe('in-a');
    expect(d.port(1, 2)).toBe(0);
  });

  it('a port keeps its token when the list changes: a handle opened on the second output still reaches it after the first is unplugged', () => {
    const d = new MidiDevices();
    d.setPorts([], ports('out-a', 'out-b'));
    const handle = d.port(1, 1);
    d.setPorts([], ports('out-b'));
    expect(d.port(1, 0)).toBe(handle);
    expect(d.idOf(handle)).toBe('out-b');
  });

  it("the page's input messages are taken in order, each with the token of its port and the message packed as one DWORD (status in the low byte)", () => {
    const d = new MidiDevices();
    d.setPorts(ports('in-a', 'in-b'), []);
    d.input('in-b', new Uint8Array([0x90, 60, 100]));
    d.input('in-a', new Uint8Array([0xf8]));
    expect(d.take(8)).toEqual([
      { token: d.port(0, 1), msg: 0x643c90 },
      { token: d.port(0, 0), msg: 0xf8 },
    ]);
    expect(d.take(8)).toEqual([]);
  });

  it('a message of a port that is not an input now, a SysEx, an empty message or a running-status byte is not queued', () => {
    const d = new MidiDevices();
    d.setPorts(ports('in-a'), ports('out-a'));
    d.input('out-a', new Uint8Array([0x90, 60, 100]));
    d.input('gone', new Uint8Array([0x90, 60, 100]));
    d.input('in-a', new Uint8Array([0xf0, 0x7e, 0xf7]));
    d.input('in-a', new Uint8Array([]));
    d.input('in-a', new Uint8Array([0x90, 60, 100, 1]));
    d.input('in-a', new Uint8Array([60, 100]));
    expect(d.take(8)).toEqual([]);
  });

  it('take gives at most max messages, the oldest first, and keeps the rest for the next scheduler point', () => {
    const d = new MidiDevices();
    d.setPorts(ports('in-a'), []);
    for (let i = 0; i < 5; i++) d.input('in-a', new Uint8Array([0x90, 60 + i, 100]));
    const first = d.take(3);
    expect(first.map((m) => m.msg)).toEqual([0x643c90, 0x643d90, 0x643e90]);
    expect(d.take(8).map((m) => m.msg)).toEqual([0x643f90, 0x644090]);
  });

  it('an unplugged port does not hand its token to another port, and a port plugged back in keeps its token', () => {
    const d = new MidiDevices();
    d.setPorts([], ports('out-a'));
    const first = d.port(1, 0);
    d.setPorts([], []);
    d.setPorts([], ports('out-b', 'out-a'));
    expect(d.port(1, 1)).toBe(first);
    expect(d.idOf(first)).toBe('out-a');
    expect(d.port(1, 0)).not.toBe(first);
  });

  it("the page's names are the names of the ports now, '' for a port with no name, and the OS pthreads read the same names from the table", () => {
    const d = new MidiDevices();
    const t = new MidiPortTable(d.table);
    d.setPorts(
      [{ id: 'in-a', name: 'Keyboard' }],
      [
        { id: 'out-a', name: '' },
        { id: 'out-b', name: 'Synth' },
      ],
    );
    expect(d.name(0, 0)).toBe('Keyboard');
    expect(d.name(1, 0)).toBe('');
    expect(d.name(1, 1)).toBe('Synth');
    expect(d.name(1, 2)).toBe('');
    expect([t.name(0, 0), t.name(1, 0), t.name(1, 1)]).toEqual(['Keyboard', '', 'Synth']);
    d.setPorts([], [{ id: 'out-b', name: 'Synth 2' }]);
    expect(d.name(1, 0)).toBe('Synth 2');
    expect(t.name(1, 0)).toBe('Synth 2');
    expect(t.name(1, 1)).toBe('');
  });
});
