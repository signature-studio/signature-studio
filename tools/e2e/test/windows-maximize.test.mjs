// Unit tests for tools/e2e/lib/windows.mjs maximize workspace helpers and eventMaximize (#2404):
// verifies child windows maximize against their direct parent workspace (TWPControl, right of Browser and below Toolbar),
// top-level windows fall back to MAIN_FORM (desk), and unmaximized / partial-fill / broken-parent cases fail closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDump } from '../lib/dump.mjs';
import { MAIN_FORM } from '../lib/common.mjs';
import { eventMaximize, maximizeWorkspaceRect, PLAYLIST, RACK, rectFillsTarget } from '../lib/windows.mjs';

function makePic(w, h, fill = [30, 30, 30, 255]) {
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

test('maximizeWorkspaceRect resolves direct TWPControl parent workspace for empirical 4k-dpr1 and 4k-dpr2 layouts', () => {
  // Empirical parent TWPControl (lid 16) rects from #2404 Run 50639519595
  const cases = [
    {
      name: '4k-dpr1',
      desk: { x: 0, y: 0, w: 3840, h: 2160 },
      twp: { x: 372, y: 82, w: 3468, h: 2078 },
      before: { x: 1286, y: 208, w: 2078, h: 1662 },
    },
    {
      name: '4k-dpr2',
      desk: { x: 0, y: 0, w: 3840, h: 2160 },
      twp: { x: 747, y: 164, w: 3093, h: 1996 },
      before: { x: 997, y: 199, w: 1996, h: 1597 },
    },
    {
      name: '4k-random (2.72)',
      desk: { x: 0, y: 0, w: 3841, h: 2160 },
      twp: { x: 935, y: 204, w: 2906, h: 1956 },
      before: { x: 852, y: 195, w: 1956, h: 1565 },
    },
  ];

  for (const c of cases) {
    const dump = parseDump(
      [
        `lid 14 at (${c.desk.x}, ${c.desk.y}) ${c.desk.w}x${c.desk.h} vis 1 class "${MAIN_FORM}" title "FL Studio"`,
        `child lid 16 parent lid 14 at (${c.twp.x}, ${c.twp.y}) ${c.twp.w}x${c.twp.h} vis 1 class "TWPControl" text ""`,
        `child lid 42 parent lid 16 at (${c.before.x}, ${c.before.y}) ${c.before.w}x${c.before.h} vis 1 class "${PLAYLIST}" text "Piano roll - Kick"`,
      ].join('\n'),
    );

    const target = maximizeWorkspaceRect(dump, 16);
    assert.deepEqual(target, c.twp, `${c.name}: child target must match parent TWPControl`);
    assert.equal(rectFillsTarget(c.twp, target), true, `${c.name}: maximized child fills parent TWPControl`);
    assert.equal(
      rectFillsTarget({ x: c.twp.x + c.before.x, y: c.twp.y + c.before.y, w: c.before.w, h: c.before.h }, target),
      false,
      `${c.name}: unmaximized child fails`,
    );
  }
});

test('maximizeWorkspaceRect sums nested ancestor offsets and resolves direct MAIN_FORM parent or top-level fallback', () => {
  const dump = parseDump(
    [
      `lid 14 at (10, 20) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      'child lid 16 parent lid 14 at (372, 82) 3468x2078 vis 1 class "TWPControl" text ""',
      'child lid 30 parent lid 16 at (12, 8) 3400x2000 vis 1 class "TWPControl" text ""',
    ].join('\n'),
  );

  // Nested child parent chain: (10+372+12, 20+82+8) = (394, 110)
  assert.deepEqual(maximizeWorkspaceRect(dump, 30), { x: 394, y: 110, w: 3400, h: 2000 });
  // Direct child of MAIN_FORM (lid 14)
  assert.deepEqual(maximizeWorkspaceRect(dump, 14), { x: 10, y: 20, w: 3840, h: 2160 });
  // Top-level window (parentLid null / undefined) falls back to MAIN_FORM
  assert.deepEqual(maximizeWorkspaceRect(dump, null), { x: 10, y: 20, w: 3840, h: 2160 });
  assert.deepEqual(maximizeWorkspaceRect(dump, undefined), { x: 10, y: 20, w: 3840, h: 2160 });
});

test('maximizeWorkspaceRect fails closed on missing, broken, hidden, or zero-area parents and missing MAIN_FORM', () => {
  const dump = parseDump(
    [
      `lid 14 at (0, 0) 3840x2160 vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      'child lid 16 parent lid 14 at (372, 82) 3468x2078 vis 0 class "TWPControl" text ""',
      'child lid 109 parent lid 14 at (3840, 82) 0x2078 vis 1 class "TWPControl" text ""',
      'child lid 110 parent lid 999 at (0, 0) 1000x800 vis 1 class "TWPControl" text ""',
    ].join('\n'),
  );

  // Missing parent lid for a child must NOT silently fall back to MAIN_FORM
  assert.equal(maximizeWorkspaceRect(dump, 777), null);
  // Hidden parent (vis 0) fails closed
  assert.equal(maximizeWorkspaceRect(dump, 16), null);
  // Zero-width parent (like TWPControl #109) fails closed
  assert.equal(maximizeWorkspaceRect(dump, 109), null);
  // Broken ancestor chain fails closed
  assert.equal(maximizeWorkspaceRect(dump, 110), null);
  // Missing MAIN_FORM for top-level window fails closed
  assert.equal(maximizeWorkspaceRect({ top: [], children: [] }, null), null);
  // Zero-area MAIN_FORM fails closed
  assert.equal(
    maximizeWorkspaceRect(
      { top: [{ lid: 14, x: 0, y: 0, w: 0, h: 2160, cls: MAIN_FORM, title: '' }], children: [] },
      null,
    ),
    null,
  );
  assert.equal(maximizeWorkspaceRect(null, null), null);
});

test('rectFillsTarget enforces strict <= 2 px bounds on all four coordinates and rejects partial fills', () => {
  const target = { x: 372, y: 82, w: 3468, h: 2078 };
  assert.equal(rectFillsTarget({ x: 372, y: 82, w: 3468, h: 2078 }, target), true);
  assert.equal(rectFillsTarget({ x: 374, y: 80, w: 3466, h: 2080 }, target), true);

  // Off by 3 px on any single coordinate fails
  assert.equal(rectFillsTarget({ x: 375, y: 82, w: 3468, h: 2078 }, target), false);
  assert.equal(rectFillsTarget({ x: 372, y: 85, w: 3468, h: 2078 }, target), false);
  assert.equal(rectFillsTarget({ x: 372, y: 82, w: 3465, h: 2078 }, target), false);
  assert.equal(rectFillsTarget({ x: 372, y: 82, w: 3468, h: 2075 }, target), false);

  // Partial fill (e.g. 95% of workspace) fails
  assert.equal(
    rectFillsTarget({ x: 372, y: 82, w: Math.round(3468 * 0.95), h: Math.round(2078 * 0.95) }, target),
    false,
  );
  // Zero-area target and null inputs fail closed
  assert.equal(rectFillsTarget({ x: 0, y: 0, w: 0, h: 0 }, { x: 0, y: 0, w: 0, h: 0 }), false);
  assert.equal(rectFillsTarget(null, target), false);
  assert.equal(rectFillsTarget(target, null), false);
});

function createMaximizeMockGuest({ mode }) {
  // Compact 480x270 canvas (1/8 of 3840x2160) so base64 pixel hashes execute in < 1 ms
  const desk = { x: 0, y: 0, w: 480, h: 270 };
  const twp = { x: 48, y: 12, w: 432, h: 258 };
  const rack = { x: 8, y: 8, w: 120, h: 80 };
  const initialPr = { x: 140, y: 24, w: 220, h: 160 }; // relative to TWPControl -> abs (188, 36)
  const capH = 23;

  let prOpen = true;
  let prRect = { ...initialPr };
  let hoveredButton = false;
  let channelSelected = false;
  const basePic = makePic(desk.w, desk.h);

  const absPr = () => ({ x: twp.x + prRect.x, y: twp.y + prRect.y, w: prRect.w, h: prRect.h });
  const absCap = () => {
    const r = absPr();
    return { x: r.x, y: r.y, w: r.w, h: capH };
  };

  const dumpWindows = () => {
    const lines = [
      `lid 14 at (${desk.x}, ${desk.y}) ${desk.w}x${desk.h} vis 1 class "${MAIN_FORM}" title "FL Studio"`,
      `child lid 16 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 1 class "TWPControl" text ""`,
      `child lid 20 parent lid 16 at (${rack.x}, ${rack.y}) ${rack.w}x${rack.h} vis 1 class "${RACK}" text "Channel rack"`,
    ];
    if (prOpen) {
      if (mode === 'hidden-parent') {
        lines.push(
          `child lid 17 parent lid 14 at (${twp.x}, ${twp.y}) ${twp.w}x${twp.h} vis 0 class "TWPControl" text ""`,
        );
        lines.push(
          `child lid 42 parent lid 17 at (${prRect.x}, ${prRect.y}) ${prRect.w}x${prRect.h} vis 1 class "${PLAYLIST}" text "Piano roll - Kick"`,
        );
      } else {
        lines.push(
          `child lid 42 parent lid 16 at (${prRect.x}, ${prRect.y}) ${prRect.w}x${prRect.h} vis 1 class "${PLAYLIST}" text "Piano roll - Kick"`,
        );
      }
      lines.push(`child lid 43 parent lid 42 at (0, 0) ${prRect.w}x${capH} vis 1 class "TNewCaption" text ""`);
    }
    return lines.join('\n');
  };

  const renderPic = () => {
    let pic = basePic;
    if (channelSelected) {
      pic = paintRect(pic, { x: twp.x + rack.x, y: twp.y + rack.y, w: rack.w, h: rack.h }, [70, 90, 110, 255]);
    }
    if (hoveredButton && prOpen) {
      const cap = absCap();
      pic = paintRect(pic, { x: cap.x + cap.w - 40, y: cap.y, w: 20, h: cap.h }, [200, 210, 220, 255]);
    }
    return pic;
  };

  return {
    dumpRetries: 0,
    async focusDesktop() {},
    async pointAt(x, y) {
      return { x, y };
    },
    async move(pt) {
      if (!prOpen) return;
      const cap = absCap();
      const bx = cap.x + cap.w - 30;
      hoveredButton = Math.abs(pt.x - bx) <= 10 && pt.y >= cap.y && pt.y <= cap.y + cap.h;
    },
    async click(x, y) {
      const rackAbs = { x: twp.x + rack.x, y: twp.y + rack.y, w: rack.w, h: rack.h };
      if (x >= rackAbs.x && x <= rackAbs.x + rackAbs.w && y >= rackAbs.y && y <= rackAbs.y + rackAbs.h) {
        channelSelected = true;
        return;
      }
      if (!prOpen) return;
      const cap = absCap();
      const bx = cap.x + cap.w - 30;
      if (Math.abs(x - bx) <= 10 && y >= cap.y && y <= cap.y + cap.h) {
        if (mode === 'fill-parent' || mode === 'hidden-parent') {
          prRect = { x: 0, y: 0, w: twp.w, h: twp.h };
        } else if (mode === 'partial-fill') {
          prRect = { x: 0, y: 0, w: Math.round(twp.w * 0.9), h: twp.h };
        }
        // mode === 'unmaximized': leaves prRect unchanged
      }
    },
    async escape() {
      prOpen = false;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) return picToDump(renderPic());
      throw new Error(`unexpected ev: ${expr}`);
    },
  };
}

