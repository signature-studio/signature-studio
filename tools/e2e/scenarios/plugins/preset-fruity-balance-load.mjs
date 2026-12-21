// plugins/preset-fruity-balance-load: loads a Fruity Balance preset from the Plugin database and the preset changes a parameter. expectFail #2521 (S-04 / ADR-013): the entry cannot yet be located/chosen in insertFromDatabase, so no preset is reached (#1508).
import { defineScenario } from '../../lib/scenario.mjs';
import { insertFromDatabase } from '../../lib/plugins.mjs';

export default defineScenario({
  id: 'plugins/preset-fruity-balance-load',
  covers: ['plugins/preset/fruity-balance-load'],
  expectFail: '#2521',
  async run({ guest }) {
    const r = await insertFromDatabase(guest, 'Fruity Balance');
    return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [...r.notes, 'no Fruity Balance preset is loaded: the entry cannot be chosen'], results: r.results };
  },
});
