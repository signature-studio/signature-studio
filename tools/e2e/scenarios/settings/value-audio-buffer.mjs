// Audio > Input / output: the Buffer length control is painted inside a panel, not a window-table entry of its own.
// The output device items are chosen in turn; the first item that adds a visible panel of the list's width is the one that shows the Buffer length control.
// The row numbers and the panel's size are read from the window table, not fixed here. The change is the picture of that panel before and after the drag.
// The drag runs along the middle row of that panel, from its middle to its right end (the panel's rectangle from the window table, 12 steps); the thumb is not located from the picture, and the change check decides.
// Each step waits for its result (waitFor, up to a few seconds) rather than for a fixed time: a device switch takes longer on a slower runner (Issue #2799).
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { waitFor } from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';
import { engineState, goTab, inPanel, itemPlace, onePopup, panelOnPage, SETTINGS_W1, withSettings } from '../../lib/settings.mjs';

export default defineScenario({
  id: 'settings/value-audio-buffer',
  covers: ['settings/value/audio-buffer'],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run(ctx) {
    const { guest } = ctx;
    return withSettings(ctx, async (s) => {
      const sheet = await goTab(guest, 'Audio');
      const pn = sheet === null ? null : await panelOnPage(guest, 'Audio', /^Input \/ output/, s);
      if (!pn) return { ok: false, notes: ['Audio > Input / output was not shown'] };
      const pos = (x, y) => inPanel(pn.panel.rect, pn.w, x, y);
      const device = pos(100, 40);
      const park = await guest.pointAt(pn.w.x + pn.w.w - 4, pn.w.y + pn.w.h - 4);
      await guest.move(park);
      const visibleBefore = new Set(subtree(pn.t, pn.panel.lid).filter((c) => c.vis).map((c) => c.lid));
      const openList = async () => {
        await guest.click(device.x, device.y);
        return waitFor(async () => onePopup(await s.popups()), 4000);
      };
      const bufferPanelOf = (t) => subtree(t, pn.panel.lid)
        .find((c) => c.vis && !visibleBefore.has(c.lid) && c.cls === 'TVectorPanel' && c.w === pn.panel.rect.w) ?? null;
      const closeIfOpen = async () => {
        if ((await s.popups()).length) {
          await s.escape();
          await sleep(300);
        }
      };

      let pop = await openList();
      if (guest.shots && pop) await guest.shot(`${guest.shots}/popup.png`);
      if (!pop) return { ok: false, notes: ['the Output device list did not open (one popup)'] };
      const rows = Math.round(pop.h / (19.5 * pn.w.h / SETTINGS_W1.h));
      const tried = [];
      let chosen = -1;
      let buffer = null;
      for (let k = 0; k < rows && buffer === null; k++) {
        if (pop === null) pop = await openList();
        if (!pop) break;
        const at = itemPlace(pop, k, rows);
        await guest.click(at.x, at.y);
        tried.push(k + 1);
        buffer = await waitFor(async () => bufferPanelOf(await windowTable(guest)), 6000);
        if (buffer !== null) chosen = k;
        await closeIfOpen();
        pop = null;
      }
      if (buffer === null) {
        return { ok: false, engineState: await engineState(guest), notes: [`no output device of the ${rows} items adds a Buffer length panel (tried items ${tried.join(', ')}); a panel already visible before the first choice is not counted`] };
      }
      const r = absoluteRect(await windowTable(guest), buffer.lid);
      const from = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
      const to = { x: r.x + r.w - 4, y: from.y };
      await guest.move(park);
      await sleep(400);
      const before = await pixelHashRegion(guest, r);
      await guest.drag(from, to, 12);
      await guest.move(park);
      const changed = (await waitFor(async () => (await pixelHashRegion(guest, r)) !== before, 4000)) !== null;
      if (guest.shots) await guest.shot(`${guest.shots}/dragged.png`);

      // Restore the output device that hides the panel (the first one in list order), so that the scenario leaves no buffer length control open.
      let restored = false;
      for (let k = 0; k < rows && !restored; k++) {
        const list = await openList();
        if (!list) break;
        const at = itemPlace(list, k, rows);
        await guest.click(at.x, at.y);
        await guest.move(park);
        restored = (await waitFor(async () => !subtree(await windowTable(guest), pn.panel.lid).some((c) => c.lid === buffer.lid && c.vis), 6000)) !== null;
        await closeIfOpen();
      }
      if (guest.shots) await guest.shot(`${guest.shots}/restored.png`);
      const state = await engineState(guest);
      return {
        ok: changed && restored && state === 'engine-idle' && (await s.popups()).length === 0 && (await s.others()).length === 0,
        engineState: state,
        notes: [`Audio > Input / output: item ${chosen + 1} of ${rows} (tried ${tried.join(', ')}) shows the buffer panel ${r.w}x${r.h} at ${r.x},${r.y}; drag from ${from.x},${from.y} to ${to.x},${to.y} (guest px); the panel's picture changed ${changed}; the device that hides it restored ${restored}`],
      };
    });
  },
});
