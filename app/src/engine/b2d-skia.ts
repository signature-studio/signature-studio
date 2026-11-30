// Host-accelerated 2D BLContext rasterizer backed by Chrome Skia OffscreenCanvas 2D (M4-B1).
// Consumes the 312-byte B2dDrawCmd packet emitted by lift/harness/b2d1/b2d_swap.c via env.fle_b2d_flush.
// Maintains synchronous pixel coherency with guest x86-64 memory over only the cropped draw bbox [bx0..bx1, by0..by1].

export const B2D_CMD_MAGIC = 0x43443242; // 'B2DC'
export const B2D_CMD_SIZE = 0x138;       // 312 bytes

export const B2D_CMD_FLAG_STROKE = 1 << 0;
export const B2D_CMD_FLAG_CLIPPED = 1 << 1;
export const B2D_CMD_FLAG_FILL_ALL = 1 << 2;
export const B2D_CMD_FLAG_OPAQUE_COVER = 1 << 3;

export const B2D_FMT_PRGB32 = 1;
export const B2D_FMT_XRGB32 = 2;
export const B2D_FMT_A8 = 3;

export const B2D_OBJ_RGBA32 = 1;
export const B2D_OBJ_NULL = 3;
export const B2D_OBJ_GRADIENT = 5;

export const B2D_COMP_SRC_OVER = 0;
export const B2D_COMP_SRC_COPY = 1;
export const B2D_COMP_DST_COPY = 6;
export const B2D_COMP_CLEAR = 11;

export const B2D_GRAD_LINEAR = 0;
export const B2D_GRAD_RADIAL = 1;
export const B2D_GRAD_CONIC = 2;

export const B2D_GEOM_NONE = 0;
export const B2D_GEOM_BOXI = 1;
export const B2D_GEOM_BOXD = 2;
export const B2D_GEOM_RECTI = 3;
export const B2D_GEOM_RECTD = 4;
export const B2D_GEOM_CIRCLE = 5;
export const B2D_GEOM_ELLIPSE = 6;
export const B2D_GEOM_ROUND_RECT = 7;
export const B2D_GEOM_ARC = 8;
export const B2D_GEOM_CHORD = 9;
export const B2D_GEOM_PIE = 10;
export const B2D_GEOM_LINE = 11;
export const B2D_GEOM_TRIANGLE = 12;
export const B2D_GEOM_POLYLINEI = 13;
export const B2D_GEOM_POLYLINED = 14;
export const B2D_GEOM_POLYGONI = 15;
export const B2D_GEOM_POLYGOND = 16;
export const B2D_GEOM_ARRAY_VIEW_BOXI = 17;
export const B2D_GEOM_ARRAY_VIEW_BOXD = 18;
export const B2D_GEOM_ARRAY_VIEW_RECTI = 19;
export const B2D_GEOM_ARRAY_VIEW_RECTD = 20;
export const B2D_GEOM_PATH = 21;

const BL_PATH_CMD_MOVE = 0;
const BL_PATH_CMD_ON = 1;
const BL_PATH_CMD_QUAD = 2;
const BL_PATH_CMD_CONIC = 3;
const BL_PATH_CMD_CUBIC = 4;
const BL_PATH_CMD_CLOSE = 5;
const BL_PATH_CMD_WEIGHT = 6;

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;

/** Minimal 2D path builder surface shared between browser Path2D and unit-test contexts. */
export interface B2dPathTarget {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void;
  rect(x: number, y: number, w: number, h: number): void;
  closePath(): void;
}

