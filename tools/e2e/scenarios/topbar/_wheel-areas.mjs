// A top bar part's wheel judged by areas (Issue #3106). The part's rectangle is cut into areas and each area is hashed. An area that
// changes without input (before the wheel, in any no-input sample) moves by itself and is not judged. A still area counts as a wheel
// effect only when the wheel changes it, the change holds, and the opposite notches return it to its picture from before the wheel.
// The return check refuses a one-shot self-change after the baseline (it does not revert under the opposite notches), which a
// no-input window ending before the wheel cannot exclude. Residual limit: a periodic self-motion whose period matches the sampling
// interval is not excluded, and an area whose wheel effect does not revert (a clamp at the end of its range, or an irreversible
// change) is graded as no effect, so it is reported as changed but not returned.
import { traceOn } from '../../lib/input.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { regionHash } from '../../lib/picture.mjs';
import { findPart, partOf, partTargetPoint } from '../../lib/topbar.mjs';
import { traceHits } from './_part-trace.mjs';

const AREA_W = 64;
const AREA_H = 41;
const NOTCHES = 3;
// guest.wheel waits 300 ms after each notch, including the last one.
const NO_INPUT_MS = NOTCHES * 300;
// one wheel notch is 120 x DPR (the same as tools/e2e/lib/topbar.mjs)
const WHEEL_NOTCH = 120;
const HASH_CHARS = 16;

/** the areas of a rectangle: cells of AREA_W x AREA_H guest px in rows, the last column and row cut at the rectangle's edge */
export function areasOf(r) {
  const out = [];
  for (let y = r.y; y < r.y + r.h; y += AREA_H) {
    for (let x = r.x; x < r.x + r.w; x += AREA_W) {
      out.push({ x, y, w: Math.min(AREA_W, r.x + r.w - x), h: Math.min(AREA_H, r.y + r.h - y) });
    }
  }
  return out;
}

/** the short SHA-256 of each area, in the order of `areas` (one picture for all of them) */
async function hashAreas(guest, areas) {
  const pic = await picture(guest);
  return areas.map((a) => regionHash(pic, a).slice(0, HASH_CHARS));
}

async function sampleWindow(guest, areas, action) {
  await action();
  await sleep(1200);
  const after = await hashAreas(guest, areas);
  await sleep(1000);
  return { after, later: await hashAreas(guest, areas) };
}

/** whether an area of the guest px grid meets a window's rectangle */
function meets(a, w) {
  return a.x < w.x + w.w && w.x < a.x + a.w && a.y < w.y + w.h && w.y < a.y + a.h;
}

/**
 * Grade against the no-input samples and the wheel samples. `s.covered[i]` marks an area under a window that the wheel opened (not judged).
 * attributed: still, changed by the wheel and held (`after === later`), and returned to `preWheel` by the opposite notches (`back === backLater === preWheel`).
 */
export function gradeAreas(areas, s) {
  return areas.map((a, i) => {
    const idle = s.idle.map((h) => h[i]);
    const before = s.before[i], control = s.control[i], settled = s.settled[i];
    const noWheelAfter = s.noWheel.after[i], noWheelLater = s.noWheel.later[i];
    const preWheel = s.preWheel[i], after = s.after[i], later = s.later[i];
    const back = s.back[i], backLater = s.backLater[i];
    const covered = s.covered[i];
    const quiet = [...idle, before, control, settled, noWheelAfter, noWheelLater, preWheel];
    const animating = quiet.some((h) => h !== preWheel);
    const changed = after !== preWheel && after === later;
    const returned = back === preWheel && backLater === preWheel;
    return { ...a, idle, before, control, settled, noWheelAfter, noWheelLater, preWheel, after, later, back, backLater, animating, covered, changed, returned, attributed: changed && returned && !animating && !covered };
  });
}

/** the areas as spans within their rows (`x a-b y c-d`), so that a part that moves by itself gives a short note */
function spanText(list) {
  const out = [];
  for (const y of [...new Set(list.map((a) => a.y))].sort((p, q) => p - q)) {
    const cells = list.filter((a) => a.y === y).sort((p, q) => p.x - q.x);
    let s = cells[0];
    let e = s.x + s.w;
    for (const a of [...cells.slice(1), null]) {
      if (a && a.x === e) { e = a.x + a.w; continue; }
      out.push(`x ${s.x}-${e} y ${y}-${y + s.h}`);
      if (a) { s = a; e = a.x + a.w; }
    }
  }
  return out;
}

