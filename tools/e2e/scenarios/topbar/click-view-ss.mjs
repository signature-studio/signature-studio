// topbar/click-view-ss: a left click on the top bar's View ss button (found in the picture: the 2nd icon of the lower row) opens its window, and a second click closes it (TStepSeqForm, title Channel rack).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-ss',
  covers: ['topbar/click/view-ss'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-ss');
  },
});
