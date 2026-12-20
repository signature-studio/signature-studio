import { persist } from '../../lib/common.mjs';
import { setDpr, windowEdge } from '../../lib/visual.mjs';

/** Reload the scenario's disposable page at the target DPR so the engine starts at that scale. */
export async function dprWindowEdge(ctx, target) {
  await setDpr(ctx, target);
  const start = await persist(ctx.page, ctx.guest);
  if (!start.opened || start.state !== 'engine-idle') {
    throw new Error(`the project did not open at DPR ${target} (state ${start.state})`);
  }
  const result = await windowEdge(ctx, 'tmidiform');
  if (Number(result.results.dpr) !== target) {
    throw new Error(`expected DPR ${target} after reload, got ${result.results.dpr}`);
  }
  return result;
}
