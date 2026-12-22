import { windowTable } from '../../lib/common.mjs';
import * as I from '../../lib/input.mjs';

const AXIS = { N: 90, S: 90, E: 0, W: 0, NE: -45, SW: -45, NW: 45, SE: 45 };

/** Observe the guest hit at the requested pixel, rather than inferring the target from overlapping rectangles. */
export async function cursorMove({ guest, page }, { x, y }) {
  const mark = await guest.ev('window.__app.engineCount()');
  await I.cursorAt(guest, page, x, y);
  const settled = await I.settle(page);
  const { lines } = await guest.ev(`window.__app.engineLogSince(${mark})`);
  const at = lines.map(I.parseHit).findLastIndex((hit) => hit?.what === 'move' && hit.x === x && hit.y === y);
  const hit = at < 0 ? null : I.parseHit(lines[at]);
  const lid = !hit ? null : lines.slice(0, at).map((line) => /wndproc: out input (\S+) lid=(\d+).* WM_NCHITTEST /.exec(line))
    .findLast((m) => m?.[1] === hit.final)?.[2] ?? null;
  return { settled, hit, lid: lid === null ? null : Number(lid), lines: at < 0 ? [] : lines.slice(at + 1), css: await I.deskCursor(page) };
}

/** Measure the major axis of the actual picture's opaque pixels. Guest DPI changes the raw bitmap,
 * so neither a fixed PNG hash nor a runtime handle can identify a direction across displays. */
async function pictureAxis(page, url) {
  return page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    const pen = new OffscreenCanvas(w, h).getContext('2d');
    pen.drawImage(img, 0, 0);
    const { data } = pen.getImageData(0, 0, w, h);
    let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (data[4 * (y * w + x) + 3] < 128) continue;
      n++; sx += x; sy += y; xx += x * x; yy += y * y; xy += x * y;
    }
    if (n < 2) return null;
    xx -= sx * sx / n;
    yy -= sy * sy / n;
    xy -= sx * sy / n;
    // A nearly circular picture has no reliable direction.
    return Math.hypot(xx - yy, 2 * xy) > 0.25 * (xx + yy) ? Math.atan2(2 * xy, xx - yy) * 90 / Math.PI : null;
  }, url);
}

export async function pianoRollResizeCursors(ctx, dirs) {
  const { guest, page } = ctx;
  const wasOpen = I.findWin(await windowTable(guest), I.isPianoRoll) !== null;
  const toggle = async () => {
    await guest.focusDesktop();
    await I.fkeyPress(guest, 7);
    await I.settle(page);
  };
  // Reopen an already visible Piano roll to put it on top of any overlapping tool windows.
  if (wasOpen) await toggle();
  const w = await I.ensurePianoRoll(guest);
  if (!w?.rect) return { ok: false, notes: ['F7 did not show a Piano roll rectangle'] };
  const { x, y, w: width, h: height } = w.rect;
  const rows = [];
  const png = (css) => /^image-set\(url\("(data:image\/png;base64,[^"]+)"\)/.exec(css)?.[1];
  const pictures = new Map();
  await I.traceOn(guest);
  try {
    const inside = await cursorMove(ctx, { x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) });
    const interiorPicture = png(inside.css);
    const tested = [...new Set([...dirs, 'N', 'E'])];
    for (const dir of tested) {
      const m = await cursorMove(ctx, I.edgePoint(w.rect, dir));
      const app = await I.appCursor(page);
      const lastSet = m.lines.map((line) => /window-api: SetCursor (\S+) idc=(\d+) /.exec(line)).filter(Boolean).at(-1);
      const handle = lastSet?.[1];
      const picture = png(m.css);
      pictures.set(dir, picture);
      const angle = picture ? await pictureAxis(page, picture) : null;
      const oriented = angle !== null && Math.abs(((angle - AXIS[dir] + 270) % 180) - 90) <= 15;
      const guestPicture = Boolean(lastSet?.[2] === '0' && app.why.includes(`(handle ${handle})`) && picture && picture === png(app.picture?.css ?? ''));
      const match = m.settled && m.lid === w.lid && guestPicture && oriented && picture !== interiorPicture;
      rows.push({ dir, hit: m.lid, ht: m.hit?.ht ?? null, handle: handle ?? null, angle: angle === null ? null : Math.round(angle), expected: I.EDGE_CSS[dir], guestPicture, settled: m.settled, match });
    }
    const pairs = [['N', 'S'], ['E', 'W'], ['NE', 'SW'], ['NW', 'SE']];
    const oppositeSame = pairs.every(([a, b]) => !pictures.has(b) || pictures.get(a) === pictures.get(b));
    const axes = pairs.filter(([a]) => pictures.has(a)).map(([a]) => pictures.get(a));
    const distinct = new Set(axes).size === axes.length;
    return {
      ok: inside.settled && inside.hit !== null && rows.every((r) => r.match) && oppositeSame && distinct,
      engineState: await I.stateOf(guest),
      notes: [`Piano roll lid ${w.lid}: ${rows.map((r) => `${r.dir} ${r.angle ?? '?'}° (${r.handle ?? 'no SetCursor'}, hit lid ${r.hit}, match ${r.match})`).join('; ')}; opposite edges share a picture ${oppositeSame}, axes differ ${distinct}`],
      results: rows,
    };
  } finally {
    await guest.ev('window.__app.windowApiTrace(false)');
    if (!wasOpen) await toggle();
  }
}
