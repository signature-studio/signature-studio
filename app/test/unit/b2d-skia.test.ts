import { describe, expect, it } from 'vitest';
import {
  B2D_CMD_FLAG_CLIPPED,
  B2D_CMD_FLAG_FILL_ALL,
  B2D_CMD_FLAG_OPAQUE_COVER,
  B2D_CMD_FLAG_STROKE,
  B2D_CMD_MAGIC,
  B2D_CMD_SIZE,
  B2D_COMP_CLEAR,
  B2D_COMP_DST_COPY,
  B2D_COMP_SRC_COPY,
  B2D_COMP_SRC_OVER,
  B2D_FMT_A8,
  B2D_FMT_PRGB32,
  B2D_FMT_XRGB32,
  B2D_GEOM_BOXI,
  B2D_GEOM_CIRCLE,
  B2D_GEOM_PATH,
  B2D_GEOM_PIE,
  B2D_GEOM_RECTD,
  B2D_GEOM_ROUND_RECT,
  B2D_GRAD_CONIC,
  B2D_GRAD_LINEAR,
  B2D_GRAD_RADIAL,
  B2D_OBJ_GRADIENT,
  B2D_OBJ_RGBA32,
  BL_COMP_OP_TO_CANVAS,
  B2dSkiaRenderer,
  downloadBbox,
  uploadBbox,
  type B2dCanvas2D,
  type B2dSurface,
} from '../../src/engine/b2d-skia.ts';

interface RecordedOp {
  op: string;
  args: unknown[];
  compOp?: string;
  alpha?: number;
  fillStyle?: unknown;
  strokeStyle?: unknown;
  lineWidth?: number;
  lineCap?: string;
  lineJoin?: string;
  miterLimit?: number;
}

interface FakeGradient extends CanvasGradient {
  kind: 'linear' | 'radial' | 'conic';
  args: number[];
  stops: { offset: number; color: string }[];
}

