// The picker draws the query (and its magnifier) in amber in the middle of
// its header. Measuring the span ignores unrelated changes behind the overlay.
export function pickerSearchWidth({ w, h, stride, bytes }) {
  let left = w, right = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * stride + x * 4;
    const r = bytes[i], g = bytes[i + 1], b = bytes[i + 2];
    if (r > 140 && r - g > 25 && g - b > 25) {
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  return Math.max(0, right - left + 1);
}

// Track where the bright thumbnails and selection caption are drawn rather
// than hashing exact RGBA: the highlighted tile changes colour while selected.
// A dim backdrop alone has no occupied cells and never counts as settled.
export function pickerTileLayout({ w, h, stride, bytes }) {
  const cell = 48;
  const lit = [];
  for (let y = 0; y < h; y += cell) for (let x = 0; x < w; x += cell) {
    let light = 0;
    scan: for (let j = y; j < Math.min(y + cell, h); j++) for (let k = x; k < Math.min(x + cell, w); k++) {
      const i = j * stride + k * 4;
      if (Math.min(bytes[i], bytes[i + 1], bytes[i + 2]) >= 100 && ++light === 40) {
        lit.push(`${x},${y}`);
        break scan;
      }
    }
  }
  return lit.length ? lit.join(';') : null;
}
