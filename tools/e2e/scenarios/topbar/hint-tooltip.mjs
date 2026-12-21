// topbar/hint-tooltip: the pointer resting on the Song Position part shows its hint ("Song position") in the top bar's hint box: the text is in the guest's memory,
// the number of places that hold it changes as the hint shows, and the box's picture changes (the picture's return after the pointer leaves is reported, not judged).
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';
import { valuePanel } from './_value-menu.mjs';

const PART = 'tquickedittoolbarpanel-9';
const HINT = 'Song position';
// the hint box at the bottom left of the top bar, on the 136 x 41 reference panel's scale (the bar is drawn at the display's scale: s = the panel's height / 41)
const REFERENCE_H = 41;
const HINT_BOX = { dx: 0, dy: 40, w: 300, h: 40 };

/** the places of the hint text in the guest's memory, and how many of them hold it in a run of text */
async function copies(guest) {
  const t = await guest.ev(`window.__app.guestText(${JSON.stringify([HINT])}, 40, 1)`);
  const near = t.near ?? [];
  return { places: near.length, holding: near.filter((n) => n.runs.some((r) => String(r).includes(HINT))).length };
}

export default defineScenario({
  id: 'topbar/hint-tooltip',
  covers: ['topbar/hint/tooltip'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const t = await windowTable(guest);
    const bar = findPart(t, partOf('tquickcontrolbar'));
    const barRect = bar ? absoluteRect(t, bar.lid) : null;
    const { hit, rect } = await valuePanel(guest, PART);
    const engineState = (await guest.state())?.state ?? null;
    if (!barRect || !rect) return { ok: false, engineState, notes: ['hint: no top bar or no Song Position panel #9 rectangle in the window table'], results: [] };
    const s = rect.h / REFERENCE_H;
    const box = { x: Math.round(barRect.x + HINT_BOX.dx * s), y: Math.round(barRect.y + HINT_BOX.dy * s), w: Math.round(HINT_BOX.w * s), h: Math.round(HINT_BOX.h * s) };
    const d = await guest.desk();
    const away = { x: Math.floor(d.gw * 0.5), y: Math.floor(d.gh * 0.92) };
    const at = { x: Math.floor(rect.x + rect.w / 2), y: Math.floor(rect.y + rect.h / 2) };
    await guest.move(await guest.pointAt(away.x, away.y));
    await sleep(1600);
    const base = await pixelHashRegion(guest, box);
    const before = await copies(guest);
    // the hint is raised by the pointer's moves while it rests on the part: a few small moves on the part at most (hintCase tries several points too)
    let shown = null;
    for (let i = 0; i < 3 && (shown === null || shown.places === before.places); i++) {
      await guest.move(await guest.pointAt(at.x, at.y));
      await sleep(400);
      await guest.move(await guest.pointAt(at.x + 2, at.y + 1));
      await sleep(1200);
      shown = await copies(guest);
    }
    const shownPicture = await pixelHashRegion(guest, box);
    // the pointer leaves in steps, as a hand does: the engine clears the hint on the move after the one that leaves the part
    for (const f of [0.25, 0.5, 0.75, 1]) await guest.move(await guest.pointAt(Math.round(at.x + (away.x - at.x) * f), Math.round(at.y + (away.y - at.y) * f)));
    await sleep(1600);
    const restored = (await pixelHashRegion(guest, box)) === base;
    const after = await copies(guest);
    const textInMemory = shown.holding > 0;
    const valueChanged = shown.places !== before.places;
    const pictureChanged = shownPicture !== base;
    const notes = [`hint ${JSON.stringify(HINT)} (Song Position part: window table panel #9 lid ${hit.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}): in memory while shown ${textInMemory} (${shown.holding} runs); places before ${before.places}, shown ${shown.places}, after ${after.places}; box picture changed ${pictureChanged}, back after leaving ${restored}`];
    const row = { feature: 'topbar/hint/tooltip', hint: HINT, part: hit.lid, at, box, before, shown, after, textInMemory, valueChanged, pictureChanged, restored };
    return { ok: textInMemory && valueChanged && pictureChanged, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
