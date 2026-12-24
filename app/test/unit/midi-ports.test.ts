import { describe, expect, it } from 'vitest';
import {
  makeMidiPortTable,
  MIDI_NAME_UNITS,
  MIDI_PORTS_MAX,
  MidiPortTable,
  pthreadMidiImports,
} from '../../src/engine/midi-ports.ts';

describe('MidiPortTable (AUD-01): the ports an OS pthread reads from the engine Worker', () => {
  it('an empty table has no devices, and a token past the count is 0', () => {
    const t = new MidiPortTable(makeMidiPortTable());
    expect(t.count(0)).toBe(0);
    expect(t.count(1)).toBe(0);
    expect(t.port(1, 0)).toBe(0);
    expect(t.count(2)).toBe(0);
  });

  it('a write replaces the tokens of its direction, the other direction is kept, and another view of the same buffer sees them', () => {
    const sab = makeMidiPortTable();
    const t = new MidiPortTable(sab);
    t.write(0, [3, 4]);
    t.write(1, [5]);
    expect([t.count(0), t.count(1)]).toEqual([2, 1]);
    expect([t.port(0, 1), t.port(1, 0)]).toEqual([4, 5]);
    t.write(0, [4]);
    expect(t.count(0)).toBe(1);
    expect(t.port(0, 1)).toBe(0);
    expect(new MidiPortTable(sab).port(0, 0)).toBe(4);
    expect(new MidiPortTable(sab).port(1, 0)).toBe(5);
  });

  it('a write keeps at most MIDI_PORTS_MAX tokens of a direction', () => {
    const t = new MidiPortTable(makeMidiPortTable());
    t.write(
      1,
      Array.from({ length: MIDI_PORTS_MAX + 3 }, (_, i) => i + 1),
    );
    expect(t.count(1)).toBe(MIDI_PORTS_MAX);
    expect(t.port(1, MIDI_PORTS_MAX - 1)).toBe(MIDI_PORTS_MAX);
    expect(t.port(1, MIDI_PORTS_MAX)).toBe(0);
  });

  it('a name is kept per port in the table, cut to MIDI_NAME_UNITS units, and another view of the buffer sees it', () => {
    const sab = makeMidiPortTable();
    const t = new MidiPortTable(sab);
    t.write(0, [3]);
    t.writeName(0, 0, 'A'.repeat(MIDI_NAME_UNITS + 5));
    expect(new MidiPortTable(sab).name(0, 0)).toBe('A'.repeat(MIDI_NAME_UNITS));
    t.writeName(0, 0, 'Keys');
    expect(t.name(0, 0)).toBe('Keys');
    t.writeName(0, 0, '');
    expect(t.name(0, 0)).toBe('');
    expect(t.name(0, 1)).toBe('');
  });
});

describe('pthreadMidiImports (AUD-01): the MIDI imports of an OS pthread', () => {
  it('the counts and the port tokens come from the table, and a short message is packed as the engine packs it', () => {
    const t = new MidiPortTable(makeMidiPortTable());
    t.write(0, [70, 71]);
    t.write(1, [80]);
    const sent: Array<[number, number[]]> = [];
    const h = pthreadMidiImports(
      t,
      (token, bytes) => sent.push([token, [...bytes]]),
      () => new Uint8Array(0),
    );
    expect(h.ss_midi_host_count(0)).toBe(2);
    expect(h.ss_midi_host_count(1)).toBe(1);
    expect(h.ss_midi_host_port(0, 1)).toBe(71);
    expect(h.ss_midi_host_port(1, 1)).toBe(0);

    h.ss_midi_host_send(70, 0x403c90, 3);
    h.ss_midi_host_send(70, 0x05c0, 2);
    expect(sent).toEqual([
      [70, [0x90, 0x3c, 0x40]],
      [70, [0xc0, 0x05]],
    ]);
  });

  it('the name is written to the guest memory as UTF-16 units, at most cap of them; a port with no name, or no table, has none', () => {
    const t = new MidiPortTable(makeMidiPortTable());
    t.write(1, [80]);
    t.writeName(1, 0, 'Synth');
    const mem = new Uint8Array(256);
    const h = pthreadMidiImports(
      t,
      () => {},
      () => mem,
    );
    const unitsAt = (at: number, n: number): string =>
      String.fromCharCode(...Array.from({ length: n }, (_, i) => mem[at + 2 * i]! | (mem[at + 2 * i + 1]! << 8)));
    expect(h.ss_midi_host_name(1, 0, 16, 3)).toBe(5);
    expect(unitsAt(16, 3)).toBe('Syn');
    expect(h.ss_midi_host_name(1, 0, 64, 32)).toBe(5);
    expect(unitsAt(64, 5)).toBe('Synth');
    expect(h.ss_midi_host_name(1, 1, 128, 32)).toBe(0);
    expect(h.ss_midi_host_name(0, 0, 128, 32)).toBe(0);
    const none = pthreadMidiImports(
      null,
      () => {},
      () => mem,
    );
    expect(none.ss_midi_host_name(1, 0, 128, 32)).toBe(0);
  });

  it('a long message is sent with its bytes when the guest sends it, and the next long message starts empty', () => {
    const sent: Array<[number, number[]]> = [];
    const h = pthreadMidiImports(
      null,
      (token, bytes) => sent.push([token, [...bytes]]),
      () => new Uint8Array(0),
    );
    h.ss_midi_host_long_byte(0x90);
    h.ss_midi_host_long_byte(0x01);
    h.ss_midi_host_long_send(70);
    h.ss_midi_host_long_byte(0x80);
    h.ss_midi_host_long_send(70);
    expect(sent).toEqual([
      [70, [0x90, 0x01]],
      [70, [0x80]],
    ]);
  });

  it('without a table there are zero devices, and the inputs are not taken here: the engine Worker takes them at its scheduler points', () => {
    const h = pthreadMidiImports(
      null,
      () => {
        throw new Error('no message is sent without a table');
      },
      () => new Uint8Array(0),
    );
    expect(h.ss_midi_host_count(0)).toBe(0);
    expect(h.ss_midi_host_count(1)).toBe(0);
    expect(h.ss_midi_host_port(0, 0)).toBe(0);
    expect(h.ss_js_midi_poll(1024, 8)).toBe(0);
  });
});