function makeFakeSurface(): {
  factory: (w: number, h: number) => B2dSurface;
  ops: RecordedOp[];
  putCalls: () => number;
  setPixelFill: (rgba: [number, number, number, number]) => void;
} {
  const ops: RecordedOp[] = [];
  let putCount = 0;
  let curW = 0;
  let curH = 0;
  let buf = new Uint8ClampedArray(0);
  let fillColor: [number, number, number, number] | null = null;

  const resize = (w: number, h: number): void => {
    curW = w;
    curH = h;
    buf = new Uint8ClampedArray(w * h * 4);
  };

  const makeGrad = (kind: 'linear' | 'radial' | 'conic', args: number[]): FakeGradient => {
    const stops: { offset: number; color: string }[] = [];
    return {
      kind,
      args,
      stops,
      addColorStop(offset: number, color: string): void {
        stops.push({ offset, color });
      },
    };
  };

  const ctx: B2dCanvas2D = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 4,
    save(): void {
      ops.push({ op: 'save', args: [] });
    },
    restore(): void {
      ops.push({ op: 'restore', args: [] });
    },
    setTransform(a, b, c, d, e, f): void {
      ops.push({ op: 'setTransform', args: [a, b, c, d, e, f] });
    },
    beginPath(): void {
      ops.push({ op: 'beginPath', args: [] });
    },
    moveTo(x, y): void {
      ops.push({ op: 'moveTo', args: [x, y] });
    },
    lineTo(x, y): void {
      ops.push({ op: 'lineTo', args: [x, y] });
    },
    quadraticCurveTo(cpx, cpy, x, y): void {
      ops.push({ op: 'quadraticCurveTo', args: [cpx, cpy, x, y] });
    },
    bezierCurveTo(c1x, c1y, c2x, c2y, x, y): void {
      ops.push({ op: 'bezierCurveTo', args: [c1x, c1y, c2x, c2y, x, y] });
    },
    arc(x, y, r, s, e, ccw): void {
      ops.push({ op: 'arc', args: [x, y, r, s, e, ccw] });
    },
    ellipse(cx, cy, rx, ry, rot, s, e, ccw): void {
      ops.push({ op: 'ellipse', args: [cx, cy, rx, ry, rot, s, e, ccw] });
    },
    rect(x, y, w, h): void {
      ops.push({ op: 'rect', args: [x, y, w, h] });
    },
    closePath(): void {
      ops.push({ op: 'closePath', args: [] });
    },
    clip(rule): void {
      ops.push({ op: 'clip', args: [rule] });
    },
    clearRect(x, y, w, h): void {
      ops.push({ op: 'clearRect', args: [x, y, w, h] });
      for (let yy = 0; yy < h && yy < curH; yy++) {
        for (let xx = 0; xx < w && xx < curW; xx++) {
          const i = (yy * curW + xx) * 4;
          buf[i] = 0;
          buf[i + 1] = 0;
          buf[i + 2] = 0;
          buf[i + 3] = 0;
        }
      }
    },
    fillRect(x, y, w, h): void {
      ops.push({
        op: 'fillRect',
        args: [x, y, w, h],
        compOp: ctx.globalCompositeOperation,
        alpha: ctx.globalAlpha,
        fillStyle: ctx.fillStyle,
      });
      if (fillColor) {
        for (let yy = 0; yy < h && yy < curH; yy++) {
          for (let xx = 0; xx < w && xx < curW; xx++) {
            const i = (yy * curW + xx) * 4;
            buf[i] = fillColor[0];
            buf[i + 1] = fillColor[1];
            buf[i + 2] = fillColor[2];
            buf[i + 3] = fillColor[3];
          }
        }
      }
    },
    fill(rule): void {
      ops.push({
        op: 'fill',
        args: [rule],
        compOp: ctx.globalCompositeOperation,
        alpha: ctx.globalAlpha,
        fillStyle: ctx.fillStyle,
      });
      if (fillColor) {
        for (let i = 0; i < buf.length; i += 4) {
          buf[i] = fillColor[0];
          buf[i + 1] = fillColor[1];
          buf[i + 2] = fillColor[2];
          buf[i + 3] = fillColor[3];
        }
      }
    },
    stroke(): void {
      ops.push({
        op: 'stroke',
        args: [],
        compOp: ctx.globalCompositeOperation,
        alpha: ctx.globalAlpha,
        strokeStyle: ctx.strokeStyle,
        lineWidth: ctx.lineWidth,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        miterLimit: ctx.miterLimit,
      });
    },
    createImageData(w, h): ImageData {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4), colorSpace: 'srgb' };
    },
    putImageData(img, dx, dy): void {
      putCount++;
      ops.push({ op: 'putImageData', args: [img.width, img.height, dx, dy] });
      for (let y = 0; y < img.height && dy + y < curH; y++) {
        for (let x = 0; x < img.width && dx + x < curW; x++) {
          const si = (y * img.width + x) * 4;
          const di = ((dy + y) * curW + (dx + x)) * 4;
          buf[di] = img.data[si] ?? 0;
          buf[di + 1] = img.data[si + 1] ?? 0;
          buf[di + 2] = img.data[si + 2] ?? 0;
          buf[di + 3] = img.data[si + 3] ?? 0;
        }
      }
    },
    getImageData(sx, sy, sw, sh): ImageData {
      const out = new Uint8ClampedArray(sw * sh * 4);
      for (let y = 0; y < sh && sy + y < curH; y++) {
        for (let x = 0; x < sw && sx + x < curW; x++) {
          const si = ((sy + y) * curW + (sx + x)) * 4;
          const di = (y * sw + x) * 4;
          out[di] = buf[si] ?? 0;
          out[di + 1] = buf[si + 1] ?? 0;
          out[di + 2] = buf[si + 2] ?? 0;
          out[di + 3] = buf[si + 3] ?? 0;
        }
      }
      return { width: sw, height: sh, data: out, colorSpace: 'srgb' };
    },
    createLinearGradient(x0, y0, x1, y1): CanvasGradient {
      const g = makeGrad('linear', [x0, y0, x1, y1]);
      ops.push({ op: 'createLinearGradient', args: [x0, y0, x1, y1] });
      return g;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1): CanvasGradient {
      const g = makeGrad('radial', [x0, y0, r0, x1, y1, r1]);
      ops.push({ op: 'createRadialGradient', args: [x0, y0, r0, x1, y1, r1] });
      return g;
    },
    createConicGradient(angle, x0, y0): CanvasGradient {
      const g = makeGrad('conic', [angle, x0, y0]);
      ops.push({ op: 'createConicGradient', args: [angle, x0, y0] });
      return g;
    },
  };

  return {
    factory(w: number, h: number): B2dSurface {
      resize(w, h);
      return {
        get width(): number {
          return curW;
        },
        set width(v: number) {
          resize(v, curH);
        },
        get height(): number {
          return curH;
        },
        set height(v: number) {
          resize(curW, v);
        },
        getContext(): B2dCanvas2D {
          return ctx;
        },
      };
    },
    ops,
    putCalls: () => putCount,
    setPixelFill: (rgba) => {
      fillColor = rgba;
    },
  };
}

