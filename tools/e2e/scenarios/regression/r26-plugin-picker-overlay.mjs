import { engineLines, POPUP, result, startDefault, table, traceOn } from './common.mjs';
import { menuPath, openLids, waitGone, waitTable } from '../../lib/common.mjs';
import { mixerInsert } from '../../lib/windows.mjs';
import { mixerRect, openSlotPicker, SLOT1 } from '../../lib/plugins.mjs';

const picker = (guest) => guest.findWindow((w) => w.cls === 'TPlugListForm');
const opened = (guest) => guest.waitFor(() => picker(guest), 5000, 'Plugin Picker opens');
const closed = (guest) => guest.waitFor(async () => !(await picker(guest)), 10000, 'Plugin Picker closes');

// Issue #1849, the Mixer FX slot route. Insert 1's Slot 1 opens its drop-down (POPUP), which Escape closes; its More plugins... (lib/mixer.mjs chooseEffect) opens the
// effect chooser (TPluginListForm "Select effect plugin"), which Escape closes too. Then Insert 2 is selected and F8 opens the plugin list in the Mixer context
// (TPlugListForm, as lib/mixer.mjs listRoute), which Escape must close. Escape is sent with no focusDesktop first.
async function mixerSlotRoute(guest) {
  const first = await openSlotPicker(guest);
  if (!first.pop) return { ok: false, notes: [`Mixer Slot 1 opened no drop-down: ${first.error}`] };
  await guest.escape();
  const dropClosed = await waitGone(guest, [first.pop.lid], 5000);
  const r = await mixerRect(guest);
  if (!r) return { ok: false, notes: ['the Mixer is not shown after the drop-down closed'] };
  const sx = r.x + Math.round(SLOT1.fx * r.w), sy = r.y + Math.round(SLOT1.fy * r.h);
  const base = await openLids(guest);
  await guest.click(sx, sy);
  const drop = await waitTable(guest, async (t) => t.top.find((w) => w.cls === POPUP && !base.has(w.lid)), 5000);
  if (!drop) return { ok: false, notes: [`Mixer Slot 1 did not reopen the drop-down (the first closed on Escape ${dropClosed})`] };
  const baseDrop = await openLids(guest);
  await guest.click(drop.x + 58, drop.y + 10);
  const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPluginListForm' && w.title === 'Select effect plugin' && !baseDrop.has(w.lid)), 5000);
  if (!chooser) return { ok: false, notes: [`More plugins... opened no effect chooser (the drop-down closed on Escape ${dropClosed})`] };
  await guest.escape();
  const chooserClosed = await waitGone(guest, [chooser.lid], 5000);
  await mixerInsert(guest, 1);
  const baseList = await openLids(guest);
  await guest.key('F8', 'F8', 0x77);
  const list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPlugListForm' && !baseList.has(w.lid)), 5000);
  if (!list) return { ok: false, notes: ['F8 with Insert 2 selected opened no TPlugListForm in the Mixer context'] };
  await guest.escape();
  const listClosed = await waitGone(guest, [list.lid], 5000);
  return {
    ok: dropClosed && chooserClosed && listClosed,
    notes: [`Mixer Slot 1 drop-down closed on Escape ${dropClosed}; More plugins... effect chooser closed on Escape ${chooserClosed}; Insert 2 F8 TPlugListForm closed on Escape ${listClosed}`],
  };
}

