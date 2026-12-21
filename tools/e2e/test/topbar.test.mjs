// Unit tests for tools/e2e/lib/topbar.mjs (#2808):
// verifies DPR-scaled Playlist grid targeting for wheel on TWPControl #1 (anchored to empirical 4k-dpr1, 4k-dpr2,
// and 4k-random DPR 2.35/2.72 workspace layouts) and fail-closed grading when self-animation (`control !== before`)
// masks pixel-hash diffs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDump } from '../lib/dump.mjs';
import { MAIN_FORM, POPUP } from '../lib/common.mjs';
import {
  findPart,
  gradePartOperation,
  partOf,
  partOperation,
  partTargetPoint,
  playlistGridPoint,
} from '../lib/topbar.mjs';

function makePic(w, h, fill = [28, 32, 36, 255]) {
  const stride = w * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * stride + 4 * x;
      bytes[i] = fill[0];
      bytes[i + 1] = fill[1];
      bytes[i + 2] = fill[2];
      bytes[i + 3] = fill[3];
    }
  }
  return { w, h, stride, bytes };
}

function paintRect(pic, r, rgba) {
  const bytes = Buffer.from(pic.bytes);
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(pic.w, Math.ceil(r.x + r.w));
  const y1 = Math.min(pic.h, Math.ceil(r.y + r.h));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pic.stride + 4 * x;
      bytes[i] = rgba[0];
      bytes[i + 1] = rgba[1];
      bytes[i + 2] = rgba[2];
      bytes[i + 3] = rgba[3];
    }
  }
  return { ...pic, bytes };
}

function picToDump(pic) {
  return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
}

// Empirical TWPControl #1 (lid 16) and Playlist (TEventEditForm) geometries from repo measurements:
// - 4k-dpr1: features/generated/topbar.tsv (twp 372,82 3468x2078), lib/windows.mjs:201-203 (Playlist 2969x2078, cap h=23)
// - 4k-dpr2: test/windows-maximize.test.mjs Run 50639519595 (twp 747,164 3093x1996), lib/windows.mjs:201-203 (Playlist 2095x1996, cap h=46)
// - 4k-random DPR 2.35 (#2808 Run 50744199806): workspace center x=2357 falls inside Pattern Picker while Playlist grid starts ~2705
// - 4k-random DPR 2.72: test/windows-maximize.test.mjs Run 50639519595 (desk 3841x2160, twp 935,204 2906x1956, cap h=63)
const EMPIRICAL_LAYOUTS = [
  {
    name: '4k-dpr1',
    dpr: 1,
    desk: { w: 3840, h: 2160 },
    twp: { x: 372, y: 82, w: 3468, h: 2078 },
    plRel: { x: 486, y: 0, w: 2969, h: 2078 },
    capH: 23,
    // Playlist abs x=858..3827; Pattern Picker + track headers occupy ~858..1138; Mixer starts at y=1357.
    expectedGridX: [1138, 3803],
    expectedGridY: [142, 1357],
    oldCentreMissesGrid: false,
  },
  {
    name: '4k-dpr2',
    dpr: 2,
    desk: { w: 3840, h: 2160 },
    twp: { x: 747, y: 164, w: 3093, h: 1996 },
    plRel: { x: 998, y: 0, w: 2095, h: 1996 },
    capH: 46,
    // Playlist abs x=1745..3840; Pattern Picker + track headers occupy ~1745..2305; Mixer starts at y=1160.
    expectedGridX: [2305, 3792],
    expectedGridY: [284, 1160],
    oldCentreMissesGrid: true,
  },
  {
    name: '4k-random (DPR 2.35)',
    dpr: 2.35,
    desk: { w: 3840, h: 2160 },
    twp: { x: 874, y: 193, w: 2966, h: 1967 },
    plRel: { x: 1173, y: 0, w: 1793, h: 1967 },
    capH: 54,
    // Playlist abs x=2047..3840; old center x=2357 lands in Pattern Picker (< 2705); grid starts ~2705.
    expectedGridX: [2704, 3784],
    expectedGridY: [334, 985],
    oldCentreMissesGrid: true,
  },
  {
    name: '4k-random (DPR 2.72)',
    dpr: 2.72,
    desk: { w: 3841, h: 2160 },
    twp: { x: 935, y: 204, w: 2906, h: 1956 },
    plRel: { x: 1357, y: 0, w: 1549, h: 1956 },
    capH: 63,
    // Playlist abs x=2292..3841; old center x=2388 lands in Pattern Picker (< 3059); grid starts ~3059.
    expectedGridX: [3058, 3776],
    expectedGridY: [368, 920],
    oldCentreMissesGrid: true,
  },
];

