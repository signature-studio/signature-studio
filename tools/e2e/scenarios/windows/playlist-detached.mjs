// The Playlist's own Detached menu item moves its live view off the desktop; the same item works in the browser window.
// The browser window is a Document Picture-in-Picture window when the browser has that API, else a popup. Playwright sees a popup as a page; it cannot click in a Picture-in-Picture window,
// so that window is read and closed through the page's window.documentPictureInPicture.
import { defineScenario } from '../../lib/scenario.mjs';
import { newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass } from '../../lib/dump.mjs';
import { ensurePlaylist } from '../../lib/input.mjs';

const playlistCaption = async (guest) => {
  const table = await windowTable(guest);
  const caption = childrenOfClass(table, ['TNewCaption']).find((w) => w.vis && w.text.startsWith('Playlist'));
  return caption ? absoluteRect(table, caption.lid) : null;
};

export default defineScenario({
  id: 'windows/playlist-detached',
  covers: ['windows/op/detach'],
  displays: ['4k-dpr1'],
  async run({ guest, page }) {
    await ensurePlaylist(guest);
    const must = async (pred, ms, what) => {
      const value = await guest.waitFor(pred, ms, what);
      if (!value) throw new Error(`Timed out waiting for ${what}`);
      return value;
    };
    // the detached roots as the engine reports them (guest pixels, [w, h]); the desktop's window table does not list them
    const detachedRoots = () => guest.ev('window.__app.detachedWindows().filter((w) => w.visible).map((w) => [w.w, w.h])');
    const pipApi = await page.evaluate(() => 'documentPictureInPicture' in window);
    const pipCanvasReady = () =>
      page.evaluate(() => !!window.documentPictureInPicture?.window?.document.querySelector('body > canvas[data-detached-ready=true]'));
    const selectDetached = async () => {
      const cap = await playlistCaption(guest);
      if (!cap) throw new Error('Playlist caption is missing');
      const base = await openLids(guest);
      await guest.click(cap.x + 10, cap.y + cap.h / 2);
      const menu = await must(async () => (await newWindows(guest, base)).pops[0], 6000, 'Playlist options');
      const popup = pipApi ? null : page.waitForEvent('popup', { timeout: 12000 });
      await guest.click(menu.x + 50, menu.y + menu.h - 11);
      return { panel: popup ? await popup : null, menuHeight: menu.h };
    };

    const { panel, menuHeight } = await selectDetached();
    if (!panel) {
      await must(() => pipCanvasReady(), 12000, 'the Playlist canvas in the Picture-in-Picture window');
      await must(async () => (await detachedRoots()).length > 0, 8000, 'the detached Playlist root');
      await page.evaluate(() => window.documentPictureInPicture.window.close());
      await must(async () => {
        const table = await windowTable(guest);
        return !table.children.some((w) => w.vis && w.cls === 'TNewCaption' && w.text.startsWith('Playlist'));
      }, 8000, 'browser close delivered to the guest');
      return { ok: true, notes: ['Playlist painted in a Document Picture-in-Picture window and closed from the browser'] };
    }
    try {
      const canvas = panel.locator('body > canvas[data-detached-ready=true]');
      await canvas.waitFor({ timeout: 12000 });
      if ((await panel.locator('body > *').count()) !== 1) throw new Error('Detached content is not canvas-only');
      await panel.setViewportSize({ width: 900, height: 720 });
      const [w, h] = await panel.evaluate(() => [Math.round(innerWidth * devicePixelRatio), Math.round(innerHeight * devicePixelRatio)]);
      await must(async () => (await detachedRoots()).some(([rw, rh]) => rw === w && rh === h), 12000, `the detached Playlist root at ${w}x${h}`);
      const stillOnDesktop = (await guest.windows()).some((x) => !x.child && x.cls === 'TEventEditForm' && x.title.startsWith('Playlist'));
      if (stillOnDesktop) throw new Error('Detached Playlist is still in the desktop composition');

      const before = await canvas.screenshot();
      await panel.mouse.click(14, 15);
      // The menu's last row is Detached. It is part of this canvas, not an HTML menu.
      await must(async () => !(await canvas.screenshot()).equals(before), 5000, 'Playlist options drawn in the detached window');
      const redocked = panel.waitForEvent('close', { timeout: 12000 });
      await panel.mouse.click(50, 27 + menuHeight - 11);
      await redocked;
      await must(async () => {
        const table = await windowTable(guest);
        return table.children.some((x) => x.vis && x.cls === 'TEventEditForm' && x.text.startsWith('Playlist'));
      }, 8000, 'Playlist back as a guest child window');
    } finally {
      if (!panel.isClosed()) await panel.close();
    }

    const { panel: reopened } = await selectDetached();
    try {
      await reopened.locator('canvas[data-detached-ready=true]').waitFor({ timeout: 12000 });
      const closed = reopened.waitForEvent('close', { timeout: 12000 });
      await reopened.evaluate(() => window.close()).catch((e) => { if (!reopened.isClosed()) throw e; });
      await closed;
      await must(async () => {
        const table = await windowTable(guest);
        return !table.children.some((w) => w.vis && w.cls === 'TNewCaption' && w.text.startsWith('Playlist'));
      }, 8000, 'browser close delivered to the guest');
    } finally {
      if (!reopened.isClosed()) await reopened.close();
    }
    return { ok: true, notes: ['Playlist painted on a separate canvas, resized, re-docked, and closed from the browser'] };
  },
});
