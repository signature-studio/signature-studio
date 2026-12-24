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
// For scene (d) generators, withGeneratorPatternNotes injects an isolated Pattern Mode pattern (EV_LOOP_ACTIVE=0, EV_CURRENT_PAT=targetPat, EV_NEW_PAT=targetPat, EV_NOTE_DATA 224) targeting ONLY the replaced generator's EV_NEW_CHAN ID so synthesizers receive real MIDI notes with zero other channels playing.

export const EV_ENABLED = 0;
export const EV_LOOP_ACTIVE = 9;
export const EV_CHAN_TYPE = 21;
export const EV_NEW_CHAN = 64;
export const EV_NEW_PAT = 65;
export const EV_CURRENT_PAT = 67;
export const EV_SLOT_IDX = 98;
export const CHAN_TYPE_GENERATOR = 2;
export const EV_VERSION = 199;
export const EV_INSERT_NAME = 204;
export const EV_SLOT = 236;
export const EV_PLUGIN_NAME = 201;
export const EV_NEW_PLUGIN = 212;
export const EV_PLUGIN_PARAMS = 213;
export const EV_INIT_CONTROLS = 216;
export const EV_NOTE_DATA = 224;
export const EV_REMOTE_CTRL = 226;
export const EV_LINK_CTRL = 227;
export const EV_PLAYLIST_ITEMS = 233;
export const PLUGIN_KIND_WRAPPER = 0;
export const PLUGIN_KIND_NATIVE = 2;
export const FRUITY_WRAPPER_NAME = 'Fruity Wrapper';
export const NOTE_RECORD_BYTES = 24;
export const NOTE_FLAG_NORMAL = 0x4000;

const EV_FL25_BYTE = 172;
const PLUGIN_SECTION_BOUNDARIES = new Set([EV_NEW_CHAN, EV_SLOT_IDX, EV_PLUGIN_NAME, EV_INSERT_NAME, 235, EV_SLOT]);