/** Minimal 2D rendering surface matching OffscreenCanvasRenderingContext2D (also mockable in Node tests). */
export interface B2dCanvas2D extends B2dPathTarget {
  globalAlpha: number;
  globalCompositeOperation: GlobalCompositeOperation;
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  clip(fillRule?: CanvasFillRule): void;
  fill(fillRule?: CanvasFillRule): void;
  stroke(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  createImageData(w: number, h: number): ImageData;
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
  putImageData(imageData: ImageData, dx: number, dy: number): void;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient;
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradient;
  createConicGradient?(startAngle: number, x: number, y: number): CanvasGradient;
}

export interface B2dSurface {
  width: number;
  height: number;
  getContext(): B2dCanvas2D;
}

export type B2dSurfaceFactory = (width: number, height: number) => B2dSurface;

function defaultSurfaceFactory(width: number, height: number): B2dSurface {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('b2d-skia: OffscreenCanvas 2D context unavailable');
  return {
    get width(): number { return canvas.width; },
    set width(v: number) { canvas.width = v; },
    get height(): number { return canvas.height; },
    set height(v: number) { canvas.height = v; },
    getContext(): B2dCanvas2D { return ctx as unknown as B2dCanvas2D; },
  };
}

/** Exact mapping of Blend2D BLCompOp (0..28) -> HTML5 Canvas 2D globalCompositeOperation. */
export const BL_COMP_OP_TO_CANVAS: readonly GlobalCompositeOperation[] = [
  'source-over',      // 0  BL_COMP_OP_SRC_OVER
  'copy',             // 1  BL_COMP_OP_SRC_COPY (handled specially for bounded geometry)
  'source-in',        // 2  BL_COMP_OP_SRC_IN
  'source-out',       // 3  BL_COMP_OP_SRC_OUT
  'source-atop',      // 4  BL_COMP_OP_SRC_ATOP
  'destination-over', // 5  BL_COMP_OP_DST_OVER
  'source-over',      // 6  BL_COMP_OP_DST_COPY (no-op, filtered before draw)
  'destination-in',   // 7  BL_COMP_OP_DST_IN
  'destination-out',  // 8  BL_COMP_OP_DST_OUT
  'destination-atop', // 9  BL_COMP_OP_DST_ATOP
  'xor',              // 10 BL_COMP_OP_XOR
  'destination-out',  // 11 BL_COMP_OP_CLEAR (handled specially as bounded erase)
  'lighter',          // 12 BL_COMP_OP_PLUS
  'difference',       // 13 BL_COMP_OP_MINUS
  'multiply',         // 14 BL_COMP_OP_MODULATE
  'multiply',         // 15 BL_COMP_OP_MULTIPLY
  'screen',           // 16 BL_COMP_OP_SCREEN
  'overlay',          // 17 BL_COMP_OP_OVERLAY
  'darken',           // 18 BL_COMP_OP_DARKEN
  'lighten',          // 19 BL_COMP_OP_LIGHTEN
  'color-dodge',      // 20 BL_COMP_OP_COLOR_DODGE
  'color-burn',       // 21 BL_COMP_OP_COLOR_BURN
  'color-burn',       // 22 BL_COMP_OP_LINEAR_BURN
  'hard-light',       // 23 BL_COMP_OP_LINEAR_LIGHT
  'hard-light',       // 24 BL_COMP_OP_PIN_LIGHT
  'hard-light',       // 25 BL_COMP_OP_HARD_LIGHT
  'soft-light',       // 26 BL_COMP_OP_SOFT_LIGHT
  'difference',       // 27 BL_COMP_OP_DIFFERENCE
  'exclusion',        // 28 BL_COMP_OP_EXCLUSION
];

function mapLineCap(cap: number): CanvasLineCap {
  if (cap === 1) return 'square';
  if (cap === 2 || cap === 3) return 'round';
  return 'butt';
}

function mapLineJoin(join: number): CanvasLineJoin {
  if (join === 3) return 'bevel';
  if (join === 4) return 'round';
  return 'miter';
}

function rgba32ToCss(rgba32: number): string {
  const a = (rgba32 >>> 24) & 0xff;
  const r = (rgba32 >>> 16) & 0xff;
  const g = (rgba32 >>> 8) & 0xff;
  const b = rgba32 & 0xff;
  if (a === 255) return `rgb(${r},${g},${b})`;
  return `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`;
}

function rgba64ToParts(lo: number, hi: number): { r: number; g: number; b: number; a: number } {
  // BLRgba64 little-endian u64: bits 0..15 = B, 16..31 = G, 32..47 = R, 48..63 = A
  const b = (lo >>> 8) & 0xff;
  const g = (lo >>> 24) & 0xff;
  const r = (hi >>> 8) & 0xff;
  const a = (hi >>> 24) & 0xff;
  return { r, g, b, a };
}

function rgba64ToCss(lo: number, hi: number): string {
  const { r, g, b, a } = rgba64ToParts(lo, hi);
  if (a === 255) return `rgb(${r},${g},${b})`;
  return `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`;
}

type Mat6 = [number, number, number, number, number, number];

function matEqual(a: Mat6, b: Mat6): boolean {
  return (
    Math.abs(a[0] - b[0]) <= 1e-9 &&
    Math.abs(a[1] - b[1]) <= 1e-9 &&
    Math.abs(a[2] - b[2]) <= 1e-9 &&
    Math.abs(a[3] - b[3]) <= 1e-9 &&
    Math.abs(a[4] - b[4]) <= 1e-9 &&
    Math.abs(a[5] - b[5]) <= 1e-9
  );
}

function matInvert(m: Mat6): Mat6 | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
  const inv = 1 / det;
  const a0 = m[3] * inv;
  const a1 = -m[1] * inv;
  const a2 = -m[2] * inv;
  const a3 = m[0] * inv;
  const a4 = -(m[4] * a0 + m[5] * a2);
  const a5 = -(m[4] * a1 + m[5] * a3);
  return [a0, a1, a2, a3, a4, a5];
}

