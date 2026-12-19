// windows/mixer-route: Mixer routing: Insert 1's output is routed to Insert 2 only ("Route to this track only" on the Insert 2 send), then back to Master only (the Master send). The lit send changes each time.
import { defineScenario } from '../../lib/scenario.mjs';
import { rest } from '../../lib/audio.mjs';
import { newWindows, openLids, picture, waitGone, waitTable } from '../../lib/common.mjs';
import { ensureMixer, fkeyPress, waitFor } from '../../lib/input.mjs';
import { placeH } from '../../lib/layout.mjs';
import { done, MIXER } from '../../lib/windows.mjs';

// The routing row at the bottom of the Mixer (Insert 1 selected), measured at 4k-dpr1 where the Mixer is 500 guest px high (lib/windows.mjs mixAt).
// `up` is the distance from the Mixer's bottom. click: the send that is right-clicked; lit: the send's place where its green shows while the insert is routed there.
const H1 = 500;
const SEND = {
  master: { click: { x: 73, up: 47 }, lit: { x: 73, up: 40 } },
  insert2: { click: { x: 179, up: 41 }, lit: { x: 179, up: 41 } },
};
const at = (mx, p) => placeH(mx, p.x / H1, (H1 - p.up) / H1);
// The routing drop-down has four rows with a divider; "Route to this track only" is the second (centre at 32/87 of the observed height).
const ROUTE_ONLY_ROW = 32 / 87;

// The Playlist can cover the Mixer, so F12 hides the stack first (as lib/mixer.mjs frontMixer).
async function frontMixer(guest) {
  await guest.focusDesktop();
  await fkeyPress(guest, 12);
  const hidden = await waitTable(guest, async (t) => !t.children.some((w) => w.vis && w.cls === MIXER), 5000);
  if (!hidden) throw new Error('F12 did not hide the Mixer');
  const mixer = await ensureMixer(guest);
  if (!mixer?.rect) throw new Error('F9 did not show the Mixer');
  return mixer.rect;
}

// A send is lit (green) while the insert is routed to it: any green pixel in a box around the send (the test of audio/route-insert-output).
function lit(pic, { x, y }) {
  for (let py = Math.round(y) - 10; py <= Math.round(y) + 10; py++) {
    for (let px = Math.round(x) - 12; px <= Math.round(x) + 12; px++) {
      const i = py * pic.stride + 4 * px;
      const [r, g, b] = pic.bytes.subarray(i, i + 3);
      if (g > 130 && g - r > 25 && g - b > 60) return true;
    }
  }
  return false;
}

async function routes(guest, mx) {
  await rest(guest);
  const pic = await picture(guest);
  return { master: lit(pic, at(mx, SEND.master.lit)), insert2: lit(pic, at(mx, SEND.insert2.lit)) };
}

// The picture follows the engine a few frames after a menu item: the routing is read when it shows the wanted state (or the last state read at the timeout).
async function settle(guest, mx, want) {
  const s = await waitFor(async () => {
    const r = await routes(guest, mx);
    return r.master === want.master && r.insert2 === want.insert2 ? r : null;
  }, 5000);
  return s ?? routes(guest, mx);
}

async function selectInsert1(guest, mx) {
  const slot = placeH(mx, 127 / H1, 120 / H1);
  await guest.click(slot.x, slot.y);
  return waitTable(guest, async (t) => t.children.some((w) => w.vis && w.cls === MIXER && w.text === 'Mixer - Insert 1'), 5000);
}

// Right-click a send: one new drop-down opens, and its "Route to this track only" row is chosen. The drop-down must close.
async function routeOnly(guest, mx, send) {
  const place = at(mx, send.click);
  const base = await openLids(guest);
  await guest.rightClick(place.x, place.y);
  const pops = await waitFor(async () => {
    const { pops: found } = await newWindows(guest, base);
    return found.length > 0 ? found : null;
  }, 5000);
  if (!pops || pops.length !== 1) throw new Error(`the routing send did not open one drop-down (${pops?.length ?? 0})`);
  const p = pops[0];
  await guest.click(p.x + p.w / 2, p.y + p.h * ROUTE_ONLY_ROW);
  if (!(await waitGone(guest, [p.lid], 5000))) throw new Error('the routing drop-down did not close after the choice');
}

export default defineScenario({
  id: 'windows/mixer-route',
  covers: ['windows/mixer/route'],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run({ guest }) {
    const mx = await frontMixer(guest);
    if (!(await selectInsert1(guest, mx))) return done(false, {}, ['Insert 1 was not selected (the Mixer caption did not change)']);
    const before = await routes(guest, mx);
    await routeOnly(guest, mx, SEND.insert2);
    const after = await settle(guest, mx, { master: false, insert2: true });
    await routeOnly(guest, mx, SEND.master);
    const restored = await settle(guest, mx, { master: true, insert2: false });
    const masterOnly = before.master && !before.insert2;
    const insert2Only = !after.master && after.insert2;
    const back = restored.master && !restored.insert2;
    return done(masterOnly && insert2Only && back, { before, after, restored }, [
      `Insert 1 routing: Master only ${masterOnly} (${JSON.stringify(before)}); Insert 2 only ${insert2Only} (${JSON.stringify(after)}); Master only again ${back} (${JSON.stringify(restored)})`,
    ]);
  },
});
