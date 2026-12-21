// topbar/click-view-projpicker: a left click on the top bar's View projpicker button (found in the picture: the 7th icon of the lower row) opens a drop-down at the click point (TQuickPopupMenuWindow); Escape closes it.
import { defineScenario } from '../../lib/scenario.mjs';
import { viewButtonOperation } from './_view-button.mjs';

export default defineScenario({
  id: 'topbar/click-view-projpicker',
  covers: ['topbar/click/view-projpicker'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return viewButtonOperation(guest, 'view-projpicker');
  },
});
