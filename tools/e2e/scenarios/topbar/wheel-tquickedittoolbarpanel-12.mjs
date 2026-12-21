// topbar/wheel-tquickedittoolbarpanel-12: wheel notches: the picture of the part changes, on the top bar's part tquickedittoolbarpanel-12 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { tracedPartOperation } from './_part-trace.mjs';

export default defineScenario({
  id: 'topbar/wheel-tquickedittoolbarpanel-12',
  covers: ['topbar/wheel/tquickedittoolbarpanel-12', 'topbar/part/tquickedittoolbarpanel-12'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // no effect at DPR 2 in the runs of 2026-11-28 (the picture does not change, or changes with no menu; a candidate for PM triage, the cause is not confirmed: see the Issue #1509 report)
  async run({ guest }) {
    return tracedPartOperation(guest, 'tquickedittoolbarpanel-12', 'wheel');
  },
});
