// file/project-info (Issue #1657): the project info window is Options > Project info (Options' item #8 by its Down count in this build; F11 is its key). The window
// "Settings - Project credits" (its sheets MIDI, File and Info) opens and is read from the window table; it is closed with Escape and the engine stays idle.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, menuPath, openLids, windowTable } from '../../lib/common.mjs';
import { clearMissingPlugins } from '../../lib/file.mjs';
import { sleep } from '../../lib/flow.mjs';

const TITLE = 'Project credits';
const SHEETS = ['MIDI', 'File', 'Info'];

export default defineScenario({
  id: 'file/project-info',
  covers: ['file/info/project-info'],
  async run({ guest }) {
    await clearMissingPlugins(guest);
    const base = await openLids(guest);
    await guest.focusDesktop();
    const id = await menuPath(guest, ['Options', '#8']);
    let win = null;
    const t0 = Date.now();
    while (!win && Date.now() - t0 < 15000) {
      const t = await windowTable(guest);
      win = t.top.find((w) => !base.has(w.lid) && w.title.includes(TITLE)) ?? null;
      if (!win) await sleep(300);
    }
    let sheets = [];
    if (win) {
      const t = await windowTable(guest);
      sheets = SHEETS.filter((s) => t.children.some((c) => c.parent === win.lid && c.cls === 'TVectorSheet' && c.text === s));
    }
    const left = await closeNew(guest, base);
    const { state } = await guest.state();
    return {
      ok: win !== null && sheets.length === SHEETS.length && left.length === 0 && state === 'engine-idle',
      engineState: state,
      notes: [
        `${id}: the window ${win ? `${win.cls} "${win.title}" (${win.w}x${win.h})` : 'not shown'}; its sheets ${sheets.join(', ') || 'none'} of ${SHEETS.join(', ')}`,
        `windows left open ${left.length}; state ${state}`,
      ],
      results: { window: win ? win.title : null, sheets: sheets.length, left: left.length },
    };
  },
});
