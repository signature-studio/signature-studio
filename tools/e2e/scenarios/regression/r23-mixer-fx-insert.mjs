// R23 (Issue #1847) mixer-fx-insert: an effect chosen for an empty Mixer FX slot is inserted by both routes. (a) Insert 1 > Slot 2 > More plugins... > Select
// effect plugin > Fruity Balance (double-click): the effect's editor opens and the slot's label changes. (b) Insert 2 selected, F8 (the plugin list): Fruity
// Balance (search and Enter) is inserted into Insert 2 > Slot 1, its editor opens and the label changes. Before the fix the effect's preset had no native plugin
// descriptor (EV_NEW_PLUGIN), so nothing was inserted. The steps are in lib/mixer.mjs mixerFxInsert.
import { mixerFxInsert } from '../../lib/mixer.mjs';
import { result, startDefault } from './common.mjs';

const SCENARIO = {
  name: 'mixer-fx-insert',
  report: 'R23',
  expect: 'Mixer FX slot > More plugins... > Select effect plugin (double-click), and the F8 plugin list with Insert 2 selected (search and Enter): Fruity Balance is inserted; its editor opens and the slot label changes',
  expectFail: null,
  displays: ['4k-dpr1'],
  covers: ['windows/mixer/fx-slot'],
};

export default {
  ...SCENARIO,
  async run(ctx) {
    const { guest, log } = ctx;
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const r = await mixerFxInsert(ctx);
    const state = (await guest.state())?.state ?? null;
    for (const note of r.notes) log(note);
    return result(r.ok, state, [...start.notes, ...r.notes], r.results);
  },
};