function matMul(a: Mat6, b: Mat6): Mat6 {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

function xformPt(m: Mat6, x: number, y: number): [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

/** Subdivides a rational quadratic Bezier (conic) into quadratic Bezier segments. */
function emitConic(
  target: B2dPathTarget,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  w: number,
  depth: number,
): void {
  if (!Number.isFinite(w) || w <= 0) {
    target.lineTo(x2, y2);
    return;
  }
  if (depth <= 0 || Math.abs(w - 1) < 1e-4) {
    target.quadraticCurveTo(x1, y1, x2, y2);
    return;
  }
  const denom = 1 + w;
  const p01x = (x0 + w * x1) / denom;
  const p01y = (y0 + w * y1) / denom;
  const p12x = (w * x1 + x2) / denom;
  const p12y = (w * y1 + y2) / denom;
  const midx = 0.5 * (p01x + p12x);
  const midy = 0.5 * (p01y + p12y);
  const wSub = Math.sqrt(0.5 * (1 + w));
  emitConic(target, x0, y0, p01x, p01y, midx, midy, wSub, depth - 1);
  emitConic(target, midx, midy, p12x, p12y, x2, y2, wSub, depth - 1);
}

/** Adapter that transforms geometry coordinates through `rel` before feeding a B2dPathTarget. */
function makeTransformedTarget(inner: B2dPathTarget, rel: Mat6): B2dPathTarget {
  const tp = (x: number, y: number): [number, number] => xformPt(rel, x, y);
  let hasSubpath = false;
  return {
    moveTo(x: number, y: number): void {
      const [tx, ty] = tp(x, y);
      inner.moveTo(tx, ty);
      hasSubpath = true;
    },
    lineTo(x: number, y: number): void {
      const [tx, ty] = tp(x, y);
      inner.lineTo(tx, ty);
      hasSubpath = true;
    },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
      const [c1x, c1y] = tp(cpx, cpy);
      const [tx, ty] = tp(x, y);
      inner.quadraticCurveTo(c1x, c1y, tx, ty);
      hasSubpath = true;
    },
    bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
      const [c1x, c1y] = tp(cp1x, cp1y);
      const [c2x, c2y] = tp(cp2x, cp2y);
      const [tx, ty] = tp(x, y);
      inner.bezierCurveTo(c1x, c1y, c2x, c2y, tx, ty);
      hasSubpath = true;
    },
    arc(x: number, y: number, r: number, start: number, end: number, ccw?: boolean): void {
      this.ellipse(x, y, r, r, 0, start, end, ccw);
    },
    ellipse(cx: number, cy: number, rx: number, ry: number, rot: number, start: number, end: number, ccw?: boolean): void {
      // Sample elliptic arc into cubic Beziers so arbitrary affine `rel` maps cleanly.
      let sweep = end - start;
      if (ccw) {
        if (sweep > 0) sweep -= TWO_PI;
      } else if (sweep < 0) {
        sweep += TWO_PI;
      }
      if (Math.abs(sweep) < 1e-9) return;
      const segs = Math.max(1, Math.ceil(Math.abs(sweep) / HALF_PI));
      const dt = sweep / segs;
      const alpha = (4 / 3) * Math.tan(dt / 4);
      const cr = Math.cos(rot);
      const sr = Math.sin(rot);
      const evalPt = (ang: number): [number, number] => {
        const lx = rx * Math.cos(ang);
        const ly = ry * Math.sin(ang);
        return tp(cx + lx * cr - ly * sr, cy + lx * sr + ly * cr);
      };
      const evalDer = (ang: number): [number, number] => {
        const dx = -rx * Math.sin(ang);
        const dy = ry * Math.cos(ang);
        const wx = dx * cr - dy * sr;
        const wy = dx * sr + dy * cr;
        return [wx * rel[0] + wy * rel[2], wx * rel[1] + wy * rel[3]];
      };
      let a0 = start;
      let [p0x, p0y] = evalPt(a0);
      if (hasSubpath) inner.lineTo(p0x, p0y);
      else inner.moveTo(p0x, p0y);
      hasSubpath = true;
      for (let i = 0; i < segs; i++) {
        const a1 = a0 + dt;
        const [d0x, d0y] = evalDer(a0);
        const [p1x, p1y] = evalPt(a1);
        const [d1x, d1y] = evalDer(a1);
        inner.bezierCurveTo(
          p0x + alpha * d0x,
          p0y + alpha * d0y,
          p1x - alpha * d1x,
          p1y - alpha * d1y,
          p1x,
          p1y,
        );
        a0 = a1;
        p0x = p1x;
        p0y = p1y;
      }
    },
    rect(x: number, y: number, w: number, h: number): void {
      const [x0, y0] = tp(x, y);
      const [x1, y1] = tp(x + w, y);
      const [x2, y2] = tp(x + w, y + h);
      const [x3, y3] = tp(x, y + h);
      inner.moveTo(x0, y0);
      inner.lineTo(x1, y1);
      inner.lineTo(x2, y2);
      inner.lineTo(x3, y3);
      inner.closePath();
      hasSubpath = false;
    },
    closePath(): void {
      inner.closePath();
      hasSubpath = false;
    },
  };
}

function emitRoundRect(target: B2dPathTarget, x: number, y: number, w: number, h: number, rxRaw: number, ryRaw: number): void {
  if (w <= 0 || h <= 0) return;
  const rx = Math.max(0, Math.min(Math.abs(rxRaw), w * 0.5));
  const ry = Math.max(0, Math.min(Math.abs(ryRaw), h * 0.5));
  if (rx <= 1e-6 || ry <= 1e-6) {
    target.rect(x, y, w, h);
    return;
  }
  target.moveTo(x + rx, y);
  target.lineTo(x + w - rx, y);
  target.ellipse(x + w - rx, y + ry, rx, ry, 0, -HALF_PI, 0, false);
  target.lineTo(x + w, y + h - ry);
  target.ellipse(x + w - rx, y + h - ry, rx, ry, 0, 0, HALF_PI, false);
  target.lineTo(x + rx, y + h);
  target.ellipse(x + rx, y + h - ry, rx, ry, 0, HALF_PI, Math.PI, false);
  target.lineTo(x, y + ry);
  target.ellipse(x + rx, y + ry, rx, ry, 0, Math.PI, Math.PI * 1.5, false);
  target.closePath();
}

