// file/z-persist-saved-project: a demo song is saved through the Save window to a chosen OPFS target (File > #5, so copyToOpfs writes the engine's output to OPFS with opfsPath),
// the engine-written .flp header/structure is verified against the source demo, and the page is reloaded: the engine returns to idle with its main form and the saved project's name in guest memory (features/file.tsv).
import fs from 'node:fs';
import { defineScenario } from '../../lib/scenario.mjs';
import { menuPath } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { clickElement, dataPath, dialogState, inspectFlpBuffer, openDataFile, readProjectSnapshot, verifyReloadedProject, writtenCase } from '../../lib/file.mjs';

export default defineScenario({
  id: 'file/z-persist-saved-project',
  covers: ['file/persist/saved-project'],
  expectFail: 'new',
  async run(ctx) {
    const { guest, repo } = ctx;
    const demo = dataPath(repo, 'Data\\Demo projects\\NewStuff.flp');
    const op = await openDataFile(ctx, demo);
    if (!op.opened) return { ok: false, engineState: op.state, notes: [`the demo did not open (state ${op.state})`] };
    const sourceFlp = fs.existsSync(demo)
      ? inspectFlpBuffer(fs.readFileSync(demo))
      : { valid: false, reason: `missing source demo ${demo}` };
    const before = await readProjectSnapshot(guest, { flp: sourceFlp });
    const name = `persist-save-${Date.now() % 1000000}.flp`;
    const w = await writtenCase(ctx, async () => {
      const id = await menuPath(guest, ['File', '#5']);
      let shown = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if ((await dialogState(guest)).open) { shown = true; break; }
        await sleep(300);
      }
      if (!shown) throw new Error(`${id}: no Save window`);
      await ctx.page.evaluate((targetName) => {
        const i = document.getElementById('fx-filename');
        if (!i) return false;
        i.value = targetName;
        i.dispatchEvent(new Event('input'));
        return true;
      }, name);
      await clickElement(guest, '#fx-ok');
      return id;
    }, '.flp');
    if (!w.ok) return { ok: false, engineState: w.state, notes: [`the save did not write: ${w.notes[0]}`] };
    const saved = w.saved.find((f) => f.name === name) ?? w.file;
    const v = await verifyReloadedProject(ctx, saved, before, { requireStructureComparison: true });
    return {
      ok: v.ok,
      engineState: v.state,
      notes: v.notes,
      results: { bytes: v.flp.size, flpValid: v.flp.valid, channels: v.flp.channels, plugins: v.flp.plugins.length, noteBytes: v.flp.noteBytes },
    };
  },
});
