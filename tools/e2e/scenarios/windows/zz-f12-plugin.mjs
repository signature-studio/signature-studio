// F12 dismisses the plugin list. On the workspace it hides the three main panels, then restores them.
import { MAIN_FORM, waitGone, windowTable } from '../../lib/common.mjs';
import { ensureChannelRack, ensureMixer, ensurePlaylist, waitFor, windowsOf } from '../../lib/input.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { done, KEYS, MIXER, PLAYLIST, PLUGIN_LIST, RACK, rackBack } from '../../lib/windows.mjs';

async function workspace(guest) {
  const shown = windowsOf(await windowTable(guest)).filter((w) => w.vis);
  return [PLAYLIST, RACK, MIXER].filter((cls) => shown.some((w) =>
    w.cls === cls && (cls !== PLAYLIST || !w.label.startsWith('Piano roll'))));
}

async function key(guest, name) {
  await guest.focusDesktop();
  await guest.key(...KEYS[name]);
}

async function dismissAndRestore(guest) {
  await key(guest, 'F8');
  const list = await waitFor(async () => (await guest.windows()).find((w) => w.cls === PLUGIN_LIST), 10000);
  if (!list) return done(false, {}, ['F8 did not open the plugin list']);
  await key(guest, 'F12');
  const closed = await waitGone(guest, [list.lid], 10000);
  const left = (await guest.windows()).map((w) => w.cls);
  if (!closed || left.length !== 1 || left[0] !== MAIN_FORM) {
    return done(false, { closed, left }, [`F12 after F8: top-level left ${left.join(', ')}`]);
  }

  await ensurePlaylist(guest);
  await ensureMixer(guest);
  await ensureChannelRack(guest);
  const before = await workspace(guest);
  if (before.length !== 3) return done(false, { before }, [`workspace setup: ${before.join(', ')}`]);

  await key(guest, 'F12');
  const hidden = !!(await waitFor(async () => (await workspace(guest)).length === 0, 10000));
  const afterHide = await workspace(guest);
  await key(guest, 'F12');
  const restored = !!(await waitFor(async () => (await workspace(guest)).length === 3, 10000));
  const afterRestore = await workspace(guest);
  return done(hidden && restored, { closed, left, before, afterHide, afterRestore }, [
    `F12 closed the plugin list: ${closed}`, `F12 hid the workspace: ${hidden}; next F12 restored it: ${restored}`,
  ]);
}

export default defineScenario({
  id: 'windows/zz-f12-plugin',
  covers: ['windows/op/f12'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    try {
      return await dismissAndRestore(guest);
    } finally {
      await rackBack(guest);
    }
  },
});
