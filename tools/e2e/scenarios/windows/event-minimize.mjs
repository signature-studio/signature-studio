// windows/event-minimize: the Event editor (the Piano roll, TEventEditForm) is minimized by the "—" button of its caption bar (the window rolls up to the bar): its rectangle shrinks, then it is closed.
import { defineScenario } from '../../lib/scenario.mjs';
import { eventMinimize } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/event-minimize',
  covers: ['windows/op/minimize'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return eventMinimize(guest);
  },
});
