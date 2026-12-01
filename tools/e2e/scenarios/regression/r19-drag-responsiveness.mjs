// R19 (Project Crucible Perceptual QA) drag-responsiveness:
// Catches 3 real UX regressions agents previously missed during Playlist & Piano Roll bottom-right drags:
// 1. Active-drag real canvas present FPS floor (samples canvasPresentedFrames / deskStats.presents, NOT idle rAF).
// 2. Post-drop tail-motion ("inertia") budget: canvas must stop moving within <=150ms after final pointermove
//    (catches uncoalesced WM_MOUSEMOVE backlog replaying stale drags for 200-500ms after mouse stops).
// 3. Top & left edge artifact check: compares moved window's top/left 16px strips against pre-drag strips
//    (shifted by dx, dy) and checks newly exposed top/left strips for unpainted black seams.
import { evaluateDragResponsiveness, isSoftwareRenderer, shiftedRegionDiff } from '../../lib/perceptual.mjs';
import { blankShare, changedIn, kOf, picture, PIANO_ROLL, result, sleep, startDefault, table, waitRow } from './common.mjs';

const SCENARIO = {
  name: 'drag-responsiveness',
  report: 'R19',
  expect: 'Playlist & Piano Roll bottom-right drags: active present FPS >= 16 (GPU) / >= 2.5 (software 2D CI), post-drop tail motion <= 150ms (no inertia backlog), top/left edge diff <= 4%, exposed blank < 5%',
  expectFail: null,
};

const MIN_ACTIVE_PRESENT_FPS_GPU = 16;
const MIN_ACTIVE_PRESENT_FPS_SW = 2.5;
const MAX_TAIL_MOTION_MS = 150;
const EDGE_STRIP_PX = 16;
const MAX_EDGE_DIFF_SHARE = 0.04;
const MAX_EXPOSED_BLANK = 0.05;

const READ_PRESENTS = `(() => {
  const a = window.__app;
  if (!a) return 0;
  if (typeof a.canvasPresentedFrames === 'number') return a.canvasPresentedFrames;
  return a.deskStats && typeof a.deskStats.presents === 'number' ? a.deskStats.presents : 0;
})()`;

