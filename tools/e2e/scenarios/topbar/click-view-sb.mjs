// topbar/click-view-sb: a left click on the top bar's View sb button (found in the picture: the 1st icon of the lower row) opens its window, and a second click closes it (TSampleListForm, title Browser).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-sb',
  covers: ['topbar/click/view-sb'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-sb');
  },
});
