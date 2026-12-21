// Unit tests for tools/e2e/lib/topbar.mjs (#2808):
// verifies DPR-scaled Playlist grid targeting for wheel on TWPControl #1 (including 4k-random DPR 2.35 where workspace center
// falls over the empty Pattern Picker) and fail-closed grading when self-animation (`control !== before`) masks pixel-hash diffs.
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

function makeWorkspaceLayout(dpr) {
  const desk = { x: 0, y: 0, w: 3840, h: 2160 };
  const topbarH = Math.round(82 * dpr);
  const browserW = Math.round(364 * dpr);
  const twpX = browserW + Math.round(8 * dpr);
  const twp = { x: twpX, y: topbarH, w: desk.w - twpX, h: desk.h - topbarH };
  const rackW = Math.round(499 * dpr);
  const rackH = Math.round(246 * dpr);
  const plRelX = rackW;
  const pl = { x: twp.x + plRelX, y: twp.y, w: twp.w - plRelX, h: twp.h };
  const capH = Math.round(23 * dpr);
  const mixerH = Math.round(500 * dpr);
  const mixer = { x: twp.x, y: desk.h - mixerH, w: twp.w, h: mixerH };
  const dump = parseDump(
    [
      `lid 14 at (${desk.x}, ${desk.y}) ${desk.w}x${desk.h} vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 17 parent lid 16 at (0, 0) ${rackW}x${rackH} vis 1 class "TStepSeqForm" text "Channel rack"`,
      `child lid 53 parent lid 16 at (${plRelX}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text "Playlist - Arrangement"`,
      `child lid 54 parent lid 53 at (0, 0) ${pl.w}x${capH} vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
      `child lid 64 parent lid 16 at (0, ${twp.h - mixerH}) ${mixer.w}x${mixer.h} vis 1 class "TFXForm" text "Mixer"`,
    ].join('\n'),
  );
  return { desk, twp, pl, capH, mixer, dump };
}

test('partTargetPoint hits the scrollable Playlist grid (not empty Pattern Picker or Mixer) across DPR 1, 2, 2.35, 2.72, 3.0', () => {
  for (const dpr of [1, 2, 2.35, 2.72, 3.0]) {
    const { twp, pl, capH, mixer, dump } = makeWorkspaceLayout(dpr);
    const hit = findPart(dump, partOf('twpcontrol'));
    assert.ok(hit, `DPR ${dpr}: TWPControl #1 found`);

    const scale = capH / 23;
    const gridLeft = pl.x + 280 * scale;
    const gridRight = pl.x + pl.w - 24 * scale;
    const gridTop = pl.y + 60 * scale;
    const oldCentreX = twp.x + twp.w / 2;

    if (dpr >= 2.35) {
      // Confirm why the old bounding-box center regressed on 4k-random DPR 2.35+: it fell left of the Playlist grid.
      assert.ok(
        oldCentreX < gridLeft,
        `DPR ${dpr}: workspace center ${oldCentreX} should lie left of Playlist grid ${gridLeft}`,
      );
    }

    const pt = partTargetPoint(dump, hit, twp, { slug: 'twpcontrol', op: 'wheel', dpr });
    assert.ok(pt.x >= twp.x && pt.x < twp.x + twp.w, `DPR ${dpr}: x inside workspace`);
    assert.ok(pt.y >= twp.y && pt.y < twp.y + twp.h, `DPR ${dpr}: y inside workspace`);
    assert.ok(
      pt.x >= gridLeft && pt.x <= gridRight,
      `DPR ${dpr}: x=${pt.x} inside Playlist grid [${gridLeft}, ${gridRight}]`,
    );
    assert.ok(
      pt.y >= gridTop && pt.y < mixer.y,
      `DPR ${dpr}: y=${pt.y} below ruler ${gridTop} and above Mixer ${mixer.y}`,
    );
  }
});