function emitGeometry(
  target: B2dPathTarget,
  u8: Uint8Array,
  dv: DataView,
  geomType: number,
  geomPtr: number,
  geomAuxPtr: number,
  geomCount: number,
): boolean {
  switch (geomType) {
    case B2D_GEOM_BOXI: {
      const x0 = dv.getInt32(geomPtr, true);
      const y0 = dv.getInt32(geomPtr + 4, true);
      const x1 = dv.getInt32(geomPtr + 8, true);
      const y1 = dv.getInt32(geomPtr + 12, true);
      if (x1 === x0 || y1 === y0) return false;
      target.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      return true;
    }
    case B2D_GEOM_BOXD: {
      const x0 = dv.getFloat64(geomPtr, true);
      const y0 = dv.getFloat64(geomPtr + 8, true);
      const x1 = dv.getFloat64(geomPtr + 16, true);
      const y1 = dv.getFloat64(geomPtr + 24, true);
      if (x1 === x0 || y1 === y0) return false;
      target.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      return true;
    }
    case B2D_GEOM_RECTI: {
      const x = dv.getInt32(geomPtr, true);
      const y = dv.getInt32(geomPtr + 4, true);
      const w = dv.getInt32(geomPtr + 8, true);
      const h = dv.getInt32(geomPtr + 12, true);
      if (w <= 0 || h <= 0) return false;
      target.rect(x, y, w, h);
      return true;
    }
    case B2D_GEOM_RECTD: {
      const x = dv.getFloat64(geomPtr, true);
      const y = dv.getFloat64(geomPtr + 8, true);
      const w = dv.getFloat64(geomPtr + 16, true);
      const h = dv.getFloat64(geomPtr + 24, true);
      if (!(w > 0) || !(h > 0)) return false;
      target.rect(x, y, w, h);
      return true;
    }
    case B2D_GEOM_CIRCLE: {
      const cx = dv.getFloat64(geomPtr, true);
      const cy = dv.getFloat64(geomPtr + 8, true);
      const r = Math.abs(dv.getFloat64(geomPtr + 16, true));
      if (!(r > 0)) return false;
      target.arc(cx, cy, r, 0, TWO_PI, false);
      target.closePath();
      return true;
    }
    case B2D_GEOM_ELLIPSE: {
      const cx = dv.getFloat64(geomPtr, true);
      const cy = dv.getFloat64(geomPtr + 8, true);
      const rx = Math.abs(dv.getFloat64(geomPtr + 16, true));
      const ry = Math.abs(dv.getFloat64(geomPtr + 24, true));
      if (!(rx > 0) || !(ry > 0)) return false;
      target.ellipse(cx, cy, rx, ry, 0, 0, TWO_PI, false);
      target.closePath();
      return true;
    }
    case B2D_GEOM_ROUND_RECT: {
      const x = dv.getFloat64(geomPtr, true);
      const y = dv.getFloat64(geomPtr + 8, true);
      const w = dv.getFloat64(geomPtr + 16, true);
      const h = dv.getFloat64(geomPtr + 24, true);
      const rx = dv.getFloat64(geomPtr + 32, true);
      const ry = dv.getFloat64(geomPtr + 40, true);
      if (!(w > 0) || !(h > 0)) return false;
      emitRoundRect(target, x, y, w, h, rx, ry);
      return true;
    }
    case B2D_GEOM_ARC:
    case B2D_GEOM_CHORD:
    case B2D_GEOM_PIE: {
      const cx = dv.getFloat64(geomPtr, true);
      const cy = dv.getFloat64(geomPtr + 8, true);
      const rx = Math.abs(dv.getFloat64(geomPtr + 16, true));
      const ry = Math.abs(dv.getFloat64(geomPtr + 24, true));
      const start = dv.getFloat64(geomPtr + 32, true);
      const sweep = dv.getFloat64(geomPtr + 40, true);
      if (!(rx > 0) || !(ry > 0) || sweep === 0) return false;
      const full = Math.abs(sweep) >= TWO_PI - 1e-9;
      if (geomType === B2D_GEOM_PIE && !full) target.moveTo(cx, cy);
      if (full) {
        target.ellipse(cx, cy, rx, ry, 0, 0, TWO_PI, false);
      } else {
        target.ellipse(cx, cy, rx, ry, 0, start, start + sweep, sweep < 0);
      }
      if (geomType !== B2D_GEOM_ARC) target.closePath();
      return true;
    }
    case B2D_GEOM_LINE: {
      target.moveTo(dv.getFloat64(geomPtr, true), dv.getFloat64(geomPtr + 8, true));
      target.lineTo(dv.getFloat64(geomPtr + 16, true), dv.getFloat64(geomPtr + 24, true));
      return true;
    }
    case B2D_GEOM_TRIANGLE: {
      target.moveTo(dv.getFloat64(geomPtr, true), dv.getFloat64(geomPtr + 8, true));
      target.lineTo(dv.getFloat64(geomPtr + 16, true), dv.getFloat64(geomPtr + 24, true));
      target.lineTo(dv.getFloat64(geomPtr + 32, true), dv.getFloat64(geomPtr + 40, true));
      target.closePath();
      return true;
    }
    case B2D_GEOM_POLYLINEI:
    case B2D_GEOM_POLYGONI: {
      if (geomCount === 0) return false;
      target.moveTo(dv.getInt32(geomPtr, true), dv.getInt32(geomPtr + 4, true));
      for (let i = 1; i < geomCount; i++) {
        const off = geomPtr + i * 8;
        target.lineTo(dv.getInt32(off, true), dv.getInt32(off + 4, true));
      }
      if (geomType === B2D_GEOM_POLYGONI) target.closePath();
      return true;
    }
    case B2D_GEOM_POLYLINED:
    case B2D_GEOM_POLYGOND: {
      if (geomCount === 0) return false;
      target.moveTo(dv.getFloat64(geomPtr, true), dv.getFloat64(geomPtr + 8, true));
      for (let i = 1; i < geomCount; i++) {
        const off = geomPtr + i * 16;
        target.lineTo(dv.getFloat64(off, true), dv.getFloat64(off + 8, true));
      }
      if (geomType === B2D_GEOM_POLYGOND) target.closePath();
      return true;
    }
    case B2D_GEOM_ARRAY_VIEW_BOXI: {
      let any = false;
      for (let i = 0; i < geomCount; i++) {
        const off = geomPtr + i * 16;
        const x0 = dv.getInt32(off, true);
        const y0 = dv.getInt32(off + 4, true);
        const x1 = dv.getInt32(off + 8, true);
        const y1 = dv.getInt32(off + 12, true);
        if (x1 !== x0 && y1 !== y0) {
          target.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
          any = true;
        }
      }
      return any;
    }
    case B2D_GEOM_ARRAY_VIEW_BOXD: {
      let any = false;
      for (let i = 0; i < geomCount; i++) {
        const off = geomPtr + i * 32;
        const x0 = dv.getFloat64(off, true);
        const y0 = dv.getFloat64(off + 8, true);
        const x1 = dv.getFloat64(off + 16, true);
        const y1 = dv.getFloat64(off + 24, true);
        if (x1 !== x0 && y1 !== y0) {
          target.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
          any = true;
        }
      }
      return any;
    }
    case B2D_GEOM_ARRAY_VIEW_RECTI: {
      let any = false;
      for (let i = 0; i < geomCount; i++) {
        const off = geomPtr + i * 16;
        const x = dv.getInt32(off, true);
        const y = dv.getInt32(off + 4, true);
        const w = dv.getInt32(off + 8, true);
        const h = dv.getInt32(off + 12, true);
        if (w > 0 && h > 0) {
          target.rect(x, y, w, h);
          any = true;
        }
      }
      return any;
    }
    case B2D_GEOM_ARRAY_VIEW_RECTD: {
      let any = false;
      for (let i = 0; i < geomCount; i++) {
        const off = geomPtr + i * 32;
        const x = dv.getFloat64(off, true);
        const y = dv.getFloat64(off + 8, true);
        const w = dv.getFloat64(off + 16, true);
        const h = dv.getFloat64(off + 24, true);
        if (w > 0 && h > 0) {
          target.rect(x, y, w, h);
          any = true;
        }
      }
      return any;
    }
    case B2D_GEOM_PATH: {
      if (geomCount === 0) return false;
      let curX = 0;
      let curY = 0;
      let figX = 0;
      let figY = 0;
      let i = 0;
      while (i < geomCount) {
        const c = u8[geomPtr + i] ?? 255;
        const vOff = geomAuxPtr + i * 16;
        if (c === BL_PATH_CMD_MOVE) {
          curX = dv.getFloat64(vOff, true);
          curY = dv.getFloat64(vOff + 8, true);
          figX = curX;
          figY = curY;
          target.moveTo(curX, curY);
          i += 1;
        } else if (c === BL_PATH_CMD_ON) {
          curX = dv.getFloat64(vOff, true);
          curY = dv.getFloat64(vOff + 8, true);
          target.lineTo(curX, curY);
          i += 1;
        } else if (c === BL_PATH_CMD_QUAD && i + 1 < geomCount) {
          const cpx = dv.getFloat64(vOff, true);
          const cpy = dv.getFloat64(vOff + 8, true);
          const x = dv.getFloat64(vOff + 16, true);
          const y = dv.getFloat64(vOff + 24, true);
          target.quadraticCurveTo(cpx, cpy, x, y);
          curX = x;
          curY = y;
          i += 2;
        } else if (c === BL_PATH_CMD_CONIC && i + 2 < geomCount) {
          const cpx = dv.getFloat64(vOff, true);
          const cpy = dv.getFloat64(vOff + 8, true);
          const nextCmd = u8[geomPtr + i + 1] ?? 255;
          const w = nextCmd === BL_PATH_CMD_WEIGHT ? dv.getFloat64(vOff + 16, true) : 1.0;
          const x = dv.getFloat64(vOff + 32, true);
          const y = dv.getFloat64(vOff + 40, true);
          emitConic(target, curX, curY, cpx, cpy, x, y, w, 2);
          curX = x;
          curY = y;
          i += 3;
        } else if (c === BL_PATH_CMD_CUBIC && i + 2 < geomCount) {
          const cp1x = dv.getFloat64(vOff, true);
          const cp1y = dv.getFloat64(vOff + 8, true);
          const cp2x = dv.getFloat64(vOff + 16, true);
          const cp2y = dv.getFloat64(vOff + 24, true);
          const x = dv.getFloat64(vOff + 32, true);
          const y = dv.getFloat64(vOff + 40, true);
          target.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
          curX = x;
          curY = y;
          i += 3;
        } else if (c === BL_PATH_CMD_CLOSE) {
          target.closePath();
          curX = figX;
          curY = figY;
          i += 1;
        } else {
          i += 1;
        }
      }
      return true;
    }
    default:
      return false;
  }
}

