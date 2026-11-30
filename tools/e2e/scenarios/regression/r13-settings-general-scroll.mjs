// R13 (#1408, hardened Harness V2) settings-general-scroll:
// Report (L-064, #1384): Settings -> General must scroll cleanly with ZERO ghosting/smearing inside the pane.
// Hardened check:
// 1. No picture corruption outside Settings window (outDown == 0, outUp == 0).
// 2. Under 2% black/unpainted pixels inside Settings at bottom of scroll (blank < 0.02).
// 3. Interior scroll actually moved pixels (scrolledShare > 0.01 between top and down).
// 4. INTERIOR ROUND-TRIP INTEGRITY: scrolling 6 notches down then 6 notches back up must restore the top view
//    inside the Settings content rect (roundTripDiffShare <= 0.02), catching interior scroll ghosting/trails!
import { blankShare, changedIn, changedOutside, picture, settingsPage, sleep, startDefault, result, topbarMeasuredRect } from './common.mjs';

const SCENARIO = {
  name: 'settings-general-scroll',
  report: 'R13',
  expect: 'Settings > General scrolled down and up (6 notches each): no outside leak, <2% black, visible scroll delta, AND <=2% interior round-trip diff (catches scroll ghosting)',
  expectFail: null,
};
const NOTCHES = 6;
const MAX_ROUNDTRIP_DIFF_SHARE = 0.02;
const MIN_SCROLL_DELTA_SHARE = 0.01;

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const sp = await settingsPage(guest, 'General');
    if (!sp.page || !sp.st) return result(false, (await guest.state())?.state ?? null, [...start.notes, sp.why ?? 'no General page']);
    await sleep(800);
    const st = sp.st;
    const rect = { x: st.ax, y: st.ay, w: st.w, h: st.h };
    // Interior content rect (inset past titlebar/tabs/scrollbar to isolate scrolled General pane)
    const padX = Math.max(8, Math.round(st.w * 0.04));
    const padTop = Math.max(40, Math.round(st.h * 0.14));
    const padBottom = Math.max(12, Math.round(st.h * 0.04));
    const innerRect = {
      x: st.ax + padX,
      y: st.ay + padTop,
      w: Math.max(16, st.w - padX * 2 - 24),
      h: Math.max(16, st.h - padTop - padBottom),
    };
    const cx = innerRect.x + innerRect.w / 2;
    const cy = innerRect.y + innerRect.h / 2;
    await guest.move(await guest.pointAt(cx, cy));
    await sleep(1000);
    const top = await picture(guest);
    await guest.wheel(cx, cy, NOTCHES, 120);
    await sleep(900);
    const down = await picture(guest);
    await guest.wheel(cx, cy, NOTCHES, -120);
    await sleep(900);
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
    const scrolled = changedIn(top, down, innerRect);
    const scrolledShare = scrolled.total > 0 ? scrolled.n / scrolled.total : 0;
    const roundTrip = changedIn(top, up, innerRect);
    const roundTripDiffShare = roundTrip.total > 0 ? roundTrip.n / roundTrip.total : 1;
    const ghostingFree = roundTripDiffShare <= MAX_ROUNDTRIP_DIFF_SHARE;
    const actuallyScrolled = scrolledShare >= MIN_SCROLL_DELTA_SHARE;
    const ok = outDown === 0 && outUp === 0 && blank < 0.02 && actuallyScrolled && ghostingFree;
    const where = (b) => (b ? `(${b.x},${b.y}) ${b.w}x${b.h}` : 'none');
    const notes = [
      ...start.notes,
      `Settings at guest (${st.ax}, ${st.ay}) ${st.w}x${st.h}; outside diff: down ${outDown} px ${where(cd.box)}, up ${outUp} px ${where(cu.box)}; black share ${(blank * 100).toFixed(2)}%`,
      `Interior scroll check (${innerRect.w}x${innerRect.h}): scroll delta ${(scrolledShare * 100).toFixed(2)}% (>= ${(MIN_SCROLL_DELTA_SHARE * 100).toFixed(1)}%: ${actuallyScrolled}); round-trip diff(top, up) ${(roundTripDiffShare * 100).toFixed(2)}% (${roundTrip.n}/${roundTrip.total} px, <= ${(MAX_ROUNDTRIP_DIFF_SHARE * 100).toFixed(1)}%: ${ghostingFree})`,
    ];
    log(notes.slice(-2).join(' | '));
    return result(ok, (await guest.state())?.state ?? null, notes, {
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
