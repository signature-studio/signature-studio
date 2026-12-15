// page/persist-reload-starts-again: the page is reloaded; the start runs again to the idle engine and the default project (lib/common.mjs persist).
// ownPage: the reload restarts the page's presented-frame counter; in a shared page its difference is clamped to 0 (tools/e2e/run.mjs runShared), and judge.jq then fails presentFps > 0.
import { defineScenario } from '../../lib/scenario.mjs';
import { persist } from '../../lib/common.mjs';

export default defineScenario({
  id: 'page/persist-reload-starts-again',
  covers: ['page/module/persist'],
  ownPage: true,
  async run({ guest, page }) {
    const r = await persist(page, guest);
    return { ok: r.opened === true && r.state === 'engine-idle', engineState: r.state, notes: [`title before "${r.titleBefore}", after "${r.titleAfter}"`] };
  },
});