export class B2dSkiaRenderer {
  private readonly surfaceFactory: B2dSurfaceFactory;
  private surface: B2dSurface | null = null;
  private ctx: B2dCanvas2D | null = null;
  private poolW = 0;
  private poolH = 0;

  // Lightweight counters for diagnostics / unit tests
  flushes = 0;
  skippedUploads = 0;

  constructor(surfaceFactory: B2dSurfaceFactory = defaultSurfaceFactory) {
    this.surfaceFactory = surfaceFactory;
  }

  private ensureSurface(bw: number, bh: number): B2dCanvas2D {
    if (!this.surface || !this.ctx) {
      const w = Math.max(64, bw);
      const h = Math.max(64, bh);
      this.surface = this.surfaceFactory(w, h);
      this.ctx = this.surface.getContext();
      this.poolW = w;
      this.poolH = h;
      return this.ctx;
    }
    if (bw > this.poolW || bh > this.poolH) {
      const w = Math.max(this.poolW, bw);
      const h = Math.max(this.poolH, bh);
      this.surface.width = w;
      this.surface.height = h;
      this.ctx = this.surface.getContext();
      this.poolW = w;
      this.poolH = h;
    }
    return this.ctx;
  }

  /** Executes a single 312-byte B2dDrawCmd synchronously against guest linear memory. */
  flush(u8: Uint8Array, dv: DataView, cmdPtr: number): void {
    const p = cmdPtr >>> 0;
    if (dv.getUint32(p, true) !== B2D_CMD_MAGIC) return;

    const flags = dv.getUint32(p + 0x004, true);
    const dstPtr = dv.getUint32(p + 0x008, true);
    const stride = dv.getInt32(p + 0x00c, true);
    const fmt = dv.getUint32(p + 0x018, true);
    const compOp = dv.getUint32(p + 0x01c, true);
    const bx0 = dv.getInt32(p + 0x020, true);
    const by0 = dv.getInt32(p + 0x024, true);
    const bx1 = dv.getInt32(p + 0x028, true);
    const by1 = dv.getInt32(p + 0x02c, true);
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    if (bw <= 0 || bh <= 0 || compOp === B2D_COMP_DST_COPY) return;

    const isStroke = (flags & B2D_CMD_FLAG_STROKE) !== 0;
    const isClipped = (flags & B2D_CMD_FLAG_CLIPPED) !== 0;
    const isFillAll = (flags & B2D_CMD_FLAG_FILL_ALL) !== 0;
    const opaqueCover = (flags & B2D_CMD_FLAG_OPAQUE_COVER) !== 0;

    const fillRule: CanvasFillRule = dv.getUint32(p + 0x030, true) === 1 ? 'evenodd' : 'nonzero';
    const strokeCap = dv.getUint32(p + 0x034, true);
    const strokeJoin = dv.getUint32(p + 0x038, true);
    const styleType = dv.getUint32(p + 0x03c, true);
    const rgba32 = dv.getUint32(p + 0x040, true);
    const gradType = dv.getUint32(p + 0x044, true);
    const gradNStops = dv.getUint32(p + 0x04c, true);
    const gradStopsPtr = dv.getUint32(p + 0x050, true);
    const geomType = dv.getUint32(p + 0x054, true);
    const geomPtr = dv.getUint32(p + 0x058, true);
    const geomAuxPtr = dv.getUint32(p + 0x05c, true);
    const geomCount = dv.getUint32(p + 0x060, true);

    const globalAlpha = dv.getFloat64(p + 0x068, true);
    const styleAlpha = dv.getFloat64(p + 0x070, true);
    const strokeWidth = dv.getFloat64(p + 0x078, true);
    const miterLimit = dv.getFloat64(p + 0x080, true);
    const effAlpha = Math.max(0, Math.min(1, globalAlpha * styleAlpha));

    const clipX0 = dv.getFloat64(p + 0x088, true);
    const clipY0 = dv.getFloat64(p + 0x090, true);
    const clipX1 = dv.getFloat64(p + 0x098, true);
    const clipY1 = dv.getFloat64(p + 0x0a0, true);

    const fin: Mat6 = [
      dv.getFloat64(p + 0x0a8, true),
      dv.getFloat64(p + 0x0b0, true),
      dv.getFloat64(p + 0x0b8, true),
      dv.getFloat64(p + 0x0c0, true),
      dv.getFloat64(p + 0x0c8, true) - bx0,
      dv.getFloat64(p + 0x0d0, true) - by0,
    ];

    const ctx = this.ensureSurface(bw, bh);
    this.flushes++;

    // 1. Upload destination bbox into the pooled canvas (skip when OPAQUE_COVER overwrites all pixels)
    if (opaqueCover) {
      this.skippedUploads++;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, bw, bh);
    } else {
      const img = ctx.createImageData(bw, bh);
      uploadBbox(u8, dstPtr, stride, fmt, bx0, by0, bw, bh, img.data);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.putImageData(img, 0, 0);
    }

