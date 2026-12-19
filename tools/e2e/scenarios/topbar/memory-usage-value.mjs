// topbar/memory-usage-value: the top bar's Memory Usage shows a value that is not 0: its "<n> MB" label (the guest's memory) agrees with the engine's last K32GetProcessMemoryInfo answer,
// and 3 s later the guest has asked the engine again (the answer is measured, not fixed) and the label agrees with the newer answer.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { memoryValue } from '../../lib/topbar.mjs';

const LATER_MS = 3000;

export default defineScenario({
  id: 'topbar/memory-usage-value',
  covers: ['topbar/value/memory'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const first = await memoryValue(guest);
    await sleep(LATER_MS);
    const later = await memoryValue(guest);
    const a = first.results[0];
    const b = later.results[0];
    const asked = b.k32Calls - a.k32Calls;
    const ok = first.ok && later.ok && asked > 0;
    const note = `after ${LATER_MS} ms: ${later.notes[0]}; the guest asked the engine ${asked} more time(s)${asked > 0 ? ' (the label follows the engine)' : ' (none: the value would be fixed)'}`;
    return {
      ok,
      engineState: later.engineState,
      notes: [...first.notes, note],
      results: [{ ...a, later: { k32Calls: b.k32Calls, lastBytes: b.lastBytes, shownMiB: b.shownMiB, waitedMs: b.waitedMs } }],
    };
  },
});
