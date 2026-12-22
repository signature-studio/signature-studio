// tools/plugin-run/flp.mjs : a FL Studio project (.flp) read into its events and written back, for scene (d) of run.mjs (Issue #1524).
// The bytes of a project that is not changed come back the same (spec/plugin-run.test.mjs checks the templates).
// The file: the "FLhd" chunk (its uint32 length, then the data), the "FLdt" chunk (its uint32 length, then the events), and what follows.
// An event: its ID (1 byte), then its data: 1 byte for an ID below 64, 2 bytes below 128, 4 bytes below 192; from 192 the data is preceded by its length,
// a varint (7 bits a byte, the lowest group first, the high bit set on every byte but the last).
// The mixer insert's plug-in: its name is event 201 (UTF-16LE with a NUL end) right after the insert's name (204) and event 236,
// followed by its 52-byte EV_NEW_PLUGIN host descriptor (212, where u32[2] at byte offset 8 is 2 for a Native Fruity Plugin; 0 = VST/Wrapper, 0xffffffff = Sampler).
// The channel rack generator's plug-in: inside a channel started by event 64 with channel type event 21 = 2 (generator),
// its name (201) is followed by its native EV_NEW_PLUGIN descriptor (212, u32[2] = 2) before any mixer insert event (204/236).
// Event 213 (EV_PLUGIN_PARAMS) within that channel/slot section (bounded by {64, 98, 201, 204, 235, 236}) holds the foreign plug-in's preset state blob and is stripped on native rename while event 212 is preserved intact.
// For external VST3 plug-ins hosted via Fruity Wrapper, parseWrapperPreset / replacePluginWithPreset / replaceGeneratorPluginWithPreset apply an Installed/{Effects,Generators}/VST3/<Name>.fst preset:
// event 201 is set to "Fruity Wrapper", event 212 keeps the template's slot/window routing while adopting the preset's plugin kind/flags, and event 213 carries the preset's Fruity Wrapper state blob.

export const EV_CHAN_TYPE = 21;
export const EV_NEW_CHAN = 64;
export const EV_SLOT_IDX = 98;
export const CHAN_TYPE_GENERATOR = 2;
export const EV_INSERT_NAME = 204;
export const EV_SLOT = 236;
export const EV_PLUGIN_NAME = 201;
export const EV_NEW_PLUGIN = 212;
export const EV_PLUGIN_PARAMS = 213;
export const PLUGIN_KIND_WRAPPER = 0;
export const PLUGIN_KIND_NATIVE = 2;
export const FRUITY_WRAPPER_NAME = 'Fruity Wrapper';

const PLUGIN_SECTION_BOUNDARIES = new Set([EV_NEW_CHAN, EV_SLOT_IDX, EV_PLUGIN_NAME, EV_INSERT_NAME, 235, EV_SLOT]);

const fixedLength = (id) => (id < 64 ? 1 : id < 128 ? 2 : 4);

function readVarint(buf, at) {
  let value = 0;
  let scale = 1;
  let i = at;
  for (;;) {
    if (i >= buf.length) throw new Error(`varint at ${at} runs past the end of the file`);
    const b = buf[i++];
    value += (b & 0x7f) * scale;
    scale *= 128;
    if ((b & 0x80) === 0) return { value, next: i };
  }
}

function writeVarint(n) {
  const out = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return Buffer.from(out);
}

/** the project's bytes split up: `head` (the bytes up to the FLdt data; its length is the last 4 bytes), the events, and `tail` (the bytes after the FLdt data) */
export function parseFlp(buf) {
  if (buf.toString('latin1', 0, 4) !== 'FLhd') throw new Error('not a FL Studio project: no FLhd chunk');
  const dt = 8 + buf.readUInt32LE(4);
  if (buf.toString('latin1', dt, dt + 4) !== 'FLdt') throw new Error('no FLdt chunk after FLhd');
  const start = dt + 8;
  const end = start + buf.readUInt32LE(dt + 4);
  if (end > buf.length) throw new Error('the FLdt chunk runs past the end of the file');
  const events = [];
  let at = start;
  while (at < end) {
    const id = buf[at];
    let len;
    let dataAt;
    if (id >= 192) {
      const v = readVarint(buf, at + 1);
      len = v.value;
      dataAt = v.next;
    } else {
      len = fixedLength(id);
      dataAt = at + 1;
    }
    if (dataAt + len > end) throw new Error(`event ${id} at ${at} runs past the FLdt chunk`);
    events.push({ id, data: buf.subarray(dataAt, dataAt + len) });
    at = dataAt + len;
  }
  return { head: buf.subarray(0, start), events, tail: buf.subarray(end) };
}

/** the bytes of a parsed project, its FLdt length written again */
export function encodeFlp({ head, events, tail }) {
  const data = Buffer.concat(events.flatMap((e) => (e.id >= 192 ? [Buffer.from([e.id]), writeVarint(e.data.length), e.data] : [Buffer.from([e.id]), e.data])));
  const h = Buffer.from(head);
  h.writeUInt32LE(data.length, h.length - 4);
  return Buffer.concat([h, data, tail]);
}

