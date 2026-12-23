import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodePng } from '../../../tools/e2e/native-oracle.mjs';

// The clipboard's bitmaps as PNG (lift/runtime/ss_png.c), run natively: the driver app/test/unit/native/clip-png.c is built with cc, as the other native tests are.
// The PNG the engine makes is read back here with node:zlib and checked chunk by chunk (each CRC-32), and a PNG made here is decoded by the engine into the DIB it must be.
const RUNTIME = path.resolve(import.meta.dirname, '../../../lift/runtime');
const DRIVER = path.resolve(import.meta.dirname, 'native/clip-png.c');
const TMP = path.resolve(import.meta.dirname, '../../../.tmp-clip-png');
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let bin = '';
let seq = 0;

beforeAll(() => {
  fs.mkdirSync(TMP, { recursive: true });
  bin = path.join(TMP, 'clip-png');
  const build = spawnSync(
    'cc',
    [
      '-std=gnu11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      `-I${RUNTIME}`,
      DRIVER,
      path.join(RUNTIME, 'ss_png.c'),
      '-o',
      bin,
    ],
    { encoding: 'utf8' },
  );
  expect(build.status, build.stderr).toBe(0);
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

// the engine's codec run on a file: its exit status, and the bytes it made
function run(mode: 'enc' | 'dec', input: Buffer): { status: number | null; out: Buffer } {
  const id = ++seq;
  const inP = path.join(TMP, `in-${id}`);
  const outP = path.join(TMP, `out-${id}`);
  fs.writeFileSync(inP, input);
  const r = spawnSync(bin, [mode, inP, outP], { encoding: 'utf8' });
  const out = fs.existsSync(outP) ? fs.readFileSync(outP) : Buffer.alloc(0);
  return { status: r.status, out };
}

// a DIB of w x h pixels from rgba (the top row first): 24 or 32 bits, bottom-up unless topDown; masks: a BI_BITFIELDS header with the masks of BGRA
function dibOf(w: number, h: number, bits: 24 | 32, rgba: Uint8Array, topDown = false, masks = false): Buffer {
  const stride = Math.floor((w * bits + 31) / 32) * 4;
  const hdr = masks ? 52 : 40;
  const out = Buffer.alloc(hdr + stride * h);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(w, 4);
  out.writeInt32LE(topDown ? -h : h, 8);
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(bits, 14);
  out.writeUInt32LE(masks ? 3 : 0, 16);
  out.writeUInt32LE(stride * h, 20);
  if (masks) {
    out.writeUInt32LE(0x00ff0000, 40);
    out.writeUInt32LE(0x0000ff00, 44);
    out.writeUInt32LE(0x000000ff, 48);
  }
  for (let y = 0; y < h; y++) {
    const row = topDown ? y : h - 1 - y;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = hdr + row * stride + x * (bits / 8);
      out[d] = rgba[s + 2];
      out[d + 1] = rgba[s + 1];
      out[d + 2] = rgba[s];
      if (bits === 32) out[d + 3] = rgba[s + 3];
    }
  }
  return out;
}

const rgbaOf = (w: number, h: number, seed: number): Uint8Array => {
  const a = new Uint8Array(w * h * 4);
  let s = seed;
  for (let i = 0; i < a.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    a[i] = s >>> 24;
  }
  return a;
};

// a PNG chunk: length, type, data, CRC-32 of type and data
function chunk(type: string, data: Buffer): Buffer {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'latin1');
  data.copy(b, 8);
  b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}

// a PNG of 8 bits (or 16 when depth is given) of the colour type, its rows (each with its filter byte) deflated with the zlib options
function pngOf(w: number, h: number, ct: number, raw: Buffer, z: zlib.ZlibOptions = {}, depth = 8): Buffer {
  return pngWithIdat(w, h, ct, zlib.deflateSync(raw, z), depth);
}

// a PNG whose IHDR is w x h of the colour type and the depth, and whose IDAT is the zlib stream idat as it is
function pngWithIdat(w: number, h: number, ct: number, idat: Buffer, depth = 8): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = depth;
  ihdr[9] = ct;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// the PNG's chunks, each checked by its CRC-32; the IDAT inflated, its rows with the filter byte 0 (the engine's PNG), as RGB
function pngRgb(buf: Buffer, w: number, h: number): Buffer {
  expect(buf.subarray(0, 8)).toEqual(SIG);
  let pos = 8;
  const idat: Buffer[] = [];
  const types: string[] = [];
  for (;;) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    const body = buf.subarray(pos + 8, pos + 8 + len);
    expect(buf.readUInt32BE(pos + 8 + len), type).toBe(zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)));
    types.push(type);
    if (type === 'IDAT') idat.push(body);
    if (type === 'IHDR') {
      expect(body.readUInt32BE(0)).toBe(w);
      expect(body.readUInt32BE(4)).toBe(h);
      expect([body[8], body[9]]).toEqual([8, 2]);
    }
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  expect(pos).toBe(buf.length);
  expect(types).toEqual(['IHDR', 'IDAT', 'IEND']);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    expect(raw[y * (1 + w * 3)]).toBe(0);
    raw.copy(rgb, y * w * 3, y * (1 + w * 3) + 1, (y + 1) * (1 + w * 3));
  }
  return rgb;
}

const rgbOf = (w: number, h: number, rgba: Uint8Array): Buffer => {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    rgb[3 * i] = rgba[4 * i];
    rgb[3 * i + 1] = rgba[4 * i + 1];
    rgb[3 * i + 2] = rgba[4 * i + 2];
  }
  return rgb;
};

