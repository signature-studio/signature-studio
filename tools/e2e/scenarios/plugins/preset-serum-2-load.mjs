// plugins/preset-serum-2-load: loads a Serum 2 preset from the Plugin database and the preset changes a parameter. expectFail #2242 (ADR-013 Option-B Fruity Wrapper vertical slice + external VST3 Plugin database entries): the entry cannot yet be chosen, so no preset is reached (#1508).
import { defineScenario } from '../../lib/scenario.mjs';
import { insertFromDatabase } from '../../lib/plugins.mjs';

export default defineScenario({
  id: 'plugins/preset-serum-2-load',
  covers: ['plugins/preset/serum-2-load'],
  expectFail: '#2242',
  async run({ guest }) {
    const r = await insertFromDatabase(guest, 'Serum 2');
    return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [...r.notes, 'no Serum 2 preset is loaded: the entry cannot be chosen'], results: r.results };
  },
});