/** one wheel on a topbar part, graded by areas. ok: a still area changed under the wheel and returned under the opposite notches. Returns { ok, engineState, notes, results } */
export async function wheelByAreas(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const engineState = (await guest.state())?.state ?? null;
  if (!hit || !rect || rect.w < 1 || rect.h < 1) {
    return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} with an area in the window table`], results: [] };
  }
  const base = await openLids(guest);
  const dpr = await guest.ev('window.devicePixelRatio');
  const c = partTargetPoint(t, hit, rect, { slug, op: 'wheel', dpr });
  const areas = areasOf(rect);
  const from = await guest.ev('window.__app.engineCount()');
  await traceOn(guest);
  const idle = [await hashAreas(guest, areas)];
  await sleep(1200);
  idle.push(await hashAreas(guest, areas));
  await sleep(1000);
  idle.push(await hashAreas(guest, areas));
  const before = await hashAreas(guest, areas);
  await sleep(1000);
  const control = await hashAreas(guest, areas);
  await sleep(1000);
  const settled = await hashAreas(guest, areas);
  const noWheel = await sampleWindow(guest, areas, () => sleep(NO_INPUT_MS));
  const preWheel = await hashAreas(guest, areas);
  const { after, later } = await sampleWindow(guest, areas, () => guest.wheel(c.x, c.y, NOTCHES, WHEEL_NOTCH * dpr));
  const { after: back, later: backLater } = await sampleWindow(guest, areas, () => guest.wheel(c.x, c.y, NOTCHES, -WHEEL_NOTCH * dpr));
  const fresh = await newWindows(guest, base);
  const shown = [...fresh.pops, ...fresh.others];
  const opened = shown.map((w) => w.cls);
  const covered = areas.map((a) => shown.some((w) => meets(a, w)));
  await closeNew(guest, base);
  const hits = await traceHits(guest, from, 'wheel');

  const graded = gradeAreas(areas, { idle, before, control, settled, noWheel, preWheel, after, later, back, backLater, covered });
  const still = graded.filter((g) => !g.animating && !g.covered);
  const moving = graded.filter((g) => g.animating);
  const effect = graded.filter((g) => g.attributed);
  const movingChanged = moving.filter((g) => g.changed);
  const notReturned = still.filter((g) => g.changed && !g.returned);
  const ok = effect.length > 0;
  const verdict = ok
    ? 'effect in a still area (changed by the wheel, returned by the opposite notches)'
    : still.length === 0
      ? 'no verifiable effect (every area moves by itself or is under a new window)'
      : notReturned.length > 0
        ? 'no verifiable effect (changed in still areas, not returned by the opposite notches)'
        : movingChanged.length > 0
          ? 'no verifiable effect (changed only in areas that move by themselves)'
          : 'no effect in the still areas';
  const short = (hs) => hs.map((h) => h.slice(0, 8)).join('/');
  const hashOf = (g) => [
    `no-wheel ${short([g.settled, g.noWheelAfter, g.noWheelLater])}`,
    `wheel ${short([g.preWheel, g.after, g.later])}`,
    `reverse ${short([g.back, g.backLater])}`,
  ].join('; ');
  const note = `${slug} wheel by areas: ${verdict}; areas ${graded.length} of ${AREA_W}x${AREA_H}: still ${still.length}, moving ${moving.length}, under a new window ${covered.filter(Boolean).length}; still and changed and returned ${effect.length}, still and changed not returned ${notReturned.length}, moving and changed ${movingChanged.length}; rect ${rect.x},${rect.y} ${rect.w}x${rect.h} at ${Math.round(c.x)},${Math.round(c.y)} dpr ${dpr}; opened ${opened.join(',') || 'none'}`;
  const notes = [
    note,
    ...effect.map((g) => `${slug} area ${g.x},${g.y} ${g.w}x${g.h}: still, changed by the wheel, returned by the opposite notches (${hashOf(g)})`),
    ...notReturned.map((g) => `${slug} area ${g.x},${g.y} ${g.w}x${g.h}: still, changed by the wheel, not returned by the opposite notches, not judged (${hashOf(g)})`),
    ...movingChanged.map((g) => `${slug} area ${g.x},${g.y} ${g.w}x${g.h}: moves by itself, changed after the wheel, not judged (${hashOf(g)})`),
    ...(moving.length ? [`${slug} moving areas (not judged): ${spanText(moving).join('; ')}`] : []),
    ...hits,
  ];
  const row = { part: slug, op: 'wheel', byArea: true, cls: spec.cls, n: spec.n, lid: hit.lid, rect, point: c, areaW: AREA_W, areaH: AREA_H, still: still.length, moving: moving.length, effect: effect.length, notReturned: notReturned.length, opened, areas: graded };
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
}
