// windows/event-value: the Event editor (the Piano roll, TEventEditForm) changes its value: a wheel over it moves its view, and its picture changes.
import { defineScenario } from '../../lib/scenario.mjs';
import { eventValue } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/event-value',
  covers: ['windows/event/value'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return eventValue(guest);
  },
});
