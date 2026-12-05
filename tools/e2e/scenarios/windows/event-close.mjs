// windows/event-close: the Event editor (the Piano roll, TEventEditForm) is closed by its own close button (in its caption bar): it is gone from the table.
import { defineScenario } from '../../lib/scenario.mjs';
import { eventClose } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/event-close',
  covers: ['windows/event/close'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return eventClose(guest);
  },
});
