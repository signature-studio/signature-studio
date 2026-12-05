// windows/plugin-value: the plugin list (F8, TPlugListForm) changes a row's value: ArrowDown moves its selected row, and the list's picture changes.
import { defineScenario } from '../../lib/scenario.mjs';
import { pluginValue } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/plugin-value',
  covers: ['windows/plugin/value'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pluginValue(guest);
  },
});
