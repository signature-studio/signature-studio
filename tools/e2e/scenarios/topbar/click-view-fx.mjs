// topbar/click-view-fx: the top bar's View fx (the Mixer). Its place is measured in this build (guest px 452,61: the second row's fader icon 437-467): a click hides the Mixer (TFXForm, Mixer - Master), the second click shows it again (lib/topbar.mjs viewToggle).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewToggle } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-view-fx',
  covers: ['topbar/click/view-fx'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return viewToggle(guest, 'View fx', { x: 452, y: 61 }, ['TFXForm']);
  },
});
