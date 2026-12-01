// page/canvas-info-reports-ratio: window.__app.screen reports the device pixel ratio and guest screen size in device pixels.
import { defineScenario } from '../../lib/scenario.mjs';
import { deskInfo } from '../../lib/page.mjs';

export default defineScenario({
  id: 'page/canvas-info-reports-ratio',
  covers: ['page/canvas/info-reports-ratio'],
  async run({ page }) {
    const d = await deskInfo(page);
    const ok =
      d.screen !== null &&
      d.guest !== null &&
      d.screen.dpr === d.dpr &&
      d.guest.w > 0 &&
      d.guest.h > 0 &&
      typeof d.screen.scale === 'number' &&
      d.screen.scale > 0;
    return {
      ok,
      engineState: d.state,
      notes: [`dpr ${d.dpr} (reported ${d.screen?.dpr ?? null}), guest ${d.guest?.w}x${d.guest?.h}, scale ${d.screen?.scale ?? null}`],
      results: { dpr: d.dpr, guest: d.guest, screen: d.screen },
    };
  },
});
