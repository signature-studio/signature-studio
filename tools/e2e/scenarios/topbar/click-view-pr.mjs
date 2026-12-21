// topbar/click-view-pr: a left click on the top bar's View pr button (found in the picture: the 3rd icon of the lower row) opens its window, and a second click closes it (TEventEditForm, title Piano roll).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-pr',
  covers: ['topbar/click/view-pr'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-pr');
  },
});