test('partTargetPoint keeps part centre for non-wheel ops and other parts, skips Piano roll, and falls back cleanly', () => {
  const { twp, pl, dump } = makeWorkspaceLayout(2.35);
  const hit = findPart(dump, partOf('twpcontrol'));
  const centre = { x: twp.x + twp.w / 2, y: twp.y + twp.h / 2 };

  for (const op of ['click', 'rclick', 'drag']) {
    assert.deepEqual(partTargetPoint(dump, hit, twp, { slug: 'twpcontrol', op, dpr: 2.35 }), centre);
  }
  assert.deepEqual(
    partTargetPoint(dump, hit, { x: 0, y: 0, w: 3839, h: 41 }, { slug: 'tquickedittoolbar', op: 'wheel', dpr: 2.35 }),
    { x: 1919.5, y: 20.5 },
  );

  // When both Piano roll and Playlist exist under TWPControl #1 (with Playlist label only on TNewCaption), choose Playlist.
  const dualDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      'child lid 42 parent lid 16 at (100, 100) 900x700 vis 1 class "TEventEditForm" text ""',
      'child lid 43 parent lid 42 at (0, 0) 900x54 vis 1 class "TNewCaption" text "Piano roll - Kick"',
      `child lid 53 parent lid 16 at (${pl.x - twp.x}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text ""`,
      `child lid 54 parent lid 53 at (0, 0) ${pl.w}x54 vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
    ].join('\n'),
  );
  const dualPt = playlistGridPoint(dualDump, 16, twp, 2.35);
  assert.ok(dualPt && dualPt.x >= pl.x + 280 * (54 / 23), 'skips Piano roll and lands inside Playlist grid');

  // When TNewCaption is absent, falls back to dpr scale rather than 1x.
  const noCapDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${pl.x - twp.x}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text "Playlist"`,
    ].join('\n'),
  );
  const noCapPt = playlistGridPoint(noCapDump, 16, twp, 2.35);
  assert.ok(noCapPt && noCapPt.x >= pl.x + 280 * 2.35, 'uses dpr fallback scale when caption child is absent');

  // Hidden Playlist or hidden ancestor fails closed to null -> partTargetPoint falls back to centre.
  const hiddenDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${pl.x - twp.x}, 0) ${pl.w}x${pl.h} vis 0 class "TEventEditForm" text "Playlist"`,
    ].join('\n'),
  );
  assert.equal(playlistGridPoint(hiddenDump, 16, twp, 2.35), null);
  assert.deepEqual(partTargetPoint(hiddenDump, hit, twp, { slug: 'twpcontrol', op: 'wheel', dpr: 2.35 }), centre);

  // Higher-z-order sibling under a hidden parent must NOT occlude the Playlist grid.
  const hiddenOccDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${pl.x - twp.x}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text "Playlist"`,
      `child lid 54 parent lid 53 at (0, 0) ${pl.w}x54 vis 1 class "TNewCaption" text "Playlist"`,
      `child lid 60 parent lid 16 at (0, 0) ${twp.w}x${twp.h} vis 0 class "TWPControl" text ""`,
      `child lid 61 parent lid 60 at (0, 150) ${twp.w}x400 vis 1 class "TFXForm" text "Hidden Mixer"`,
    ].join('\n'),
  );
  const hiddenOccPt = playlistGridPoint(hiddenOccDump, 16, twp, 2.35);
  assert.ok(hiddenOccPt && hiddenOccPt.y > twp.y + 150, 'ignores occluder whose ancestor is hidden');

  // Higher-z-order top-overlapping sibling trims gy0 downward cleanly; narrow Playlist falls back inside clipped rect.
  const topOccDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 53 parent lid 16 at (${pl.x - twp.x}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text "Playlist"`,
      `child lid 54 parent lid 53 at (0, 0) ${pl.w}x54 vis 1 class "TNewCaption" text "Playlist"`,
      `child lid 65 parent lid 16 at (0, 0) ${twp.w}x500 vis 1 class "TFXForm" text "Top Overlay"`,
    ].join('\n'),
  );
  const topOccPt = playlistGridPoint(topOccDump, 16, twp, 2.35);
  assert.ok(topOccPt && topOccPt.y >= twp.y + 504, 'trims below higher-z-order top occluder');

  const narrowDump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      'child lid 16 parent lid 14 at (100, 50) 200x100 vis 1 class "TWPControl" text ""',
      'child lid 53 parent lid 16 at (20, 0) 150x90 vis 1 class "TEventEditForm" text "Playlist"',
    ].join('\n'),
  );
  const narrowPt = playlistGridPoint(narrowDump, 16, { x: 100, y: 50, w: 200, h: 100 }, 2);
  assert.deepEqual(narrowPt, { x: 120 + 150 * 0.75, y: 50 + 90 * 0.5 });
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
  // Compact synthetic desktop scaled cleanly so pixel hashing runs in < 1 ms while exercising realistic Playlist offsets.
  const desk = { w: 480, h: 270 };
  const bar = { x: 0, y: 0, w: 480, h: 20 };
  const meter = { x: 140, y: 0, w: 30, h: 20 };
  const panel3 = { x: 60, y: 0, w: 40, h: 20 };
  const splitter = { x: 170, y: 0, w: 280, h: 20 };
  // Workspace with Playlist whose scaled 280*scale Pattern Picker occupies the left half, so workspace center lands in Pattern Picker.
  const twp = { x: 80, y: 20, w: 400, h: 250 };
  const plRelX = 140;
  const pl = { x: twp.x + plRelX, y: twp.y, w: twp.w - plRelX, h: twp.h };
  const capH = 7; // scale = 7 / 23 ~= 0.304 -> 280 * scale ~= 85.2 px; old workspace center x=280 < pl.x+85.2=305.2!
  const gridLeft = pl.x + 280 * (capH / 23);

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
      `child lid 53 parent lid 16 at (${plRelX}, 0) ${pl.w}x${pl.h} vis 1 class "TEventEditForm" text "Playlist - Arrangement"`,
      `child lid 54 parent lid 53 at (0, 0) ${pl.w}x${capH} vis 1 class "TNewCaption" text "Playlist - Arrangement"`,
    ];
    // 13 shown TQuickEditToolbarPanel children so #3 is panel3, #7 is self-animating meter, and #13 is splitter-1.
    for (let n = 1; n <= 13; n++) {
      const lid = 70 + n;
      const box = n === 3 ? panel3 : n === 7 ? meter : n === 13 ? splitter : { x: n * 4, y: 0, w: 4, h: 20 };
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
      // Simulate a continuously redrawing CPU/memory meter (and optionally splitter when testing inert fail-closed).
      const shade = 40 + ((frame * 37) % 180);
      pic = paintRect(pic, meter, [shade, 120, 80, 255]);
      pic = paintRect(pic, { x: splitter.x + 2, y: 2, w: 8, h: 12 }, [shade, 90, 140, 255]);
    }
    if (wheelMutated) {
      pic = paintRect(pic, { x: pl.x + 120, y: pl.y + 40, w: 40, h: 40 }, [220, 160, 40, 255]);
      pic = paintRect(pic, panel3, [200, 120, 60, 255]);
    }
    return pic;
  };

  const guest = {
    dumpRetries: 0,
    wheelCalls,
    gridLeft,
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
      else if (wheelResponds === 'playlist-grid' && x >= gridLeft && x < pl.x + pl.w && y >= pl.y + 60 * (capH / 23)) {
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
  return guest;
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
    dpr235WorkspaceGuest.wheelCalls[0].x >= dpr235WorkspaceGuest.gridLeft,
    `wheel landed inside Playlist grid (${dpr235WorkspaceGuest.wheelCalls[0].x} >= ${dpr235WorkspaceGuest.gridLeft})`,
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