interface CmdSpec {
  flags?: number;
  dstPtr: number;
  stride: number;
  targetW: number;
  targetH: number;
  fmt?: number;
  compOp?: number;
  bx0: number;
  by0: number;
  bx1: number;
  by1: number;
  fillRule?: number;
  strokeCap?: number;
  strokeJoin?: number;
  styleType?: number;
  rgba32?: number;
  gradType?: number;
  gradExtend?: number;
  gradNStops?: number;
  gradStopsPtr?: number;
  geomType?: number;
  geomPtr?: number;
  geomAuxPtr?: number;
  geomCount?: number;
  globalAlpha?: number;
  styleAlpha?: number;
  strokeWidth?: number;
  miterLimit?: number;
  clipRect?: [number, number, number, number];
  fin?: [number, number, number, number, number, number];
  gradVals?: [number, number, number, number, number, number];
  gradMat?: [number, number, number, number, number, number];
}

function writeCmd(dv: DataView, ptr: number, s: CmdSpec): void {
  for (let i = 0; i < B2D_CMD_SIZE; i += 4) dv.setUint32(ptr + i, 0, true);
  dv.setUint32(ptr + 0x000, B2D_CMD_MAGIC, true);
  dv.setUint32(ptr + 0x004, s.flags ?? 0, true);
  dv.setUint32(ptr + 0x008, s.dstPtr, true);
  dv.setInt32(ptr + 0x00c, s.stride, true);
  dv.setUint32(ptr + 0x010, s.targetW, true);
  dv.setUint32(ptr + 0x014, s.targetH, true);
  dv.setUint32(ptr + 0x018, s.fmt ?? B2D_FMT_PRGB32, true);
  dv.setUint32(ptr + 0x01c, s.compOp ?? B2D_COMP_SRC_OVER, true);
  dv.setInt32(ptr + 0x020, s.bx0, true);
  dv.setInt32(ptr + 0x024, s.by0, true);
  dv.setInt32(ptr + 0x028, s.bx1, true);
  dv.setInt32(ptr + 0x02c, s.by1, true);
  dv.setUint32(ptr + 0x030, s.fillRule ?? 0, true);
  dv.setUint32(ptr + 0x034, s.strokeCap ?? 0, true);
  dv.setUint32(ptr + 0x038, s.strokeJoin ?? 0, true);
  dv.setUint32(ptr + 0x03c, s.styleType ?? B2D_OBJ_RGBA32, true);
  dv.setUint32(ptr + 0x040, s.rgba32 ?? 0xffffffff, true);
  dv.setUint32(ptr + 0x044, s.gradType ?? 0, true);
  dv.setUint32(ptr + 0x048, s.gradExtend ?? 0, true);
  dv.setUint32(ptr + 0x04c, s.gradNStops ?? 0, true);
  dv.setUint32(ptr + 0x050, s.gradStopsPtr ?? 0, true);
  dv.setUint32(ptr + 0x054, s.geomType ?? 0, true);
  dv.setUint32(ptr + 0x058, s.geomPtr ?? 0, true);
  dv.setUint32(ptr + 0x05c, s.geomAuxPtr ?? 0, true);
  dv.setUint32(ptr + 0x060, s.geomCount ?? 0, true);
  dv.setFloat64(ptr + 0x068, s.globalAlpha ?? 1, true);
  dv.setFloat64(ptr + 0x070, s.styleAlpha ?? 1, true);
  dv.setFloat64(ptr + 0x078, s.strokeWidth ?? 1, true);
  dv.setFloat64(ptr + 0x080, s.miterLimit ?? 4, true);
  const clip = s.clipRect ?? [0, 0, s.targetW, s.targetH];
  for (let i = 0; i < 4; i++) dv.setFloat64(ptr + 0x088 + i * 8, clip[i]!, true);
  const fin = s.fin ?? [1, 0, 0, 1, 0, 0];
  for (let i = 0; i < 6; i++) dv.setFloat64(ptr + 0x0a8 + i * 8, fin[i]!, true);
  const gvals = s.gradVals ?? [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 6; i++) dv.setFloat64(ptr + 0x0d8 + i * 8, gvals[i]!, true);
  const gmat = s.gradMat ?? fin;
  for (let i = 0; i < 6; i++) dv.setFloat64(ptr + 0x108 + i * 8, gmat[i]!, true);
}

