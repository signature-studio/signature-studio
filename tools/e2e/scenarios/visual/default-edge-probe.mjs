// Record the default Settings window's edges without judging their sharpness.
import { closeNew } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { parseWindows } from '../../lib/guest.mjs';
import { decodePicture } from '../../lib/picture.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

function bandNotes(windows, { x, y, w }) {
  const bandTop = y - 6;
  const sampleX = Math.round(x + w / 2);
  const label = `top outer band (y ${bandTop} to ${y - 1}; sampled column x ${sampleX})`;
  // The compositor's window description is already in bottom-to-top drawing order.
  const notes = windows.flatMap((win, i) => {
    if (win.x >= x + w || win.x + win.w <= x || win.y >= y || win.y + win.h <= bandTop) return [];
    const atSample = win.x <= sampleX && sampleX < win.x + win.w;
    return [`${label}: owner lid ${win.lid} ${win.cls} ${JSON.stringify(win.title)}, rect (${win.x}, ${win.y}, ${win.w}, ${win.h}), drawn ${i + 1} of ${windows.length} (1 = bottom), crosses sampled column: ${atSample ? 'yes' : 'no'}`];
  });
  return notes.length ? notes : [`${label}: 帯と重なる窓は無い（デスクまたは合成の背景）`];
}

export default defineScenario({
  id: 'visual/default-edge-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run(ctx) {
    const { guest } = ctx;
    const notes = [];
    try {
      await ensure(ctx);
      const { rect, cls, base } = await openWindow(guest, 'tmidiform');
      try {
        await sleep(1500);
        // Take the pixels and drawing order from the same peek, without recomposing the desktop.
        const dump = await guest.ev('window.__app.deskDumpBase64(true)');
        const pic = decodePicture(dump);
        const windows = parseWindows(dump.windows);
        if (!windows.some((win) => win.cls === cls && win.x === rect.x && win.y === rect.y && win.w === rect.w && win.h === rect.h)) {
          throw new Error(`${cls} not found at ${JSON.stringify(rect)} in the sampled window table`);
        }
        notes.push(`Default ${cls} ${JSON.stringify(rect)}`);
        for (const [side, { measured, contrast, frame, band, sharp }] of Object.entries(edgeReadings(pic, rect).sides)) {
          notes.push(measured ? `${side}: contrast ${contrast}, frame ${frame}, band ${band}, sharp ${sharp}` : `${side}: not measured (profile outside picture)`);
        }
        const top = sideProfile(pic, rect, 'top');
        notes.push(top ? `top luminance (outside to inside): [${top.join(', ')}]` : 'top luminance: not measured (profile outside picture)');
        notes.push(...bandNotes(windows, rect));
      } finally {
        await closeNew(guest, base);
      }
    } catch (err) {
      notes.push(`default edge probe: ${String(err?.message ?? err).slice(0, 300)}`);
    }
    return { ok: true, notes };
  },
});
