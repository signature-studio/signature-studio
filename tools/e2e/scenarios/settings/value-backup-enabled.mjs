// settings/backup-enabled: covers nothing (settings/value/backup-enabled stays not covered). File > Backup has no one-click on/off: the panel draws the Autosave and
// Location drop-downs and the Maximum box, and no check box (the picture, 4k DPR 1). This scenario checks the Location drop-down: one click opens one list (a list,
// not a toggle) and Escape closes it. The value text's pixels after the click are noted only. The Autosave drop-down is settings/value/autosave-interval's control (#1655).
import { defineScenario } from '../../lib/scenario.mjs';
import { engineState, goTab, inPanel, onePopup, panelOnPage, settingsValueHash, withSettings } from '../../lib/settings.mjs';
import { sleep } from '../../lib/flow.mjs';

const VALUE = { x: 14, y: 61, w: 315, h: 15 };
const LOCATION = { dx: 175, dy: 70 };

async function backupPanel(guest, s) {
  const sheet = await goTab(guest, 'File');
  return sheet !== null ? panelOnPage(guest, 'File', 'Backup', s) : null;
}

export default defineScenario({
  id: 'settings/backup-enabled',
  covers: [],
  displays: ['4k-dpr1'],
  ownPage: true,
  run(ctx) {
    return withSettings(ctx, async (s) => {
      const g = ctx.guest;
      const panel = await backupPanel(g, s);
      if (!panel) throw new Error('File > Backup panel did not open');
      const before = await settingsValueHash(g, panel, VALUE);

      const at = inPanel(panel.panel.rect, panel.w, LOCATION.dx, LOCATION.dy);
      await g.click(at.x, at.y);
      await sleep(900);
      const pops = await s.popups();
      const listed = onePopup(pops) !== null;
      await s.escape();
      await sleep(300);
      const closed = (await s.popups()).length === 0;
      const unchanged = (await settingsValueHash(g, panel, VALUE)) === before;
      const state = await engineState(g);
      const ok = listed && closed && state === 'engine-idle';
      return {
        ok,
        engineState: state,
        notes: [`File > Backup: one click on the Location drop-down opened one list ${listed}; Escape closed it ${closed}; the value text is the same after the click ${unchanged} (not gated). Not covered: settings/value/backup-enabled needs a one-click on/off, which the Backup panel does not draw`],
        results: { listed, closed, unchanged },
      };
    });
  },
});
