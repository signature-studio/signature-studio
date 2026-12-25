// topbar/click-tquickedittoolbarpanel: a left click: the picture of the part changes, or a window opens, on the top bar's part tquickedittoolbarpanel (its place from the window table).
// Issue #3289 (a diagnosis at DPR 2): the click is judged as before, and ok is that verdict only. At DPR 2 the left button is then held on the part's centre for about HOLD_MS,
// and the part is read at three points: held (while the button is down), released (right after the release) and AFTER_MS after the release. Each picture is a screenshot of
// the part's rectangle alone (at DPR 2 its device pixels are the guest's); it gives the part's pixels that differ from the picture before the press, without those that already
// differ between two idle pictures SELF_GAP_MS apart (the part's own motion). The window table takes about 0.9 s, so each read of it has its own asked and returned times:
// held: read first, then the held picture, so the hold stays about one second; released and after release: the picture, then the table.
// The hold is a record only: it does not change ok, and the windows it opened are closed at the end, also when a read throws.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf, partOperation, partTargetPoint } from '../../lib/topbar.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';

const SLUG = 'tquickedittoolbarpanel';
const HOLD_MS = 1000;
const SELF_GAP_MS = 1000;
const AFTER_MS = 1200;

/** the part's rectangle (guest px) as a picture { w, h, stride, bytes } (RGBA): a screenshot of that rectangle of the desk box (the guest's pixels mapped to CSS px) */
async function sample(guest, desk, r) {
  const k = desk.w / desk.gw;
  const clip = { x: desk.x + r.x * k, y: desk.y + r.y * k, width: r.w * k, height: r.h * k };
  const { width, height, rgba } = decodePngRgba(await guest.page.screenshot({ clip, type: 'png' }));
  if (width !== r.w || height !== r.h) throw new Error(`the part's screenshot is ${width}x${height} px, the part is ${r.w}x${r.h} guest px`);
  return { w: width, h: height, stride: width * 4, bytes: rgba };
}

/** the pixels that differ between two pictures of the same size: 1 per pixel where they differ, row by row */
function diffMask(a, b) {
  const mask = new Uint8Array(a.w * a.h);
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const i = y * a.stride + 4 * x, j = y * b.stride + 4 * x;
      if (a.bytes[i] !== b.bytes[j] || a.bytes[i + 1] !== b.bytes[j + 1] || a.bytes[i + 2] !== b.bytes[j + 2]) mask[y * a.w + x] = 1;
    }
  }
  return mask;
}

/** the number of 1s in a mask, leaving out the pixels that the moving mask holds (when one is given) */
function countOf(mask, moving = null) {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] === 1 && (moving === null || moving[i] === 0)) n++;
  return n;
}

const label = (w) => `lid ${w.lid} ${w.cls} "${w.title}"`;
const elapsed = (from) => Date.now() - from;

/** one read: when it was asked and when it returned (ms from `from`), and its value */
async function timed(from, read) {
  const requestedMs = elapsed(from);
  const value = await read();
  return { requestedMs, returnedMs: elapsed(from), value };
}