function dumpForLayout(layout) {
  const { desk, twp, plRel, capH } = layout;
  return parseDump(
    [
      `lid 14 at (0, 0) ${desk.w}x${desk.h} vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${plRel.x}, ${plRel.y}) ${plRel.w}x${plRel.h} vis 1 class "TEventEditForm" text "Playlist - Arrangement"`,
      `child lid 54 parent lid 53 at (0, 0) ${plRel.w}x${capH} vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
    ].join('\n'),
  );
}

test('partTargetPoint hits the scrollable Playlist grid on empirical 4k-dpr1, 4k-dpr2, and 4k-random (DPR 2.35 / 2.72) layouts', () => {
  for (const layout of EMPIRICAL_LAYOUTS) {
    const dump = dumpForLayout(layout);
    const hit = findPart(dump, partOf('twpcontrol'));
    assert.ok(hit, `${layout.name}: TWPControl #1 found`);

    const oldCentreX = layout.twp.x + layout.twp.w / 2;
    if (layout.oldCentreMissesGrid) {
      assert.ok(
        oldCentreX < layout.expectedGridX[0],
        `${layout.name}: old workspace center ${oldCentreX} lies left of Playlist grid ${layout.expectedGridX[0]}`,
      );
    }

    const pt = partTargetPoint(dump, hit, layout.twp, { slug: 'twpcontrol', op: 'wheel', dpr: layout.dpr });
    assert.ok(pt.x >= layout.twp.x && pt.x < layout.twp.x + layout.twp.w, `${layout.name}: x inside workspace`);
    assert.ok(pt.y >= layout.twp.y && pt.y < layout.twp.y + layout.twp.h, `${layout.name}: y inside workspace`);
    assert.ok(
      pt.x >= layout.expectedGridX[0] && pt.x <= layout.expectedGridX[1],
      `${layout.name}: x=${pt.x} inside Playlist grid [${layout.expectedGridX[0]}, ${layout.expectedGridX[1]}]`,
    );
    assert.ok(
      pt.y >= layout.expectedGridY[0] && pt.y <= layout.expectedGridY[1],
      `${layout.name}: y=${pt.y} inside upper Playlist tracks [${layout.expectedGridY[0]}, ${layout.expectedGridY[1]}]`,
    );
  }
});