export default {
  name: 'plugin-picker-overlay',
  report: 'R26',
  displays: ['4k-dpr1', '4k-dpr2'],
  expect: 'Escape dismisses the Plugin Picker (F8, the menu bar View > #6, after WebView2 occlusion), the Mixer FX slot drop-down, the effect chooser and the Mixer-context plugin list (F8 with Insert 2 selected); a double click with 2 CSS px of travel inserts a plugin',
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const { notes } = start;
    await guest.focusDesktop();
    await guest.key('F8', 'F8', 0x77);
    if (!(await opened(guest))) return result(false, (await guest.state())?.state, [...notes, 'F8 did not open the picker']);
    // Put focus on the bare body as after a user focus change, so the focusout timer does not restore it before Escape.
    const bodyFocused = await guest.ev(`(() => {
      const desktop = document.getElementById('desktop');
      desktop.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', bubbles: true }));
      desktop.blur();
      return document.activeElement === document.body;
    })()`);
    await guest.escape();
    const escapeClosed = await closed(guest);
    notes.push(`Escape with body focus: focused=${bodyFocused}, closed=${!!escapeClosed}`);
    if (!bodyFocused || !escapeClosed) return result(false, (await guest.state())?.state, notes);

    // The toolbar route (the top bar's View plugpicker, features/topbar.tsv topbar/click/view-plugpicker) is not covered here: a deviation from Issue #1849 item 2, because its part
    // cannot be located. The window table gives the top bar's parts by class with no titles (pm-work/findings/topbar-parts-1311.md 1 and 5), so the place of the View plugpicker part
    // is not read at run time. At 4k-dpr1 a left click on 20 of the top bar's parts (TWPControl, TQuickControlBar, TQuickEditToolBar, TQuickEditToolbarPanel, TNewMenu) opened no
    // TPlugListForm (features/topbar.tsv topbar/launch/plugin-list; the parts are not listed one by one). The menu bar's launch path (View > #6, the same window as F8:
    // scenarios/menus/_generate.mjs) is checked instead. Escape is sent with no focusDesktop first.
    const barPicker = await menuPath(guest, ['View', '#6']).then(() => opened(guest));
    if (!barPicker) return result(false, (await guest.state())?.state, [...notes, 'View > #6 (menu bar) opened no Plugin Picker']);
    await guest.escape();
    const barClosed = await closed(guest);
    notes.push(`View > #6 (menu bar): picker opened, closed on Escape ${!!barClosed}`);
    if (!barClosed) return result(false, (await guest.state())?.state, notes);

    await traceOn(guest);
    const faceId = await guest.waitFor(() => guest.ev(`(() => {
      const frame = [...document.querySelectorAll('iframe[data-ss-webview2]')].find(f =>
        f.getClientRects().length && getComputedStyle(f).visibility === 'visible');
      if (!frame) return null;
      frame.contentWindow.focus();
      if (document.activeElement !== frame) return null;
      // Open the guest overlay without the browser transferring focus out of the iframe first.
      const desktop = document.getElementById('desktop');
      for (const type of ['keydown', 'keyup']) desktop.dispatchEvent(new KeyboardEvent(type, { code: 'F8', key: 'F8' }));
      return frame.getAttribute('data-ss-webview2-id');
    })()`), 6000, 'WebView2 takes focus');
    const webViewPicker = faceId && await opened(guest);
    const restored = webViewPicker && await guest.waitFor(() => guest.ev(`document.activeElement?.id === 'desktop' &&
      [...document.querySelectorAll('iframe[data-ss-webview2]')].some(f => f.getAttribute('data-ss-webview2-id') === ${JSON.stringify(faceId)} && f.style.visibility === 'hidden' && f.style.pointerEvents === 'none')`), 5000, 'WebView2 is occluded and returns focus');
    if (webViewPicker) await guest.escape();
    const webViewClosed = webViewPicker && await closed(guest);
    notes.push(`Escape after WebView2: iframe=${faceId}, desktop restored=${!!restored}, closed=${!!webViewClosed}`);
    if (!restored || !webViewClosed) return result(false, (await guest.state())?.state, notes);

    const mixer = await mixerSlotRoute(guest);
    notes.push(...mixer.notes);
    if (!mixer.ok) return result(false, (await guest.state())?.state, notes);

    const before = new Set((await table(guest)).map((w) => w.lid));
    await guest.key('F8', 'F8', 0x77);
    const w = await opened(guest);
    if (!w) return result(false, (await guest.state())?.state, [...notes, 'F8 did not reopen the picker']);
    const k = await guest.guestPerCss();
    // In the default 4K layout the first Generators tile is 3x Osc. The first tile row lies at guest y 1014 at DPR 1 (the row of
    // Fruity Balance at list.y + 1014 in lib/mixer.mjs, the same picker on the same desk). At DPR 2 the generators wrap, so the first row is
    // higher (0.404 of the picker height). Do not click the empty seam between Generators and Effects.
    const x = w.x + 82 * k;
    const y = w.y + (k === 2 ? Math.round(w.h * 0.404) : 1014);
    const a = await guest.pointAt(x, y);
    const b = { ...a, x: a.x + 2 };
    const lineBase = (await engineLines(guest)).length;
    const mouse = (c, type, clickCount) => guest.send('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount, pointerType: 'mouse' });
    await guest.move(a);
    // The events go out in order without waiting for each answer: at a low frame rate each answer waits for a frame, which would stretch the two presses past 500 ms.
    await Promise.all([
      mouse(a, 'mousePressed', 1),
      mouse(a, 'mouseReleased', 1),
      guest.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y, button: 'none', buttons: 0, pointerType: 'mouse' }),
      mouse(b, 'mousePressed', 2),
      mouse(b, 'mouseReleased', 2),
    ]);
    const pickerClosed = await closed(guest);
    const pattern = new RegExp(`input: button down lid=${w.lid} cls=TPlugListForm .* msg=(0x[0-9a-f]+) dpi=(\\d+) ticks=(\\d+)$`);
    const presses = (await engineLines(guest)).map((line) => pattern.exec(line)).filter(Boolean);
    const [first, second] = presses;
    const elapsedMs = first && second ? (Number(second[3]) - Number(first[3])) / 10_000 : null;
    const doubleClick = first?.[1] === '0x201' && second?.[1] === '0x203' &&
      Number(second[2]) === 96 * k && elapsedMs !== null && elapsedMs >= 0 && elapsedMs <= 500;
    await guest.ev('window.__app.windowApiTrace(false)');
    // The 3x Osc editor that opens with the insert is the proof of insertion, not just of the overlay going away.
    const inserted = await guest.waitFor(async () => (await table(guest)).find((win) => !before.has(win.lid) && win.vis && win.cls === 'TPluginForm' && /3x Osc/i.test(win.text)), 10000, '3x Osc editor opens');
    const still = await picker(guest);
    notes.push(`2 CSS px (${2 * k} guest px) at ${x},${y}: ${doubleClick ? 'WM_LBUTTONDBLCLK' : 'no double click'}, guest delta=${elapsedMs} ms; inserted=${inserted?.text ?? 'no'}, closed=${!!pickerClosed}, picker ${still ? 'still listed' : 'not listed'}`);
    if (!doubleClick) {
      const d = await guest.desk();
      const gx = Math.floor(((b.x - d.x) * d.gw) / d.w), gy = Math.floor(((b.y - d.y) * d.gh) / d.h);
      const under = (await guest.windows()).filter((q) => q.w > 0 && gx >= q.x && gx < q.x + q.w && gy >= q.y && gy < q.y + q.h);
      notes.push(`second press at guest ${gx},${gy} under (table order): ${under.map((q) => `lid ${q.lid} ${q.cls}`).join('; ') || 'nothing'}`);
      notes.push(...(await engineLines(guest)).slice(lineBase).filter((line) => /(hit|input): /.test(line)).slice(0, 16));
    }
    const state = (await guest.state())?.state;
    return result(doubleClick && !!inserted && !!pickerClosed, state, notes);
  },
};
