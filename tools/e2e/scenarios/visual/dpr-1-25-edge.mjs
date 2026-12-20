// visual/dpr-1-25-edge: start at DPR 1.25 so the engine derives its scale from that display at boot.
import { defineScenario } from '../../lib/scenario.mjs';
import { dprWindowEdge } from './_dpr-window.mjs';

export default defineScenario({
  id: 'visual/dpr-1-25-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  atStartup: true,
  expectFail: 'new',
  run: (ctx) => dprWindowEdge(ctx, 1.25),
});
