// settings/autosave-interval-kept: settings/value/autosave-interval-kept (File > Backup, the Autosave drop-down; autosaveKeptRun in lib/settings.mjs). DPR 1 (4k-dpr1).
// The 4th row is chosen (its band differs from the start band); after a reload (File > Backup again) the band must be the 4th row's band: the value is kept.
// Known defect (expectFail new): on the current build the band after the reload is the start band (results.reloadedAsInitial), so the value is not kept across a reload.
// Measured on the current HEAD (a run of this scenario alone, 4k-dpr1, one reload with a 1 s wait before the band is read): changed true, keptAfterReload false,
// reloadedAsInitial true (the band after the reload is the start band, not the 4th row's band).
// ownPage: a page of its own, because the scenario reloads the page (the shared page's frame count and state are not reset by it).
import { defineScenario } from '../../lib/scenario.mjs';
import * as S from '../../lib/settings.mjs';

export default defineScenario({
  id: 'settings/autosave-interval-kept',
  covers: ['settings/value/autosave-interval-kept'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  ownPage: true,
  run(ctx) {
    return S.autosaveKeptRun(ctx);
  },
});
