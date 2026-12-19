// perf/worker-split-cdp: the desktop's composition and presentation run in a Worker apart from the audio writer (C-2, page/worker/split). On a fresh page the page's Target list
// (CDP Target.getTargets on the page's own connection, this browser context only) has the render Worker and the audio writer (the engine Worker, or the AudioWorklet when no engine Worker is listed), and their URLs differ.
// The start-up project is used: File > New (an empty project) opens a trial window whose requests are counted as errors (Issue #1531). The Target count and the Worker URLs go to the notes.
import { defineScenario } from '../../lib/scenario.mjs';
import { Judge, sleep } from '../../lib/perf.mjs';

// Vite names each entry `<name>-<hash8>.js` (static/): the engine's entry is worker.ts, so its name is worker-<hash8>.js (not pthread-, chunk- or lazy- workers)
const RENDER_WORKER = /\/render-worker-[A-Za-z0-9_-]{8}\.js$/;
const ENGINE_WORKER = /\/worker-[A-Za-z0-9_-]{8}\.js$/;
const AUDIO_WORKLET = /\/ss-out\.worklet-[A-Za-z0-9_-]{8}\.js$/;

/** the browser's targets as Target.getTargets lists them: the count of all, and this browser context's count, workers and worklets */
async function targetsOf(cdp, contextId) {
  const { targetInfos } = await cdp.send('Target.getTargets', {});
  const here = targetInfos.filter((t) => t.browserContextId === contextId);
  return { all: targetInfos.length, here: here.length, workers: here.filter((t) => t.type === 'worker'), worklets: here.filter((t) => t.type === 'worklet') };
}
const pick = (list, re) => list.find((t) => re.test(String(t.url))) ?? null;

export default defineScenario({
  id: 'perf/worker-split-cdp',
  covers: ['page/worker/split'],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run(ctx) {
    const j = new Judge(new Map());
    let t = null, render = null, audio = null;
    for (let i = 0; i < 25; i++) {
      t = await targetsOf(ctx.browserCdp, ctx.browserContextId);
      render = pick(t.workers, RENDER_WORKER);
      audio = pick(t.workers, ENGINE_WORKER) ?? pick(t.worklets, AUDIO_WORKLET);
      if (render && audio) break;
      await sleep(200);
    }
    const st = await ctx.guest.state();
    const distinct = render !== null && audio !== null && render.targetId !== audio.targetId && render.url !== audio.url;
    const checks = [
      j.flag('worker.split.engineIdle', st?.state === 'engine-idle' ? 1 : 0, st?.state === 'engine-idle', 'state'),
      j.flag('worker.split.renderWorker', render ? 1 : 0, render !== null, 'worker'),
      j.flag('worker.split.audioWriter', audio ? 1 : 0, audio !== null, 'worker'),
      j.flag('worker.split.distinct', distinct ? 1 : 0, distinct, 'worker'),
    ];
    j.notes.push(`targets: ${t.all} in the browser, ${t.here} in this browser context (${t.workers.length} workers, ${t.worklets.length} worklets)`);
    j.notes.push(`render Worker (${render ? render.targetId : 'none'}): ${render?.url ?? 'none'}`);
    j.notes.push(`audio writer (${audio ? audio.type : 'none'}${audio ? ` ${audio.targetId}` : ''}): ${audio?.url ?? 'none'}`);
    j.notes.push(`Worker URLs of this context: ${t.workers.map((w) => w.url).join(' ; ') || 'none'}`);
    j.notes.push(`render and audio writer are different Workers: ${distinct}; project "${st?.title ?? 'none'}"; state ${st?.state ?? 'none'}`);
    return { ok: checks.every(Boolean), engineState: st?.state ?? null, notes: j.notes, results: j.results() };
  },
});