describe("the engine's Copy of a bitmap: its PNG (ss_png_from_dib)", () => {
  it('a 24-bit bottom-up DIB, with rows that are padded to 4 bytes, is a PNG of the same pixels, every chunk CRC-checked', () => {
    for (const [w, h] of [
      [5, 3],
      [7, 2],
      [300, 100],
    ] as const) {
      const rgba = rgbaOf(w, h, w * 31 + h);
      const r = run('enc', dibOf(w, h, 24, rgba));
      expect(r.status).toBe(0);
      expect(pngRgb(r.out, w, h)).toEqual(rgbOf(w, h, rgba));
    }
  });

  it('a 32-bit DIB is a PNG of its RGB (the alpha byte is dropped), bottom-up and top-down', () => {
    const w = 6;
    const h = 4;
    const rgba = rgbaOf(w, h, 99);
    for (const topDown of [false, true]) {
      const r = run('enc', dibOf(w, h, 32, rgba, topDown));
      expect(r.status).toBe(0);
      expect(pngRgb(r.out, w, h)).toEqual(rgbOf(w, h, rgba));
    }
  });

  it('BI_BITFIELDS with the BGRA masks is read as 32 bits; other masks and 16 bits give no PNG', () => {
    const rgba = rgbaOf(3, 2, 5);
    const r = run('enc', dibOf(3, 2, 32, rgba, false, true));
    expect(r.status).toBe(0);
    expect(pngRgb(r.out, 3, 2)).toEqual(rgbOf(3, 2, rgba));
    const other = dibOf(3, 2, 32, rgba, false, true);
    other.writeUInt32LE(0x000000ff, 40);
    expect(run('enc', other).status).not.toBe(0);
    const sixteen = dibOf(3, 2, 24, rgba);
    sixteen.writeUInt16LE(16, 14);
    expect(run('enc', sixteen).status).not.toBe(0);
  });
});

describe("the engine's paste of a PNG: its DIB (ss_png_to_dib)", () => {
  it('a PNG of RGBA with all five filters and deflate blocks is a 24-bit bottom-up DIB of its RGB', () => {
    const w = 7;
    const h = 5;
    const rgba = rgbaOf(w, h, 3);
    const r = run('dec', encodePng(w, h, rgba));
    expect(r.status).toBe(0);
    expect(r.out).toEqual(dibOf(w, h, 24, rgba));
  });

  it('an RGB PNG of stored blocks (over 64 KiB), of fixed Huffman codes, and a grey PNG decode to the same pixels', () => {
    const w = 300;
    const h = 100;
    const rgba = rgbaOf(w, h, 17);
    const raw = Buffer.alloc(h * (1 + w * 3));
    for (let y = 0; y < h; y++) {
      raw[y * (1 + w * 3)] = 0;
      for (let x = 0; x < w; x++)
        for (let c = 0; c < 3; c++) raw[y * (1 + w * 3) + 1 + 3 * x + c] = rgba[(y * w + x) * 4 + c];
    }
    for (const z of [{ level: 0 }, { strategy: zlib.constants.Z_FIXED }]) {
      const r = run('dec', pngOf(w, h, 2, raw, z));
      expect(r.status).toBe(0);
      expect(r.out).toEqual(dibOf(w, h, 24, rgba));
    }
    const grey = Buffer.alloc(4 * (1 + 4));
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) grey[y * 5 + 1 + x] = (x * 60 + y * 7) & 0xff;
    const g = run('dec', pngOf(4, 4, 0, grey));
    expect(g.status).toBe(0);
    const gRgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      const v = grey[Math.floor(i / 4) * 5 + 1 + (i % 4)];
      gRgba.set([v, v, v, 255], i * 4);
    }
    expect(g.out).toEqual(dibOf(4, 4, 24, gRgba));
  });

  it('the engine reads back what it made: a DIB, its PNG, and the DIB of that PNG are the same pixels', () => {
    const w = 9;
    const h = 6;
    const rgba = rgbaOf(w, h, 42);
    const png = run('enc', dibOf(w, h, 32, rgba));
    expect(png.status).toBe(0);
    const back = run('dec', png.out);
    expect(back.status).toBe(0);
    expect(back.out).toEqual(dibOf(w, h, 24, rgba));
  });

  it('a PNG of 16 bits a channel, and a damaged stream, give no DIB', () => {
    const raw = Buffer.alloc(1 + 2 * 3);
    expect(run('dec', pngOf(1, 1, 2, raw, {}, 16)).status).not.toBe(0);
    const bad = pngOf(2, 2, 2, Buffer.alloc(2 * (1 + 6)));
    bad[8 + 25 + 8] = 0x79; // the zlib header's method is not deflate (the first byte of the IDAT data)
    expect(run('dec', bad).status).not.toBe(0);
  });

  it('an IHDR over 64 Mpixel is refused at the header, and a deflate bomb (more output than the IHDR declares) gives no DIB', () => {
    // the clipboard's PNG is untrusted: a bitmap over the limit is no bitmap. The grey image here is well formed (8192 rows of 8193 pixels, 64 Mpixel + 8192),
    // so only the limit refuses it
    expect(run('dec', pngOf(8193, 8192, 0, Buffer.alloc(8192 * (1 + 8193)))).status).not.toBe(0);
    expect(run('dec', pngOf(0xffffffff, 0xffffffff, 0, Buffer.alloc(1))).status).not.toBe(0);
    // about 16 MiB of zeros in a stream of some 16 KiB: inflated past the 2 x 2 (or 1024 x 1024) rows it declares, it is refused
    const bomb = zlib.deflateSync(Buffer.alloc(16 << 20));
    expect(bomb.length).toBeLessThan(1 << 20);
    expect(run('dec', pngWithIdat(2, 2, 2, bomb)).status).not.toBe(0);
    expect(run('dec', pngWithIdat(1024, 1024, 2, bomb)).status).not.toBe(0);
  });
});