async function dragWindowBottomRight(guest, win, dx, dy, minActivePresentFps, steps = 18) {
  const k = await kOf(guest);
  // Locate the real TNewCaption child of `win` and grab right-of-center empty caption bar (x=68%, y=50%),
  // clearing both the left toolbar/target-channel icons (which occupy ~40-50% on screen-clamped DPR 2 Playlist)
  // and the right-side minimize/maximize/close buttons (~88-100%).
  const rowsBefore = await table(guest);
  const cap = rowsBefore.find((c) => c.child && c.parent === win.lid && c.cls === 'TNewCaption' && c.vis && c.w > 10 && c.h > 6);
  const from = cap
    ? { x: Math.round(cap.ax + cap.w * 0.68), y: Math.round(cap.ay + cap.h * 0.5) }
    : { x: Math.round(win.ax + win.w * 0.68), y: Math.round(win.ay + Math.max(8, 11 * k)) };
  const to = { x: from.x + Math.round(dx * k), y: from.y + Math.round(dy * k) };
  const a = await guest.pointAt(from.x, from.y);
  const b = await guest.pointAt(to.x, to.y);

  // Bring window to front Z-order and focus its caption before capturing picBefore so uncovering an occluded
  // top/left edge or changing unfocused->focused titlebar tint does not false-positive topEdge/leftEdge.
  // Sleep >=550ms to both let 4K software-2d finish painting (~280ms/frame) and clear Win32's 500ms double-click window.
  await guest.move(a);
  await guest.press(a, 'left', 1);
  await sleep(550);
  const picBefore = await picture(guest);
  await guest.move(a);
  const p0 = await guest.ev(READ_PRESENTS);
  const tStart = performance.now();
  await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  for (let i = 1; i <= steps; i++) {
    await guest.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: a.x + ((b.x - a.x) * i) / steps,
      y: a.y + ((b.y - a.y) * i) / steps,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'mouse',
    });
    await sleep(16);
  }
  await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  const tDrop = performance.now();
  const p1 = await guest.ev(READ_PRESENTS);
  const activeSecs = Math.max(0.05, (tDrop - tStart) / 1000);
  const activePresentFps = (p1 - p0) / activeSecs;

  // Sample consecutive frames for 480ms post-drop to catch uncoalesced WM_MOUSEMOVE inertia tail
  const boundingRect = {
    x: Math.max(0, Math.min(win.ax, win.ax + Math.round(dx * k)) - 8),
    y: Math.max(0, Math.min(win.ay, win.ay + Math.round(dy * k)) - 8),
    w: win.w + Math.abs(Math.round(dx * k)) + 16,
    h: win.h + Math.abs(Math.round(dy * k)) + 16,
  };
  let prevPic = await picture(guest);
  const postDropSamples = [];
  while (performance.now() - tDrop < 480) {
    await sleep(40);
    const tMs = performance.now() - tDrop;
    const curPic = await picture(guest);
    const diff = changedIn(prevPic, curPic, boundingRect);
    postDropSamples.push({ tMs: Math.round(tMs), changedPx: diff.n });
    prevPic = curPic;
  }

  // If initial 33MB 4K dump exceeded the 480ms post-drop window (0 samples), take one fresh settled frame
  // so picAfter always matches the final dropped window coordinates in rowsAfter (never stale tDrop+0ms!).
  const picAfter = postDropSamples.length > 0 ? prevPic : (await sleep(250), await picture(guest));
  const rowsAfter = await table(guest);
  const moved = rowsAfter.find((w) => w.lid === win.lid) ?? win;
  const actualDx = moved.ax - win.ax;
  const actualDy = moved.ay - win.ay;
  const stripPx = Math.max(8, Math.round(EDGE_STRIP_PX * k));

  const topDiff = shiftedRegionDiff(
    picBefore,
    { x: win.ax, y: win.ay, w: Math.min(win.w, moved.w), h: Math.min(stripPx, win.h) },
    picAfter,
    { x: moved.ax, y: moved.ay, w: Math.min(win.w, moved.w), h: Math.min(stripPx, moved.h) },
  );
  const leftDiff = shiftedRegionDiff(
    picBefore,
    { x: win.ax, y: win.ay, w: Math.min(stripPx, win.w), h: Math.min(win.h, moved.h) },
    picAfter,
    { x: moved.ax, y: moved.ay, w: Math.min(stripPx, moved.w), h: Math.min(win.h, moved.h) },
  );
  const exposedTopBlank = actualDy > 4 ? blankShare(picAfter, { x: win.ax, y: win.ay, w: win.w, h: actualDy }) : 0;
  const exposedLeftBlank = actualDx > 4 ? blankShare(picAfter, { x: win.ax, y: win.ay, w: actualDx, h: win.h }) : 0;

  const verdict = evaluateDragResponsiveness({
    activePresentFps,
    minActivePresentFps,
    postDropSamples,
    maxTailMotionMs: MAX_TAIL_MOTION_MS,
    topEdgeDiffShare: topDiff.share,
    leftEdgeDiffShare: leftDiff.share,
    maxEdgeDiffShare: MAX_EDGE_DIFF_SHARE,
    exposedTopBlank,
    exposedLeftBlank,
    maxExposedBlank: MAX_EXPOSED_BLANK,
  });

  return {
    ...verdict,
    minActivePresentFps,
    from,
    moved: actualDx > 0 || actualDy > 0,
    actualDx,
    actualDy,
    postDropSamples,
  };
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const notes = [...start.notes];
    const software = await isSoftwareRenderer(guest);
    const minActivePresentFps = software ? MIN_ACTIVE_PRESENT_FPS_SW : MIN_ACTIVE_PRESENT_FPS_GPU;
    notes.push(`renderer=${software ? 'software-2d' : 'webgl2-gpu'} minActivePresentFps=${minActivePresentFps}`);

    // 1. Playlist bottom-right drag
    await guest.key('F5', 'F5', 0x74);
    const plWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Playlist/.test(w.text) && w.vis, 10000);
    const pl = plWait.row ?? (await table(guest)).find((w) => w.cls === PIANO_ROLL && w.vis);
    if (!pl) return result(false, (await guest.state())?.state ?? null, [...notes, 'Playlist window not found after F5']);
    const plRes = await dragWindowBottomRight(guest, pl, 110, 70, minActivePresentFps);
    notes.push(`Playlist drag: ok=${plRes.ok} moved=(${plRes.actualDx},${plRes.actualDy}) fps=${plRes.activePresentFps} tailMs=${plRes.lastMotionMs} topEdge=${(plRes.topEdgeDiffShare * 100).toFixed(2)}% leftEdge=${(plRes.leftEdgeDiffShare * 100).toFixed(2)}%`);

    // 2. Piano Roll bottom-right drag
    await guest.focusDesktop();
    await guest.key('F7', 'F7', 118);
    const prWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Piano roll/.test(w.text) && w.vis, 10000);
    if (!prWait.row) return result(false, (await guest.state())?.state ?? null, [...notes, 'Piano roll window not found after F7']);
    const prRes = await dragWindowBottomRight(guest, prWait.row, 110, 70, minActivePresentFps);
    notes.push(`Piano roll drag: ok=${prRes.ok} moved=(${prRes.actualDx},${prRes.actualDy}) fps=${prRes.activePresentFps} tailMs=${prRes.lastMotionMs} topEdge=${(prRes.topEdgeDiffShare * 100).toFixed(2)}% leftEdge=${(prRes.leftEdgeDiffShare * 100).toFixed(2)}%`);

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const ok = end.state === 'engine-idle' && plRes.ok && plRes.moved && prRes.ok && prRes.moved;
    log(notes.slice(-2).join(' | '));
    return result(ok, end.state, notes, { softwareRenderer: software, playlist: plRes, pianoRoll: prRes });
  },
};
