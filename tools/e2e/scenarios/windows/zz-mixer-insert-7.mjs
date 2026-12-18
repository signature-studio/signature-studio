// windows/zz-mixer-insert-7: Mixer insert 7 is pressed: the insert area's picture changes, and the Channel rack is still shown in the table after the press (the rack is not hidden). The zz- prefix keeps it after the F12 scenarios of its shard, which can leave the Channel rack hidden (#1510).
import { defineScenario } from '../../lib/scenario.mjs';
import { childRect, mixerInsert, RACK } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/zz-mixer-insert-7',
  covers: ['windows/mixer/insert-select'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const r = await mixerInsert(guest, 6);
    const rack = (await childRect(guest, RACK)) !== null;
    return { ok: r.ok && rack, results: { ...r.results, rackVisible: rack }, notes: [...r.notes, `the Channel rack shown after the insert: ${rack}`] };
  },
});
