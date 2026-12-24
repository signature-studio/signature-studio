// topbar/wheel-twpcontrol: wheel notches at the centre of the top bar's part twpcontrol (TWPControl #1, its place from the window table). The wheel must reach the part, and the part's picture must change with no other input.
// Reached: the engine's `hit: wheel` line names the window under the pointer (its final hwnd, mapped to a lid by the window-API trace); it is the part or one of its child windows.
// Response: that window's own picture changes (not by itself). The part layer is the picture of the part's rectangle, graded by lib/topbar.mjs gradePartOperation.
// The centre is wheeled here, not by partOperation: lib/topbar.mjs sends a wheel on twpcontrol to the Playlist grid.
// The displays are the fixed DPRs only (4k-dpr1, 4k-dpr2): at 4k-random DPRs such as 2.35 and 2.72 the centre is the empty Pattern Picker, which is why
// lib/topbar.mjs aims at the grid there; the grid is wheeled by topbar/wheel-twpcontrol-grid on every display (4k-random included).
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { traceOn } from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';
import { regionColours, regionHash } from '../../lib/picture.mjs';
import { findPart, gradePartOperation, partOf } from '../../lib/topbar.mjs';

const WHEEL_NOTCH = 120;
// the engine's hit line for a wheel (lib/input.mjs parseHit reads only move, down and up): the window the pointer's hit test chose (its final hwnd)
const FINAL = / final=(0x[0-9a-f]+|0) /;
const within = (q, p) => q !== null && p.x >= q.x && p.y >= q.y && p.x < q.x + q.w && p.y < q.y + q.h;

/** the hashes of the rectangles, all from one read of the picture */
async function hashRects(guest, rects) {
  const pic = await picture(guest);
  return rects.map((q) => regionHash(pic, q));
}

/** the window the trace names for an hwnd (` 0x7f9900a8 lid=42 cls="TEventEditForm"`): its lid and class; null when the trace has none */
function windowOf(lines, hwnd) {
  const re = new RegExp(` ${hwnd} lid=(\\d+) cls="([^"]*)"`);
  for (const l of lines) {
    const m = re.exec(l);
    if (m) return { lid: Number(m[1]), cls: m[2] };
  }
  return null;
}

async function centreWheel(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const r = hit ? absoluteRect(t, hit.lid) : null;
  const engineState = (await guest.state())?.state ?? null;
  if (!r || r.w < 1 || r.h < 1) {
    return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} with an area in the window table`], results: [] };
  }
  const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  const holders = t.children.filter((k) => k.vis && within(absoluteRect(t, k.lid), c)).map((k) => `lid ${k.lid} ${k.cls}`);
  const owners = [hit, ...subtree(t, hit.lid)]
    .filter((k) => k.vis && within(absoluteRect(t, k.lid), c))
    .map((k) => ({ lid: k.lid, cls: k.cls, rect: absoluteRect(t, k.lid) }));
  const rects = [r, ...owners.map((o) => o.rect)];
  const dpr = await guest.ev('window.devicePixelRatio');
  const from = await guest.ev('window.__app.engineCount()');
  const base = await openLids(guest);
  const [before, ...ownBefore] = await hashRects(guest, rects);
  await sleep(1000);
  const [control, ...ownControl] = await hashRects(guest, rects);
  const p = await guest.pointAt(c.x, c.y);
  const under = await guest.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); return e ? [e.tagName, e.id || null].filter(Boolean).join(' ') : null; })()`);
  let after, ownAfter;
  await traceOn(guest);
  try {
    await guest.wheel(c.x, c.y, 3, WHEEL_NOTCH * dpr);
    await sleep(1200);
    [after, ...ownAfter] = await hashRects(guest, rects);
  } finally {
    await guest.ev('window.__app.windowApiTrace(false)');
  }
  const { lines } = await guest.ev(`window.__app.engineLogSince(${Number(from)})`);
  const text = lines.map((l) => String(l).replace(/^\[err\] /, ''));
  const hits = text.filter((l) => l.startsWith('hit: wheel '));
  const reachedHits = hits.map((l) => FINAL.exec(l)?.[1]).filter((f) => f !== undefined && f !== '0' && f !== '0x0');
  const hwnd = reachedHits.length ? reachedHits[0] : null;
  const win = hwnd ? windowOf(text, hwnd) : null;
  const reached = win !== null && (win.lid === hit.lid || subtree(t, hit.lid).some((k) => k.lid === win.lid));
  const named = hwnd ? text.filter((l) => l.includes(hwnd)) : [];
  const wmLines = named.filter((l) => l.includes('WM_MOUSEWHEEL')).length;
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others].map((w) => w.cls);
  await closeNew(guest, base);
  const part = gradePartOperation({ op: 'wheel', slug, before, control, after, popsCount: fresh.pops.length, openedCount: opened.length });
  const idx = win ? owners.findIndex((o) => o.lid === win.lid) : -1;
  const own = idx >= 0 ? owners[idx] : null;
  const ownGrade = own
    ? gradePartOperation({ op: 'wheel', slug, before: ownBefore[idx], control: ownControl[idx], after: ownAfter[idx], popsCount: 0, openedCount: 0 })
    : null;
  const ok = part.ok && reached && ownGrade !== null && ownGrade.ok;
  const colours = regionColours(await picture(guest), r);
  const verdict = ok
    ? 'effect'
    : reachedHits.length === 0
      ? 'no effect (the wheel reached no window)'
      : win === null
        ? 'no effect (the trace has no lid for the window the wheel reached)'
        : !reached
          ? 'no effect (the wheel reached a window outside the part)'
          : part.animating || ownGrade?.animating
            ? 'no verifiable effect (moves by itself)'
            : 'no effect';
  const windowText = win ? `lid ${win.lid} ${win.cls}${reached ? ' (the part or its child)' : ' (not the part or its child)'}` : hwnd ? `not in the trace (final ${hwnd})` : 'none';
  const receiverText = ownGrade ? `${ownGrade.changed ? 'changed' : 'unchanged'}${ownGrade.animating ? ', moves by itself' : ''}` : 'not under the point';
  const note = `${slug} wheel at the centre: ${verdict} (window ${windowText}; WM_MOUSEWHEEL ${hits.length} hit lines, ${hwnd ? `final ${hwnd}, ${wmLines} trace lines` : 'no window hit'}; receiver ${receiverText}; part picture ${part.changed ? 'changed' : 'unchanged'}${part.animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; rect ${r.x},${r.y} ${r.w}x${r.h} at ${Math.round(c.x)},${Math.round(c.y)} colours ${colours}; holders ${holders.join(', ') || 'none'}; under the point ${under ?? 'none'})`;
  const row = {
    part: slug,
    op: 'wheel',
    cls: spec.cls,
    n: spec.n,
    lid: hit.lid,
    rect: r,
    point: c,
    before,
    control,
    after,
    animating: part.animating,
    changed: part.changed,
    attributedChange: part.attributedChange,
    opened,
    holders,
    colours,
    under,
    hwnd,
    window: win ? { lid: win.lid, cls: win.cls } : null,
    reached,
    receiver: own ? { lid: own.lid, cls: own.cls, rect: own.rect, changed: ownGrade.changed, animating: ownGrade.animating, attributedChange: ownGrade.attributedChange } : null,
  };
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes: [note, ...hits, ...named.slice(0, 6)], results: [row] };
}

export default defineScenario({
  id: 'topbar/wheel-twpcontrol',
  covers: ['topbar/wheel/twpcontrol', 'topbar/part/twpcontrol'],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest }) {
    return centreWheel(guest, 'twpcontrol');
  },
});
