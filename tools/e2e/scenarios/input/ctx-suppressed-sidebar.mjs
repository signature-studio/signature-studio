// input/ctx-suppressed-sidebar: the browser's context menu is cancelled on #filedlg.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/ctx-suppressed-sidebar',
  covers: ['input/menu/browser-menu-sidebar'],
  run: (ctx) => I.ctxSuppressed(ctx, 'filedlg'),
});
