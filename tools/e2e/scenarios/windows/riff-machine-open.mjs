// windows/riff-machine-open (#2427, L-066): Piano roll > TOOLS > Riff machine shows its window ("Piano roll - riff machine"), no Warning box (TMsgForm) is shown on the way,
// and the engine is engine-idle 3 s after the window appears. A MessageBoxW box waits for a click in a modal host window (lift/runtime/ss_wall_ia2.c, Issue #2566), so a window that does not show is the symptom it guards.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, newWindows, openLids, openMenu } from '../../lib/common.mjs';
import { KEYS, PLAYLIST, childTexts, done, selectChannel } from '../../lib/windows.mjs';
import { sleep } from '../../lib/flow.mjs';

const RIFF_DOWNS = 4;
const WAIT_MS = 15000;
const MSG_CLS = 'TMsgForm';
// a MessageBoxW box of the engine (lift/runtime/ss_wall_ia2.c, Issue #2566) is a host window of ss_win.c: no class is registered for it, so the window table lists it with an empty class
const HOST_BOX_CLS = '';

async function poll(fn, ms) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 >= ms) return null;
    await sleep(300);
  }
}

/** answers the engine's message boxes that are new since the baseline (Enter = the default button) until none is shown; returns the number answered */
async function answerBoxes(guest, base) {
  let answered = 0;
  for (;;) {
    const box = (await guest.windows()).find((w) => !base.has(w.lid) && w.cls === HOST_BOX_CLS);
    if (!box) return answered;
    await guest.key('Enter', 'Enter', 13);
    if (!(await guest.waitFor(async () => ((await guest.findWindow((w) => w.lid === box.lid)) ? null : true), 3000, 'the message box closes (Enter)'))) return answered;
    answered++;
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

    let answered = 0;
    const riff = await poll(async () => {
      answered += await answerBoxes(guest, base);
      return (await guest.windows()).find((w) => !base.has(w.lid) && /riff/i.test(w.title)) ?? null;
    }, WAIT_MS);
    await sleep(3000);
    answered += await answerBoxes(guest, base);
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
      engineBoxesAnswered: answered,
    };
    const notes = [
      riff ? `Riff machine window: "${riff.title}" (${riff.cls}) at guest (${riff.x}, ${riff.y}) ${riff.w}x${riff.h}` : 'Riff machine window: none',
      `engine ${state}; Warning boxes: ${messageBoxes.length ? messageBoxes.join(', ') : 'none'}; engine message boxes answered by Enter: ${answered}`,
    ];
    return done(riff !== null && state === 'engine-idle' && messageBoxes.length === 0, results, notes);
  },
});
