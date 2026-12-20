// windows/zz-mixer-insert-7: Mixer insert 7 is pressed: the insert area's picture changes, and the Channel rack is still shown in the table after the press (the rack is not hidden). Before the press the Mixer and the Channel rack are shown here, not left by an earlier scenario, since the F12 scenarios of its shard can hide them (#1510). It runs last in its shard (the zz- prefix).
import { defineScenario } from '../../lib/scenario.mjs';
import { ensureMixer } from '../../lib/input.mjs';
import { childRect, done, mixerInsert, RACK, rackBack } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/zz-mixer-insert-7',
  covers: ['windows/mixer/insert-select'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const mixer = await ensureMixer(guest);
    if (!mixer) return done(false, {}, ['the Mixer (TFXForm) is not shown before the insert press']);
    const rackBefore = await rackBack(guest);
    const r = await mixerInsert(guest, 6);
    const rackAfter = (await childRect(guest, RACK)) !== null;
    return done(rackBefore && r.ok && rackAfter, { ...r.results, rackBefore, rackVisible: rackAfter }, [...r.notes, `the Channel rack shown before the insert: ${rackBefore}`, `the Channel rack shown after the insert: ${rackAfter}`]);
  },
});
