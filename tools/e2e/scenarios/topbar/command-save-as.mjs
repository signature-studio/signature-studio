// topbar/command-save-as: Save as is chosen from the top bar's menu bar (its TNewMenu part: the File label, then item #5, which menus.tsv names file-5).
// The effect is the Save window: the page's Save dialog (window.__app.fileDlg) shows within 15 s. Its Cancel (#fx-close) closes it, the windows that opened are closed,
// and the engine must be idle. ok needs the dialog shown, closed by its Cancel, and the engine idle. The command is the same as file/save-as-dialog's; this scenario
// checks it through the top bar. It does not press the Command block of the upper row (its place is not known; see pm-work/findings/topbar-command-save-as-probe.md).
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, menuPath, openLids } from '../../lib/common.mjs';
import { clickElement, dataPath, dialogState, openDataFile } from '../../lib/file.mjs';
import { sleep } from '../../lib/flow.mjs';

const SHOW_MS = 15000;
const CLOSE_MS = 10000;
const STEP_MS = 300;

export default defineScenario({
  id: 'topbar/command-save-as',
  covers: ['topbar/command/save-as'],
  displays: ['4k-dpr1'],
  async run(ctx) {
    const { guest, repo } = ctx;
    const op = await openDataFile(ctx, dataPath(repo, 'Data\\Demo projects\\NewStuff.flp'));
    if (!op.opened) return { ok: false, engineState: op.state, notes: [`the demo did not open (state ${op.state})`] };
    const base = await openLids(guest);
    const id = await menuPath(guest, ['File', '#5']);
    let shown = false;
    const t0 = Date.now();
    while (Date.now() - t0 < SHOW_MS) {
      if ((await dialogState(guest)).open) {
        shown = true;
        break;
      }
      await sleep(STEP_MS);
    }
    const cancelled = shown ? await clickElement(guest, '#fx-close') : false;
    let closed = false;
    if (cancelled) {
      const t1 = Date.now();
      while (Date.now() - t1 < CLOSE_MS) {
        if (!(await dialogState(guest)).open) {
          closed = true;
          break;
        }
        await sleep(STEP_MS);
      }
    }
    await closeNew(guest, base);
    const st = await guest.state();
    return {
      ok: shown && closed && st.state === 'engine-idle',
      engineState: st.state,
      notes: [`${id}: the Save dialog shown ${shown}; Cancel pressed ${cancelled}; closed ${closed}; state ${st.state}`],
    };
  },
});
