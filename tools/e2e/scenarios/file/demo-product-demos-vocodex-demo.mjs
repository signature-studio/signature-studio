// file/demo-product-demos-vocodex-demo: the demo song "Vocodex demo" (Data\Demo projects\Product demos\Vocodex demo.flp) is opened by the open box (Ctrl+O): the project loads (its title changes, or the engine logs the file's name), and the engine stays idle with no stop.
import { defineScenario } from '../../lib/scenario.mjs';
import { dataPath, openDataFile } from '../../lib/file.mjs';

export default defineScenario({
  id: "file/demo-product-demos-vocodex-demo",
  covers: ["file/demo/product-demos-vocodex-demo"],
  displays: ['4k-dpr1'],
  // Issue #2318: the SIGABRT (exit 134) that the former mark 'new' stood for does not reproduce on main (the open reaches engine-idle with the title changed, after File > New as well),
  // so there is no mark: 'new' would be an unexpected pass.
  // ownPage: a page of its own (the project open, no File > New first). File > New opens the trial window (Issue #1531), whose external requests are 404 in the test delivery and would count as this scenario's page errors.
  ownPage: true,
  async run(ctx) {
    const r = await openDataFile(ctx, dataPath(ctx.repo, "Data\\Demo projects\\Product demos\\Vocodex demo.flp"));
    return {
      ok: r.opened === true,
      engineState: r.state,
      notes: [`DPR 1 only (the file area's demos open at DPR 1: the time of a shard; see displays): Vocodex demo: title "${r.title}" (before "${r.titleBefore}"), state ${r.state}, the file's name in the engine log ${r.logHit !== null}`],
      results: { titleChanged: r.titleChanged, logHit: r.logHit !== null, waitedMs: r.waitedMs },
    };
  },
});
