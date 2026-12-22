// topbar/cpu-load-value: the top bar's CPU Load number is the engine's measured CPU share as an integer percent, not a fixed value. The field's caption (window.__app.guestCpuLoad:
// the gauge's ValueText, set from the CPU Load History's newest sample) is read every 250 ms in an idle section (no input, 10 s) and in a playing section (Space, 5 s).
// ok: both sections have integer percents (0 to 100), and the playing mean is larger than the idle mean in this run.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';

const IDLE_MS = 10000;
const PLAY_MS = 5000;
const SAMPLE_MS = 250;
const CAPTION = 'window.__app.guestCpuLoad';
const PERCENT = /^(\d{1,3})%?$/;

const parse = (s) => {
  const m = PERCENT.exec(String(s ?? ''));
  return m && Number(m[1]) <= 100 ? Number(m[1]) : null;
};
const mean = (xs) => (xs.length ? xs.reduce((t, x) => t + x, 0) / xs.length : null);

/** a section: the captions read every SAMPLE_MS while it runs (start, when given, begins it; stop ends it) */
async function section(guest, ms, start = null, stop = null) {
  if (start) await start();
  const captions = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    captions.push(await guest.ev(CAPTION));
    await sleep(SAMPLE_MS);
  }
  if (stop) await stop();
  const values = captions.map(parse).filter((v) => v !== null);
  return { samples: captions.length, values, mean: mean(values), shown: [...new Set(captions.filter((c) => c !== null))].slice(0, 12) };
}

const describeSection = (name, s) => `${name}: ${s.samples} samples, integer percents ${s.values.length}${s.shown.length ? ` (captions ${s.shown.map((c) => `"${c}"`).join(', ')})` : ''}, mean ${s.mean === null ? 'none' : s.mean.toFixed(2)}`;

export default defineScenario({
  id: 'topbar/cpu-load-value',
  covers: ['topbar/value/cpu'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const space = () => guest.key('Space', 'Space', 32);
    const idle = await section(guest, IDLE_MS);
    await guest.focusDesktop();
    const play = await section(guest, PLAY_MS, space, space);
    await sleep(300);
    const idleOk = idle.values.length > 0;
    const playOk = play.values.length > 0;
    const rising = idleOk && playOk && play.mean > idle.mean;
    const ok = idleOk && playOk && rising;
    const notes = [
      `CPU Load caption (window.__app.guestCpuLoad, sampled every ${SAMPLE_MS} ms)`,
      describeSection('idle (no input, 10 s)', idle),
      describeSection('playing (Space, 5 s)', play),
    ];
    if (!idleOk) notes.push('ok false: no integer percent in the idle section');
    if (!playOk) notes.push('ok false: no integer percent in the playing section');
    if (idleOk && playOk && !rising) notes.push(`ok false: the playing mean ${play.mean.toFixed(2)} is not larger than the idle mean ${idle.mean.toFixed(2)}`);
    const results = [{ idle: { samples: idle.samples, values: idle.values, mean: idle.mean }, playing: { samples: play.samples, values: play.values, mean: play.mean }, ok }];
    return { ok, engineState: (await guest.state())?.state ?? null, notes, results };
  },
});
