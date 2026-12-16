// input/key-ime-compose: an IME composition (Japanese, Input.imeSetComposition) on the channel name box should reach the box. The page hands the composition to the engine as text units (app/src/input/pointer.ts, ss_input_host_text), and the guest's box takes them as typed characters.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/key-ime-compose',
  covers: ['input/key/ime-compose'],
  run: (ctx) => I.imeCase(ctx, 'compose'),
});
