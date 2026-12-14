// visual/theme-veela-edge: theme Veela: the Settings window's edges are sharp.
// Tracked in #2074: quarantine-visual run 49259573221 hit the 35m cutoff before theme-* ran; verify TMIDIForm contrast >= 20 under Veela theme.
import { defineScenario } from '../../lib/scenario.mjs';
import { themeEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/theme-veela-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: '#2074',
  run: (ctx) => themeEdge(ctx, "veela"),
});
