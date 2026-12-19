// topbar/rclick-tnewmenu: a right click: a drop-down menu (TQuickPopupMenuWindow) opens at the point, on the top bar's part tnewmenu (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/rclick-tnewmenu',
  covers: ['topbar/rclick/tnewmenu', 'topbar/part/tnewmenu'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: '#2365', // #2365: no popup at DPR 1 and DPR 2 (runs of 2026-12-19). The right button reaches TNewMenu at the point (WM_RBUTTONDOWN and WM_RBUTTONUP, the client point is the point minus its origin), and WM_CONTEXTMENU with child TNewMenu is passed to its parent windows; no TQuickPopupMenuWindow opens, while the right click on splitter-1 (rclick-splitter-1) opens one. A diagnostic run at DPR 2 (2026-12-19) right-clicked four points across the bar: each reached TNewMenu the same way and none opened a popup, so the point is not the cause. The cause is not confirmed
  async run({ guest }) {
    return partOperation(guest, 'tnewmenu', 'rclick');
  },
});
