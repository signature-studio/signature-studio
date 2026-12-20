// plugins/preset-sytrus-load: loads a Sytrus preset from the Plugin database and the preset changes a parameter. expectFail #2521 (S-04 / ADR-013): the entry cannot yet be located/chosen in insertFromDatabase, so no preset is reached (#1508).
import { defineScenario } from '../../lib/scenario.mjs';
import { insertFromDatabase } from '../../lib/plugins.mjs';

export default defineScenario({
  id: 'plugins/preset-sytrus-load',
  covers: ['plugins/preset/sytrus-load'],
  expectFail: '#2521',
  async run({ guest }) {
    const r = await insertFromDatabase(guest, 'Sytrus');
    return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [...r.notes, 'no Sytrus preset is loaded: the entry cannot be chosen'], results: r.results };
  },
});
