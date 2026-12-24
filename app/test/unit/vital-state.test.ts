import { describe, expect, it } from 'vitest';
import { assertVitalRoundTrip } from '../../../tools/plugin-run/vital-state.mjs';

const expected = { preset: 'State Roundtrip', parameters: { osc_1_level: 0.25, osc_2_level: 0.5 } };

// Minimal current FLP/Wrapper/VST state fixture for the oracle, independent of
// its reader. This is not a stand-in for an engine save/reopen test.
function project(preset: string, settings: Record<string, number | null>, { truncate = false } = {}): Buffer {
  const json = Buffer.from(`${JSON.stringify({ preset_name: preset, settings })}\0`);
  const bank = Buffer.alloc(160);
  bank.write('CcnK');
  bank.writeUInt32BE(152 + json.length, 4);
  bank.write('FBCh', 8);
  bank.write('Vita', 16);
  bank.writeUInt32BE(json.length, 156);
  const stateHeader = Buffer.alloc(108);
  stateHeader.writeUInt32LE(3, 80);
  stateHeader.writeUInt32LE(16 + bank.length + json.length, 84);
  stateHeader.write('VstW', 92);
  stateHeader.writeUInt32BE(8, 96);
  const chunk = (type: number, data: Buffer): Buffer => {
    const header = Buffer.alloc(12);
    header.writeUInt32LE(type);
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
  };
  const state = chunk(53, Buffer.concat([stateHeader, bank, json]));
  const wrapper = Buffer.concat([
    Buffer.of(12, 0, 0, 0),
    chunk(54, Buffer.from('Vital')),
    truncate ? state.subarray(0, -1) : state,
  ]);
  const name = Buffer.from('Fruity Wrapper\0', 'utf16le');
  const events = Buffer.concat([
    Buffer.of(64, 0, 0, 21, 2, 201, name.length),
    name,
    Buffer.of(213, 0x80 | (wrapper.length & 0x7f), wrapper.length >> 7),
    wrapper,
  ]);
  const header = Buffer.from('464c686406000000000001006000464c647400000000', 'hex');
  header.writeUInt32LE(events.length, 18);
  return Buffer.concat([header, events]);
}

describe('Vital FLP state oracle on synthetic FLP bytes (no engine save or reopen)', () => {
  it('requires both saves to contain the expected named preset and parameter values', () => {
    const saved = project(expected.preset, expected.parameters);
    const resaved = project(expected.preset, { osc_2_level: 0.5, osc_1_level: 0.25 });
    expect(() => assertVitalRoundTrip(saved, resaved, expected)).not.toThrow();
    expect(() => assertVitalRoundTrip(saved, project('Init', expected.parameters), expected)).toThrow(
      'reopened: preset_name: expected State Roundtrip, got Init',
    );
    expect(() => assertVitalRoundTrip(saved, project(expected.preset, { osc_1_level: 0.25 }), expected)).toThrow(
      'reopened: osc_2_level: expected 0.5, got undefined',
    );
  });

  it('rejects equal but invalid states (observed null parameters), not just changes between saves', () => {
    const invalid = project(expected.preset, { osc_1_level: null, osc_2_level: null });
    expect(() => assertVitalRoundTrip(invalid, invalid, expected)).toThrow(
      'saved: osc_1_level: expected 0.25, got null',
    );
  });

  it('rejects a state chunk that runs past its enclosing FLP event', () => {
    const saved = project(expected.preset, expected.parameters);
    expect(() =>
      assertVitalRoundTrip(saved, project(expected.preset, expected.parameters, { truncate: true }), expected),
    ).toThrow('reopened: Fruity Wrapper chunk extends beyond its event');
  });
});