/** the part held: its place, the baseline (two idle pictures, then the one before the press), the press, the reads at the three points, and the close of the windows that are new */
async function holdPart(guest) {
  const spec = partOf(SLUG);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  if (!hit || rect === null || rect.w < 1 || rect.h < 1) {
    return { notes: [`${SLUG} hold (DPR ${dpr}): no ${spec.cls} #${spec.n} with an area in the window table; no press is made`], row: { part: SLUG, dpr, found: false } };
  }
  const desk = await guest.desk();
  const c = partTargetPoint(t, hit, rect, { slug: SLUG, op: 'click', dpr });
  const p = await guest.pointAt(c.x, c.y);
  const idle = await sample(guest, desk, rect);
  await sleep(SELF_GAP_MS);
  const before = await sample(guest, desk, rect);
  const base = await openLids(guest);

  await guest.move(p);
  const button = (type) => guest.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, pointerType: 'mouse' });
  let down = false, pressedAt = 0, releasedAt = 0;
  let heldPic, heldWins, releasedPic, releasedWins, afterPic, afterWins, left;
  try {
    down = true;
    await button('mousePressed');
    pressedAt = Date.now();
    heldWins = await timed(pressedAt, () => newWindows(guest, base));
    await sleep(Math.max(0, pressedAt + HOLD_MS - Date.now()));
    heldPic = await timed(pressedAt, () => sample(guest, desk, rect));
    await button('mouseReleased');
    down = false;
    releasedAt = Date.now();
    releasedPic = await timed(releasedAt, () => sample(guest, desk, rect));
    releasedWins = await timed(releasedAt, () => newWindows(guest, base));
    await sleep(Math.max(0, releasedAt + AFTER_MS - Date.now()));
    afterPic = await timed(releasedAt, () => sample(guest, desk, rect));
    afterWins = await timed(releasedAt, () => newWindows(guest, base));
  } finally {
    if (down) await button('mouseReleased');
    left = await closeNew(guest, base);
  }

  const moving = diffMask(idle, before);
  const movingPx = countOf(moving);
  const points = [
    ['held', 'press', heldPic, heldWins],
    ['released', 'release', releasedPic, releasedWins],
    ['after release', 'release', afterPic, afterWins],
  ].map(([name, from, pic, wins]) => {
    const mask = diffMask(before, pic.value);
    return {
      point: name,
      from,
      requestedMs: pic.requestedMs,
      returnedMs: pic.returnedMs,
      windows: { requestedMs: wins.requestedMs, returnedMs: wins.returnedMs },
      changed: countOf(mask),
      notMoving: countOf(mask, moving),
      opened: [...wins.value.pops, ...wins.value.others].map((w) => ({ lid: w.lid, cls: w.cls, title: w.title })),
    };
  });

  const head = `${SLUG} hold (DPR ${dpr}, lid ${hit.lid} ${spec.cls}): rect ${rect.x},${rect.y} ${rect.w}x${rect.h}, press at ${Math.floor(c.x)},${Math.floor(c.y)}, held ${releasedAt - pressedAt} ms; part pixels moving by themselves (${SELF_GAP_MS} ms apart): ${movingPx}`;
  const lines = points.map((q) => `${SLUG} hold, ${q.point} (from the ${q.from}: picture requested at ${q.requestedMs} ms, returned at ${q.returnedMs} ms; windows requested at ${q.windows.requestedMs} ms, returned at ${q.windows.returnedMs} ms): part changed ${q.changed} px, not moving by themselves ${q.notMoving} px; opened ${q.opened.map(label).join(', ') || 'none'}`);
  const closing = `${SLUG} hold: windows still new after the close ${left.map(label).join(', ') || 'none'}`;
  return {
    notes: [head, ...lines, closing],
    row: {
      part: SLUG, dpr, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre: { x: Math.floor(c.x), y: Math.floor(c.y) },
      heldMs: releasedAt - pressedAt, movingPixels: movingPx, points, stillOpen: left.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title })),
    },
  };
}

export default defineScenario({
  id: 'topbar/click-tquickedittoolbarpanel',
  covers: ['topbar/click/tquickedittoolbarpanel', 'topbar/part/tquickedittoolbarpanel'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // no effect at DPR 2 in the runs of 2026-11-28 (the picture does not change, or changes with no menu; a candidate for PM triage, the cause is not confirmed: see the Issue #1509 report)
  async run({ guest }) {
    const click = await partOperation(guest, SLUG, 'click');
    let hold = { notes: [], row: null };
    if ((await guest.ev('window.devicePixelRatio')) === 2) {
      try {
        hold = await holdPart(guest);
      } catch (e) {
        const message = String(e?.message ?? e).slice(0, 200);
        hold = { notes: [`${SLUG} hold: threw ${message}`], row: { part: SLUG, threw: message } };
      }
    }
    return {
      ok: click.ok,
      engineState: (await guest.state())?.state ?? click.engineState,
      notes: [...click.notes, ...hold.notes],
      results: [...click.results, ...(hold.row ? [hold.row] : [])],
    };
  },
});
