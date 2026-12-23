// Backup has no separate toggle (Issue #2799): the Autosave list holds the on/off states, Never (off) and Rarely (on). The list is chosen in turn as
// Never, Rarely, Never; the Backup panel's picture is compared after each choice. The start value is not read, so the check is the change and the return.
import { defineScenario } from '../../lib/scenario.mjs';
import { picture, pixelHashRegion } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { engineState, goTab, itemPlace, onePopup, panelOnPage, SETTINGS_W1, withSettings } from '../../lib/settings.mjs';
// backgroundOf, framesIn and inset are the diagnostic's rules (diag-value-controls-places.mjs, also used by value-autosave-interval.mjs): a change there changes this scenario.
import { backgroundOf, framesIn, inset } from './diag-value-controls-places.mjs';

export default defineScenario({
  id: 'settings/value-backup-enabled',
  covers: ['settings/value/backup-enabled'],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run(ctx) {
    const { guest } = ctx;
    return withSettings(ctx, async (s) => {
      const sheet = await goTab(guest, 'File');
      const pn = sheet === null ? null : await panelOnPage(guest, 'File', 'Backup', s);
      if (!pn) return { ok: false, notes: ['File > Backup was not shown'] };
      // The operation box is the topmost frame in the Backup panel's picture (the rule of settings/diag-value-controls-places); its centre is pressed. No frame, no press.
      const pic = await picture(guest);
      const area = inset(pn.panel.rect, 3);
      const box = framesIn(pic, area, backgroundOf(pic, area), pn.w.w / SETTINGS_W1.w, pn.w.h / SETTINGS_W1.h)[0] ?? null;
      if (!box) return { ok: false, notes: ['File > Backup: no operation box (a frame) found in the Backup panel picture'] };
      const control = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      const pick = async (i) => {
        await guest.click(control.x, control.y);
        await sleep(900);
        const pop = onePopup(await s.popups());
        if (!pop || Math.round(pop.h / (19.5 * pn.w.h / SETTINGS_W1.h)) !== 6) return null;
        const at = itemPlace(pop, i, 6);
        await guest.click(at.x, at.y);
        await guest.move(await guest.pointAt(pn.panel.rect.x + 5, pn.panel.rect.y + 5));
        await sleep(700);
        return (await s.popups()).length === 0 ? pixelHashRegion(guest, pn.panel.rect) : null;
      };
      const off = await pick(0);
      const on = off !== null ? await pick(1) : null;
      const offAgain = on !== null ? await pick(0) : null;
      const state = await engineState(guest);
      const changed = off !== null && on !== null && off !== on;
      const restored = off !== null && offAgain === off;
      return {
        ok: changed && restored && state === 'engine-idle',
        engineState: state,
        notes: [`File > Backup > Autosave box ${box.x},${box.y} ${box.w}x${box.h} (guest px, from the picture): Never → Rarely → Never; Backup panel picture changed after Rarely ${changed}; the second Never matched the first ${restored}`],
      };
    });
  },
});
