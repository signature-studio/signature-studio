// Middle-button panning temporarily selects the palm cursor on either editor's grid.
import { createHash } from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';

// Fingerprint the RGBA pixels of the open palm visually verified in both editors at DPR 1,
// rather than the PNG encoding or just the presence of an image-set (Draw also has one).
const PALM_RGBA = 'aaa794c8f836ade6c55038de936f5e4b5e24f7c4856c75e580fe6683c8e28794';
const PALM_CSS = /^image-set\(url\("data:image\/png;base64,([A-Za-z0-9+/=]+)"\) 1x\) 11 13, default$/;

function isPalm(css) {
  const png = PALM_CSS.exec(css)?.[1];
  if (!png) return false;
  const { width, height, rgba } = decodePngRgba(Buffer.from(png, 'base64'));
  return width === 32 && height === 32 && createHash('sha256').update(rgba).digest('hex') === PALM_RGBA;
}

export default defineScenario({
  id: 'input/cursor-palm',
  covers: ['input/cursor/palm'],
  displays: ['4k-dpr1'],
  ownPage: true, // Start from the measured layout and leave the shared page's window focus alone.
  async run({ guest, page }) {
    const notes = [];
    let ok = true;
    for (const [name, show] of [['Playlist', I.ensurePlaylist], ['Piano roll', I.ensurePianoRoll]]) {
      const w = await show(guest);
      if (!w) {
        notes.push(`${name}: window not shown`);
        ok = false;
        continue;
      }
      const { x, y, w: width, h: height } = w.rect;
      // The title and the grid at one third of the width were confirmed in the 4K drawing.
      const gx = x + Math.floor(width / 3);
      const gy = y + Math.floor(height / 2);
      await guest.click(gx, y + 12);
      const before = await I.cursorAt(guest, page, gx, gy);
      const point = await guest.pointAt(gx, gy);
      const mouse = { ...point, button: 'middle', clickCount: 1, pointerType: 'mouse' };
      let held;
      try {
        await guest.send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed', buttons: 4 });
        held = await I.waitFor(async () => isPalm(await I.deskCursor(page)), 4000);
      } finally {
        await guest.send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased', buttons: 0 });
      }
      const restored = before !== null && await I.waitFor(async () => (await I.deskCursor(page)) === before, 4000);
      const entered = before !== null && !isPalm(before) && held === true;
      ok = ok && entered && restored === true;
      notes.push(`${name} grid at ${gx},${gy}: middle press shows the palm image-set ${entered}; release restores the previous cursor ${restored === true}`);
    }
    return { ok, engineState: await I.stateOf(guest), notes };
  },
});