/** the name in a plug-in name's data (UTF-16LE, NUL-terminated, printable ASCII), or null when the data is not one */
export function nameOf(data) {
  if (data.length < 4 || data.length % 2 !== 0 || data.readUInt16LE(data.length - 2) !== 0) return null;
  const s = data.toString('utf16le', 0, data.length - 2);
  return /^[\x20-\x7e]+$/.test(s) ? s : null;
}

/** the data of a plug-in name: UTF-16LE, NUL-terminated */
export const nameData = (name) => Buffer.from(`${name}\0`, 'utf16le');

/** whether `ev` is an EV_NEW_PLUGIN (212) host descriptor for a Native Fruity Plugin (u32[2] at byte offset 8 === 2) */
export function isNativePluginDescriptor(ev) {
  return Boolean(ev && ev.id === EV_NEW_PLUGIN && ev.data && ev.data.length >= 12 && ev.data.readUInt32LE(8) === PLUGIN_KIND_NATIVE);
}

/** the indexes of the native mixer insert plug-ins: a name event (201, see nameOf) right after the insert's name (204) and its 236, and followed by a native EV_NEW_PLUGIN descriptor (212) */
export function insertPluginsOf(events) {
  const out = [];
  for (let i = 2; i + 1 < events.length; i++) {
    if (
      events[i].id === EV_PLUGIN_NAME &&
      events[i - 2].id === EV_INSERT_NAME &&
      events[i - 1].id === EV_SLOT &&
      isNativePluginDescriptor(events[i + 1]) &&
      nameOf(events[i].data) !== null
    ) {
      out.push(i);
    }
  }
  return out;
}

/** the indexes of the native channel rack generator plug-ins: a name event (201, see nameOf) inside a generator channel (event 21 = 2 after event 64, before mixer insert events 204/236) followed by a native EV_NEW_PLUGIN descriptor (212) */
export function generatorPluginsOf(events) {
  const out = [];
  let chanType = null;
  for (let i = 0; i + 1 < events.length; i++) {
    const e = events[i];
    if (e.id === EV_NEW_CHAN || e.id === EV_INSERT_NAME || e.id === EV_SLOT) {
      chanType = null;
      continue;
    }
    if (e.id === EV_CHAN_TYPE) {
      chanType = e.data.length > 0 ? e.data[0] : null;
      continue;
    }
    if (chanType === CHAN_TYPE_GENERATOR && e.id === EV_PLUGIN_NAME && isNativePluginDescriptor(events[i + 1]) && nameOf(e.data) !== null) {
      out.push(i);
      chanType = null;
    }
  }
  return out;
}

function renamePluginAt(parsed, at, name) {
  let dropParamsAt = -1;
  for (let i = at + 2; i < parsed.events.length; i++) {
    const id = parsed.events[i].id;
    if (PLUGIN_SECTION_BOUNDARIES.has(id)) break;
    if (id === EV_PLUGIN_PARAMS) {
      dropParamsAt = i;
      break;
    }
  }
  const events = [];
  for (let i = 0; i < parsed.events.length; i++) {
    if (i === dropParamsAt) continue;
    if (i === at) events.push({ id: EV_PLUGIN_NAME, data: nameData(name) });
    else events.push(parsed.events[i]);
  }
  return { ...parsed, events };
}

/** the project with its first native mixer insert plug-in renamed to `name`: EV_NEW_PLUGIN (212) is preserved intact and the slot's foreign EV_PLUGIN_PARAMS (213) blob is stripped */
export function renamePlugin(parsed, name) {
  const [at] = insertPluginsOf(parsed.events);
  if (at === undefined) throw new Error('no mixer insert plug-in');
  return renamePluginAt(parsed, at, name);
}

/** the project with its first native channel rack generator plug-in renamed to `name`: EV_NEW_PLUGIN (212) is preserved intact and the channel's foreign EV_PLUGIN_PARAMS (213) blob is stripped */
export function renameGeneratorPlugin(parsed, name) {
  const [at] = generatorPluginsOf(parsed.events);
  if (at === undefined) throw new Error('no channel rack generator plug-in');
  return renamePluginAt(parsed, at, name);
}

