// R13 (#1408, hardened Harness V2) settings-general-scroll:
// Report (L-064, #1384): Settings -> General must scroll cleanly with ZERO ghosting/smearing inside the pane.
// Hardened check:
// 1. No picture corruption outside Settings window (outDown == 0, outUp == 0).
// 2. Under 2% black/unpainted pixels inside Settings at bottom of scroll (blank < 0.02).
// 3. Interior scroll actually moved pixels (scrolledShare > 0.01 between top and down).
// 4. INTERIOR ROUND-TRIP INTEGRITY: scrolling 6 notches down then 10 notches (NOTCHES + 4, to guarantee hitting the y=0 top clamp under DPR2 smooth scroll)
//    back up must restore the top view inside the Settings content rect (roundTripDiffShare <= 0.02), catching scroll ghosting.
import { blankShare, changedIn, changedOutside, picture, settingsPage, sleep, startDefault, result, topbarMeasuredRect } from './common.mjs';

const SCENARIO = {
  name: 'settings-general-scroll',
  report: 'R13',
  expect: 'Settings > General scrolled down (6 notches) and up (10 notches to y=0 clamp): no outside leak, <2% black, visible scroll delta, AND <=2% interior round-trip diff (catches scroll ghosting)',
  expectFail: null,
};
const NOTCHES = 6;
const UP_NOTCHES = NOTCHES + 4;
const SETTLE_MS = 1300;
const MAX_ROUNDTRIP_DIFF_SHARE = 0.02;
const MIN_SCROLL_DELTA_SHARE = 0.01;

/**
 * Moves the pointer in steps from `from` to the neutral outer Settings border `park`, then performs a 1px post-leave move on that border.
 * Matches tools/e2e/lib/input.mjs:1303: FL Studio clears topbar hover-hint text on a follow-up mouseMoved after leaving a hovered control, whereas a single jump leaves stale hint text.
 */
