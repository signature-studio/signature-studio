// Read the Welcome window from the first idle's window table, before any input.
import { defineScenario } from '../../lib/scenario.mjs';
import { done, welcomeAtStart } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/project-open-start',
  covers: ['windows/project/open'],
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 340000, // page load (120 s), first idle (180 s), the Welcome wait (30 s), and the table read
  async run({ guest }) {
    const { state, welcome } = await welcomeAtStart(guest);
    return done(welcome !== null, { state, welcome }, [`first idle: ${welcome?.cls ?? 'no Welcome window'} (state ${state})`]);
  },
});
