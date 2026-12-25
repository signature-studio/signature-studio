// Test oracle only: the running engine owns FLP and VST state serialization.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EV_NEW_CHAN,
  EV_PLUGIN_NAME,
  EV_PLUGIN_PARAMS,
  EV_SLOT,
  EV_SLOT_IDX,
  FRUITY_WRAPPER_NAME,
  nameOf,
  parseFlp,
} from './flp.mjs';

// Fruity Wrapper v12 (the version written by the engine). Its chunks have a
// 12-byte header: type, low size, high size. Chunk 54 names the plug-in and
// chunk 53 holds its state, not just the database preset's plug-in metadata.
function vitalBank(wrapper) {
  if (wrapper.length < 4 || wrapper.readUInt32LE(0) !== 12) return null;
  let vital = false;
  let state;
  for (let at = 4; at < wrapper.length;) {
    if (wrapper.length - at < 12) throw new Error('truncated Fruity Wrapper chunk header');
    const id = wrapper.readUInt32LE(at);
    const length = wrapper.readUInt32LE(at + 4);
    const start = at + 12;
    if (wrapper.readUInt32LE(at + 8) !== 0 || length > wrapper.length - start) {
      throw new Error('Fruity Wrapper chunk extends beyond its event');
    }
    const chunk = wrapper.subarray(start, start + length);
    if (id === 54) vital = chunk.equals(Buffer.from('Vital'));
    if (id === 53) {
      if (state) throw new Error('multiple Fruity Wrapper state chunks');
      state = chunk;
    }
    at = start + length;
  }
  if (!vital) return null;
  // Chunk 53 begins with the 80-byte Wrapper state header, then a type-3
  // chunk whose VstW payload wraps a CcnK/FBCh bank with Vital's Vita ID.
  const VSTW = 92;
  const BANK = VSTW + 16;
  const DATA = BANK + 160;
  if (
    !state ||
    state.length < DATA ||
    state.readUInt32LE(80) !== 3 ||
    state.toString('latin1', VSTW, VSTW + 4) !== 'VstW' ||
    state.readUInt32BE(VSTW + 4) !== 8 ||
    state.toString('latin1', BANK, BANK + 4) !== 'CcnK' ||
    state.toString('latin1', BANK + 8, BANK + 12) !== 'FBCh' ||
    state.toString('latin1', BANK + 16, BANK + 20) !== 'Vita'
  ) {
    throw new Error('Vital has no VST state bank');
  }
  const end = DATA + state.readUInt32BE(DATA - 4);
  if (
    end > state.length ||
    end !== BANK + 8 + state.readUInt32BE(BANK + 4) ||
    end !== VSTW + state.readUInt32LE(84) ||
    state.readUInt32LE(88) !== 0
  ) {
    throw new Error('invalid Vital state bank length');
  }
  const jsonEnd = state.indexOf(0, DATA);
  if (jsonEnd < DATA || jsonEnd >= end) throw new Error('Vital state has no terminated JSON payload');
  return JSON.parse(state.toString('utf8', DATA, jsonEnd));
}

function readVitalState(flp) {
  const found = [];
  let wrapper = false;
  for (const { id, data } of parseFlp(flp).events) {
    if (id === EV_NEW_CHAN || id === EV_SLOT || id === EV_SLOT_IDX) wrapper = false;
    if (id === EV_PLUGIN_NAME) wrapper = nameOf(data) === FRUITY_WRAPPER_NAME;
    if (id === EV_PLUGIN_PARAMS && wrapper) {
      wrapper = false;
      const state = vitalBank(data);
      if (state !== null) found.push(state);
    }
  }
  if (found.length !== 1) throw new Error(`expected one saved Vital instance, found ${found.length}`);
  return found[0];
}

/** Compare engine-written Save As output and a second Save As after reopening
 * the first file, against values known before either save. No audio needed. */
export function assertVitalRoundTrip(saved, resaved, expected) {
  const entries = Object.entries(expected?.parameters ?? {});
  if (
    typeof expected?.preset !== 'string' ||
    !expected.preset.trim() ||
    entries.length === 0 ||
    entries.some(([, value]) => !Number.isFinite(value))
  ) {
    throw new Error('expected a named preset and at least one finite parameter');
  }
  for (const [phase, flp] of [
    ['saved', saved],
    ['reopened', resaved],
  ]) {
    try {
      const state = readVitalState(flp);
      const differences = [];
      if (state.preset_name !== expected.preset)
        differences.push(`preset_name: expected ${expected.preset}, got ${state.preset_name}`);
      for (const [key, value] of entries) {
        const actual = state.settings?.[key];
        if (actual !== value) differences.push(`${key}: expected ${value}, got ${actual}`);
      }
      if (differences.length) throw new Error(differences.join('; '));
    } catch (error) {
      throw new Error(`${phase}: ${error.message}`, { cause: error });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [saved, resaved, expected] = process.argv.slice(2);
  if (!saved || !resaved || !expected) {
    console.error(
      'usage: node tools/plugin-run/vital-state.mjs <saved.flp> <reopened-and-resaved.flp> <expected-json>',
    );
    process.exitCode = 2;
  } else {
    try {
      assertVitalRoundTrip(fs.readFileSync(saved), fs.readFileSync(resaved), JSON.parse(expected));
      console.log('Vital preset and expected parameters match both saves');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