// FL Studio 25+ writes event 172 (0xac) with a 1-byte payload instead of the classic 128..191 4-byte DWORD rule.
const fixedLength = (id, versionMajor = 0) =>
  id === EV_FL25_BYTE && versionMajor >= 25 ? 1 : id < 64 ? 1 : id < 128 ? 2 : 4;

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
  let versionMajor = 0;
  while (at < end) {
    const id = buf[at];
    let len;
    let dataAt;
    if (id >= 192) {
      const v = readVarint(buf, at + 1);
      len = v.value;
      dataAt = v.next;
    } else {
      len = fixedLength(id, versionMajor);
      dataAt = at + 1;
    }
    if (dataAt + len > end) throw new Error(`event ${id} at ${at} runs past the FLdt chunk`);
    const data = buf.subarray(dataAt, dataAt + len);
    if (id === EV_VERSION && versionMajor === 0) {
      const m = /^(\d+)\./.exec(data.toString('latin1'));
      if (m) versionMajor = Number(m[1]);
    }
    events.push({ id, data });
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

/** returns the u16 channel rack ID from the owning EV_NEW_CHAN (64) preceding event index `at`, or null if absent */
export function channelIdAt(events, at) {
  if (!Array.isArray(events) || at < 0 || at >= events.length) return null;
  for (let i = at - 1; i >= 0; i--) {
    const e = events[i];
    if (e.id === EV_NEW_CHAN) return e.data.length >= 2 ? e.data.readUInt16LE(0) : null;
    if (e.id === EV_INSERT_NAME || e.id === EV_SLOT) return null;
  }
  return null;
}

/** decodes all 24-byte Piano Roll notes from EV_NOTE_DATA (224) events, tagged with their owning EV_NEW_PAT (65) number */
export function patternNotesOf(events) {
  const out = [];
  let pattern = 1;
  for (const e of events) {
    if (e.id === EV_NEW_PAT && e.data.length >= 2) {
      pattern = e.data.readUInt16LE(0);
    } else if (e.id === EV_NOTE_DATA) {
      const count = Math.floor(e.data.length / NOTE_RECORD_BYTES);
      for (let k = 0; k < count; k++) {
        const off = k * NOTE_RECORD_BYTES;
        out.push({
          pattern,
          position: e.data.readUInt32LE(off),
          flags: e.data.readUInt16LE(off + 4),
          channel: e.data.readUInt16LE(off + 6),
          length: e.data.readUInt32LE(off + 8),
          key: e.data.readUInt16LE(off + 12),
          velocity: e.data[off + 21],
        });
      }
    }
  }
  return out;
}

/** encodes one 24-byte FL Studio Piano Roll note record for EV_NOTE_DATA (224) */
export function encodeNoteRecord({
  position = 0,
  channel = 0,
  length = 96,
  key = 60,
  velocity = 100,
  flags = NOTE_FLAG_NORMAL,
  group = 0,
  finePitch = 120,
  release = 64,
  midiChannel = 0,
  pan = 64,
  modX = 128,
  modY = 128,
} = {}) {
  const b = Buffer.alloc(NOTE_RECORD_BYTES);
  b.writeUInt32LE(position >>> 0, 0);
  b.writeUInt16LE(flags & 0xffff, 4);
  b.writeUInt16LE(channel & 0xffff, 6);
  b.writeUInt32LE(length >>> 0, 8);
  b.writeUInt16LE(key & 0xffff, 12);
  b.writeUInt16LE(group & 0xffff, 14);
  b[16] = finePitch & 0xff;
  b[17] = 0;
  b[18] = release & 0xff;
  b[19] = midiChannel & 0xff;
  b[20] = pan & 0xff;
  b[21] = velocity & 0xff;
  b[22] = modX & 0xff;
  b[23] = modY & 0xff;
  return b;
}

/** adds an isolated Pattern Mode pattern (EV_LOOP_ACTIVE=0, EV_CURRENT_PAT=targetPat) with 24-byte EV_NOTE_DATA (224) notes targeting ONLY `channelId` and ensures `channelId` is enabled (EV_ENABLED=1) */
export function withGeneratorPatternNotes(parsed, channelId, { key = 60, beats = 4, velocity = 100 } = {}) {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > 0xffff) {
    throw new Error(`invalid channelId: ${channelId}`);
  }
  if (!Number.isInteger(beats) || beats < 1) {
    throw new Error(`invalid beats: ${beats}`);
  }
  if (!Number.isInteger(key) || key < 0 || key > 131) {
    throw new Error(`invalid key: ${key}`);
  }
  if (!Number.isInteger(velocity) || velocity < 1 || velocity > 128) {
    throw new Error(`invalid velocity: ${velocity}`);
  }
  const hasTargetChannel = parsed.events.some(
    (e) => e.id === EV_NEW_CHAN && e.data.length >= 2 && e.data.readUInt16LE(0) === channelId,
  );
  if (!hasTargetChannel) {
    throw new Error(`channel ${channelId} does not exist in FLP`);
  }

  const usedPats = new Set();
  let maxPat = 0;
  let seenPat = 1;
  for (const e of parsed.events) {
    if (e.id === EV_NEW_PAT && e.data.length >= 2) {
      const p = e.data.readUInt16LE(0);
      if (p > 0) {
        seenPat = p;
        usedPats.add(p);
        if (p > maxPat) maxPat = p;
      }
    } else if (e.id === EV_NOTE_DATA && e.data.length > 0) {
      usedPats.add(seenPat);
      if (seenPat > maxPat) maxPat = seenPat;
    }
  }
  let targetPat = !usedPats.has(1) ? 1 : maxPat + 1;
  if (targetPat > 999) {
    targetPat = 0;
    for (let p = 1; p <= 999; p++) {
      if (!usedPats.has(p)) {
        targetPat = p;
        break;
      }
    }
    if (targetPat === 0) {
      throw new Error('cannot allocate isolated pattern: all 999 FL Studio pattern slots are occupied');
    }
  }

  const rawPpq = parsed.head.length >= 14 ? parsed.head.readUInt16LE(12) : 0;
  const ppq = rawPpq > 0 ? rawPpq : 96;
  const gate = Math.max(1, Math.floor((ppq * 3) / 4));
  const notesBuf = Buffer.concat(
    Array.from({ length: beats }, (_, i) =>
      encodeNoteRecord({ position: i * ppq, channel: channelId, length: gate, key, velocity }),
    ),
  );
  const patData = Buffer.alloc(2);
  patData.writeUInt16LE(targetPat, 0);

  const firstChanIdx = parsed.events.findIndex((e) => e.id === EV_NEW_CHAN);
  const headerEnd = firstChanIdx >= 0 ? firstChanIdx : parsed.events.length;
  const firstLinkIdx = parsed.events.findIndex(
    (e, i) => i < headerEnd && (e.id === EV_REMOTE_CTRL || e.id === EV_LINK_CTRL),
  );
  const insertAt = firstLinkIdx >= 0 ? firstLinkIdx : headerEnd;
  const hasCurPat = parsed.events.some((e, i) => i < headerEnd && e.id === EV_CURRENT_PAT);
  const hasLoopActive = parsed.events.some((e, i) => i < headerEnd && e.id === EV_LOOP_ACTIVE);

  let curChan = null;
  const events = [];
  for (let i = 0; i < parsed.events.length; i++) {
    if (i === insertAt) {
      if (!hasCurPat) events.push({ id: EV_CURRENT_PAT, data: Buffer.from(patData) });
      if (!hasLoopActive) events.push({ id: EV_LOOP_ACTIVE, data: Buffer.from([0]) });
      events.push({ id: EV_NEW_PAT, data: Buffer.from(patData) });
      events.push({ id: EV_NOTE_DATA, data: notesBuf });
    }
    const e = parsed.events[i];
    if (i < headerEnd && e.id === EV_CURRENT_PAT) {
      events.push({ id: EV_CURRENT_PAT, data: Buffer.from(patData) });
      continue;
    }
    if (i < headerEnd && e.id === EV_LOOP_ACTIVE) {
      events.push({ id: EV_LOOP_ACTIVE, data: Buffer.from([0]) });
      continue;
    }
    if (e.id === EV_NEW_CHAN) {
      curChan = e.data.length >= 2 ? e.data.readUInt16LE(0) : null;
    } else if (e.id === EV_PLAYLIST_ITEMS || e.id === EV_INSERT_NAME || e.id === EV_SLOT) {
      curChan = null;
    } else if (curChan === channelId && e.id === EV_ENABLED && e.data.length > 0 && e.data[0] === 0) {
      events.push({ id: EV_ENABLED, data: Buffer.from([1]) });
      continue;
    }
    events.push(e);
  }
  return { ...parsed, events };
}