function writeRgba64Stop(dv: DataView, ptr: number, offset: number, r: number, g: number, b: number, a: number): void {
  dv.setFloat64(ptr, offset, true);
  const lo = ((g * 0x101) << 16) | (b * 0x101);
  const hi = ((a * 0x101) << 16) | (r * 0x101);
  dv.setUint32(ptr + 8, lo >>> 0, true);
  dv.setUint32(ptr + 12, hi >>> 0, true);
}

describe('b2d-skia', () => {
  it('maps all 7 FL Studio BLCompOps plus CLEAR and handles DST_COPY as no-op', () => {
    const flOps: [number, GlobalCompositeOperation][] = [
      [0, 'source-over'], // SRC_OVER
      [1, 'copy'], // SRC_COPY
      [12, 'lighter'], // PLUS
      [15, 'multiply'], // MULTIPLY
      [16, 'screen'], // SCREEN
      [17, 'overlay'], // OVERLAY
      [25, 'hard-light'], // HARD_LIGHT
    ];
    for (const [op, expected] of flOps) {
      expect(BL_COMP_OP_TO_CANVAS[op]).toBe(expected);
    }

    const mem = new ArrayBuffer(8192);
    const u8 = new Uint8Array(mem);
    const dv = new DataView(mem);
    const rectPtr = 0x200;
    dv.setFloat64(rectPtr, 2, true);
    dv.setFloat64(rectPtr + 8, 2, true);
    dv.setFloat64(rectPtr + 16, 12, true);
    dv.setFloat64(rectPtr + 24, 12, true);

    for (const [compOp, expected] of [
      [0, 'source-over'],
      [12, 'lighter'],
      [15, 'multiply'],
      [16, 'screen'],
      [17, 'overlay'],
      [25, 'hard-light'],
    ] as const) {
      const fake = makeFakeSurface();
      const r = new B2dSkiaRenderer(fake.factory);
      writeCmd(dv, 0, {
        dstPtr: 0x1000,
        stride: 64,
        targetW: 16,
        targetH: 16,
        compOp,
        bx0: 0,
        by0: 0,
        bx1: 16,
        by1: 16,
        geomType: B2D_GEOM_RECTD,
        geomPtr: rectPtr,
        rgba32: 0xccff8844,
      });
      r.flush(u8, dv, 0);
      const fills = fake.ops.filter((o) => o.op === 'fill');
      expect(fills).toHaveLength(1);
      expect(fills[0]!.compOp).toBe(expected);
    }

    // DST_COPY (6) is a pure no-op
    const fakeNoop = makeFakeSurface();
    const rNoop = new B2dSkiaRenderer(fakeNoop.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x1000,
      stride: 64,
      targetW: 16,
      targetH: 16,
      compOp: B2D_COMP_DST_COPY,
      bx0: 0,
      by0: 0,
      bx1: 16,
      by1: 16,
      geomType: B2D_GEOM_RECTD,
      geomPtr: rectPtr,
    });
    rNoop.flush(u8, dv, 0);
    expect(rNoop.flushes).toBe(0);
    expect(fakeNoop.ops).toHaveLength(0);

    // CLEAR (11) on geometry uses bounded destination-out
    const fakeClear = makeFakeSurface();
    const rClear = new B2dSkiaRenderer(fakeClear.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x1000,
      stride: 64,
      targetW: 16,
      targetH: 16,
      compOp: B2D_COMP_CLEAR,
      bx0: 0,
      by0: 0,
      bx1: 16,
      by1: 16,
      geomType: B2D_GEOM_RECTD,
      geomPtr: rectPtr,
    });
    rClear.flush(u8, dv, 0);
    expect(fakeClear.ops.filter((o) => o.op === 'fill')[0]!.compOp).toBe('destination-out');
  });

  it('emulates bounded SRC_COPY accurately for opaque and translucent shapes', () => {
    const mem = new ArrayBuffer(8192);
    const u8 = new Uint8Array(mem);
    const dv = new DataView(mem);
    const circlePtr = 0x200;
    dv.setFloat64(circlePtr, 8, true);
    dv.setFloat64(circlePtr + 8, 8, true);
    dv.setFloat64(circlePtr + 16, 5, true);

    // Opaque SRC_COPY -> single source-over pass
    const fakeOpaque = makeFakeSurface();
    const r1 = new B2dSkiaRenderer(fakeOpaque.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x1000,
      stride: 64,
      targetW: 16,
      targetH: 16,
      compOp: B2D_COMP_SRC_COPY,
      bx0: 2,
      by0: 2,
      bx1: 14,
      by1: 14,
      geomType: B2D_GEOM_CIRCLE,
      geomPtr: circlePtr,
      rgba32: 0xff112233,
    });
    r1.flush(u8, dv, 0);
    const fillsOpaque = fakeOpaque.ops.filter((o) => o.op === 'fill');
    expect(fillsOpaque).toHaveLength(1);
    expect(fillsOpaque[0]!.compOp).toBe('source-over');

    // Translucent SRC_COPY -> bounded two-pass destination-out + lighter
    const fakeTrans = makeFakeSurface();
    const r2 = new B2dSkiaRenderer(fakeTrans.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x1000,
      stride: 64,
      targetW: 16,
      targetH: 16,
      compOp: B2D_COMP_SRC_COPY,
      bx0: 2,
      by0: 2,
      bx1: 14,
      by1: 14,
      geomType: B2D_GEOM_CIRCLE,
      geomPtr: circlePtr,
      rgba32: 0x80ff0000,
    });
    r2.flush(u8, dv, 0);
    const fillsTrans = fakeTrans.ops.filter((o) => o.op === 'fill');
    expect(fillsTrans).toHaveLength(2);
    expect(fillsTrans[0]!.compOp).toBe('destination-out');
    expect(fillsTrans[0]!.alpha).toBe(1);
    expect(fillsTrans[1]!.compOp).toBe('lighter');
  });

  it('builds linear, radial (focal->outer), and conic gradients with transform offsets', () => {
    const mem = new ArrayBuffer(16384);
    const u8 = new Uint8Array(mem);
    const dv = new DataView(mem);
    const stopsPtr = 0x300;
    writeRgba64Stop(dv, stopsPtr, 0.0, 255, 0, 0, 255);
    writeRgba64Stop(dv, stopsPtr + 16, 1.0, 0, 0, 255, 128);
    const rrPtr = 0x400;
    dv.setFloat64(rrPtr, 0, true);
    dv.setFloat64(rrPtr + 8, 0, true);
    dv.setFloat64(rrPtr + 16, 20, true);
    dv.setFloat64(rrPtr + 24, 10, true);
    dv.setFloat64(rrPtr + 32, 3, true);
    dv.setFloat64(rrPtr + 40, 2, true);

    // Linear gradient
    const fakeLin = makeFakeSurface();
    const rLin = new B2dSkiaRenderer(fakeLin.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x2000,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 4,
      by0: 6,
      bx1: 28,
      by1: 20,
      styleType: B2D_OBJ_GRADIENT,
      gradType: B2D_GRAD_LINEAR,
      gradNStops: 2,
      gradStopsPtr: stopsPtr,
      gradVals: [0, 0, 20, 10, 0, 0],
      geomType: B2D_GEOM_ROUND_RECT,
      geomPtr: rrPtr,
      fin: [1, 0, 0, 1, 5, 7],
    });
    rLin.flush(u8, dv, 0);
    expect(fakeLin.ops.find((o) => o.op === 'createLinearGradient')?.args).toEqual([0, 0, 20, 10]);
    const linFill = fakeLin.ops.find((o) => o.op === 'fill')!;
    expect((linFill.fillStyle as FakeGradient).stops).toEqual([
      { offset: 0, color: 'rgb(255,0,0)' },
      { offset: 1, color: 'rgba(0,0,255,0.5020)' },
    ]);
    // Transform includes cropped bbox shift (-bx0, -by0) -> (5-4, 7-6) = (1, 1)
    const xform = fakeLin.ops.filter((o) => o.op === 'setTransform').at(-1)!;
    expect(xform.args).toEqual([1, 0, 0, 1, 1, 1]);

    // Radial gradient: focal (x1, y1, r1) first, outer (x0, y0, r0) second
    const fakeRad = makeFakeSurface();
    const rRad = new B2dSkiaRenderer(fakeRad.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x2000,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 0,
      by0: 0,
      bx1: 32,
      by1: 32,
      styleType: B2D_OBJ_GRADIENT,
      gradType: B2D_GRAD_RADIAL,
      gradNStops: 2,
      gradStopsPtr: stopsPtr,
      gradVals: [16, 16, 12, 14, 15, 2],
      geomType: B2D_GEOM_ROUND_RECT,
      geomPtr: rrPtr,
      // Distinct gradMat vs fin triggers transformed geometry into gradient space
      fin: [2, 0, 0, 2, 4, 4],
      gradMat: [1, 0, 0, 1, 0, 0],
    });
    rRad.flush(u8, dv, 0);
    expect(fakeRad.ops.find((o) => o.op === 'createRadialGradient')?.args).toEqual([12, 14, 2, 16, 16, 15]);
    // Transformed round-rect emits moveTo/lineTo/bezierCurveTo (continuous contour)
    expect(fakeRad.ops.some((o) => o.op === 'bezierCurveTo')).toBe(true);

    // Conic gradient with repeat=2
    const fakeConic = makeFakeSurface();
    const rConic = new B2dSkiaRenderer(fakeConic.factory);
    writeCmd(dv, 0, {
      dstPtr: 0x2000,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 0,
      by0: 0,
      bx1: 32,
      by1: 32,
      styleType: B2D_OBJ_GRADIENT,
      gradType: B2D_GRAD_CONIC,
      gradNStops: 2,
      gradStopsPtr: stopsPtr,
      gradVals: [16, 16, 0.5, 2, 0, 0],
      geomType: B2D_GEOM_ROUND_RECT,
      geomPtr: rrPtr,
    });
    rConic.flush(u8, dv, 0);
    expect(fakeConic.ops.find((o) => o.op === 'createConicGradient')?.args).toEqual([0.5, 16, 16]);
    const conicFill = fakeConic.ops.find((o) => o.op === 'fill')!;
    expect((conicFill.fillStyle as FakeGradient).stops.map((s) => s.offset)).toEqual([0, 0.5, 0.5, 1]);
  });

  it('decodes BLPath (MOVE/ON/QUAD/CONIC+WEIGHT/CUBIC/CLOSE), clip/restore, and stroke options', () => {
    const mem = new ArrayBuffer(16384);
    const u8 = new Uint8Array(mem);
    const dv = new DataView(mem);

    const cmdsPtr = 0x300;
    const vtxsPtr = 0x400;
    // MOVE(0,0), ON(10,0), QUAD(15,5)->ON(10,10), CONIC(5,15)+WEIGHT(0.7071)+ON(0,10), CUBIC(1,2)+CUBIC(3,4)+ON(5,6), CLOSE
    const cmds = [0, 1, 2, 1, 3, 6, 1, 4, 4, 1, 5];
    const vtxs: [number, number][] = [
      [0, 0],
      [10, 0],
      [15, 5],
      [10, 10],
      [5, 15],
      [Math.SQRT1_2, Number.NaN],
      [0, 10],
      [1, 2],
      [3, 4],
      [5, 6],
      [0, 0],
    ];
    for (let i = 0; i < cmds.length; i++) {
      u8[cmdsPtr + i] = cmds[i]!;
      dv.setFloat64(vtxsPtr + i * 16, vtxs[i]![0], true);
      dv.setFloat64(vtxsPtr + i * 16 + 8, vtxs[i]![1], true);
    }

    const fake = makeFakeSurface();
    const r = new B2dSkiaRenderer(fake.factory);
    writeCmd(dv, 0, {
      flags: B2D_CMD_FLAG_STROKE | B2D_CMD_FLAG_CLIPPED,
      dstPtr: 0x2000,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 2,
      by0: 3,
      bx1: 22,
      by1: 23,
      strokeCap: 2, // round
      strokeJoin: 3, // bevel
      strokeWidth: 2.5,
      miterLimit: 6,
      clipRect: [4, 5, 20, 21],
      geomType: B2D_GEOM_PATH,
      geomPtr: cmdsPtr,
      geomAuxPtr: vtxsPtr,
      geomCount: cmds.length,
    });
    r.flush(u8, dv, 0);

    // Clip applied in cropped bbox coordinates: [4-2, 5-3, 20-4, 21-5] = [2, 2, 16, 16]
    expect(fake.ops.some((o) => o.op === 'clip')).toBe(true);
    expect(fake.ops.find((o) => o.op === 'rect')?.args).toEqual([2, 2, 16, 16]);
    expect(fake.ops.find((o) => o.op === 'moveTo')?.args).toEqual([0, 0]);
    expect(fake.ops.find((o) => o.op === 'lineTo')?.args).toEqual([10, 0]);
    // 1 QUAD + 4 subdivided quads from depth-2 CONIC = 5 quadraticCurveTo calls
    expect(fake.ops.filter((o) => o.op === 'quadraticCurveTo')).toHaveLength(5);
    expect(fake.ops.find((o) => o.op === 'bezierCurveTo')?.args).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fake.ops.some((o) => o.op === 'closePath')).toBe(true);
    const stroke = fake.ops.find((o) => o.op === 'stroke')!;
    expect(stroke.lineWidth).toBe(2.5);
    expect(stroke.lineCap).toBe('round');
    expect(stroke.lineJoin).toBe('bevel');
    expect(stroke.miterLimit).toBe(6);

    // Unclipped follow-up does NOT call clip()
    const beforeClipCount = fake.ops.filter((o) => o.op === 'clip').length;
    const piePtr = 0x700;
    dv.setFloat64(piePtr, 10, true);
    dv.setFloat64(piePtr + 8, 10, true);
    dv.setFloat64(piePtr + 16, 6, true);
    dv.setFloat64(piePtr + 24, 4, true);
    dv.setFloat64(piePtr + 32, 0, true);
    dv.setFloat64(piePtr + 40, Math.PI * 0.5, true);
    writeCmd(dv, 0, {
      dstPtr: 0x2000,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 0,
      by0: 0,
      bx1: 20,
      by1: 20,
      fillRule: 1, // evenodd
      geomType: B2D_GEOM_PIE,
      geomPtr: piePtr,
    });
    r.flush(u8, dv, 0);
    expect(fake.ops.filter((o) => o.op === 'clip')).toHaveLength(beforeClipCount);
    expect(fake.ops.find((o) => o.op === 'fill')?.args).toEqual(['evenodd']);
  });

  it('skips putImageData upload when OPAQUE_COVER is set', () => {
    const mem = new ArrayBuffer(8192);
    const u8 = new Uint8Array(mem);
    const dv = new DataView(mem);
    const fake = makeFakeSurface();
    fake.setPixelFill([10, 20, 30, 255]);
    const r = new B2dSkiaRenderer(fake.factory);

    writeCmd(dv, 0, {
      flags: B2D_CMD_FLAG_FILL_ALL | B2D_CMD_FLAG_OPAQUE_COVER,
      dstPtr: 0x1000,
      stride: 32,
      targetW: 8,
      targetH: 8,
      bx0: 2,
      by0: 2,
      bx1: 6,
      by1: 6,
      rgba32: 0xff0a141e,
    });
    r.flush(u8, dv, 0);

    expect(r.skippedUploads).toBe(1);
    expect(fake.putCalls()).toBe(0);
    // Inside bbox (2,2): BGRA = (30, 20, 10, 255)
    const inside = 0x1000 + 2 * 32 + 2 * 4;
    expect([u8[inside], u8[inside + 1], u8[inside + 2], u8[inside + 3]]).toEqual([30, 20, 10, 255]);
    // Outside bbox (0,0): untouched (0, 0, 0, 0)
    expect([u8[0x1000], u8[0x1001], u8[0x1002], u8[0x1003]]).toEqual([0, 0, 0, 0]);
  });

  it('round-trips PRGB32, XRGB32, A8, negative stride, and SharedArrayBuffer cleanly', () => {
    const sab = new SharedArrayBuffer(4096);
    const u8 = new Uint8Array(sab);

    // 4x4 PRGB32 bottom-up DIB (stride = -16, dstPtr points to row 3 = 0x100 + 3*16)
    const base = 0x100;
    const stride = -16;
    const dstPtr = base + 3 * 16;

    // Seed sentinel pixel at (0,0) = row 3 in memory -> untouched when bbox is [1..3, 1..3]
    u8[dstPtr] = 0xaa;
    u8[dstPtr + 1] = 0xbb;
    u8[dstPtr + 2] = 0xcc;
    u8[dstPtr + 3] = 0xff;
    // Seed semi-transparent premul BGRA pixel at (1,1): straight (200, 100, 50, 128) -> premul (100, 50, 25, 128)
    const p11 = dstPtr + 1 * stride + 1 * 4;
    u8[p11] = 25;
    u8[p11 + 1] = 50;
    u8[p11 + 2] = 100;
    u8[p11 + 3] = 128;

    const img = new Uint8ClampedArray(2 * 2 * 4);
    uploadBbox(u8, dstPtr, stride, B2D_FMT_PRGB32, 1, 1, 2, 2, img);
    // Unpremultiplied straight RGBA at (0,0) of cropped bbox: ~(199, 100, 50, 128)
    expect(img[0]).toBeGreaterThanOrEqual(198);
    expect(img[0]).toBeLessThanOrEqual(200);
    expect(img[1]).toBe(100);
    expect(img[2]).toBe(50);
    expect(img[3]).toBe(128);

    // Write back and confirm exact premul BGRA preservation & sentinel untouched
    u8[p11] = 0;
    u8[p11 + 1] = 0;
    u8[p11 + 2] = 0;
    u8[p11 + 3] = 0;
    downloadBbox(img, u8, dstPtr, stride, B2D_FMT_PRGB32, 1, 1, 2, 2);
    expect([u8[p11], u8[p11 + 1], u8[p11 + 2], u8[p11 + 3]]).toEqual([25, 50, 100, 128]);
    expect([u8[dstPtr], u8[dstPtr + 1], u8[dstPtr + 2], u8[dstPtr + 3]]).toEqual([0xaa, 0xbb, 0xcc, 0xff]);

    // XRGB32 forces alpha=255 on upload and premultiplies + forces alpha=255 on download
    const xBase = 0x300;
    u8[xBase] = 10;
    u8[xBase + 1] = 20;
    u8[xBase + 2] = 30;
    u8[xBase + 3] = 0x00;
    const xImg = new Uint8ClampedArray(4);
    uploadBbox(u8, xBase, 4, B2D_FMT_XRGB32, 0, 0, 1, 1, xImg);
    expect([...xImg]).toEqual([30, 20, 10, 255]);
    xImg[0] = 200;
    xImg[1] = 100;
    xImg[2] = 50;
    xImg[3] = 128;
    downloadBbox(xImg, u8, xBase, 4, B2D_FMT_XRGB32, 0, 0, 1, 1);
    expect([u8[xBase], u8[xBase + 1], u8[xBase + 2], u8[xBase + 3]]).toEqual([25, 50, 100, 255]);

    // A8 round-trip
    const aBase = 0x400;
    u8[aBase] = 0x7f;
    const aImg = new Uint8ClampedArray(4);
    uploadBbox(u8, aBase, 1, B2D_FMT_A8, 0, 0, 1, 1, aImg);
    expect([...aImg]).toEqual([255, 255, 255, 0x7f]);
    aImg[3] = 0xc3;
    downloadBbox(aImg, u8, aBase, 1, B2D_FMT_A8, 0, 0, 1, 1);
    expect(u8[aBase]).toBe(0xc3);

    // BOXI bounds decoding
    const mem2 = new ArrayBuffer(4096);
    const u8b = new Uint8Array(mem2);
    const dvb = new DataView(mem2);
    const boxPtr = 0x200;
    dvb.setInt32(boxPtr, 10, true);
    dvb.setInt32(boxPtr + 4, 20, true);
    dvb.setInt32(boxPtr + 8, 2, true);
    dvb.setInt32(boxPtr + 12, 5, true);
    const fakeBox = makeFakeSurface();
    const rBox = new B2dSkiaRenderer(fakeBox.factory);
    writeCmd(dvb, 0, {
      dstPtr: 0x800,
      stride: 128,
      targetW: 32,
      targetH: 32,
      bx0: 0,
      by0: 0,
      bx1: 16,
      by1: 24,
      geomType: B2D_GEOM_BOXI,
      geomPtr: boxPtr,
    });
    rBox.flush(u8b, dvb, 0);
    expect(fakeBox.ops.find((o) => o.op === 'rect')?.args).toEqual([2, 5, 8, 15]);
  });
});
