// Correlate the guest's BPM text and tempo event with the visible digits' change and restoration.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { picture } from '../../lib/common.mjs';
import { clipRect } from '../../lib/picture.mjs';
import { rest } from '../../lib/audio.mjs';
import { valuePanel } from './_value-menu.mjs';

const PART = 'tquickedittoolbarpanel-8';
const NOTCHES = 3;
// one wheel notch is 120 (WHEEL_DELTA), sent as 120 x DPR (lib/topbar.mjs WHEEL_NOTCH)
const WHEEL_NOTCH = 120;
const TEXT_WAIT_MS = 5000;
const TEMPO_LOG = 'window.__app.engineLog().filter(function (l) { return /onTempoChange\\(/.test(l); })';
const TEMPO_VALUE = /onTempoChange\((\d+\.\d{3})\)/;

// The wheel changes the control's focus tint even after the pointer moves away.
// Compare dark digit strokes, rather than requiring the background's RGB to match.
async function digitMask(guest, region) {
  const pic = await picture(guest);
  const bounds = clipRect(pic, region);
  if (!bounds) throw new Error('Tempo digit box is outside the picture');
  const [x0, y0, x1, y1] = bounds;
  const mask = new Uint8Array((x1 - x0) * (y1 - y0));
  let i = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = y * pic.stride + x * 4;
    mask[i++] = pic.bytes[p] + pic.bytes[p + 1] + pic.bytes[p + 2] < 3 * 110 ? 1 : 0;
  }
  return mask;
}

const distance = (a, b) => a.reduce((n, pixel, i) => n + Number(pixel !== b[i]), 0);

/** the tempo the engine reported last (its log line, e.g. 140.000), or null */
async function lastTempo(guest) {
  const lines = await guest.ev(`${TEMPO_LOG}.slice(-1)`);
  const m = TEMPO_VALUE.exec(String(lines[0] ?? ''));
  return m ? m[1] : null;
}

/** The BPM label for the tempo event, not an unrelated occurrence of the number. */
async function memoryText(guest, value) {
  const t0 = Date.now();
  const label = `${value} BPM`;
  for (;;) {
    const t = await guest.ev(`window.__app.guestText(${JSON.stringify([label])}, 40, 1)`);
    const run = (t.near ?? []).flatMap((n) => n.runs.map(String)).find((r) => r === label) ?? null;
    if (run || Date.now() - t0 >= TEXT_WAIT_MS) return run;
    await sleep(500);
  }
}

export default defineScenario({
  id: 'topbar/value-tempo',
  covers: ['topbar/value/tempo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const { hit, rect } = await valuePanel(guest, PART);
    const engineState = (await guest.state())?.state ?? null;
    if (!rect) return { ok: false, engineState, notes: ['Tempo: no visible panel #8 rectangle in the window table'], results: [] };
    const { x, y, w, h } = rect;
    const at = { x: x + 0.82 * w, y: y + 0.5 * h };
    // Crop the digits inside the 196×41 reference panel, excluding the border and arrows.
    const box = { x: x + w * 143 / 196, y: y + h * 11 / 41, w: w * 41 / 196, h: h * 20 / 41 };
    const notes = [`Tempo: window table panel #8 lid ${hit.lid} at ${x},${y} ${w}x${h}; wheel at ${at.x},${at.y}`];
    const dpr = await guest.ev('window.devicePixelRatio');
    const before = await lastTempo(guest);
    if (before === null) return { ok: false, engineState, notes: [...notes, 'no onTempoChange in the engine log: the tempo value is unknown'], results: [] };
    await rest(guest);
    const originalDigits = await digitMask(guest, box);
    await guest.wheel(at.x, at.y, NOTCHES, WHEEL_NOTCH * dpr);
    let after, changedDigits, text;
    try {
      await sleep(1200);
      after = await lastTempo(guest);
      // Read the hover's text before moving away to compare the digit box without hover.
      text = after === null ? null : await memoryText(guest, after);
      await rest(guest);
      changedDigits = await digitMask(guest, box);
    } finally {
      await guest.wheel(at.x, at.y, NOTCHES, -WHEEL_NOTCH * dpr);
      await sleep(1200);
      await rest(guest);
    }
    const restored = await lastTempo(guest);
    const changed = after !== null && after !== before;
    const restoredDigits = await digitMask(guest, box);
    const pixels = {
      changed: distance(originalDigits, changedDigits),
      restored: distance(originalDigits, restoredDigits),
      reversed: distance(changedDigits, restoredDigits),
    };
    const pictureChanged = pixels.changed > 0;
    const pictureRestored = pixels.restored < Math.min(pixels.changed, pixels.reversed);
    notes.push(`tempo ${before} -> ${after} after ${NOTCHES} wheel notches down; guest BPM text ${text ?? 'not found'}; wheel up restored ${restored}; digit-stroke differences: changed ${pixels.changed}, restored vs original ${pixels.restored}, restored vs changed ${pixels.reversed}`);
    const row = { feature: 'topbar/value/tempo', before, after, restored, changed, pictureChanged, pictureRestored, pixels, memoryText: text, part: hit.lid, rect, dpr };
    return { ok: changed && pictureChanged && text !== null && restored === before && pictureRestored, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
