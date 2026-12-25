// Render is a native toolbar button, not a menu-bar item. The default toolbar
// preset hides it: expose only that button with the native toolbar editor.
import { kickStep } from '../../lib/audio.mjs';
import { openLids, picture, waitTable } from '../../lib/common.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { startDefault } from './common.mjs';

const POPUP = 'TQuickPopupMenuWindow';
const EDITOR = 'TQuickEditToolbarContainer';
const RENDER = 'TWAVRenderForm';
const WAIT_MS = 15000;
// Default layout at 4k-dpr1: blank upper row, then the palette's
// “Export > Wave file...” icon, dropped after the last lower-row panel.
const TOOLBAR_BLANK = { x: 1250, y: 20 };
const EXPORT_IN_EDITOR = { x: 2580, y: 117 };
const DROP = { x: 1150, y: 61 };
const EXPORT_IN_TOOLBAR = { x: 1125, y: 61 };

const SAVE_BUTTON = `(() => {
  const button = document.querySelector('#filedlg[data-select="1"] .fx-window[data-mode="save"] #fx-ok');
  const r = button?.getBoundingClientRect();
  return r && !button.disabled && r.width > 0 && r.height > 0
    ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;
const lastRequest = (guest) => guest.ev('window.__app.fileDlg.requests.at(-1)');
const topOf = (cls) => (t) => t.top.find((w) => w.cls === cls && w.w > 0 && w.h > 0);

export default {
  name: 'topbar-command-render',
  report: 'R26',
  expect: 'Clicking the toolbar Render button opens WAV Save As; accepting it opens and draws a new render window',
  displays: ['4k-dpr1'],
  covers: ['topbar/command/render'],
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return { ok: false, engineState: start.state, notes: start.notes };
    const finish = async (ok, note, results) => ({
      ok, engineState: (await guest.state())?.state ?? null, notes: [...start.notes, note], results,
    });
    const click = ({ x, y }) => guest.click(x, y);

    // Give the default empty pattern one step before opening the export flow.
    await click(kickStep(1));
    await guest.click(TOOLBAR_BLANK.x, TOOLBAR_BLANK.y, { button: 'right' });
    const popup = await waitTable(guest, async (t) => topOf(POPUP)(t), WAIT_MS);
    if (!popup) return finish(false, 'The toolbar context menu did not open');
    // Edit is the first item below the toolbar context menu's heading.
    await guest.click(popup.x + 25, popup.y + 28);
    const editor = await waitTable(guest, async (t) => topOf(EDITOR)(t), WAIT_MS);
    if (!editor) return finish(false, 'The toolbar editor did not open');
    await guest.drag(EXPORT_IN_EDITOR, DROP);
    await guest.click(editor.x + editor.w - 11, editor.y + editor.h - 15);
    const closed = await waitTable(guest, async (t) => !topOf(EDITOR)(t), WAIT_MS);
    if (!closed) return finish(false, 'The toolbar editor did not close');

    const lids = await openLids(guest);
    const previous = await lastRequest(guest);
    if (await guest.ev(SAVE_BUTTON)) return finish(false, 'Save As was already open before the Render click');
    const before = await picture(guest);
    await click(EXPORT_IN_TOOLBAR);
    const save = await guest.waitFor(() => guest.ev(SAVE_BUTTON), WAIT_MS, 'WAV Save As');
    const request = await lastRequest(guest);
    const name = request?.request?.fileName;
    if (!save || !request?.save || request.id === previous?.id || !/\.wav$/i.test(name)) {
      return finish(false, 'The toolbar Render click did not open a new WAV Save As', { name });
    }
    await guest.clickCss(save.x, save.y);
    const render = await waitTable(guest, async (t) => {
      const w = topOf(RENDER)(t);
      return w && !lids.has(w.lid) && w.title.endsWith(name) ? w : null;
    }, WAIT_MS);
    if (!render) return finish(false, 'No new WAV render window opened after Save As', { name });

    // Test the guest framebuffer within the actual dialog, not incidental
    // changes in the toolbar, animation elsewhere, or the page's Save As box.
    const minimum = Math.ceil(render.w * render.h / 4);
    let changedPixels = 0;
    const painted = await guest.waitFor(async () => {
      const after = await picture(guest);
      if (after.w !== before.w || after.h !== before.h) return false;
      changedPixels = changedCount(before, after, render);
      return changedPixels >= minimum;
    }, WAIT_MS, 'render window pixels');
    const stillOpen = await waitTable(guest, async (t) => topOf(RENDER)(t)?.lid === render.lid, 0);
    const ok = painted === true && stillOpen === true && (await guest.state())?.state === 'engine-idle';
    return finish(ok, ok ? 'Toolbar Render opened and drew the WAV render window' : 'The new render window did not remain visible with changed pixels', {
      name, render, changedPixels, minimum,
    });
  },
};
