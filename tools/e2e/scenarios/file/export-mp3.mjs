// File > Export > MP3 file: accept Save As, start the engine's render, and read the resulting MP3 from OPFS.
import { defineScenario } from '../../lib/scenario.mjs';
import { childrenReport, kickStep, waitUntil } from '../../lib/audio.mjs';
import { menuPath, waitTable } from '../../lib/common.mjs';
import { readSavedBytes } from '../../lib/file.mjs';

const saveButton = `(() => {
  const button = document.querySelector('#filedlg[data-select="1"] .fx-window[data-mode="save"] #fx-ok');
  const r = button?.getBoundingClientRect();
  return button && !button.disabled && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;

export default defineScenario({
  id: 'file/export-mp3',
  covers: ['file/export/mp3'],
  // Render a clip in the default project on a fresh page. File > New instead
  // opens the trial's shop during shared-page setup, unrelated to MP3 export.
  ownPage: true,
  expectFail: null,
  async run({ guest }) {
    const fail = async (note) => ({
      ok: false, engineState: (await guest.state())?.state ?? null, notes: [note], results: { bytes: 0, name: null },
    });
    const step = kickStep(1);
    await guest.click(step.x, step.y);
    await menuPath(guest, ['File', '#9', '#1']);

    let save;
    if (!(await waitUntil(async () => (save = await guest.ev(saveButton)), 10000))) {
      return fail('MP3 Save As did not open');
    }
    const request = await guest.ev('window.__app.fileDlg.requests.at(-1)');
    const name = request?.request?.fileName;
    if (!request?.save || !/\.mp3$/i.test(name)) return fail('Save As did not request an MP3 filename');
    await guest.clickCss(save.x, save.y);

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
    const saved = `window.__app.saved.find((f) => f.name === ${JSON.stringify(name)} && f.size > 0 && f.opfsPath) ?? null`;
    if (!(await waitUntil(async () => (file = await guest.ev(saved)), 40000, 500))) {
      return fail('MP3 render did not write a non-empty file to OPFS');
    }
    const bytes = await readSavedBytes(guest, file);
    if (bytes?.length !== file.size) return fail('The MP3 could not be read back from OPFS at the reported size');
    return { ok: true, engineState: (await guest.state())?.state ?? null, results: { bytes: bytes.length, name: file.name } };
  },
});
