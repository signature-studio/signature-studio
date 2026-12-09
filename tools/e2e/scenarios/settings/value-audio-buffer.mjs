// settings/audio-buffer: settings/value/audio-buffer (Audio > Input / output, Buffer length). The driver is picked first (row 4 of the 6 rows of the output device list,
// its headers included, where the Buffer length slider is drawn); the knob is dragged to the right, and the label's pixels are compared before and after.
// The driver and the label after a reload are noted (not gated).
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { engineState, goTab, inPanel, panelOnPage, pickSettingsItem, settingsValueHash, withSettings } from '../../lib/settings.mjs';

const INPUT_OUTPUT = /^Input \/ output/;
const DEVICE = { x: 14, y: 32, w: 320, h: 15 };
const DEVICE_LIST = { dx: 100, dy: 40, row: 3, rows: 6 };
const BUFFER_LENGTH = { x: 10, y: 152, w: 170, h: 18 };
const KNOB = { x: 16, y: 183 };
const KNOB_TO = { x: 165, y: 183 };

async function audioPanel(guest, s) {
  const sheet = await goTab(guest, 'Audio');
  return sheet !== null ? panelOnPage(guest, 'Audio', INPUT_OUTPUT, s) : null;
}

export default defineScenario({
  id: 'settings/audio-buffer',
  covers: ['settings/value/audio-buffer'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run(ctx) {
    return withSettings(ctx, async (s) => {
      const { guest } = ctx;
      const panel = await audioPanel(guest, s);
      if (!panel) throw new Error('Audio > Input / output panel did not open');

      const device0 = await settingsValueHash(guest, panel, DEVICE);
      await pickSettingsItem(guest, s, panel, DEVICE_LIST.dx, DEVICE_LIST.dy, DEVICE_LIST.row, DEVICE_LIST.rows);
      const device1 = await settingsValueHash(guest, panel, DEVICE);
      if (device1 === device0) throw new Error('choosing Primary Sound Driver did not change the output device text');

      const before = await settingsValueHash(guest, panel, BUFFER_LENGTH);
      const p = panel.panel.rect;
      await guest.drag(inPanel(p, panel.w, KNOB.x, KNOB.y), inPanel(p, panel.w, KNOB_TO.x, KNOB_TO.y));
      await sleep(800);
      const after = await settingsValueHash(guest, panel, BUFFER_LENGTH);
      const changed = after !== before;
      const state = await engineState(guest);

      await s.reopen();
      const reloaded = await audioPanel(guest, s);
      const driverKept = reloaded ? (await settingsValueHash(guest, reloaded, DEVICE)) === device1 : null;
      const kept = reloaded ? (await settingsValueHash(guest, reloaded, BUFFER_LENGTH)) === after : null;
      const reloadedState = await engineState(guest);
      return {
        ok: changed && state === 'engine-idle' && reloadedState === 'engine-idle',
        engineState: reloadedState,
        notes: [`Dragging the Buffer length knob changed the label: ${changed}; after reload, driver kept: ${driverKept ?? 'unavailable'}, label kept: ${kept ?? 'unavailable'} (not gated)`],
        results: { changed, driverKept, keptAfterReload: kept },
      };
    });
  },
});
