// perf/worker-split-cdp: the desktop's composition and presentation run in a Worker apart from the audio writer (C-2, page/worker/split). On a fresh page the page's Target list
// (CDP Target.getTargets on the page's own connection, this browser context only) has the render Worker and the audio writer (the engine Worker, or the AudioWorklet when no engine Worker is listed), and their URLs differ.
// Open the shipped Empty template before sampling the Target count and Worker URLs.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { parsePack } from '../../../../app/src/bundle/pack.ts';
import { defineScenario } from '../../lib/scenario.mjs';
import { Judge, sleep } from '../../lib/perf.mjs';
import { openDataFile, openFacts } from '../../lib/file.mjs';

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

async function openEmptyProject(ctx) {
  // The E2E worker cache has the seed pack, not the extracted Templates directory.
  // File > Open loads the template without triggering the File > New trial window (#1531).
  const bundle = path.join(ctx.repo, 'lift', 'out-app', 'bundle');
  const manifest = JSON.parse(await readFile(path.join(bundle, 'raw', 'ss-Oz', 'manifest.json'), 'utf8'));
  const seed = await readFile(path.join(bundle, 'br', 'ss-Oz', path.basename(manifest.seedPack.url)));
  const files = parsePack(brotliDecompressSync(seed), { verifyFiles: false, format: 'ssseedp1' });
  const template = files.get('seed/resources/Data/Templates/Empty/Empty.flp');
  if (!template) throw new Error('Empty.flp is missing from the E2E bundle seed pack');
  const dir = await mkdtemp(path.join(ctx.repo, '.tmp-worker-split-'));
  try {
    const file = path.join(dir, 'Empty.flp');
    await writeFile(file, template.data);
    return await openDataFile(ctx, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export default defineScenario({
  id: 'perf/worker-split-cdp',
  covers: ['page/worker/split'],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run(ctx) {
    const j = new Judge(new Map());
    const project = await openEmptyProject(ctx);
    const empty = project.opened && /^Empty(?:\.flp)?(?:\s+-\s+|$)/i.test(project.mainTitle ?? '');
    j.notes.push(`Empty.flp opened: ${empty}; before ${JSON.stringify(project.titleBefore)}; ${openFacts(project)}`);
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
      j.flag('worker.split.emptyProject', empty ? 1 : 0, empty, 'state'),
      j.flag('worker.split.engineIdle', st?.state === 'engine-idle' ? 1 : 0, st?.state === 'engine-idle', 'state'),
      j.flag('worker.split.renderWorker', render ? 1 : 0, render !== null, 'worker'),
      j.flag('worker.split.audioWriter', audio ? 1 : 0, audio !== null, 'worker'),
      j.flag('worker.split.distinct', distinct ? 1 : 0, distinct, 'worker'),
    ];
    j.notes.push(`targets: ${t.all} in the browser, ${t.here} in this browser context (${t.workers.length} workers, ${t.worklets.length} worklets)`);
    j.notes.push(`render Worker (${render ? render.targetId : 'none'}): ${render?.url ?? 'none'}`);
    j.notes.push(`audio-side target (${audio ? audio.type : 'none'}${audio ? ` ${audio.targetId}` : ''}): ${audio?.url ?? 'none'}`);
    j.notes.push(`Worker URLs of this context: ${t.workers.map((w) => w.url).join(' ; ') || 'none'}`);
    j.notes.push(`render and audio-side targets are distinct: ${distinct}; project "${st?.title ?? 'none'}"; state ${st?.state ?? 'none'}`);
    return { ok: checks.every(Boolean), engineState: st?.state ?? null, notes: j.notes, results: j.results() };
  },
});
