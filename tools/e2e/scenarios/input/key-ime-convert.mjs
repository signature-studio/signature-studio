// input/key-ime-convert: an IME conversion (the composition changed to the converted text) should reach the box. The page replaces the composition at each update (ss_input_host_text, SS_TXT_COMPOSE with first).
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/key-ime-convert',
  covers: ['input/key/ime-convert'],
  run: (ctx) => I.imeCase(ctx, 'convert'),
});