    // 2. Build style (solid CSS color or CanvasGradient) and check full opacity for SRC_COPY fast path
    let styleAllOpaque = effAlpha >= 1 - 1e-6;
    let paintStyle: string | CanvasGradient = '#000';
    let useGradMat = false;
    let gradMat: Mat6 = fin;

    if (compOp === B2D_COMP_CLEAR) {
      paintStyle = '#000';
    } else if (styleType === B2D_OBJ_RGBA32) {
      paintStyle = rgba32ToCss(rgba32);
      if (((rgba32 >>> 24) & 0xff) < 255) styleAllOpaque = false;
    } else if (styleType === B2D_OBJ_GRADIENT) {
      gradMat = [
        dv.getFloat64(p + 0x108, true),
        dv.getFloat64(p + 0x110, true),
        dv.getFloat64(p + 0x118, true),
        dv.getFloat64(p + 0x120, true),
        dv.getFloat64(p + 0x128, true) - bx0,
        dv.getFloat64(p + 0x130, true) - by0,
      ];
      useGradMat = true;
      const built = buildGradientStyle(ctx, dv, gradType, p + 0x0d8, gradStopsPtr, gradNStops);
      paintStyle = built.style;
      if (!built.allOpaque) styleAllOpaque = false;
    } else if (styleType === B2D_OBJ_NULL) {
      return;
    }

    // 3. Configure clip, transform, stroke state, and draw
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (isClipped) {
      ctx.beginPath();
      ctx.rect(clipX0 - bx0, clipY0 - by0, Math.max(0, clipX1 - clipX0), Math.max(0, clipY1 - clipY0));
      ctx.clip();
    }

