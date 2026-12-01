// page/canvas-pointer-maps-guest: a pointer at a guest pixel maps to that guest pixel (read from window.__app.pointer, within 1 px).
import { defineScenario } from '../../lib/scenario.mjs';
import { deskInfo } from '../../lib/page.mjs';
import { sleep } from '../../lib/flow.mjs';

export default defineScenario({
  id: 'page/canvas-pointer-maps-guest',
  covers: ['page/canvas/pointer-maps-guest'],
  async run({ guest, page }) {
    const d = await deskInfo(page);
    const gx = Math.round(d.guest.w * 0.25), gy = Math.round(d.guest.h * 0.5);
    await guest.move(await guest.pointAt(gx, gy));
    await sleep(500);
    const p = await page.evaluate(() => window.__app?.pointer ?? null);
    const ok = p !== null && Math.abs(p.x - gx) <= 1 && Math.abs(p.y - gy) <= 1;
    return { ok, engineState: d.state, notes: [`pointer at guest ${gx},${gy}; window.__app.pointer reads: ${p ? `${p.x},${p.y}` : 'null'}`], results: { want: [gx, gy], read: p ? [p.x, p.y] : null } };
  },
});
