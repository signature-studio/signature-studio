import { defineScenario } from '../../lib/scenario.mjs';
import { beatsPerBar, clickPeaks, metronomeOn, playStart, playStop, rest, setMetronome } from '../../lib/audio.mjs';
import { picture, waitGone, windowTable } from '../../lib/common.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { regionHash } from '../../lib/picture.mjs';
import { goTab, openSettings, panelOnPage, settingsWin } from '../../lib/settings.mjs';

// The knobs are drawn into the panel, not exposed as child windows. Below Timebase
// and the mode selector, the two dark fields are Numerator and Denominator.
function numerator(pic, panel) {
  const x = Math.floor(panel.x + 0.06 * panel.w);
  const background = Math.floor(panel.x + 0.65 * panel.w);
  const red = (x, y) => pic.bytes[y * pic.stride + 4 * x];
  const fields = [];
  let top = null;
  for (let y = panel.y + Math.floor(panel.h * 0.54); y <= panel.y + panel.h; y++) {
    // Sample across the field so the light text does not split a dark row.
    const dark = y < panel.y + panel.h && [-16, -8, 0, 8, 16]
      .filter((dx) => red(background, y) - red(x + dx, y) >= 14).length >= 3;
    if (dark) top ??= y;
    else if (top !== null) {
      if (y - top >= 12) fields.push({ top, bottom: y });
      top = null;
    }
  }
  if (fields.length !== 2) throw new Error(`Time settings: expected Numerator and Denominator, found ${JSON.stringify(fields)}`);
  const { top: y, bottom } = fields[0];
  return { x, y: Math.floor((y + bottom) / 2), ink: { x: x - 21, y, w: 21, h: bottom - y } };
}

async function measureBeats(guest) {
  const capture = await clickPeaks(guest, 10);
  return capture?.valid ? beatsPerBar(capture.clicks) : null;
}

async function closeSettings(guest) {
  const t = await windowTable(guest);
  const win = settingsWin(t);
  if (!win) return true;
  const caption = subtree(t, win.lid).find((c) => c.vis && c.cls === 'TNewCaption');
  const r = caption && absoluteRect(t, caption.lid);
  if (!r) return false;
  // Locate the close glyph in the right end of the live caption, away from its title.
  const p = await picture(guest);
  const ink = [];
  for (let y = r.y + Math.floor(r.h / 4); y < r.y + Math.ceil(r.h * 3 / 4); y++) {
    for (let x = r.x + r.w - r.h; x < r.x + r.w; x++) {
      const i = y * p.stride + 4 * x;
      if (p.bytes[i] > 100 && p.bytes[i + 1] > 100 && p.bytes[i + 2] > 100) ink.push({ x, y });
    }
  }
  if (ink.length === 0) return false;
  const xs = ink.map((p) => p.x), ys = ink.map((p) => p.y);
  await guest.click((Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2);
  return waitGone(guest, [win.lid], 5000);
}

export default defineScenario({
  id: 'audio/time-signature-wheel',
  covers: ['audio/transport/time-signature'],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest }) {
    const metronomeWas = await metronomeOn(guest);
    let box, needsUndo = false, before, after, back, changed;
    try {
      if (!(await openSettings(guest)).w || !(await goTab(guest, 'Project'))) throw new Error('F10 > Project did not open');
      const settings = await panelOnPage(guest, 'Project', 'Time settings');
      const panel = settings?.panel;
      if (!panel?.rect || !settings.t.children.some((c) => c.lid === panel.lid && c.vis)) throw new Error('No visible Time settings panel on the Project sheet');
      await rest(guest);
      const pic = await picture(guest);
      box = numerator(pic, panel.rect);
      const original = regionHash(pic, box.ink);
      if (!(await setMetronome(guest, true)) || !(await playStart(guest))) throw new Error('Could not start the metronome');
      before = await measureBeats(guest);
      await guest.wheel(box.x, box.y, 1, 120);
      needsUndo = true;
      await rest(guest);
      await sleep(500);
      changed = regionHash(await picture(guest), box.ink) !== original;
      after = await measureBeats(guest);
      await guest.wheel(box.x, box.y, 1, -120);
      needsUndo = false;
      await rest(guest);
      await sleep(500);
      back = await measureBeats(guest);
    } finally {
      if (needsUndo) await guest.wheel(box.x, box.y, 1, -120);
      const stopped = await playStop(guest);
      const metronome = await setMetronome(guest, metronomeWas);
      const closed = await closeSettings(guest);
      if (!closed || !stopped || metronome !== metronomeWas) throw new Error(`Cleanup: Settings closed=${closed}, stopped=${stopped}, metronome restored=${metronome === metronomeWas}`);
    }
    return {
      ok: changed && before !== null && after === before + 1 && back === before,
      engineState: (await guest.state())?.state ?? null,
      results: { before, after, back, numeratorChanged: changed },
      notes: [`beats per bar: ${before} -> ${after} -> ${back}; Numerator pixels changed: ${changed}`],
    };
  },
});