    if (isFillAll) {
      if (compOp === B2D_COMP_CLEAR) {
        ctx.clearRect(0, 0, bw, bh);
      } else {
        ctx.globalCompositeOperation = BL_COMP_OP_TO_CANVAS[compOp] ?? 'source-over';
        ctx.globalAlpha = effAlpha;
        ctx.fillStyle = paintStyle;
        if (useGradMat) {
          const invG = matInvert(gradMat);
          if (invG) {
            ctx.setTransform(gradMat[0], gradMat[1], gradMat[2], gradMat[3], gradMat[4], gradMat[5]);
            const c0 = xformPt(invG, 0, 0);
            const c1 = xformPt(invG, bw, 0);
            const c2 = xformPt(invG, bw, bh);
            const c3 = xformPt(invG, 0, bh);
            ctx.beginPath();
            ctx.moveTo(c0[0], c0[1]);
            ctx.lineTo(c1[0], c1[1]);
            ctx.lineTo(c2[0], c2[1]);
            ctx.lineTo(c3[0], c3[1]);
            ctx.closePath();
            ctx.fill('nonzero');
          } else {
            ctx.fillRect(0, 0, bw, bh);
          }
        } else {
          ctx.fillRect(0, 0, bw, bh);
        }
      }
    } else {
      // Geometry draw
      let relMat: Mat6 | null = null;
      if (useGradMat && !matEqual(gradMat, fin)) {
        const invG = matInvert(gradMat);
        if (invG) {
          relMat = matMul(fin, invG);
          ctx.setTransform(gradMat[0], gradMat[1], gradMat[2], gradMat[3], gradMat[4], gradMat[5]);
        } else {
          ctx.setTransform(fin[0], fin[1], fin[2], fin[3], fin[4], fin[5]);
        }
      } else {
        ctx.setTransform(fin[0], fin[1], fin[2], fin[3], fin[4], fin[5]);
      }

      ctx.beginPath();
      const pathTarget = relMat ? makeTransformedTarget(ctx, relMat) : ctx;
      const hasGeom = emitGeometry(pathTarget, u8, dv, geomType, geomPtr, geomAuxPtr, geomCount);
      if (hasGeom) {
        if (isStroke) {
          ctx.lineWidth = strokeWidth;
          ctx.lineCap = mapLineCap(strokeCap);
          ctx.lineJoin = mapLineJoin(strokeJoin);
          ctx.miterLimit = miterLimit;
        }
        const drawShape = (): void => {
          if (isStroke) ctx.stroke();
          else ctx.fill(fillRule);
        };

        if (compOp === B2D_COMP_CLEAR) {
          ctx.globalCompositeOperation = 'destination-out';
          ctx.globalAlpha = 1;
          if (isStroke) ctx.strokeStyle = '#000';
          else ctx.fillStyle = '#000';
          drawShape();
        } else if (compOp === B2D_COMP_SRC_COPY) {
          // Blend2D SRC_COPY is bounded by geometry coverage: out = cov * src + (1 - cov) * dst.
          // When src is fully opaque, source-over is identical; otherwise erase by cov then add cov*src.
          if (styleAllOpaque) {
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = 1;
            if (isStroke) ctx.strokeStyle = paintStyle;
            else ctx.fillStyle = paintStyle;
            drawShape();
          } else {
            ctx.globalCompositeOperation = 'destination-out';
            ctx.globalAlpha = 1;
            if (isStroke) ctx.strokeStyle = '#000';
            else ctx.fillStyle = '#000';
            drawShape();

            if (effAlpha > 0) {
              ctx.globalCompositeOperation = 'lighter';
              ctx.globalAlpha = effAlpha;
              if (isStroke) ctx.strokeStyle = paintStyle;
              else ctx.fillStyle = paintStyle;
              drawShape();
            }
          }
        } else {
          ctx.globalCompositeOperation = BL_COMP_OP_TO_CANVAS[compOp] ?? 'source-over';
          ctx.globalAlpha = effAlpha;
          if (isStroke) ctx.strokeStyle = paintStyle;
          else ctx.fillStyle = paintStyle;
          drawShape();
        }
      }
    }

    ctx.restore();

    // 4. Read back only the cropped [bw x bh] bbox into guest memory
    const out = ctx.getImageData(0, 0, bw, bh);
    downloadBbox(out.data, u8, dstPtr, stride, fmt, bx0, by0, bw, bh);
  }
}

function buildGradientStyle(
  ctx: B2dCanvas2D,
  dv: DataView,
  gradType: number,
  valsOff: number,
  stopsPtr: number,
  nStops: number,
): { style: string | CanvasGradient; allOpaque: boolean } {
  if (nStops === 0 || stopsPtr === 0) return { style: 'rgba(0,0,0,0)', allOpaque: false };

  let allOpaque = true;
  if (nStops === 1) {
    const lo = dv.getUint32(stopsPtr + 8, true);
    const hi = dv.getUint32(stopsPtr + 12, true);
    allOpaque = ((hi >>> 24) & 0xff) === 255;
    return { style: rgba64ToCss(lo, hi), allOpaque };
  }

  let grad: CanvasGradient | null = null;
  let repeat = 1;

  if (gradType === B2D_GRAD_LINEAR) {
    const x0 = dv.getFloat64(valsOff, true);
    const y0 = dv.getFloat64(valsOff + 8, true);
    const x1 = dv.getFloat64(valsOff + 16, true);
    const y1 = dv.getFloat64(valsOff + 24, true);
    if (x0 === x1 && y0 === y1) {
      const lastOff = stopsPtr + (nStops - 1) * 16;
      const lo = dv.getUint32(lastOff + 8, true);
      const hi = dv.getUint32(lastOff + 12, true);
      return { style: rgba64ToCss(lo, hi), allOpaque: ((hi >>> 24) & 0xff) === 255 };
    }
    grad = ctx.createLinearGradient(x0, y0, x1, y1);
  } else if (gradType === B2D_GRAD_RADIAL) {
    const x0 = dv.getFloat64(valsOff, true);
    const y0 = dv.getFloat64(valsOff + 8, true);
    const x1 = dv.getFloat64(valsOff + 16, true);
    const y1 = dv.getFloat64(valsOff + 24, true);
    const r0 = Math.max(0, dv.getFloat64(valsOff + 32, true));
    const r1 = Math.max(0, dv.getFloat64(valsOff + 40, true));
    // Blend2D radial: (x1, y1, r1) is focal circle (offset 0.0), (x0, y0, r0) is outer circle (offset 1.0)
    grad = ctx.createRadialGradient(x1, y1, r1, x0, y0, r0);
  } else if (gradType === B2D_GRAD_CONIC) {
    const x0 = dv.getFloat64(valsOff, true);
    const y0 = dv.getFloat64(valsOff + 8, true);
    const angle = dv.getFloat64(valsOff + 16, true);
    const rep = dv.getFloat64(valsOff + 24, true);
    repeat = Number.isFinite(rep) && rep > 0 ? Math.min(64, Math.max(1, Math.round(rep))) : 1;
    if (typeof ctx.createConicGradient === 'function') {
      grad = ctx.createConicGradient(angle, x0, y0);
    } else {
      const lastOff = stopsPtr + (nStops - 1) * 16;
      const lo = dv.getUint32(lastOff + 8, true);
      const hi = dv.getUint32(lastOff + 12, true);
      return { style: rgba64ToCss(lo, hi), allOpaque: ((hi >>> 24) & 0xff) === 255 };
    }
  }

  if (!grad) {
    const lastOff = stopsPtr + (nStops - 1) * 16;
    const lo = dv.getUint32(lastOff + 8, true);
    const hi = dv.getUint32(lastOff + 12, true);
    return { style: rgba64ToCss(lo, hi), allOpaque: ((hi >>> 24) & 0xff) === 255 };
  }

  for (let repIdx = 0; repIdx < repeat; repIdx++) {
    for (let i = 0; i < nStops; i++) {
      const off = stopsPtr + i * 16;
      const rawStop = dv.getFloat64(off, true);
      const stop = Math.max(0, Math.min(1, (repIdx + Math.max(0, Math.min(1, rawStop))) / repeat));
      const lo = dv.getUint32(off + 8, true);
      const hi = dv.getUint32(off + 12, true);
      if (((hi >>> 24) & 0xff) < 255) allOpaque = false;
      grad.addColorStop(stop, rgba64ToCss(lo, hi));
    }
  }
  return { style: grad, allOpaque };
}

