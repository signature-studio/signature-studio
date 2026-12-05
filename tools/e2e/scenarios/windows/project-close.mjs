// Press Escape once and check that the Welcome window disappears from the window table.
import { waitGone, windowTable } from '../../lib/common.mjs';
import { closeWelcome, noThanks, WELCOME } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { done, welcomeAtStart } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/project-close',
  covers: ['windows/project/close'],
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 340000,
  async run({ guest }) {
    const { state, welcome, usagePrompt } = await welcomeAtStart(guest);
    if (!welcome) return done(false, { state }, [`no Welcome window at first idle (state ${state})`]);
    if (usagePrompt) {
      await noThanks(guest);
      const shown = (await windowTable(guest)).top.some((w) => w.lid === welcome.lid && w.cls === WELCOME);
      if (!shown) return done(false, { lid: welcome.lid }, ['Welcome disappeared before Escape']);
    }
    await closeWelcome(guest, { retries: 1 });
    const closed = await waitGone(guest, [welcome.lid], 10000);
    return done(closed, { lid: welcome.lid, closed }, [`Welcome gone from the window table after Escape: ${closed}`]);
  },
});
