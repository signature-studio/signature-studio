// Pure pixel helpers for the F8 plugin picker (TPlugListForm): measuring the
// amber search query width, detecting settled tile layouts, and locating the
// filtered plugin tile's center without a hardcoded plugin tile coordinate.

const TILE_CELL = 48;
const TILE_MIN_LIGHT = 100;
const TILE_CELL_PX = 40;
const LOCATE_CELL = 16;
const PULSE_DELTA = 6;
const PULSE_CELL_PX = 8;
const UNDIMMED_CELL_PX = 12;
const UNDIMMED_TOL = 15;

const isBright = (bytes, i) => Math.min(bytes[i], bytes[i + 1], bytes[i + 2]) >= TILE_MIN_LIGHT;

// The picker draws the query (and its magnifier) in amber in the middle of its
// header once typing starts. Measuring the horizontal span ignores unrelated
// changes behind the overlay.
export function pickerSearchWidth({ w, h, stride, bytes }) {
  let left = w, right = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * stride + x * 4;
    const r = bytes[i], g = bytes[i + 1], b = bytes[i + 2];
    if (r > 140 && r - g > 25 && g - b > 25) {
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  return right >= left ? right - left + 1 : 0;
}

// Track where bright thumbnails are drawn rather than hashing exact RGBA: the
// highlighted tile changes colour while selected. A dim backdrop alone has no
// occupied cells and never counts as settled.
export function pickerTileLayout({ w, h, stride, bytes }) {
  const lit = [];
  for (let y = 0; y < h; y += TILE_CELL) for (let x = 0; x < w; x += TILE_CELL) {
    let light = 0;
    scan: for (let j = y; j < Math.min(y + TILE_CELL, h); j++) for (let k = x; k < Math.min(x + TILE_CELL, w); k++) {
      if (isBright(bytes, j * stride + k * 4) && ++light === TILE_CELL_PX) {
        lit.push(`${x},${y}`);
        break scan;
      }
    }
  }
  return lit.length ? lit.join(';') : null;
}

function locateComponent(area, w, h, cell, minCellPx, hitAt) {
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  if (cols === 0 || rows === 0) return null;

  const count = new Int32Array(cols * rows);
  const minX = new Int32Array(cols * rows).fill(w);
  const maxX = new Int32Array(cols * rows).fill(-1);
  const minY = new Int32Array(cols * rows).fill(h);
  const maxY = new Int32Array(cols * rows).fill(-1);

  for (let cy = 0; cy < rows; cy++) {
    const y0 = cy * cell, y1 = Math.min(y0 + cell, h);
    for (let cx = 0; cx < cols; cx++) {
      const x0 = cx * cell, x1 = Math.min(x0 + cell, w);
      let n = 0, lx0 = w, lx1 = -1, ly0 = h, ly1 = -1;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          if (hitAt(x, y)) {
            n++;
            if (x < lx0) lx0 = x;
            if (x > lx1) lx1 = x;
            if (y < ly0) ly0 = y;
            if (y > ly1) ly1 = y;
          }
        }
      }
      if (n >= minCellPx) {
        const idx = cy * cols + cx;
        count[idx] = n;
        minX[idx] = lx0;
        maxX[idx] = lx1;
        minY[idx] = ly0;
        maxY[idx] = ly1;
      }
    }
  }

  const seen = new Uint8Array(cols * rows);
  const queue = new Int32Array(cols * rows);
  const comps = [];

  for (let start = 0; start < cols * rows; start++) {
    if (count[start] === 0 || seen[start]) continue;
    let head = 0, tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    let pixels = 0, cells = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;

    while (head < tail) {
      const idx = queue[head++];
      pixels += count[idx];
      cells++;
      if (minX[idx] < x0) x0 = minX[idx];
      if (maxX[idx] > x1) x1 = maxX[idx];
      if (minY[idx] < y0) y0 = minY[idx];
      if (maxY[idx] > y1) y1 = maxY[idx];
      const cx = idx % cols;
      const cy = (idx - cx) / cols;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= cols) continue;
          const nidx = ny * cols + nx;
          if (count[nidx] > 0 && !seen[nidx]) {
            seen[nidx] = 1;
            queue[tail++] = nidx;
          }
        }
      }
    }
    comps.push({ pixels, cells, x0, y0, x1, y1 });
  }

  if (!comps.length) return null;
  comps.sort((a, b) => b.pixels - a.pixels);
  const best = comps[0];
  return {
    x: area.x + Math.round((best.x0 + best.x1) / 2),
    y: area.y + Math.round((best.y0 + best.y1) / 2),
    box: [area.x + best.x0, area.y + best.y0, area.x + best.x1, area.y + best.y1],
    pixels: best.pixels,
    cells: best.cells,
    components: comps.length,
    top: comps.slice(0, 3).map((c) => `${area.x + Math.round((c.x0 + c.x1) / 2)},${area.y + Math.round((c.y0 + c.y1) / 2)}[${area.x + c.x0}..${area.x + c.x1},${area.y + c.y0}..${area.y + c.y1}](${c.pixels}px)`),
  };
}

// Locate the pulsing selected tile across multiple settled frames: while a search
// match is highlighted, TPlugListForm continuously pulses its colour (~1-2 Hz), so
// sampling at 0, 300, and 650 ms produces a non-zero channel delta on the matched
// tile while static dimmed neighbours, category labels, and backdrops stay at zero.
export function pickerPulseTarget(area, frames) {
  if (!Array.isArray(frames) || frames.length < 2) return null;
  const [{ w, h }] = frames;
  if (!w || !h || frames.some((f) => f.w !== w || f.h !== h)) return null;
  return locateComponent(area, w, h, LOCATE_CELL, PULSE_CELL_PX, (x, y) => {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    for (let k = 0; k < frames.length; k++) {
      const f = frames[k];
      const i = y * f.stride + x * 4;
      const r = f.bytes[i], g = f.bytes[i + 1], b = f.bytes[i + 2];
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (g < minG) minG = g;
      if (g > maxG) maxG = g;
      if (b < minB) minB = b;
      if (b > maxB) maxB = b;
    }
    return maxR - minR >= PULSE_DELTA || maxG - minG >= PULSE_DELTA || maxB - minB >= PULSE_DELTA;
  });
}

// Fallback locator when no pulse is observed: locate the largest 16x16-cell
// component of bright pixels that did not dim between the unfiltered and filtered
// frames, filtering out non-matching tiles whose brightness dropped.
export function pickerUndimmedTarget(area, before, after) {
  if (!before || !after || !after.w || !after.h || before.w !== after.w || before.h !== after.h) return null;
  return locateComponent(area, after.w, after.h, LOCATE_CELL, UNDIMMED_CELL_PX, (x, y) => {
    const i = y * after.stride + x * 4;
    const rA = after.bytes[i], gA = after.bytes[i + 1], bA = after.bytes[i + 2];
    if (Math.min(rA, gA, bA) < TILE_MIN_LIGHT) return false;
    const j = y * before.stride + x * 4;
    const lumB = before.bytes[j] + before.bytes[j + 1] + before.bytes[j + 2];
    return rA + gA + bA >= lumB - UNDIMMED_TOL;
  });
}