test('partTargetPoint keeps part centre for non-wheel ops and other parts, requires explicit Playlist label, and falls back cleanly', () => {
  const layout235 = EMPIRICAL_LAYOUTS[2];
  const dump = dumpForLayout(layout235);
  const hit = findPart(dump, partOf('twpcontrol'));
  const centre = { x: layout235.twp.x + layout235.twp.w / 2, y: layout235.twp.y + layout235.twp.h / 2 };

  for (const op of ['click', 'rclick', 'drag']) {
    assert.deepEqual(partTargetPoint(dump, hit, layout235.twp, { slug: 'twpcontrol', op, dpr: 2.35 }), centre);
  }
  assert.deepEqual(
    partTargetPoint(dump, hit, { x: 0, y: 0, w: 3839, h: 41 }, { slug: 'tquickedittoolbar', op: 'wheel', dpr: 2.35 }),
    { x: 1919.5, y: 20.5 },
  );

  // When both Piano roll and Playlist exist under TWPControl #1 (with Playlist label only on TNewCaption), choose Playlist.
  const dualDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${layout235.twp.x}, ${layout235.twp.y}) ${layout235.twp.w}x${layout235.twp.h} vis 1 class "TWPControl" text ""`,
      'child lid 42 parent lid 16 at (100, 100) 900x700 vis 1 class "TEventEditForm" text ""',
      'child lid 43 parent lid 42 at (0, 0) 900x54 vis 1 class "TNewCaption" text "Piano roll - Kick"',
      `child lid 53 parent lid 16 at (${layout235.plRel.x}, 0) ${layout235.plRel.w}x${layout235.plRel.h} vis 1 class "TEventEditForm" text ""`,
      `child lid 54 parent lid 53 at (0, 0) ${layout235.plRel.w}x54 vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
    ].join('\n'),
  );
  const dualPt = playlistGridPoint(dualDump, 16, layout235.twp, 2.35);
  assert.ok(dualPt && dualPt.x >= 2704 && dualPt.x <= 3784, 'skips Piano roll and lands inside Playlist grid');

  // Unlabelled TEventEditForm (neither window text nor caption starts with Playlist) must NOT be targeted -> falls back to centre.
  const unlabelledDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${layout235.twp.x}, ${layout235.twp.y}) ${layout235.twp.w}x${layout235.twp.h} vis 1 class "TWPControl" text ""`,
      'child lid 42 parent lid 16 at (100, 100) 900x700 vis 1 class "TEventEditForm" text ""',
      'child lid 43 parent lid 42 at (0, 0) 900x54 vis 1 class "TNewCaption" text ""',
    ].join('\n'),
  );
  assert.equal(playlistGridPoint(unlabelledDump, 16, layout235.twp, 2.35), null);
  assert.deepEqual(
    partTargetPoint(unlabelledDump, hit, layout235.twp, { slug: 'twpcontrol', op: 'wheel', dpr: 2.35 }),
    centre,
  );

  // When TNewCaption is absent on a labelled Playlist, falls back to dpr scale rather than 1x.
  const noCapDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${layout235.twp.x}, ${layout235.twp.y}) ${layout235.twp.w}x${layout235.twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${layout235.plRel.x}, 0) ${layout235.plRel.w}x${layout235.plRel.h} vis 1 class "TEventEditForm" text "Playlist"`,
    ].join('\n'),
  );
  const noCapPt = playlistGridPoint(noCapDump, 16, layout235.twp, 2.35);
  assert.ok(noCapPt && noCapPt.x >= 2705 && noCapPt.x <= 3784, 'uses dpr fallback scale when caption child is absent');

  // Hidden Playlist or hidden ancestor fails closed to null -> partTargetPoint falls back to centre.
  const hiddenDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${layout235.twp.x}, ${layout235.twp.y}) ${layout235.twp.w}x${layout235.twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${layout235.plRel.x}, 0) ${layout235.plRel.w}x${layout235.plRel.h} vis 0 class "TEventEditForm" text "Playlist"`,
    ].join('\n'),
  );
  assert.equal(playlistGridPoint(hiddenDump, 16, layout235.twp, 2.35), null);
  assert.deepEqual(
    partTargetPoint(hiddenDump, hit, layout235.twp, { slug: 'twpcontrol', op: 'wheel', dpr: 2.35 }),
    centre,
  );

  // Narrow Playlist fallback stays inside the clipped Playlist rect.
  const narrowDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      'child lid 16 parent lid 14 at (100, 50) 200x100 vis 1 class "TWPControl" text ""',
      'child lid 53 parent lid 16 at (20, 0) 150x90 vis 1 class "TEventEditForm" text "Playlist"',
    ].join('\n'),
  );
  const narrowPt = playlistGridPoint(narrowDump, 16, { x: 100, y: 50, w: 200, h: 100 }, 2);
  assert.deepEqual(narrowPt, { x: 232.5, y: 95 });
});

test('gradePartOperation fails closed on self-animating parts across wheel, drag, and click while preserving rclick & window-open', () => {
  // Static wheel with real change -> pass; static wheel with no change -> fail.
  assert.deepEqual(
    gradePartOperation({
      op: 'wheel',
      slug: 'twpcontrol',
      before: 'h0',
      control: 'h0',
      after: 'h1',
      popsCount: 0,
      openedCount: 0,
    }),
    { changed: true, animating: false, attributedChange: true, inert: false, ok: true },
  );
  assert.deepEqual(
    gradePartOperation({
      op: 'wheel',
      slug: 'twpcontrol',
      before: 'h0',
      control: 'h0',
      after: 'h0',
      popsCount: 0,
      openedCount: 0,
    }),
    { changed: false, animating: false, attributedChange: false, inert: false, ok: false },
  );

  // Self-animating wheel (e.g. TQuickEditToolBar #1 or CPU meter panel #7): control !== before -> MUST fail closed!
  assert.deepEqual(
    gradePartOperation({
      op: 'wheel',
      slug: 'tquickedittoolbar',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }),
    { changed: true, animating: true, attributedChange: false, inert: false, ok: false },
  );
  assert.deepEqual(
    gradePartOperation({
      op: 'wheel',
      slug: 'tquickedittoolbarpanel-7',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }),
    { changed: true, animating: true, attributedChange: false, inert: false, ok: false },
  );

  // Self-animating drag -> fail closed.
  assert.equal(
    gradePartOperation({
      op: 'drag',
      slug: 'splitter-1',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );

  // Click on normal part: self-animating without opened window fails closed, but opening a window still passes.
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'tquickedittoolbar',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'tquickedittoolbar',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 1,
    }).ok,
    true,
  );

  // Click on inert splitter-1: passes only when still, unchanged, and no window opened; self-animating fails closed.
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'splitter-1',
      before: 'h0',
      control: 'h0',
      after: 'h0',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    true,
  );
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'splitter-1',
      before: 'h0',
      control: 'h0',
      after: 'h1',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'splitter-1',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );
  assert.equal(
    gradePartOperation({
      op: 'click',
      slug: 'splitter-1',
      before: 'h0',
      control: 'h1',
      after: 'h1',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );

  // Right-click checks popup window presence, unaffected by pixel animation.
  assert.equal(
    gradePartOperation({
      op: 'rclick',
      slug: 'tquickedittoolbar',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 1,
      openedCount: 1,
    }).ok,
    true,
  );
  assert.equal(
    gradePartOperation({
      op: 'rclick',
      slug: 'tquickedittoolbar',
      before: 'h0',
      control: 'h1',
      after: 'h2',
      popsCount: 0,
      openedCount: 0,
    }).ok,
    false,
  );
});

function createTopbarMockGuest({ dpr = 1, animating = false, wheelResponds = 'never', openPopupOnRclick = false }) {
  // Exact 1/8-scaled replica of the empirical 4k-random DPR 2.35 layout (desk 480x270) so pixel hashing completes in < 1 ms:
  // twp=(109, 24, 371x246), old workspace center x=294.5 lands in Pattern Picker (256..338), Playlist grid occupies x=339..473, y=42..263.
  const desk = { w: 480, h: 270 };
  const bar = { x: 0, y: 0, w: 480, h: 24 };
  const meter = { x: 140, y: 0, w: 30, h: 24 };
  const panel3 = { x: 60, y: 0, w: 40, h: 24 };
  const splitter = { x: 170, y: 0, w: 280, h: 24 };
  const twp = { x: 109, y: 24, w: 371, h: 246 };
  const plRel = { x: 147, y: 0, w: 224, h: 246 }; // abs x=256..480, y=24..270
  const capH = 7; // 54 / 8 ~= 6.75 -> 7 px caption height
  const scrollablePlaylistBox = { x0: 339, x1: 473, y0: 42, y1: 263 };

  let frame = 0;
  let wheelMutated = false;
  let popupOpen = false;
  const wheelCalls = [];

  const dumpWindows = () => {
    const lines = [
      `lid 14 at (0, 0) ${desk.w}x${desk.h} vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 50 parent lid 14 at (${bar.x}, ${bar.y}) ${bar.w}x${bar.h} vis 1 class "TQuickControlBar" text ""`,
      `child lid 51 parent lid 50 at (${bar.x}, ${bar.y}) ${bar.w}x${bar.h} vis 1 class "TQuickEditToolBar" text ""`,
      `child lid 53 parent lid 16 at (${plRel.x}, ${plRel.y}) ${plRel.w}x${plRel.h} vis 1 class "TEventEditForm" text "Playlist - Arrangement"`,
      `child lid 54 parent lid 53 at (0, 0) ${plRel.w}x${capH} vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
    ];
    for (let n = 1; n <= 13; n++) {
      const lid = 70 + n;
      const box = n === 3 ? panel3 : n === 7 ? meter : n === 13 ? splitter : { x: n * 4, y: 0, w: 4, h: 24 };
      lines.push(
        `child lid ${lid} parent lid 51 at (${box.x}, ${box.y}) ${box.w}x${box.h} vis 1 class "TQuickEditToolbarPanel" text ""`,
      );
    }
    if (popupOpen) {
      lines.push(`lid 200 at (100, 10) 80x60 vis 1 class "${POPUP}" title ""`);
    }
    return lines.join('\n');
  };

  const renderPic = () => {
    frame++;
    let pic = makePic(desk.w, desk.h);
    if (animating) {
      const shade = 40 + ((frame * 37) % 180);
      pic = paintRect(pic, meter, [shade, 120, 80, 255]);
      pic = paintRect(pic, { x: splitter.x + 2, y: 2, w: 8, h: 12 }, [shade, 90, 140, 255]);
    }
    if (wheelMutated) {
      pic = paintRect(pic, { x: 360, y: 70, w: 40, h: 40 }, [220, 160, 40, 255]);
      pic = paintRect(pic, panel3, [200, 120, 60, 255]);
    }
    return pic;
  };

  return {
    dumpRetries: 0,
    wheelCalls,
    scrollablePlaylistBox,
    async state() {
      return { state: 'engine-idle' };
    },
    async windows() {
      const tops = [{ lid: 14, x: 0, y: 0, w: desk.w, h: desk.h, cls: MAIN_FORM, title: 'FL Studio' }];
      if (popupOpen) tops.push({ lid: 200, x: 100, y: 10, w: 80, h: 60, cls: POPUP, title: '' });
      return tops;
    },
    async focusDesktop() {},
    async escape() {
      popupOpen = false;
    },
    async pointAt(x, y) {
      return { x, y };
    },
    async click() {},
    async rightClick() {
      if (openPopupOnRclick) popupOpen = true;
    },
    async wheel(x, y, notches, deltaY) {
      wheelCalls.push({ x, y, notches, deltaY });
      if (wheelResponds === 'always') wheelMutated = true;
      else if (
        wheelResponds === 'playlist-grid' &&
        x >= scrollablePlaylistBox.x0 &&
        x <= scrollablePlaylistBox.x1 &&
        y >= scrollablePlaylistBox.y0 &&
        y <= scrollablePlaylistBox.y1
      ) {
        wheelMutated = true;
      }
    },
    async drag() {},
    async ev(expr) {
      if (expr === 'window.devicePixelRatio') return dpr;
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) return picToDump(renderPic());
      if (expr.includes('elementFromPoint')) return 'CANVAS desktop';
      throw new Error(`unexpected ev: ${expr}`);
    },
  };
}

