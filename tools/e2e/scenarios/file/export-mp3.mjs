// file/export-mp3: File > Export > MP3 file (the item 1 of the sub-menu, from 0): Save As asks for a .mp3 name, the render form's Start writes the file, the page lists it
// with a size above 0, and its bytes are an MP3 (an ID3v2 tag, or an MPEG Layer III frame header).
import { defineScenario } from '../../lib/scenario.mjs';
import { childrenReport, waitUntil } from '../../lib/audio.mjs';
import { menuPath, waitTable } from '../../lib/common.mjs';
import { readSavedBytes, savedFiles } from '../../lib/file.mjs';

const saveButton = `(() => {
  const button = document.querySelector('#filedlg[data-select="1"] .fx-window[data-mode="save"] #fx-ok');
  const r = button?.getBoundingClientRect();
  return button && !button.disabled && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;

const isMp3 = (b) => b !== null && b.length >= 4 && (b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2));

// ownPage: the shared page's file area starts with File > New (resetProject in run.mjs), which opens the trial shop (Issue #1531, see DEFERRED_PROMOTED_SCENARIOS
// in lib/scenario.mjs). A page of its own opens the project instead (runFreshPage), so that shop is not opened.
export default defineScenario({
  id: 'file/export-mp3',
  covers: ['file/export/mp3'],
  expectFail: null,
  ownPage: true,
  async run({ guest }) {
    const fail = async (note) => ({
      ok: false, engineState: (await guest.state())?.state ?? null, notes: [note], results: { bytes: 0, name: null },
    });
    await menuPath(guest, ['File', '#9', '#1']);

    let save;
    if (!(await waitUntil(async () => (save = await guest.ev(saveButton)), 10000))) {
      return fail('MP3 Save As did not open');
    }
    const request = await guest.ev('window.__app.fileDlg.requests.at(-1)');
    const name = request?.request?.fileName;
    if (!request?.save || !/\.mp3$/i.test(name)) return fail('Save As did not request an MP3 filename');
    await guest.clickCss(save.x, save.y);

    // after Save As the render form (TWAVRenderForm) waits for Start, which starts the MP3 encoder
    const render = await waitTable(guest, async (table) => {
      const form = table.top.find((w) => w.cls === 'TWAVRenderForm');
      if (!form) return null;
      const start = childrenReport(table, form.lid).find((c) => c.vis && c.rect && /^start$/i.test(c.text));
      // Some builds draw Start without exposing a child caption; use its position in the render form.
      if (!start) return { x: form.x + form.w - 38, y: form.y + form.h - 24 };
      const [x, y, w, h] = start.rect;
      return { x: x + w / 2, y: y + h / 2 };
    }, 15000);
    if (!render) return fail('MP3 render form did not open after Save As');
    await guest.click(render.x, render.y);

    let file;
    const written = async () => (file = (await savedFiles(guest)).find((f) => f.name === name && f.size > 0 && f.opfsPath) ?? null);
    if (!(await waitUntil(written, 40000, 500))) {
      return fail('MP3 render did not write a non-empty file to OPFS');
    }
    const bytes = await readSavedBytes(guest, file);
    if (bytes?.length !== file.size) return fail('The MP3 could not be read back from OPFS at the reported size');
    const mp3 = isMp3(bytes);
    return {
      ok: mp3,
      engineState: (await guest.state())?.state ?? null,
      notes: mp3 ? [] : ['the written file does not start with an ID3 tag or an MPEG Layer III frame header'],
      results: { bytes: bytes.length, name: file.name },
    };
  },
});
