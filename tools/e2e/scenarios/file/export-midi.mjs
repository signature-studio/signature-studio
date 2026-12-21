// file/export-midi: File > Export > MIDI file (the item 4 of the sub-menu, from 0) on the default project: Save As asks for a .mid name (the Save only names the file), the render form
// (TWAVRenderForm) waits for its Start, and the engine writes the file. The default project raises one Warning on the way, the deprecation notice of its TS404 channel: it is read
// (the guest's text, where the marker is found) and closed by Enter; any other box fails the export. The page then lists the file with a size above 0, and its bytes are an SMF (smfFacts).
// The shared exportCase (lib/file.mjs) answers none of these boxes, so it never reaches the file; this scenario answers them, as file/export-mp3 does.
// ownPage: as file/export-mp3 (the shared page's File > New opens the trial shop, Issue #1531, see DEFERRED_PROMOTED_SCENARIOS in lib/scenario.mjs)
import { defineScenario } from '../../lib/scenario.mjs';
import { childrenReport, waitUntil } from '../../lib/audio.mjs';
import { guestText, menuPath, windowTable } from '../../lib/common.mjs';
import { readSavedBytes, savedFiles } from '../../lib/file.mjs';
import { sleep } from '../../lib/flow.mjs';

const saveButton = `(() => {
  const button = document.querySelector('#filedlg[data-select="1"] .fx-window[data-mode="save"] #fx-ok');
  const r = button?.getBoundingClientRect();
  return button && !button.disabled && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;

// the "Replace the file?" question of the box (a file of the same name is in the folder): its Replace button, as lib/audio.mjs exportWav
const replaceButton = `(() => {
  const button = document.querySelector('#filedlg[data-select="1"] #fx-modal-ok');
  const r = button?.getBoundingClientRect();
  return button && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;

// the TS404 deprecation notice (its text in the guest's memory: "the TS404 module is now deprecated")
const isTs404Notice = (lines) => {
  const s = lines.join(' ');
  return /TS404/.test(s) && /deprecated/.test(s);
};

// a variable-length quantity at `at` (below `end`): its value and the place after it, or null when it is cut off
function varLen(b, at, end) {
  let v = 0;
  for (let p = at; p < end && p < at + 4; p++) {
    v = v * 128 + (b[p] & 0x7f);
    if (!(b[p] & 0x80)) return { v, at: p + 1 };
  }
  return null;
}

// an SMF file: the header (MThd, length 6, format 0 to 2, the track count, the division), then exactly the track chunks the header counts (MTrk). Each track is events (a delta
// time, then a channel message (running status allowed), a sysex, or a meta event FF type len) and ends with the end-of-track meta FF 2F 00. The file must set a tempo (FF 51 03).
// Returns the facts (the format, the tracks, the note-ons), or the reason it is not an SMF file
function smfFacts(b) {
  const bad = (reason) => ({ ok: false, reason });
  if (b.length < 14 || b.toString('latin1', 0, 4) !== 'MThd' || b.readUInt32BE(4) !== 6) return bad("no 'MThd' header of length 6");
  const format = b.readUInt16BE(8);
  const tracks = b.readUInt16BE(10);
  if (format > 2 || tracks < 1 || (format === 0 && tracks !== 1)) return bad(`format ${format} with ${tracks} track(s)`);
  let at = 14;
  let tempo = false;
  let notes = 0;
  for (let n = 1; n <= tracks; n++) {
    if (at + 8 > b.length || b.toString('latin1', at, at + 4) !== 'MTrk') return bad(`track ${n} of ${tracks} is not an 'MTrk' chunk`);
    const end = at + 8 + b.readUInt32BE(at + 4);
    if (end > b.length) return bad(`track ${n} runs past the end of the file`);
    let p = at + 8;
    let running = 0;
    let ended = false;
    while (p < end) {
      if (ended) return bad(`track ${n}: an event after the end-of-track`);
      const dt = varLen(b, p, end);
      if (!dt) return bad(`track ${n}: a delta time at ${p} is cut off`);
      p = dt.at;
      if (p >= end) return bad(`track ${n} ends inside an event`);
      let st = b[p];
      if (st < 0x80) {
        if (running === 0) return bad(`track ${n}: a data byte at ${p} with no running status`);
        st = running;
      } else p++;
      if (st === 0xff) {
        const len = varLen(b, p + 1, end);
        if (!len || len.at + len.v > end) return bad(`track ${n}: a meta event at ${p} is cut off`);
        if (b[p] === 0x2f) ended = true;
        if (b[p] === 0x51 && len.v === 3) tempo = true;
        p = len.at + len.v;
      } else if (st === 0xf0 || st === 0xf7) {
        const len = varLen(b, p, end);
        if (!len || len.at + len.v > end) return bad(`track ${n}: a sysex at ${p} is cut off`);
        p = len.at + len.v;
      } else if (st >= 0xf0) {
        return bad(`track ${n}: system status 0x${st.toString(16)} is not in a file`);
      } else {
        running = st;
        const data = (st & 0xf0) === 0xc0 || (st & 0xf0) === 0xd0 ? 1 : 2;
        if (p + data > end) return bad(`track ${n}: a channel message at ${p} is cut off`);
        if ((st & 0xf0) === 0x90 && b[p + 1] > 0) notes++;
        p += data;
      }
    }
    if (!ended) return bad(`track ${n} has no end-of-track`);
    at = end;
  }
  if (at !== b.length) return bad(`${b.length - at} byte(s) after the last track`);
  if (!tempo) return bad('no tempo (FF 51 03) in the file');
  return { ok: true, reason: null, format, tracks, notes };
}

export default defineScenario({
  id: 'file/export-midi',
  covers: ['file/export/midi'],
  expectFail: null,
  ownPage: true,
  async run({ guest }) {
    // the Warning boxes closed by Enter (their text, as read), and the first box that is not one of them (its class and title), which fails the export
    let warnings = 0;
    let warningText = null;
    let stray = null;
    const table = () => windowTable(guest).catch(() => null);
    // true when a box was up (closed, or recorded as stray); an unread table counts as no box (the end of the export reads it again, and fails when it cannot)
    const closeBox = async () => {
      const t = await table();
      const msgs = t?.top.filter((w) => w.cls === 'TMsgForm') ?? [];
      if (msgs.length === 0) return false;
      const lines = msgs.length === 1 && msgs[0].title === 'Warning' && warnings === 0 ? (await guestText(guest, ['TS404'], 160)).lines : [];
      if (!isTs404Notice(lines)) {
        stray = `${msgs.map((w) => `${w.cls}|${w.title}`).join(', ')}${lines.length ? ` (${lines.join(' ').slice(0, 200)})` : ''}`;
        return true;
      }
      warnings++;
      warningText = lines.join(' ');
      await guest.key('Enter', 'Enter', 13);
      await sleep(300);
      return true;
    };
    const fail = async (note) => ({
      ok: false,
      engineState: (await guest.state())?.state ?? null,
      notes: [note, `Warning boxes closed: ${warnings}${warningText ? ` (${warningText.slice(0, 200)})` : ''}; stray box: ${stray ?? 'none'}`],
      results: { bytes: 0, name: null },
    });

    await menuPath(guest, ['File', '#9', '#4']);

    let save;
    if (!(await waitUntil(async () => {
      if (await closeBox()) return stray !== null;
      return (save = await guest.ev(saveButton));
    }, 10000))) {
      return fail('MIDI Save As did not open');
    }
    if (stray !== null) return fail('an unexpected box came up before the MIDI Save As');
    const request = await guest.ev('window.__app.fileDlg.requests.at(-1)');
    const name = request?.request?.fileName;
    if (!request?.save || !/\.mid$/i.test(name ?? '')) return fail('Save As did not request a .mid filename');
    await guest.clickCss(save.x, save.y);

    // a .mid of the same name may already be in the folder: the box asks first, and the person's Replace writes the new file
    let replace = null;
    let render = false;
    await waitUntil(async () => {
      if (await closeBox()) return stray !== null;
      replace = await guest.ev(replaceButton);
      render = (await table())?.top.some((w) => w.cls === 'TWAVRenderForm') === true;
      return !!replace || render;
    }, 10000, 300);
    if (stray !== null) return fail('an unexpected box came up after the MIDI Save As');
    if (replace) {
      await guest.clickCss(replace.x, replace.y);
      await waitUntil(async () => (await table())?.top.some((w) => w.cls === 'TWAVRenderForm') === true, 10000, 300);
    }

    // the render form's Start: its child caption when the build exposes one, else the place at the form's lower right corner (as file/export-mp3). The form's place must be
    // the same on two reads, so that Start is not pressed while the form is still being laid out
    let formAt = null;
    const startButton = async () => {
      const t = await table();
      const form = t?.top.find((w) => w.cls === 'TWAVRenderForm');
      if (!form) return null;
      const at = `${form.x},${form.y},${form.w},${form.h}`;
      const settled = at === formAt;
      formAt = at;
      if (!settled) return null;
      const start = childrenReport(t, form.lid).find((c) => c.vis && c.rect && /^start$/i.test(c.text));
      if (!start) return { x: form.x + form.w - 38, y: form.y + form.h - 24 };
      const [x, y, w, h] = start.rect;
      return { x: x + w / 2, y: y + h / 2 };
    };
    let at = null;
    if (!(await waitUntil(async () => {
      if (await closeBox()) return stray !== null;
      return (at = await startButton()) !== null;
    }, 15000, 300))) {
      return fail('MIDI render form did not open after Save As');
    }
    if (stray !== null) return fail('an unexpected box came up before the MIDI render');
    await guest.click(at.x, at.y);

    // the engine writes the file once the Warning box (if it comes up) is closed
    let file = null;
    await waitUntil(async () => {
      if (await closeBox()) return stray !== null;
      file = (await savedFiles(guest)).find((f) => f.name === name && f.size > 0 && f.opfsPath) ?? null;
      return file !== null;
    }, 40000, 500);
    if (stray !== null) return fail('an unexpected box came up in the MIDI export');
    if (!file) return fail(`MIDI render did not write a non-empty file to OPFS (Save As requested ${name})`);
    const bytes = await readSavedBytes(guest, file);
    if (bytes?.length !== file.size) return fail('The MIDI file could not be read back from OPFS at the reported size');
    const smf = smfFacts(bytes);
    const warned = `Warning boxes closed by Enter: ${warnings}${warningText ? ` (${warningText.slice(0, 200)})` : ''}`;
    return {
      ok: smf.ok,
      engineState: (await guest.state())?.state ?? null,
      notes: smf.ok
        ? [`the file ${file.name} is an SMF of ${bytes.length} bytes (format ${smf.format}, ${smf.tracks} track(s), ${smf.notes} note-on(s), a tempo); ${warned}`]
        : [`the written file ${file.name} (${bytes.length} bytes, ${bytes.subarray(0, 14).toString('hex')}...) is not an SMF file: ${smf.reason}; ${warned}`],
      results: { bytes: bytes.length, name: file.name },
    };
  },
});
