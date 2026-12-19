// windows/riff-machine-open (#2427, L-066): Piano roll > TOOLS > Riff machine shows its window ("Piano roll - riff machine"), no Warning box (TMsgForm) is shown on the way,
// and the engine is engine-idle 3 s after the window appears. A Warning box is answered by its default button (lift/runtime/ss_wall_ia2.c), so a window that does not show is the symptom it guards.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, newWindows, openLids, openMenu } from '../../lib/common.mjs';
import { KEYS, PLAYLIST, childTexts, done, selectChannel } from '../../lib/windows.mjs';
import { sleep } from '../../lib/flow.mjs';

const RIFF_DOWNS = 4;
const WAIT_MS = 15000;
const MSG_CLS = 'TMsgForm';

async function poll(fn, ms) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 >= ms) return null;
    await sleep(300);
  }
}

export default defineScenario({
  id: 'windows/riff-machine-open',
  covers: ['windows/piano/riff-open'],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run({ guest }) {
    await selectChannel(guest, 0);
    await guest.focusDesktop();
    await guest.key(...KEYS.F7);
    const pr = await poll(async () => (await childTexts(guest, PLAYLIST, 'Piano roll')).length > 0, WAIT_MS);
    if (!pr) return done(false, { state: (await guest.state())?.state ?? null }, ['no Piano roll window after F7']);

    const base = await openLids(guest);
    await guest.focusDesktop();
    await openMenu(guest, 'Tools');
    if (!(await newWindows(guest, base)).pops.length) {
      return done(false, { state: (await guest.state())?.state ?? null }, ['the TOOLS drop-down did not open']);
    }
    for (let i = 0; i < RIFF_DOWNS; i++) {
      await guest.key(...KEYS.ArrowDown);
      await sleep(250);
    }
    await guest.key('Enter', 'Enter', 13);

    const riff = await poll(async () => (await guest.windows()).find((w) => !base.has(w.lid) && /riff/i.test(w.title)) ?? null, WAIT_MS);
    await sleep(3000);
    const state = (await guest.state())?.state ?? null;
    const shown = await newWindows(guest, base);
    const others = [...shown.pops, ...shown.others].filter((w) => !riff || w.lid !== riff.lid);
    const messageBoxes = others.filter((w) => w.cls === MSG_CLS).map((w) => `${w.cls} (${w.title})`);
    const left = riff ? await closeNew(guest, base) : [];

    const results = {
      riff: riff ? { cls: riff.cls, title: riff.title, x: riff.x, y: riff.y, w: riff.w, h: riff.h } : null,
      state,
      messageBoxes,
      otherWindows: others.filter((w) => w.cls !== MSG_CLS).map((w) => `${w.cls} (${w.title})`),
      leftOpen: left.length,
    };
    const notes = [
      riff ? `Riff machine window: "${riff.title}" (${riff.cls}) at guest (${riff.x}, ${riff.y}) ${riff.w}x${riff.h}` : 'Riff machine window: none',
      `engine ${state}; Warning boxes: ${messageBoxes.length ? messageBoxes.join(', ') : 'none'}`,
    ];
    return done(riff !== null && state === 'engine-idle' && messageBoxes.length === 0, results, notes);
  },
});
