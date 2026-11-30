// smoke/knob-left-drag (Harness V2):
// Real interactive left-drag on Channel Rack first channel Volume knob (including drag near screen edge).
// Guards against knob-turning crashes, stuck mouse capture, and non-responsive knob rendering.
import { clearProblems, closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';
import { decodePicture, regionHash } from '../../lib/picture.mjs';
import { VOLUME_KNOB } from './knob-right-click-permissions.mjs';

const MAIN_FORM = 'TFruityLoopsMainForm';
const REMIX = 'TDemucsForm';

async function dumpPic(guest) {
  const d = await guest.ev('(async () => await window.__app.deskDumpBase64(true))()');
  return decodePicture({ base64: d.base64, width: d.width, height: d.height });
}

export default {
  name: 'knob-left-drag',
  expectFail: null,
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes: [`first state ${first.state}`] };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const opened = await waitProjectOpen(guest, first.title, 120000);
    if (!opened.opened) return { ok: false, engineState: opened.state, notes: ['default project did not open'] };
    await dismissProblems(guest);
    await clearProblems(guest, { settleMs: 1500, limitMs: 15000 });
    if (await guest.findWindow((w) => w.cls === REMIX)) await guest.escape();

    const main = await guest.findWindow((w) => w.cls === MAIN_FORM);
    if (!main) return { ok: false, engineState: opened.state, notes: ['no main form window'] };
    const k = await guest.guestPerCss();
    const kx = Math.round(main.x + VOLUME_KNOB.dx * k);
    const ky = Math.round(main.y + VOLUME_KNOB.dy * k);
    const box = { x: Math.max(0, kx - Math.round(28 * k)), y: Math.max(0, ky - Math.round(28 * k)), w: Math.round(56 * k), h: Math.round(56 * k) };

    const picBefore = await dumpPic(guest);
    const hashBefore = regionHash(picBefore, box);
    // Left-drag knob upward toward top edge, then back partway down
    await guest.drag({ x: kx, y: ky }, { x: kx, y: Math.max(2, ky - Math.round(90 * k)) }, 12);
    await sleep(300);
    const picMid = await dumpPic(guest);
    const hashMid = regionHash(picMid, box);
    await guest.drag({ x: kx, y: ky }, { x: kx, y: ky + Math.round(45 * k) }, 8);
    await sleep(400);
    const picAfter = await dumpPic(guest);
    const hashAfter = regionHash(picAfter, box);

    // Verify mouse capture released cleanly by clicking neutral desktop area
    await guest.click(main.x + Math.round(100 * k), main.y + Math.round(10 * k));
    await sleep(250);
    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const visualChanged = hashBefore !== hashMid || hashBefore !== hashAfter;
    const ok = end.state === 'engine-idle' && visualChanged;
    notes.push(`knob at (${kx},${ky}) k=${k}: visualChanged=${visualChanged}, state=${end.state}`);
    log(notes.at(-1));
    return {
      ok,
      engineState: end.state,
      notes,
      results: { kx, ky, k, visualChanged, hashBefore: hashBefore.slice(0, 12), hashMid: hashMid.slice(0, 12), hashAfter: hashAfter.slice(0, 12) },
    };
  },
};
