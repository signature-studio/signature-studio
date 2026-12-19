// topbar/rclick-tnewmenu: a right click: a drop-down menu (TQuickPopupMenuWindow) opens at the point, on the top bar's part tnewmenu (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/rclick-tnewmenu',
  covers: ['topbar/rclick/tnewmenu', 'topbar/part/tnewmenu'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: '#2365', // #2365: no popup at 4k-dpr2 and at 4k-dpr1 alike (not specific to DPR 2). Engine log at 4k-dpr2: WM_RBUTTONDOWN and WM_RBUTTONUP reach TNewMenu at the point, and WM_CONTEXTMENU goes up its parents, as it does for splitter-1 (rclick-splitter-1 passes there, a popup opens). The left click on TNewMenu opens a popup at 4k-dpr2 (click-tnewmenu passes). So the input is delivered; why TNewMenu opens nothing on the right button is not confirmed
  async run({ guest }) {
    return partOperation(guest, 'tnewmenu', 'rclick');
  },
});
