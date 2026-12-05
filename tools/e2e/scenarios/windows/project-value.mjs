// Locate the demo list in the window table, then check its selection highlight moves and returns.
import { defineScenario } from '../../lib/scenario.mjs';
import { done, welcomeAtStart, welcomeValue } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/project-value',
  covers: ['windows/project/value'],
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 340000,
  async run({ guest }) {
    const start = await welcomeAtStart(guest);
    if (!start.welcome) return done(false, { state: start.state }, [`no Welcome window at first idle (state ${start.state})`]);
    return welcomeValue(guest, start);
  },
});
