// input/key-ime-commit: a committed IME text (Input.insertText) should reach the box. The page sends the inserted text as a commit (app/src/input/pointer.ts beforeinput, SS_TXT_COMMIT), and it stays.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/key-ime-commit',
  covers: ['input/key/ime-commit'],
  run: (ctx) => I.imeCase(ctx, 'commit'),
});
