// topbar/click-blend-record: the top bar's Blend record. Its place is not measured in this build, so the check fails and lists the top bar's panels (lib/topbar.mjs unmeasuredPart); it is not marked.
import { defineScenario } from '../../lib/scenario.mjs';
import { unmeasuredPart } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-blend-record',
  covers: ['topbar/click/blend-record'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return unmeasuredPart(guest, 'Blend record');
  },
});
