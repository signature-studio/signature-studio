import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DESK_FLAG_WHOLE,
  DESK_HEADER_BYTES,
  DESK_MAGIC,
  DESK_MAX_RECTS,
  DESK_RECT_BYTES,
  DESK_VERSION,
  deskGen,
  readDeskState,
} from '../../src/engine/desk.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const rt = (f: string): string => fs.readFileSync(path.join(REPO, 'lift/runtime', f), 'utf8');

describe('the layout is the one of lift/runtime/ss_desk.h (read from the file)', () => {
  const h = rt('ss_desk.h');
  const def = (n: string): number => Number(new RegExp(`#define ${n}\\s+(0x[0-9a-fA-F]+|\\d+)u?`).exec(h)?.[1]);
  it('magic, version and the number of rectangles', () => {
    expect(def('SS_DESK_MAGIC')).toBe(DESK_MAGIC);
    expect(def('SS_DESK_VERSION')).toBe(DESK_VERSION);
    expect(def('SS_DESK_MAX_RECTS')).toBe(DESK_MAX_RECTS);
  });
  it('the struct declares the fields in the order the reader assumes (16 header words, then rectangles of 4 words)', () => {
    const st = /typedef struct \{([^}]*)\} ss_desk_state;/.exec(h)?.[1] ?? '';
    const flat = st.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ');
    expect(flat).toContain(
      'uint32_t magic, version; uint32_t width, height, stride; uint32_t pixels; uint32_t gen; uint32_t n_rects; uint32_t n_windows; uint32_t flags; uint32_t reserved[6]; ss_desk_rect rects[SS_DESK_MAX_RECTS];',
    );
    expect(DESK_HEADER_BYTES).toBe(16 * 4);
    expect(DESK_RECT_BYTES).toBe(16);
    const rect = /typedef struct \{([^}]*)\} ss_desk_rect;/.exec(h)?.[1] ?? '';
    expect(rect.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ')).toContain('int32_t x0, y0, x1, y1;');
  });
  it('the picture is RGBA bytes: the header says so and the compositor converts BGRX to R, G, B, 255', () => {
    expect(h).toMatch(/R, G, B, A \(A = 255\)/);
    expect(rt('ss_desk.c')).toContain('bgrx_to_rgba');
  });
});

function state(
  mem: ArrayBuffer,
  ptr: number,
  o: { w?: number; h?: number; pixels?: number; gen?: number; flags?: number; rects?: number[][] },
): void {
  const dv = new DataView(mem, ptr);
  dv.setUint32(0, DESK_MAGIC, true);
  dv.setUint32(4, DESK_VERSION, true);
  dv.setUint32(8, o.w ?? 1920, true);
  dv.setUint32(12, o.h ?? 1080, true);
  dv.setUint32(16, (o.w ?? 1920) * 4, true);
  dv.setUint32(20, o.pixels ?? 0x1000, true);
  dv.setUint32(24, o.gen ?? 1, true);
  dv.setUint32(28, o.rects?.length ?? 0, true);
  dv.setUint32(32, 3, true);
  dv.setUint32(36, o.flags ?? 0, true);
  (o.rects ?? []).forEach((r, i) =>
    r.forEach((v, k) => dv.setInt32(DESK_HEADER_BYTES + i * DESK_RECT_BYTES + k * 4, v, true)),
  );
}

describe('readDeskState', () => {
  it('reads the header and the rectangles', () => {
    const mem = new ArrayBuffer(4096);
    state(mem, 256, {
      gen: 7,
      flags: DESK_FLAG_WHOLE,
      rects: [
        [0, 0, 1920, 1080],
        [10, 20, 30, 40],
      ],
    });
    expect(readDeskState(mem, 256)).toEqual({
      width: 1920,
      height: 1080,
      stride: 7680,
      pixels: 0x1000,
      gen: 7,
      nWindows: 3,
      whole: true,
      rects: [
        { x0: 0, y0: 0, x1: 1920, y1: 1080 },
        { x0: 10, y0: 20, x1: 30, y1: 40 },
      ],
    });
  });
  it('refuses a pointer that is not a state (wrong magic, null)', () => {
    const mem = new ArrayBuffer(4096);
    expect(readDeskState(mem, 0)).toBeNull();
    expect(readDeskState(mem, 256)).toBeNull();
  });
  it('never reads more rectangles than the structure holds', () => {
    const mem = new ArrayBuffer(4096);
    state(mem, 0x100, { rects: [[0, 0, 1, 1]] });
    new DataView(mem, 0x100).setUint32(28, 999, true);
    expect(readDeskState(mem, 0x100)?.rects.length).toBe(DESK_MAX_RECTS);
  });
});

describe('deskGen', () => {
  it('reads the generation word of the header', () => {
    const mem = new ArrayBuffer(4096);
    state(mem, 256, { gen: 42 });
    expect(deskGen(mem, 256)).toBe(42);
  });
});

describe('the engine shows the desktop without a pixel copy (L-107)', () => {
  const dir = path.resolve(__dirname, '../../src/engine');
  it('no ImageData, no putImageData / getImageData / createImageData and no 2D canvas context in the code of app/src/engine (comments aside)', () => {
    const banned = /\b(ImageData|putImageData|getImageData|createImageData)\b|getContext\(\s*['"]2d['"]\s*\)/;
    const hits: string[] = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.ts')) continue;
      fs.readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\/\/|\/\*|\*)/.test(line)) return;
          if (banned.test(line)) hits.push(`${f}:${i + 1}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
