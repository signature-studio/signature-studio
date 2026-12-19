import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { SETTINGS_W1, engineState, goTab, inPanel, itemPlace, memoryLines, onePopup, panelOnPage, withSettings } from '../../lib/settings.mjs';

const feature = 'settings/value/main-gui-scaling-system';
const scaleLine = /Main GUI scaling factor: (\d+(?:\.\d+)?) \(system set to (\d+)\s*PPI\)/;

const scenario = defineScenario({
  id: 'settings/main-gui-scaling-system',
  covers: [feature],
  displays: ['4k-dpr1', 'dpr:1.75'],
  ownPage: true,
  async run(ctx) {
    return withSettings(ctx, async (s) => {
      const { guest } = ctx;
      const sheet = await goTab(guest, 'General');
      const pn = sheet !== null && await panelOnPage(guest, 'General', /^Display/, s);
      if (!pn) throw new Error('Main GUI Scaling: no Display panel on General');
      const at = inPanel(pn.panel.rect, pn.w, 40, 40);
      await guest.click(at.x, at.y);
      await sleep(900);
      const pop = onePopup(await s.popups());
      if (!pop) throw new Error('Main GUI Scaling: no drop-down after clicking the control');
      // System is the first row in the guest's Main GUI Scaling drop-down.
      const items = Math.round(pop.h / (19.5 * pn.w.h / SETTINGS_W1.h));
      if (items < 2) throw new Error(`Main GUI Scaling: invalid drop-down geometry (${pop.h}px)`);
      const system = itemPlace(pop, 0, items);
      await guest.click(system.x, system.y);
      await sleep(900);
      if ((await s.popups()).length !== 0) throw new Error('Main GUI Scaling: drop-down did not close after selecting System');

      const restarted = await s.reopen();
      if (!restarted || (await goTab(guest, 'Debug')) === null) throw new Error('Main GUI Scaling: Debug did not open after restart');
      const { lines } = await memoryLines(guest, ['Main GUI scaling factor: ']);
      const match = scaleLine.exec(lines.join('\n'));
      const dpi = match ? Number(match[2]) : null;
      const scale = match ? Number(match[1]) : null;
      const dpr = await guest.ev('window.devicePixelRatio');
      const expectedDpi = Math.round(96 * dpr);
      const expectedScale = expectedDpi / 96;
      const size = { w: restarted.w, h: restarted.h };
      const expectedSize = { w: Math.round(SETTINGS_W1.w * expectedScale), h: Math.round(SETTINGS_W1.h * expectedScale) };
      // The guest rounds individual elements of the window to pixel boundaries.
      const sizeOk = Math.abs(size.w - expectedSize.w) <= 1 && Math.abs(size.h - expectedSize.h) <= 1;
      const state = await engineState(guest);
      return {
        ok: dpi === expectedDpi && scale === expectedScale && sizeOk && state === 'engine-idle',
        engineState: state,
        notes: [`System at DPR ${dpr}: Debug DPI ${dpi} (expected ${expectedDpi}), scale ${scale} (expected ${expectedScale}); Settings ${size.w}x${size.h} (expected ${expectedSize.w}x${expectedSize.h})`],
        results: { dpr, dpi, expectedDpi, scale, expectedScale, size, expectedSize },
      };
    }, { openFailureThrows: true });
  },
});

// The runner accepts either a scenario ID or its name in --only. Use the feature
// name for selection while retaining the area/name ID validated by defineScenario.
export default Object.freeze({ ...scenario, name: feature });
