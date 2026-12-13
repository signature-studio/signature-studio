// topbar/click-view-pl: the top bar's View pl. Its place is not measured in this build, so the check fails and lists the top bar's panels (lib/topbar.mjs unmeasuredPart); it is not marked.
import { defineScenario } from '../../lib/scenario.mjs';
import { unmeasuredPart } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-view-pl',
  covers: ['topbar/click/view-pl'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return unmeasuredPart(guest, 'View pl');
  },
});
