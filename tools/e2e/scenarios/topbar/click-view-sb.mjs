// topbar/click-view-sb: the top bar's View sb (the Browser). Its place is measured in this build (guest px 319,61: the second row's icon 305-333): a click hides the Browser (TSampleListForm), the second click shows it again (lib/topbar.mjs viewToggle).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewToggle } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-view-sb',
  covers: ['topbar/click/view-sb'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return viewToggle(guest, 'View sb', { x: 319, y: 61 }, ['TSampleListForm']);
  },
});
