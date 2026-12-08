import { defineScenario } from '../../lib/scenario.mjs';
import { rackGraphEditor } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/rack-graph-editor',
  covers: ['windows/rack/graph-editor'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return rackGraphEditor(guest);
  },
});