test('partOperation rejects 0-effect self-animating wheel strips, passes Playlist-grid wheel at DPR 2.35, and preserves rclick/inert semantics', async () => {
  const zeroWheelToolbarGuest = createTopbarMockGuest({ dpr: 2, animating: true, wheelResponds: 'never' });
  const zeroWheelMeterGuest = createTopbarMockGuest({ dpr: 2, animating: true, wheelResponds: 'never' });
  const dpr235WorkspaceGuest = createTopbarMockGuest({ dpr: 2.35, animating: false, wheelResponds: 'playlist-grid' });
  const staticWheelPassGuest = createTopbarMockGuest({ dpr: 2, animating: false, wheelResponds: 'always' });
  const staticWheelNoopGuest = createTopbarMockGuest({ dpr: 2, animating: false, wheelResponds: 'never' });
  const rclickAnimatingGuest = createTopbarMockGuest({ dpr: 2, animating: true, openPopupOnRclick: true });
  const inertStillGuest = createTopbarMockGuest({ dpr: 2, animating: false });
  const inertAnimatingGuest = createTopbarMockGuest({ dpr: 2, animating: true });

  const [
    zeroWheelToolbar,
    zeroWheelMeter,
    dpr235Workspace,
    staticWheelPass,
    staticWheelNoop,
    rclickAnimating,
    inertStill,
    inertAnimating,
  ] = await Promise.all([
    partOperation(zeroWheelToolbarGuest, 'tquickedittoolbar', 'wheel'),
    partOperation(zeroWheelMeterGuest, 'tquickedittoolbarpanel-7', 'wheel'),
    partOperation(dpr235WorkspaceGuest, 'twpcontrol', 'wheel'),
    partOperation(staticWheelPassGuest, 'tquickedittoolbarpanel-3', 'wheel'),
    partOperation(staticWheelNoopGuest, 'tquickedittoolbarpanel-3', 'wheel'),
    partOperation(rclickAnimatingGuest, 'tquickedittoolbar', 'rclick'),
    partOperation(inertStillGuest, 'splitter-1', 'click'),
    partOperation(inertAnimatingGuest, 'splitter-1', 'click'),
  ]);

  // 1. Self-animating TQuickEditToolBar #1 with 0 wheel effect MUST fail closed (no false pass!).
  assert.equal(zeroWheelToolbar.ok, false);
  assert.equal(zeroWheelToolbar.results[0].animating, true);
  assert.equal(zeroWheelToolbar.results[0].changed, true);
  assert.equal(zeroWheelToolbar.results[0].attributedChange, false);
  assert.match(zeroWheelToolbar.notes[0], /no verifiable effect \(moves by itself\)/);

  // 2. Self-animating CPU meter panel #7 with 0 wheel effect MUST fail closed (#2819/#2845 oracle).
  assert.equal(zeroWheelMeter.ok, false);
  assert.equal(zeroWheelMeter.results[0].animating, true);
  assert.equal(zeroWheelMeter.results[0].attributedChange, false);

  // 3. DPR 2.35 wheel-twpcontrol routes wheel to Playlist grid (past Pattern Picker) and passes!
  assert.equal(dpr235Workspace.ok, true);
  assert.equal(dpr235Workspace.results[0].animating, false);
  assert.equal(dpr235Workspace.results[0].attributedChange, true);
  assert.equal(dpr235WorkspaceGuest.wheelCalls.length, 1);
  assert.equal(dpr235WorkspaceGuest.wheelCalls[0].notches, 3);
  assert.equal(dpr235WorkspaceGuest.wheelCalls[0].deltaY, 120 * 2.35);
  assert.ok(
    dpr235WorkspaceGuest.wheelCalls[0].x >= dpr235WorkspaceGuest.scrollablePlaylistBox.x0 &&
      dpr235WorkspaceGuest.wheelCalls[0].x <= dpr235WorkspaceGuest.scrollablePlaylistBox.x1,
    `wheel landed inside Playlist grid (${dpr235WorkspaceGuest.wheelCalls[0].x})`,
  );

  // 4 & 5. Static panel wheel pass vs no-op.
  assert.equal(staticWheelPass.ok, true);
  assert.equal(staticWheelPass.results[0].attributedChange, true);
  assert.equal(staticWheelNoop.ok, false);
  assert.equal(staticWheelNoop.results[0].changed, false);

  // 6. Right-click on self-animating toolbar still passes when popup menu opens.
  assert.equal(rclickAnimating.ok, true);
  assert.equal(rclickAnimating.results[0].animating, true);

  // 7. Inert click on splitter-1 passes when still & unchanged, fails closed when animating.
  assert.equal(inertStill.ok, true);
  assert.equal(inertAnimating.ok, false);
  assert.match(inertAnimating.notes[0], /unverifiable \(moves by itself\)/);
});
