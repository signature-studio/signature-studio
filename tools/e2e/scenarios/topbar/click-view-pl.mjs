// topbar/click-view-pl: a left click on the top bar's View pl button (found in the picture: the 4th icon of the lower row) opens its window, and a second click closes it (TEventEditForm, title Playlist).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-pl',
  covers: ['topbar/click/view-pl'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-pl');
  },
});
