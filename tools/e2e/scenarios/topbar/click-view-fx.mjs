// topbar/click-view-fx: a left click on the top bar's View fx button (found in the picture: the 5th icon of the lower row) opens its window, and a second click closes it (TFXForm).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-fx',
  covers: ['topbar/click/view-fx'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-fx');
  },
});
