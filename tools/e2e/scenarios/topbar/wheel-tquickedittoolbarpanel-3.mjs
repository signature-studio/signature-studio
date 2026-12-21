// topbar/wheel-tquickedittoolbarpanel-3: wheel notches: the picture of the part changes, on the top bar's part tquickedittoolbarpanel-3 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { tracedPartOperation } from './_part-trace.mjs';

export default defineScenario({
  id: 'topbar/wheel-tquickedittoolbarpanel-3',
  covers: ['topbar/wheel/tquickedittoolbarpanel-3', 'topbar/part/tquickedittoolbarpanel-3'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return tracedPartOperation(guest, 'tquickedittoolbarpanel-3', 'wheel');
  },
});
