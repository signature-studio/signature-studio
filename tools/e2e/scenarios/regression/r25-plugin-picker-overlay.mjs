import { engineLines, POPUP, result, startDefault, table, traceOn } from './common.mjs';
import { openLids, waitGone, waitTable } from '../../lib/common.mjs';
import { mixerRect, openSlotPicker, SLOT1 } from '../../lib/plugins.mjs';

const picker = (guest) => guest.findWindow((w) => w.cls === 'TPlugListForm');
const opened = (guest) => guest.waitFor(() => picker(guest), 5000, 'Plugin Picker opens');
const closed = (guest) => guest.waitFor(async () => !(await picker(guest)), 10000, 'Plugin Picker closes');

// Issue #1849, the Mixer FX slot route: Insert 1's Slot 1 opens its drop-down (POPUP), which Escape closes; the drop-down's More plugins... (lib/mixer.mjs: 58, 10)
// opens the plugin list (TPlugListForm, or the effect chooser TPluginListForm), which Escape closes too. Escape is sent with no focusDesktop first.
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
  const list = await waitTable(guest, async (t) => t.top.find((w) => (w.cls === 'TPlugListForm' || w.cls === 'TPluginListForm') && !baseDrop.has(w.lid)), 5000);
  if (!list) return { ok: false, notes: [`More plugins... opened no plugin list (the drop-down closed on Escape ${dropClosed})`] };
  await guest.escape();
  const listClosed = await waitGone(guest, [list.lid], 5000);
  return {
    ok: dropClosed && listClosed,
    notes: [`Mixer Slot 1 drop-down closed on Escape ${dropClosed}; More plugins... opened ${list.cls} "${list.title}", closed on Escape ${listClosed}`],
  };
}

export default {
  name: 'plugin-picker-overlay',
  report: 'R25',
  displays: ['4k-dpr1', '4k-dpr2'],
  expect: 'Escape dismisses the Plugin Picker (F8, after WebView2 occlusion) and the Mixer FX slot drop-down and plugin list; a double click with 2 CSS px of travel inserts a plugin',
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
    // The two presses go out back to back: at a low frame rate each CDP call waits for the page, and the guest's own 500 ms window must still hold.
    const mouse = (c, type, clickCount) => guest.send('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount, pointerType: 'mouse' });
    await guest.move(a);
    await mouse(a, 'mousePressed', 1);
    await mouse(a, 'mouseReleased', 1);
    await mouse(b, 'mousePressed', 2);
    await mouse(b, 'mouseReleased', 2);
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
      notes.push(...(await engineLines(guest)).slice(lineBase).filter((line) => /^(hit|input): /.test(line)).slice(0, 16));
    }
    const state = (await guest.state())?.state;
    return result(doubleClick && !!inserted && !!pickerClosed, state, notes);
  },
};
