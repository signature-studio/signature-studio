// file/z-persist-saved-project: a demo song is saved (Ctrl+S: the page lists the written .flp), the saved .flp header/structure is verified against the source demo,
// and the page is reloaded: the reloaded engine returns to idle with its main form and the saved project's name is in the guest's memory (features/file.tsv).
import fs from 'node:fs';
import { defineScenario } from '../../lib/scenario.mjs';
import { dataPath, inspectFlpBuffer, openDataFile, readProjectSnapshot, verifyReloadedProject, writtenCase } from '../../lib/file.mjs';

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
    const w = await writtenCase(ctx, async () => {
      await guest.focusDesktop();
      await guest.ctrl('KeyS', 's', 83);
      return 'ctrl-s';
    }, '.flp');
    if (!w.ok) return { ok: false, engineState: w.state, notes: [`the save did not write: ${w.notes[0]}`] };
    const v = await verifyReloadedProject(ctx, w.file, before, { checkGuestText: true, requireStructureComparison: true });
    return {
      ok: v.ok,
      engineState: v.state,
      notes: v.notes,
      results: { bytes: v.flp.size, flpValid: v.flp.valid, channels: v.flp.channels, plugins: v.flp.plugins.length, noteBytes: v.flp.noteBytes },
    };
  },
});
