// topbar/click-view-sb: the top bar's View sb (the browser). Its place is measured in this build (guest px 313,61): a click hides the browser's window and the second click shows it again (lib/topbar.mjs viewToggle).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewToggle } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-view-sb',
  covers: ['topbar/click/view-sb'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return viewToggle(guest, 'View sb', { x: 313, y: 61 });
  },
});