test('eventMaximize passes when child Piano roll fills TWPControl workspace and fails on unmaximized, partial-fill, or hidden parent', async () => {
  const [filledRes, unmaxRes, partialRes, hiddenParentRes] = await Promise.all([
    eventMaximize(createMaximizeMockGuest({ mode: 'fill-parent' })),
    eventMaximize(createMaximizeMockGuest({ mode: 'unmaximized' })),
    eventMaximize(createMaximizeMockGuest({ mode: 'partial-fill' })),
    eventMaximize(createMaximizeMockGuest({ mode: 'hidden-parent' })),
  ]);

  // 1. Child fills parent TWPControl workspace (48,12 432x258) while MAIN_FORM is (0,0 480x270) -> PASS
  assert.equal(filledRes.ok, true);
  assert.equal(filledRes.results.filled, true);
  assert.equal(filledRes.results.closed, true);
  assert.equal(filledRes.results.hovered, true);
  assert.deepEqual(filledRes.results.workspace, { x: 48, y: 12, w: 432, h: 258 });
  assert.deepEqual(filledRes.results.desk, { x: 0, y: 0, w: 480, h: 270 });
  assert.deepEqual(filledRes.results.after, { x: 48, y: 12, w: 432, h: 258 });

  // 2. Unmaximized Piano roll (unchanged rect, current main behavior) -> FAIL
  assert.equal(unmaxRes.ok, false);
  assert.equal(unmaxRes.results.filled, false);
  assert.equal(unmaxRes.results.closed, true);

  // 3. Partial workspace fill (90% width) -> FAIL
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.results.filled, false);
  assert.equal(partialRes.results.closed, true);

  // 4. Hidden parent workspace -> FAIL CLOSED (workspace null)
  assert.equal(hiddenParentRes.ok, false);
  assert.equal(hiddenParentRes.results.workspace, null);
  assert.equal(hiddenParentRes.results.filled, false);
});