export async function parkPointer(guest, from, park) {
  for (const f of [0.25, 0.5, 0.75, 1]) {
    const x = Math.round(from.x + (park.x - from.x) * f);
    const y = Math.round(from.y + (park.y - from.y) * f);
    await guest.move(await guest.pointAt(x, y));
  }
  await guest.move(await guest.pointAt(Math.max(0, park.x - 1), park.y));
  await guest.move(await guest.pointAt(park.x, park.y));
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const sp = await settingsPage(guest, 'General');
    if (!sp.page || !sp.st) return result(false, (await guest.state())?.state ?? null, [...start.notes, sp.why ?? 'no General page']);
    await sleep(800);
    const st = sp.st;
    const pg = sp.page;
    const rect = { x: st.ax, y: st.ay, w: st.w, h: st.h };
    // DPR-invariant proportional insets past titlebar/tabs/scrollbar to isolate the scrolled General pane
    const padX = Math.max(8, Math.round(st.w * 0.04));
    const padRight = Math.max(12, Math.round(st.w * 0.07));
    const padTop = Math.max(40, Math.round(st.h * 0.14));
    const padBottom = Math.max(12, Math.round(st.h * 0.04));
    const innerRect = {
      x: st.ax + padX,
      y: st.ay + padTop,
      w: Math.max(16, st.w - padX - padRight),
      h: Math.max(16, st.h - padTop - padBottom),
    };
    // Target General page centre first (matches tools/settings-scroll/measure.mjs & scrolls cleanly both down and up
    // without landing on a scrolled-into-view right-side control), with fallback to the right margin if needed.
    const wheelCandidates = [
      { x: Math.round(pg.ax + pg.w * 0.5), y: Math.round(pg.ay + pg.h * 0.5) },
      { x: Math.round(pg.ax + pg.w * 0.92), y: Math.round(pg.ay + pg.h * 0.5) },
    ];
    // Park pointer on Settings' outer bottom-right border (inside rect, outside innerRect & controls) in multi-step moves
    // before snapshots so control hover highlights never pollute roundTripDiffShare and FL Studio clears topbar hint text identically across shots.
    const park = { x: st.ax + st.w - 4, y: st.ay + st.h - 4 };
    let activeWheel = wheelCandidates[0];

    // Warm-up 2 notches up at y=0 top clamp (matching tools/settings-scroll/measure.mjs:368) so initial scrollbox
    // focus/highlight state is identical between `top` and `up` snapshots.
    await guest.wheel(activeWheel.x, activeWheel.y, 2, -120);
    await parkPointer(guest, activeWheel, park);
    await sleep(800);
    const top = await picture(guest);

    await guest.wheel(activeWheel.x, activeWheel.y, NOTCHES, 120);
    await parkPointer(guest, activeWheel, park);
    await sleep(SETTLE_MS);
    let down = await picture(guest);
    let scrolled = changedIn(top, down, innerRect);
    let scrolledShare = scrolled.total > 0 ? scrolled.n / scrolled.total : 0;

    if (scrolledShare < MIN_SCROLL_DELTA_SHARE && wheelCandidates.length > 1) {
      activeWheel = wheelCandidates[1];
      await guest.wheel(activeWheel.x, activeWheel.y, NOTCHES, 120);
      await parkPointer(guest, activeWheel, park);
      await sleep(SETTLE_MS);
      down = await picture(guest);
      scrolled = changedIn(top, down, innerRect);
      scrolledShare = scrolled.total > 0 ? scrolled.n / scrolled.total : 0;
    }

    await guest.wheel(activeWheel.x, activeWheel.y, UP_NOTCHES, -120);
    await parkPointer(guest, activeWheel, park);
    await sleep(SETTLE_MS);
    const up = await picture(guest);
    const measured = topbarMeasuredRect(top.windows);
    const excludedRects = measured ? [measured] : [];
    const cd = changedOutside(top, down, rect, excludedRects);
    const cu = changedOutside(down, up, rect, excludedRects);
    const outDown = cd.n;
    const outUp = cu.n;
    const inDown = measured ? changedIn(top, down, measured).n : null;
    const inUp = measured ? changedIn(down, up, measured).n : null;
    const blank = blankShare(down, rect);
    const roundTrip = changedIn(top, up, innerRect);
    const roundTripDiffShare = roundTrip.total > 0 ? roundTrip.n / roundTrip.total : 1;
    const ghostingFree = roundTripDiffShare <= MAX_ROUNDTRIP_DIFF_SHARE;
    const actuallyScrolled = scrolledShare >= MIN_SCROLL_DELTA_SHARE;
    const ok = outDown === 0 && outUp === 0 && blank < 0.02 && actuallyScrolled && ghostingFree;
    const where = (b) => (b ? `(${b.x},${b.y}) ${b.w}x${b.h}` : 'none');
    const notes = [
      ...start.notes,
      `Settings at guest (${st.ax}, ${st.ay}) ${st.w}x${st.h}; wheel (${activeWheel.x},${activeWheel.y}), park (${park.x},${park.y}); outside diff: down ${outDown} px ${where(cd.box)}, up ${outUp} px ${where(cu.box)}; black share ${(blank * 100).toFixed(2)}%`,
      `Interior scroll check (${innerRect.w}x${innerRect.h}): scroll delta ${(scrolledShare * 100).toFixed(2)}% (>= ${(MIN_SCROLL_DELTA_SHARE * 100).toFixed(1)}%: ${actuallyScrolled}); round-trip diff(top, up) ${(roundTripDiffShare * 100).toFixed(2)}% (${roundTrip.n}/${roundTrip.total} px, <= ${(MAX_ROUNDTRIP_DIFF_SHARE * 100).toFixed(1)}%: ${ghostingFree})`,
    ];
    log(notes.slice(-2).join(' | '));
    return result(ok, (await guest.state())?.state ?? null, notes, {
      wheelAt: activeWheel,
      parkAt: park,
      outDown,
      outUp,
      outDownBox: cd.box,
      outUpBox: cu.box,
      excludedRects,
      excludedChanged: { down: inDown, up: inUp },
      blank: Number(blank.toFixed(4)),
      scrolledShare: Number(scrolledShare.toFixed(4)),
      roundTripDiffPx: roundTrip.n,
      roundTripTotalPx: roundTrip.total,
      roundTripDiffShare: Number(roundTripDiffShare.toFixed(4)),
      ghostingFree,
    });
  },
};
