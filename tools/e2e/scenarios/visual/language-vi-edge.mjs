// visual/language-vi-edge: language vi: the Settings window's edges are sharp.
// Known (Issue #1496 run, 2026-11-26): the window's top side reads a 3 device px frame (the criterion is 1 or 2); whether the product draws it or the reading counts a gradient is not checked yet.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageEdgeWithProfiles } from './_language-edge-profiles.mjs';

export default defineScenario({
  id: 'visual/language-vi-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  // #2825: 原因は未確定（docs/settings-edge-2825.md）。印を外すと T-08 の件数（33）が変わる
  expectFail: 'new',
  run: (ctx) => languageEdgeWithProfiles(ctx, 'vi'),
});