/** parses a Fruity Wrapper `.fst` preset (`Installed/{Effects,Generators}/VST3/<Name>.fst`): requires EV_PLUGIN_NAME (201) === "Fruity Wrapper", EV_NEW_PLUGIN (212) (>= 12 bytes), and non-empty EV_PLUGIN_PARAMS (213) */
export function parseWrapperPreset(buf) {
  const parsed = parseFlp(buf);
  const nameIdx = parsed.events.findIndex((e) => e.id === EV_PLUGIN_NAME);
  const gotName = nameIdx >= 0 ? nameOf(parsed.events[nameIdx].data) : null;
  if (gotName !== FRUITY_WRAPPER_NAME) {
    throw new Error(`invalid Fruity Wrapper preset: EV_PLUGIN_NAME (201) is ${JSON.stringify(gotName)}, expected ${JSON.stringify(FRUITY_WRAPPER_NAME)}`);
  }
  let newPluginEv = null;
  let paramsEv = null;
  for (let i = nameIdx + 1; i < parsed.events.length; i++) {
    const e = parsed.events[i];
    if (e.id === EV_PLUGIN_NAME) break;
    if (e.id === EV_NEW_PLUGIN && newPluginEv === null) newPluginEv = e;
    else if (e.id === EV_PLUGIN_PARAMS && paramsEv === null) paramsEv = e;
  }
  if (!newPluginEv || newPluginEv.data.length < 12) {
    throw new Error('invalid Fruity Wrapper preset: missing or truncated EV_NEW_PLUGIN (212) descriptor');
  }
  if (!paramsEv || paramsEv.data.length === 0) {
    throw new Error('invalid Fruity Wrapper preset: missing or empty EV_PLUGIN_PARAMS (213) wrapper state');
  }
  return {
    pluginName: FRUITY_WRAPPER_NAME,
    newPlugin: Buffer.from(newPluginEv.data),
    pluginParams: Buffer.from(paramsEv.data),
  };
}

function replacePluginWithPresetAt(parsed, at, presetInput) {
  const preset = Buffer.isBuffer(presetInput) ? parseWrapperPreset(presetInput) : presetInput;
  if (
    !preset ||
    preset.pluginName !== FRUITY_WRAPPER_NAME ||
    !Buffer.isBuffer(preset.newPlugin) ||
    preset.newPlugin.length < 12 ||
    !Buffer.isBuffer(preset.pluginParams) ||
    preset.pluginParams.length === 0
  ) {
    throw new Error('invalid Fruity Wrapper preset: requires pluginName "Fruity Wrapper", EV_NEW_PLUGIN (212), and non-empty EV_PLUGIN_PARAMS (213)');
  }
  let existingParamsAt = -1;
  let sectionEnd = parsed.events.length;
  for (let i = at + 2; i < parsed.events.length; i++) {
    const id = parsed.events[i].id;
    if (PLUGIN_SECTION_BOUNDARIES.has(id)) {
      sectionEnd = i;
      break;
    }
    if (id === EV_PLUGIN_PARAMS && existingParamsAt === -1) {
      existingParamsAt = i;
    }
  }
  const mergedDesc = Buffer.from(parsed.events[at + 1].data);
  if (mergedDesc.length >= 12) {
    preset.newPlugin.copy(mergedDesc, 8, 8, 12);
  }
  if (mergedDesc.length >= 20 && preset.newPlugin.length >= 20 && preset.newPlugin.readUInt32LE(16) !== 0) {
    preset.newPlugin.copy(mergedDesc, 16, 16, 20);
  }
  const events = [];
  for (let i = 0; i < parsed.events.length; i++) {
    if (existingParamsAt === -1 && i === sectionEnd) {
      events.push({ id: EV_PLUGIN_PARAMS, data: Buffer.from(preset.pluginParams) });
    }
    if (i === at) {
      events.push({ id: EV_PLUGIN_NAME, data: nameData(preset.pluginName) });
    } else if (i === at + 1) {
      events.push({ id: EV_NEW_PLUGIN, data: mergedDesc });
    } else if (i === existingParamsAt) {
      events.push({ id: EV_PLUGIN_PARAMS, data: Buffer.from(preset.pluginParams) });
    } else if (i > at + 1 && i < sectionEnd && parsed.events[i].id === EV_PLUGIN_PARAMS) {
      continue;
    } else {
      events.push(parsed.events[i]);
    }
  }
  if (existingParamsAt === -1 && sectionEnd === parsed.events.length) {
    events.push({ id: EV_PLUGIN_PARAMS, data: Buffer.from(preset.pluginParams) });
  }
  return { ...parsed, events };
}

/** replaces the project's first native mixer insert plug-in with a Fruity Wrapper external VST3 preset: sets EV_PLUGIN_NAME to "Fruity Wrapper", merges EV_NEW_PLUGIN (212), and writes EV_PLUGIN_PARAMS (213) */
export function replacePluginWithPreset(parsed, preset) {
  const [at] = insertPluginsOf(parsed.events);
  if (at === undefined) throw new Error('no mixer insert plug-in');
  return replacePluginWithPresetAt(parsed, at, preset);
}

/** replaces the project's first native channel rack generator plug-in with a Fruity Wrapper external VST3 preset: sets EV_PLUGIN_NAME to "Fruity Wrapper", merges EV_NEW_PLUGIN (212), and writes EV_PLUGIN_PARAMS (213) */
export function replaceGeneratorPluginWithPreset(parsed, preset) {
  const [at] = generatorPluginsOf(parsed.events);
  if (at === undefined) throw new Error('no channel rack generator plug-in');
  return replacePluginWithPresetAt(parsed, at, preset);
}