/** Uploads guest [bx0..bx0+bw, by0..by0+bh] into straight RGBA ImageData. */
export function uploadBbox(
  u8: Uint8Array,
  dstPtr: number,
  stride: number,
  fmt: number,
  bx0: number,
  by0: number,
  bw: number,
  bh: number,
  outRgba: Uint8ClampedArray,
): void {
  if (fmt === B2D_FMT_PRGB32) {
    let di = 0;
    for (let y = 0; y < bh; y++) {
      let si = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0 * 4;
      for (let x = 0; x < bw; x++) {
        const b = u8[si] ?? 0;
        const g = u8[si + 1] ?? 0;
        const r = u8[si + 2] ?? 0;
        const a = u8[si + 3] ?? 0;
        si += 4;
        if (a === 255) {
          outRgba[di] = r;
          outRgba[di + 1] = g;
          outRgba[di + 2] = b;
          outRgba[di + 3] = 255;
        } else if (a === 0) {
          outRgba[di] = 0;
          outRgba[di + 1] = 0;
          outRgba[di + 2] = 0;
          outRgba[di + 3] = 0;
        } else {
          const half = a >>> 1;
          const ur = ((r * 255 + half) / a) | 0;
          const ug = ((g * 255 + half) / a) | 0;
          const ub = ((b * 255 + half) / a) | 0;
          outRgba[di] = ur > 255 ? 255 : ur;
          outRgba[di + 1] = ug > 255 ? 255 : ug;
          outRgba[di + 2] = ub > 255 ? 255 : ub;
          outRgba[di + 3] = a;
        }
        di += 4;
      }
    }
    return;
  }

  if (fmt === B2D_FMT_XRGB32) {
    let di = 0;
    for (let y = 0; y < bh; y++) {
      let si = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0 * 4;
      for (let x = 0; x < bw; x++) {
        outRgba[di] = u8[si + 2] ?? 0;
        outRgba[di + 1] = u8[si + 1] ?? 0;
        outRgba[di + 2] = u8[si] ?? 0;
        outRgba[di + 3] = 255;
        si += 4;
        di += 4;
      }
    }
    return;
  }

  if (fmt === B2D_FMT_A8) {
    let di = 0;
    for (let y = 0; y < bh; y++) {
      let si = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0;
      for (let x = 0; x < bw; x++) {
        outRgba[di] = 255;
        outRgba[di + 1] = 255;
        outRgba[di + 2] = 255;
        outRgba[di + 3] = u8[si++] ?? 0;
        di += 4;
      }
    }
  }
}

/** Downloads straight RGBA ImageData back into guest [bx0..bx0+bw, by0..by0+bh]. */
export function downloadBbox(
  inRgba: Uint8ClampedArray,
  u8: Uint8Array,
  dstPtr: number,
  stride: number,
  fmt: number,
  bx0: number,
  by0: number,
  bw: number,
  bh: number,
): void {
  if (fmt === B2D_FMT_PRGB32) {
    let si = 0;
    for (let y = 0; y < bh; y++) {
      let di = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0 * 4;
      for (let x = 0; x < bw; x++) {
        const r = inRgba[si] ?? 0;
        const g = inRgba[si + 1] ?? 0;
        const b = inRgba[si + 2] ?? 0;
        const a = inRgba[si + 3] ?? 0;
        si += 4;
        if (a === 255) {
          u8[di] = b;
          u8[di + 1] = g;
          u8[di + 2] = r;
          u8[di + 3] = 255;
        } else if (a === 0) {
          u8[di] = 0;
          u8[di + 1] = 0;
          u8[di + 2] = 0;
          u8[di + 3] = 0;
        } else {
          u8[di] = ((b * a + 127) / 255) | 0;
          u8[di + 1] = ((g * a + 127) / 255) | 0;
          u8[di + 2] = ((r * a + 127) / 255) | 0;
          u8[di + 3] = a;
        }
        di += 4;
      }
    }
    return;
  }

  if (fmt === B2D_FMT_XRGB32) {
    let si = 0;
    for (let y = 0; y < bh; y++) {
      let di = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0 * 4;
      for (let x = 0; x < bw; x++) {
        const r = inRgba[si] ?? 0;
        const g = inRgba[si + 1] ?? 0;
        const b = inRgba[si + 2] ?? 0;
        const a = inRgba[si + 3] ?? 0;
        si += 4;
        if (a === 255) {
          u8[di] = b;
          u8[di + 1] = g;
          u8[di + 2] = r;
          u8[di + 3] = 255;
        } else if (a === 0) {
          u8[di] = 0;
          u8[di + 1] = 0;
          u8[di + 2] = 0;
          u8[di + 3] = 255;
        } else {
          u8[di] = ((b * a + 127) / 255) | 0;
          u8[di + 1] = ((g * a + 127) / 255) | 0;
          u8[di + 2] = ((r * a + 127) / 255) | 0;
          u8[di + 3] = 255;
        }
        di += 4;
      }
    }
    return;
  }

  if (fmt === B2D_FMT_A8) {
    let si = 0;
    for (let y = 0; y < bh; y++) {
      let di = ((dstPtr + (by0 + y) * stride) >>> 0) + bx0;
      for (let x = 0; x < bw; x++) {
        u8[di++] = inRgba[si + 3] ?? 0;
        si += 4;
      }
    }
  }
}
