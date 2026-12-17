// page/canvas-fills-after-reset: after File > New (Ctrl+N modal cancelled per Issue #1531 to avoid opening the TInAppShopForm web overlay) the canvas still fills the window and the engine is idle.
import { defineScenario } from '../../lib/scenario.mjs';
import { resetProject } from '../../lib/common.mjs';
import { deskInfo } from '../../lib/page.mjs';

export default defineScenario({
  id: 'page/canvas-fills-after-reset',
  covers: ['page/canvas/fills-window'],
  async run({ guest, page }) {
    const reset = await resetProject(guest, { newProject: false });
    const d = await deskInfo(page);
    const c = d.canvas;
    const ok = reset.form === true && c !== null && Math.abs(c.cssW - d.inner[0]) <= 1 && Math.abs(c.cssH - d.inner[1]) <= 1 && d.state === 'engine-idle';
    return { ok, engineState: d.state, notes: [`after File > New (form ${reset.form}, left open: ${reset.left.length}); window ${d.inner[0]}x${d.inner[1]}, canvas ${c ? `${c.cssW.toFixed(1)}x${c.cssH.toFixed(1)}` : 'none'} CSS px`], results: { form: reset.form, left: reset.left.length } };
  },
});
