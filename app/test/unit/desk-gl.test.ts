// Decision 0240 (gpu1): the WebGL2 presenter (src/engine/desk-gl.ts). The layout it reads is pinned to lift/runtime/ss_desk.h; the presenter is run against a RECORDING fake of WebGL2 and a fake engine memory, so that what it
// asks of GL is checked: where each pixel comes from (the engine's memory, with the surface's stride), which texture, which window is drawn in which order with which state, and what it does when nothing changed.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GL_MIN_TEXTURE_SIZE,
  GlDeskPresenter,
  webgl2Probe,
  SCENE_FLAG_CHANGED,
  SCENE_FLAG_WHOLE,
  SCENE_GLASS,
  SCENE_HOSTED,
  SCENE_HEADER_BYTES,
  SCENE_KEY,
  SCENE_LAYERED,
  SCENE_MAGIC,
  SCENE_MAX_SCROLLS,
  SCENE_MAX_UPDATES,
  SCENE_MAX_WINDOWS,
  SCENE_PREMUL,
  SCENE_SCROLL_BYTES,
  SCENE_UPD_BYTES,
  SCENE_VERSION,
  SCENE_WIN_BYTES,
  readScene,
  projectScene,
  type GlDeskOptions,
  type SceneApi,
} from '../../src/engine/desk-gl.ts';
import { GL_OP_CLEAR, GL_OP_CONTEXT_CREATE, GL_OP_SURFACE, GL_OP_SWAP } from '../../src/engine/gl-bridge.ts';
import { GlRecovery } from '../../src/engine/gl-recovery.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const h = fs.readFileSync(path.join(REPO, 'lift/runtime/ss_desk.h'), 'utf8');
const def = (n: string): number => Number(new RegExp(`#define ${n}\\s+(0x[0-9a-fA-F]+|\\d+)u?`).exec(h)?.[1]);

describe('the layout is the one of lift/runtime/ss_desk.h (read from the file)', () => {
  it('magic, version, flags and the layered words', () => {
    expect(def('SS_SCENE_MAGIC')).toBe(SCENE_MAGIC);
    expect(def('SS_SCENE_VERSION')).toBe(SCENE_VERSION);
    expect(def('SS_SCENE_FLAG_WHOLE')).toBe(SCENE_FLAG_WHOLE);
    expect(def('SS_SCENE_FLAG_CHANGED')).toBe(SCENE_FLAG_CHANGED);
    expect(def('SS_SCENE_LAYERED')).toBe(SCENE_LAYERED);
    expect(def('SS_SCENE_KEY')).toBe(SCENE_KEY);
    expect(def('SS_SCENE_PREMUL')).toBe(SCENE_PREMUL);
    expect(def('SS_SCENE_GLASS')).toBe(SCENE_GLASS);
    expect(def('SS_SCENE_HOSTED')).toBe(SCENE_HOSTED);
  });
  it('the structs declare the fields in the order the reader assumes', () => {
    const flat = (name: string): string =>
      (new RegExp(`typedef struct \\{([^}]*)\\} ${name};`).exec(h)?.[1] ?? '')
        .replace(/\/\*.*?\*\//g, '')
        .replace(/\s+/g, ' ');
    expect(flat('ss_scene_win')).toContain(
      'uint32_t lid, x, y, w, h; uint32_t bits, stride; uint32_t layer, alpha, key; uint32_t fresh; uint32_t detached_lid; int32_t gx0, gy0, gx1, gy1; int32_t cl, ct, cr, cb;',
    );
    expect(flat('ss_scene_upd')).toContain('uint32_t lid; int32_t x0, y0, x1, y1;');
    expect(flat('ss_scene_scroll')).toContain('uint32_t lid; int32_t x0, y0, x1, y1, dx, dy;');
    expect(flat('ss_scene')).toContain(
      'uint32_t magic, version, width, height, gen, n_windows, n_updates, flags, background; uint32_t n_scrolls; uint32_t reserved[6]; ss_scene_win win[SS_SCENE_MAX_WINDOWS]; ss_scene_upd upd[SS_SCENE_MAX_UPDATES]; ss_scene_scroll scrolls[SS_SCENE_MAX_SCROLLS];',
    );
    expect(SCENE_HEADER_BYTES).toBe(16 * 4);
    expect(SCENE_WIN_BYTES).toBe(20 * 4);
    expect(SCENE_UPD_BYTES).toBe(5 * 4);
    expect(SCENE_SCROLL_BYTES).toBe(7 * 4);
    expect(SCENE_MAX_WINDOWS).toBe(64);
    expect(SCENE_MAX_UPDATES).toBe(64);
    expect(def('SS_SCENE_MAX_SCROLLS')).toBe(SCENE_MAX_SCROLLS);
    expect(SCENE_MAX_SCROLLS).toBe(16);
  });
  it('the runtime says: no pixel is converted, the surface is B, G, R, X', () => {
    expect(h).toMatch(/B, G, R, X bytes, top-down/);
  });
});

interface W {
  lid: number;
  x: number;
  y: number;
  w: number;
  h: number;
  bits: number;
  stride: number;
  layer?: number;
  alpha?: number;
  key?: number;
  fresh?: boolean;
  detachedLid?: number;
  inner?: number[];
  region?: number[];
}
interface U {
  lid: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface S {
  lid: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  dx: number;
  dy: number;
}
function writeScene(
  mem: ArrayBufferLike,
  ptr: number,
  o: { w?: number; h?: number; flags: number; wins: W[]; upds: U[]; scrolls?: S[]; gen?: number; bg?: number },
): void {
  const dv = new DataView(mem, ptr);
  const scrolls = o.scrolls ?? [];
  dv.setUint32(0, SCENE_MAGIC, true);
  dv.setUint32(4, SCENE_VERSION, true);
  dv.setUint32(8, o.w ?? 1920, true);
  dv.setUint32(12, o.h ?? 1080, true);
  dv.setUint32(16, o.gen ?? 1, true);
  dv.setUint32(20, o.wins.length, true);
  dv.setUint32(24, o.upds.length, true);
  dv.setUint32(28, o.flags, true);
  dv.setUint32(32, o.bg ?? 5 | (7 << 8) | (10 << 16), true);
  dv.setUint32(36, scrolls.length, true);
  o.wins.forEach((w, i) => {
    const b = SCENE_HEADER_BYTES + i * SCENE_WIN_BYTES;
    [
      w.lid,
      w.x,
      w.y,
      w.w,
      w.h,
      w.bits,
      w.stride,
      w.layer ?? 0,
      w.alpha ?? 255,
      w.key ?? 0,
      w.fresh ? 1 : 0,
      w.detachedLid ?? 0,
      ...(w.inner ?? [0, 0, 0, 0]),
      ...(w.region ?? [0, 0, w.w, w.h]),
    ].forEach((v, k) => dv.setInt32(b + k * 4, v, true));
  });
  const ub = SCENE_HEADER_BYTES + SCENE_MAX_WINDOWS * SCENE_WIN_BYTES;
  o.upds.forEach((u, i) =>
    [u.lid, u.x0, u.y0, u.x1, u.y1].forEach((v, k) => dv.setInt32(ub + i * SCENE_UPD_BYTES + k * 4, v, true)),
  );
  const sb = ub + SCENE_MAX_UPDATES * SCENE_UPD_BYTES;
  scrolls.forEach((s, i) =>
    [s.lid, s.x0, s.y0, s.x1, s.y1, s.dx, s.dy].forEach((v, k) =>
      dv.setInt32(sb + i * SCENE_SCROLL_BYTES + k * 4, v, true),
    ),
  );
}

describe('readScene', () => {
  it('reads the header, the windows and the updates; refuses another magic or version', () => {
    const mem = new ArrayBuffer(1 << 16);
    writeScene(mem, 256, {
      flags: SCENE_FLAG_CHANGED,
      wins: [
        {
          lid: 7,
          x: -5,
          y: -6,
          w: 100,
          h: 50,
          bits: 0x9000,
          stride: 448,
          layer: SCENE_LAYERED | SCENE_KEY,
          alpha: 255,
          key: 0x123456,
          fresh: true,
        },
      ],
      upds: [{ lid: 7, x0: 1, y0: 2, x1: 30, y1: 40 }],
    });
    const s = readScene(mem, 256);
    expect(s).not.toBeNull();
    expect(s?.windows[0]).toEqual({
      lid: 7,
      x: -5,
      y: -6,
      w: 100,
      h: 50,
      bits: 0x9000,
      stride: 448,
      layer: SCENE_LAYERED | SCENE_KEY,
      alpha: 255,
      key: 0x123456,
      fresh: true,
      detachedLid: 0,
      gx0: 0,
      gy0: 0,
      gx1: 0,
      gy1: 0,
      cl: 0,
      ct: 0,
      cr: 100,
      cb: 50,
    });
    expect(s?.updates).toEqual([{ lid: 7, x0: 1, y0: 2, x1: 30, y1: 40 }]);
    expect(s?.background).toBe(5 | (7 << 8) | (10 << 16));
    new DataView(mem, 256).setUint32(0, 1, true);
    expect(readScene(mem, 256)).toBeNull();
    expect(readScene(mem, 0)).toBeNull();
  });
});

// ---- a recording WebGL2 ----
type Call = [string, ...unknown[]];
function fakeGl(): { gl: unknown; calls: Call[] } {
  const calls: Call[] = [];
  let tex = 0;
  let fbo = 0;
  const consts: Record<string, number> = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TEXTURE_2D: 10,
    RGBA: 11,
    RGBA8: 12,
    UNSIGNED_BYTE: 13,
    TEXTURE_MIN_FILTER: 14,
    TEXTURE_MAG_FILTER: 15,
    NEAREST: 16,
    TEXTURE_WRAP_S: 17,
    TEXTURE_WRAP_T: 18,
    CLAMP_TO_EDGE: 19,
    UNPACK_ROW_LENGTH: 20,
    TRIANGLE_STRIP: 21,
    COLOR_BUFFER_BIT: 22,
    BLEND: 23,
    DEPTH_TEST: 24,
    DITHER: 25,
    ONE: 26,
    ONE_MINUS_SRC_ALPHA: 27,
    TEXTURE0: 28,
    SCISSOR_TEST: 29,
    READ_FRAMEBUFFER: 30,
    DRAW_FRAMEBUFFER: 31,
    COLOR_ATTACHMENT0: 32,
  };
  const gl = new Proxy(
    {},
    {
      get(_t, name: string) {
        if (name in consts) return consts[name];
        return (...a: unknown[]) => {
          calls.push([name, ...a]);
          if (name === 'getShaderParameter' || name === 'getProgramParameter') return true;
          if (name === 'createTexture') return { id: ++tex };
          if (name === 'createFramebuffer') return { id: ++fbo };
          if (name === 'createRenderbuffer') return {};
          if (name === 'checkFramebufferStatus') return 0x8cd5;
          if (name === 'getParameter' && (a[0] === 0x0d33 || a[0] === 0x84e8)) return 8192;
          if (name === 'getParameter' && (a[0] === 0x0ba2 || a[0] === 0x0c10 || a[0] === 0x0c22)) return [0, 0, 0, 0];
          if (name === 'createShader' || name === 'createProgram') return {};
          if (name === 'getUniformLocation') return { name: a[1] };
          if (name === 'getExtension' && a[0] === 'WEBGL_lose_context')
            return { loseContext: () => calls.push(['loseContext']) };
          return undefined;
        };
      },
    },
  );
  return { gl, calls };
}

function setup(
  opts?: GlDeskOptions,
  mem: ArrayBufferLike = new ArrayBuffer(1 << 20),
): {
  p: GlDeskPresenter;
  mem: ArrayBufferLike;
  calls: Call[];
  surface: { width: number; height: number };
  ctxAttrs: WebGLContextAttributes[];
  set: (o: { flags: number; wins: W[]; upds: U[]; scrolls?: S[]; w?: number; h?: number; gen?: number }) => void;
  api: SceneApi & { modes: number[]; resyncs: number };
} {
  const { gl, calls } = fakeGl();
  const ctxAttrs: WebGLContextAttributes[] = [];
  const surface = {
    width: 1920,
    height: 1080,
    getContext: (_k: string, a?: WebGLContextAttributes) => {
      if (a) ctxAttrs.push(a);
      return gl as never;
    },
  };
  const api = {
    modes: [] as number[],
    resyncs: 0,
    scene: () => 4096,
    sceneMode(on: number) {
      this.modes.push(on);
    },
    resync() {
      this.resyncs++;
    },
    describe: () => '',
  };
  const p = new GlDeskPresenter(surface as never, api, () => mem, undefined, opts);
  return { p, mem, calls, surface, ctxAttrs, set: (o) => writeScene(mem, 4096, o), api };
}
const names = (calls: Call[]): string[] => calls.map((c) => c[0]);

describe('detached WebGL2 projection', () => {
  it('moves the root and owned popup off the desktop and uploads their unchanged surfaces from shared memory', () => {
    const mem = new SharedArrayBuffer(1 << 20);
    const desktop = setup(undefined, mem);
    const separate = setup(undefined, mem);
    const root = { lid: 3, detachedLid: 3, x: -12, y: 60, w: 100, h: 50, bits: 0x8000, stride: 400 };
    const popup = { ...root, lid: 4, x: 5, y: 70, w: 20, h: 10, bits: 0x10000, layer: SCENE_LAYERED };
    const main = { ...root, lid: 5, detachedLid: 0, bits: 0x20000 };
    desktop.set({ flags: SCENE_FLAG_CHANGED, wins: [main, root, popup], upds: [] });
    expect(desktop.p.present()).toBeGreaterThan(0);
    expect(names(desktop.calls).filter((c) => c === 'drawArrays')).toHaveLength(3);
    desktop.calls.length = 0;
    desktop.set({
      flags: SCENE_FLAG_CHANGED,
      wins: [main, { ...root, layer: SCENE_HOSTED }, { ...popup, layer: SCENE_HOSTED | SCENE_LAYERED }],
      upds: [],
    });
    desktop.p.present();
    expect(names(desktop.calls).filter((c) => c === 'drawArrays')).toHaveLength(1);
    const sc = projectScene(readScene(mem, 4096)!, root.lid)!;
    expect(sc.windows.map((w) => [w.lid, w.x, w.y])).toEqual([
      [3, 0, 0],
      [4, 17, 10],
    ]);
    separate.p.upload(sc);
    expect(names(separate.calls)).not.toContain('drawArrays');
    const uploads = separate.calls.filter((c) => c[0] === 'texSubImage2D').map((c) => c[9] as Uint8Array);
    expect(uploads.map((v) => v.byteOffset)).toEqual([root.bits, popup.bits]);
    expect(uploads.every((v) => v.buffer === mem)).toBe(true);
    separate.p.commit();
    expect(names(separate.calls).filter((c) => c === 'drawArrays')).toHaveLength(2);
    separate.p.setLost(true);
    expect(separate.p.upload(sc)).toBe(0);
    separate.p.setLost(false);
    expect(separate.p.upload(sc)).toBeGreaterThan(0);
    separate.p.dispose();
    expect(separate.p.commit()).toBe(0);
    expect(names(separate.calls)).toContain('loseContext');
    desktop.calls.length = 0;
    desktop.set({ flags: SCENE_FLAG_CHANGED, wins: [main, root], upds: [] });
    desktop.p.present();
    expect(names(desktop.calls).filter((c) => c === 'drawArrays')).toHaveLength(2);
    expect(desktop.calls.filter((c) => c[0] === 'texSubImage2D')).toHaveLength(1);
  });
});

describe('GlDeskPresenter', () => {
  it.each([1, 2])('clips a GL child to its hosted parent client area at DPR %i', (dpr) => {
    const mem = new SharedArrayBuffer(1 << 20);
    const desktop = setup(undefined, mem);
    const hosted = setup(undefined, mem);
    desktop.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [
        {
          lid: 4,
          detachedLid: 4,
          x: 17 * dpr,
          y: 19 * dpr,
          w: 40 * dpr,
          h: 30 * dpr,
          bits: 0x8000,
          stride: 160 * dpr,
          layer: SCENE_HOSTED,
          region: [6 * dpr, 5 * dpr, 36 * dpr, 25 * dpr],
        },
      ],
      upds: [],
    });
    const projected = projectScene(readScene(mem, 4096)!, 4)!;
    expect(hosted.p.upload(projected)).toBeGreaterThan(0);
    const op = (code: number, ...a: number[]): number[] => [(1 << 24) | (a.length << 16) | code, ...a];
    const frame = {
      gen: 1,
      dc: 7,
      payload: new Uint8Array(),
      words: Uint32Array.from([
        ...op(GL_OP_CONTEXT_CREATE),
        ...op(GL_OP_SURFACE, 4, ...[2, 3, 20, 12, 3, 4, 17, 10].map((v) => v * dpr), 1),
        ...op(GL_OP_CLEAR, 0x4000),
        ...op(GL_OP_SWAP),
      ]),
    };
    const fail = (message = 'GL lost'): never => {
      throw new Error(message);
    };
    hosted.p.replayGl(frame, fail, fail);
    desktop.p.replayGl(frame, fail, fail);
    expect(hosted.p.commit()).toBeGreaterThan(0);
    desktop.p.present();
    expect(names(desktop.calls)).not.toContain('drawArrays');
    expect(hosted.calls).toContainEqual(['uniform2f', { name: 'u_screen' }, 40 * dpr, 30 * dpr]);
    const draw = hosted.calls.findLastIndex(([name]) => name === 'drawArrays');
    expect(draw).toBeGreaterThan(0);
    const uniformBeforeDraw = (name: string): unknown[] | undefined =>
      hosted.calls
        .slice(0, draw)
        .findLast(([call, loc]) => call.startsWith('uniform') && (loc as { name: string })?.name === name)
        ?.slice(2);
    expect(uniformBeforeDraw('u_rect')).toEqual([2, 3, 20, 12].map((v) => v * dpr));
    expect(uniformBeforeDraw('u_region')).toEqual([4, 2, 15, 7].map((v) => v * dpr));
    expect(uniformBeforeDraw('u_mode')).toEqual([8]); // FBO texture, with flipped Y.
  });

  it('composes a newly swapped WGL child in its window stack without a GDI update or pixel copy', () => {
    const { p, set, calls } = setup();
    const win = { lid: 2, x: 5, y: 10, w: 30, h: 20, bits: 0x8000, stride: 120 };
    set({ flags: SCENE_FLAG_CHANGED, wins: [win, { ...win, lid: 3, bits: 0x9000 }], upds: [] });
    expect(p.present()).toBeGreaterThan(0);
    const op = (code: number, ...a: number[]): number[] => [(1 << 24) | (a.length << 16) | code, ...a];
    const frame = {
      gen: 1,
      dc: 42,
      payload: new Uint8Array(),
      words: Uint32Array.from([
        ...op(GL_OP_CONTEXT_CREATE),
        ...op(GL_OP_SURFACE, 2, 3, 4, 9, 8, 4, 5, 8, 9, 1),
        ...op(GL_OP_CLEAR, 0x4000),
        ...op(GL_OP_SWAP),
      ]),
    };
    const report = (message: string): never => {
      throw new Error(message);
    };
    let losses = 0;
    const lost = (): void => {
      losses++;
    };
    const recovery = new GlRecovery();
    expect(p.replayGl(frame, report, lost)).toBe(true);
    recovery.capture(frame);
    calls.length = 0;
    expect(p.commit()).toBeGreaterThan(0);
    expect(calls.filter(([name]) => name === 'bindTexture')).toEqual([
      ['bindTexture', 10, { id: 1 }],
      ['bindTexture', 10, { id: 3 }],
      ['bindTexture', 10, { id: 2 }],
    ]);
    expect(calls).toContainEqual(['uniform4f', { name: 'u_rect' }, 8, 14, 9, 8]);
    expect(calls).toContainEqual(['uniform4f', { name: 'u_region' }, 1, 1, 5, 5]);
    expect(calls).toContainEqual(['uniform1i', { name: 'u_mode' }, 8]);
    expect(names(calls).filter((n) => n === 'drawArrays')).toHaveLength(3);
    expect(names(calls)).not.toContain('texSubImage2D');
    expect(names(calls)).not.toContain('readPixels');

    // The renderer continues to consume the FIFO during a GPU loss.
    const next = { ...frame, gen: 2, words: Uint32Array.from([...op(GL_OP_CLEAR, 0x4000), ...op(GL_OP_SWAP)]) };
    p.setLost(true);
    expect(p.replayGl(next, report, lost)).toBe(false);
    recovery.capture(next);
    p.setLost(false);
    p.upload();
    expect(p.syncGl(recovery, report, lost)).toBe(true);
    calls.length = 0;
    expect(p.commit()).toBeGreaterThan(0);
    expect(names(calls).filter((n) => n === 'drawArrays')).toHaveLength(3);
    expect(calls).toContainEqual(['uniform1i', { name: 'u_mode' }, 8]);

    // A detached canvas that joins an idle guest gets the last swapped picture at once.
    const late = setup();
    late.set({ flags: SCENE_FLAG_CHANGED, wins: [win], upds: [] });
    expect(late.p.present()).toBeGreaterThan(0);
    expect(late.p.syncGl(recovery, report, lost)).toBe(true);
    expect(late.p.syncGl(recovery, report, lost)).toBe(false); // not replayed again every tick
    late.calls.length = 0;
    expect(late.p.commit()).toBeGreaterThan(0);
    expect(names(late.calls).filter((n) => n === 'drawArrays')).toHaveLength(2);
    expect(late.calls).toContainEqual(['uniform1i', { name: 'u_mode' }, 8]);
    expect(names(late.calls)).not.toContain('readPixels');
    const third = { ...next, gen: 3 };
    expect(p.replayGl(third, report, lost)).toBe(true);
    expect(late.p.replayGl(third, report, lost)).toBe(true);
    expect(losses).toBe(0);

    // An actual protocol gap, unlike losing and restoring WebGL, is reported once.
    const notes: string[] = [];
    const note = (message: string): void => {
      notes.push(message);
    };
    late.p.replayGl({ ...next, gen: 5 }, note, lost);
    expect(late.p.replayGl({ ...next, gen: 6 }, note, lost)).toBe(false);
    expect(notes).toEqual(['Error: GL bridge is missing generation 4']);
    expect(losses).toBe(1);
    expect(p.replayGl({ ...next, gen: 4 }, report, lost)).toBe(true);
  });

  it('a canvas that gives no WebGL2 context is an error when the presenter is made, and the runtime is not switched to the scene', () => {
    const modes: number[] = [];
    const api = {
      scene: () => 0,
      sceneMode: (on: number) => {
        modes.push(on);
      },
      resync: () => {},
      describe: () => '',
    };
    const surface = { width: 1920, height: 1080, getContext: () => null };
    expect(() => new GlDeskPresenter(surface as never, api, () => null)).toThrow(
      'no webgl2 context for the desktop canvas',
    );
    expect(modes).toEqual([]);
  });
  it('switches the runtime to the scene only after the GL context and the program exist', () => {
    const t = setup();
    expect(t.api.modes).toEqual([1]);
    expect(t.calls.some((c) => c[0] === 'linkProgram')).toBe(true);
  });
  it('a new window: a texture of its size, its whole surface uploaded straight from the engine memory with the surface stride, one quad drawn', () => {
    const t = setup();
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [{ lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 448, fresh: true }],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    const n = names(t.calls);
    expect(n).toContain('texStorage2D');
    const st = t.calls.find((c) => c[0] === 'texStorage2D') as Call;
    expect(st.slice(1)).toEqual([10, 1, 12, 100, 50]);
    const up = t.calls.find((c) => c[0] === 'texSubImage2D') as Call;
    expect(up.slice(1, 10)).toEqual([10, 0, 0, 0, 100, 50, 11, 13, expect.any(Uint8Array)]);
    expect((up[9] as Uint8Array).byteOffset).toBe(0x8000); // zero-copy subarray view starting at (0, 0) in engine memory
    expect((up[9] as Uint8Array).byteLength).toBe(49 * 448 + 100 * 4);
    expect(up[10]).toBe(0);
    expect(t.calls.find((c) => c[0] === 'pixelStorei' && c[1] === 20)?.[2]).toBe(112); // UNPACK_ROW_LENGTH = stride / 4 when cw < stride / 4
    expect(t.calls.filter((c) => c[0] === 'drawArrays')).toHaveLength(1);
    const rect = t.calls.find((c) => c[0] === 'uniform4f' && (c[1] as { name: string }).name === 'u_rect') as Call;
    expect(rect.slice(2)).toEqual([10, 20, 100, 50]);
    expect(t.p.stats.uploads).toBe(1);
    expect(t.p.stats.pixels).toBe(5000);
  });
  it('a written rectangle: the offset is that of its first pixel; nothing changed: no GL call at all', () => {
    const t = setup();
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [{ lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 448, fresh: true }],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.p.present();
    t.set({
      flags: 0,
      wins: [{ lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 448 }],
      upds: [{ lid: 3, x0: 7, y0: 9, x1: 17, y1: 12 }],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    const up = t.calls.find((c) => c[0] === 'texSubImage2D') as Call;
    expect(up.slice(3, 7)).toEqual([7, 9, 10, 3]);
    expect((up[9] as Uint8Array).byteOffset).toBe(0x8000 + 9 * 448 + 7 * 4);
    expect((up[9] as Uint8Array).byteLength).toBe(2 * 448 + 10 * 4);
    expect(up[10]).toBe(0);
    expect(names(t.calls)).not.toContain('texStorage2D');
    t.set({ flags: 0, wins: [{ lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 448 }], upds: [] });
    t.calls.length = 0;
    expect(t.p.present()).toBe(0);
    expect(t.calls).toEqual([]);
  });
  it('a move or a restack: the quads are drawn again in the new order and no pixel is uploaded (returns 1: the picture changed)', () => {
    const t = setup();
    const a: W = { lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true },
      b: W = { lid: 4, x: 50, y: 40, w: 80, h: 60, bits: 0x20000, stride: 320, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a, b],
      upds: [
        { lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 },
        { lid: 4, x0: 0, y0: 0, x1: 80, y1: 60 },
      ],
    });
    t.p.present();
    t.set({
      flags: SCENE_FLAG_CHANGED,
      wins: [
        { ...b, fresh: false },
        { ...a, x: 300, y: 200, fresh: false },
      ],
      upds: [],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    expect(names(t.calls)).not.toContain('texSubImage2D');
    // b's u_rect ([50, 40, 80, 60]) was already bound as the last window of the previous frame, so only a's new u_rect is uploaded
    const rects = t.calls
      .filter((c) => c[0] === 'uniform4f' && (c[1] as { name: string }).name === 'u_rect')
      .map((c) => (c as Call).slice(2));
    expect(rects).toEqual([[300, 200, 100, 50]]);
    expect(t.calls.filter((c) => c[0] === 'drawArrays')).toHaveLength(2);
  });
  it('GPU fast path (default): uses preserveDrawingBuffer: false, single-pass draw without scissor loops, disables BLEND for opaque windows, and skips clear when opaque bottom window covers screen', () => {
    const t = setup();
    expect(t.ctxAttrs[0]?.preserveDrawingBuffer).toBe(false);
    const full: W = { lid: 3, x: 0, y: 0, w: 1920, h: 1080, bits: 0x8000, stride: 1920 * 4, fresh: true };
    const b: W = { lid: 4, x: 50, y: 40, w: 80, h: 60, bits: 0x20000, stride: 320, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [full, b],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.p.present();
    t.set({
      flags: 0,
      wins: [
        { ...full, fresh: false },
        { ...b, fresh: false },
      ],
      upds: [{ lid: 3, x0: 7, y0: 9, x1: 17, y1: 12 }],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    expect(t.calls.filter((c) => c[0] === 'scissor')).toHaveLength(0);
    expect(t.calls.filter((c) => c[0] === 'clear')).toHaveLength(0);
    expect(t.calls.filter((c) => c[0] === 'drawArrays')).toHaveLength(2);
    expect(names(t.calls)).not.toContain('texStorage2D');
  });
  it('software GL fallback (partialScissor: true): uses preserveDrawingBuffer: true and draws only written screen rectangles under scissor boxes', () => {
    const t = setup({ partialScissor: true });
    expect(t.ctxAttrs[0]?.preserveDrawingBuffer).toBe(true);
    const a: W = { lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true },
      b: W = { lid: 4, x: 50, y: 40, w: 80, h: 60, bits: 0x20000, stride: 320, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a, b],
      upds: [
        { lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 },
        { lid: 4, x0: 0, y0: 0, x1: 80, y1: 60 },
      ],
    });
    t.p.present();
    t.set({
      flags: 0,
      wins: [
        { ...a, fresh: false },
        { ...b, fresh: false },
      ],
      upds: [{ lid: 3, x0: 7, y0: 9, x1: 17, y1: 12 }],
    });
    t.calls.length = 0;
    const before = t.p.stats.drawPixels;
    expect(t.p.present()).toBe(1);
    expect(t.calls.filter((c) => c[0] === 'scissor')).toEqual([['scissor', 17, 1080 - 32, 10, 3]]);
    expect(t.calls.filter((c) => c[0] === 'clear')).toHaveLength(1);
    expect(t.calls.filter((c) => c[0] === 'drawArrays')).toHaveLength(2);
    expect(names(t.calls)).not.toContain('texStorage2D');
    expect(t.p.stats.drawPixels - before).toBe(30);
  });
  it('a window region that changed without a flag: the whole screen is drawn again (no scissor box)', () => {
    const t = setup();
    const a: W = { lid: 3, x: 10, y: 20, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.p.present();
    t.set({
      flags: 0,
      wins: [{ ...a, fresh: false, region: [0, 0, 60, 50] }],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 1, y1: 1 }],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    expect(t.calls.filter((c) => c[0] === 'scissor')).toHaveLength(0);
    expect(t.calls.filter((c) => c[0] === 'clear')).toHaveLength(1);
    expect(t.p.stats.drawPixels).toBe(1920 * 1080 + 1920 * 1080);
  });
  it('a window that is gone loses its texture; a window of another size gets a new one', () => {
    const t = setup();
    const a: W = { lid: 3, x: 0, y: 0, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a, { lid: 4, x: 0, y: 0, w: 10, h: 10, bits: 0x20000, stride: 40, fresh: true }],
      upds: [
        { lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 },
        { lid: 4, x0: 0, y0: 0, x1: 10, y1: 10 },
      ],
    });
    t.p.present();
    t.set({
      flags: SCENE_FLAG_CHANGED,
      wins: [{ ...a, w: 120, h: 60, stride: 480, fresh: true }],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 120, y1: 60 }],
    });
    t.calls.length = 0;
    t.p.present();
    expect(t.calls.filter((c) => c[0] === 'deleteTexture')).toHaveLength(2); // window 4 (gone) and the old texture of window 3
    expect(t.calls.filter((c) => c[0] === 'texStorage2D')).toHaveLength(1);
  });
  it('layering: an opaque window draws with mode 0, a constant alpha or a colour key with mode 1, a per-pixel alpha with mode 2; nothing looks at a class or a title', () => {
    const t = setup();
    const base = { x: 0, y: 0, w: 4, h: 4, bits: 0x8000, stride: 16, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [
        { ...base, lid: 1 },
        { ...base, lid: 2, layer: SCENE_LAYERED | 1, alpha: 128 },
        { ...base, lid: 3, layer: SCENE_LAYERED | SCENE_KEY, key: 0x0000ff },
        { ...base, lid: 4, layer: SCENE_LAYERED | SCENE_PREMUL | 1, alpha: 200 },
      ],
      upds: [],
    });
    t.calls.length = 0;
    t.p.present();
    // Track effective GL uniform state at each drawArrays (redundant uniform calls are elided by the GL state cache)
    const state: Record<string, unknown[]> = {};
    const drawn: { mode: number; alpha: unknown }[] = [];
    for (const c of t.calls) {
      if (c[0].startsWith('uniform')) state[(c[1] as { name: string }).name] = c.slice(2);
      else if (c[0] === 'drawArrays') drawn.push({ mode: state.u_mode?.[0] as number, alpha: state.u_alpha?.[0] });
    }
    expect(drawn.map((d) => d.mode)).toEqual([0, 1, 1, 2]);
    // u_alpha is only read in mode 1 & 2, so mode 0 skips uploading it
    expect(drawn.slice(1).map((d) => d.alpha)).toEqual([128 / 255, 1, 200 / 255]);
  });
  it('a GL child of a layered window draws with that window alpha and colour key, after a layered window with other ones', () => {
    const t = setup();
    const base = { x: 0, y: 0, w: 4, h: 4, bits: 0x8000, stride: 16, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [
        { ...base, lid: 1, layer: SCENE_LAYERED | SCENE_KEY | 1, alpha: 64, key: 0x0000ff },
        { ...base, x: 5, y: 10, w: 30, h: 20, lid: 2, layer: SCENE_LAYERED | SCENE_KEY | 1, alpha: 128, key: 0x00ff00 },
      ],
      upds: [],
    });
    const op = (code: number, ...a: number[]): number[] => [(1 << 24) | (a.length << 16) | code, ...a];
    const frame = {
      gen: 1,
      dc: 42,
      payload: new Uint8Array(),
      words: Uint32Array.from([
        ...op(GL_OP_CONTEXT_CREATE),
        ...op(GL_OP_SURFACE, 2, 3, 4, 9, 8, 4, 5, 8, 9, 1),
        ...op(GL_OP_CLEAR, 0x4000),
        ...op(GL_OP_SWAP),
      ]),
    };
    expect(t.p.present()).toBeGreaterThan(0);
    expect(
      t.p.replayGl(
        frame,
        () => {},
        () => {},
      ),
    ).toBe(true);
    expect(t.p.commit()).toBeGreaterThan(0);
    // The uniforms as the shader reads them at each draw (the GL cache elides the unchanged ones): window 1, window 2, then the GL child of window 2.
    const state: Record<string, unknown[]> = {};
    const drawn: { mode: unknown; alpha: unknown; useKey: unknown; key: unknown }[] = [];
    for (const c of t.calls) {
      if (c[0].startsWith('uniform')) state[(c[1] as { name: string }).name] = c.slice(2);
      else if (c[0] === 'drawArrays')
        drawn.push({
          mode: state.u_mode?.[0],
          alpha: state.u_alpha?.[0],
          useKey: state.u_use_key?.[0],
          key: state.u_key,
        });
    }
    expect(drawn.slice(-3)).toEqual([
      { mode: 1, alpha: 64 / 255, useKey: 1, key: [1, 0, 0] },
      { mode: 1, alpha: 128 / 255, useKey: 1, key: [0, 1, 0] },
      { mode: 9, alpha: 128 / 255, useKey: 1, key: [0, 1, 0] },
    ]);
  });
  it('a window with an extended frame draws with mode 3 and its inner box and region box reach the shader; an ordinary window has a region box of its whole size', () => {
    const t = setup();
    const base = { x: 0, y: 0, w: 40, h: 30, bits: 0x8000, stride: 160, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [
        { ...base, lid: 1 },
        { ...base, lid: 2, layer: SCENE_GLASS, inner: [4, 6, 36, 24], region: [2, 3, 38, 28] },
      ],
      upds: [],
    });
    t.calls.length = 0;
    t.p.present();
    const uni = (n: string): unknown[][] =>
      t.calls
        .filter((c) => c[0].startsWith('uniform') && (c[1] as { name: string }).name === n)
        .map((c) => (c as Call).slice(2));
    expect(uni('u_mode')).toEqual([[0], [3]]);
    expect(uni('u_inner')).toEqual([[4, 6, 36, 24]]);
    expect(uni('u_region')).toEqual([
      [0, 0, 40, 30],
      [2, 3, 38, 28],
    ]);
    expect(uni('u_rect')).toEqual([[0, 0, 40, 30]]);
  });
  it('draws a selected opaque window’s frame in z-order, and clears the frame when it closes', () => {
    const t = setup();
    const back: W = { lid: 1, x: 0, y: 0, w: 80, h: 80, bits: 0x8000, stride: 320, fresh: true };
    const settings: W = { lid: 2, x: 20, y: 20, w: 40, h: 40, bits: 0x10000, stride: 160, fresh: true };
    const above: W = { ...settings, lid: 3, x: 30, bits: 0x18000 };
    t.set({ flags: SCENE_FLAG_CHANGED, wins: [back, settings, above], upds: [] });
    t.p.upload(undefined, new Set([settings.lid]));
    t.p.commit();

    const draws = () => {
      let mode: unknown;
      const result = [];
      for (const [name, loc, value, count] of t.calls) {
        if (name === 'uniform1i' && (loc as { name: string }).name === 'u_mode') mode = value;
        if (name === 'drawArrays') result.push([mode, count]);
      }
      return result;
    };
    expect(draws()).toEqual([
      [0, 4],
      [4, 4],
      [0, 4],
    ]);

    t.calls.length = 0;
    t.set({
      flags: SCENE_FLAG_CHANGED,
      wins: [
        { ...back, fresh: false },
        { ...above, fresh: false },
      ],
      upds: [],
    });
    t.p.upload(undefined, new Set());
    t.p.commit();
    expect(names(t.calls).filter((name) => name === 'drawArrays')).toHaveLength(2);
    expect(names(t.calls)).toContain('clear');
    expect(names(t.calls)).not.toContain('texSubImage2D');
  });
  it('a canvas of another size than the screen is resized and the runtime is asked for everything again', () => {
    const t = setup();
    t.set({ flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE, w: 1600, h: 900, wins: [], upds: [] });
    t.p.present();
    expect(t.surface.width).toBe(1600);
    expect(t.surface.height).toBe(900);
    expect(t.api.resyncs).toBe(1);
  });
  it('a lost context draws nothing; a restored one builds the program again, forgets every texture and asks the runtime for everything', () => {
    const t = setup();
    const a: W = { lid: 3, x: 0, y: 0, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true };
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.p.present();
    t.p.setLost(true);
    t.calls.length = 0;
    t.set({
      flags: SCENE_FLAG_CHANGED,
      wins: [{ ...a, fresh: false }],
      upds: [{ lid: 3, x0: 1, y0: 1, x1: 5, y1: 5 }],
    });
    expect(t.p.present()).toBe(0);
    expect(t.calls).toEqual([]);
    const resyncs = t.api.resyncs;
    t.p.setLost(false);
    expect(t.api.resyncs).toBe(resyncs + 1);
    expect(names(t.calls)).toContain('linkProgram');
    t.set({
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [{ ...a, fresh: true }],
      upds: [{ lid: 3, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.calls.length = 0;
    expect(t.p.present()).toBe(1);
    expect(names(t.calls)).toContain('texStorage2D');
    expect(names(t.calls)).toContain('texSubImage2D');
  });
  it('upload() executes texSubImage2D without drawArrays; commit() draws once cleanly inside rAF and coalesces multi-uploads', () => {
    const t = setup();
    const a: W = { lid: 7, x: 0, y: 0, w: 100, h: 50, bits: 0x8000, stride: 400, fresh: true };
    t.set({
      gen: 1,
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [a],
      upds: [{ lid: 7, x0: 0, y0: 0, x1: 100, y1: 50 }],
    });
    t.calls.length = 0;
    expect(t.p.upload()).toBe(1);
    expect(t.p.generation).toBe(1);
    expect(names(t.calls)).toContain('texSubImage2D');
    expect(names(t.calls)).not.toContain('drawArrays');
    expect(t.p.stats.presents).toBe(0);
    // Second upload before commit coalesces into one rAF draw
    t.set({
      gen: 2,
      flags: 0,
      wins: [{ ...a, fresh: false }],
      upds: [{ lid: 7, x0: 10, y0: 10, x1: 30, y1: 20 }],
    });
    t.calls.length = 0;
    expect(t.p.upload()).toBe(1);
    expect(t.p.generation).toBe(2);
    expect(names(t.calls)).toContain('texSubImage2D');
    expect(names(t.calls)).not.toContain('drawArrays');
    // Commit executes drawArrays once
    t.calls.length = 0;
    expect(t.p.commit()).toBe(2);
    expect(names(t.calls).filter((n) => n === 'drawArrays')).toHaveLength(1);
    expect(t.p.stats.presents).toBe(1);
    // Second commit with nothing pending is a no-op
    t.calls.length = 0;
    expect(t.p.commit()).toBe(0);
    expect(t.calls).toEqual([]);
  });
  it('GL state/uniform shadow cache cuts steady-state single-window present to 2 GL calls (texSubImage2D + drawArrays), uses UNPACK_ROW_LENGTH=0 on full-width uploads, and tracks stats.glCalls', () => {
    const t = setup();
    const full: W = { lid: 1, x: 0, y: 0, w: 1920, h: 1080, bits: 0x8000, stride: 1920 * 4, fresh: true };
    t.set({
      gen: 1,
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [full],
      upds: [{ lid: 1, x0: 0, y0: 0, x1: 1920, y1: 1080 }],
    });
    t.calls.length = 0;
    t.p.present();
    // Full-width upload uses UNPACK_ROW_LENGTH=0 (already default 0 -> zero pixelStorei calls)
    expect(names(t.calls)).not.toContain('pixelStorei');
    // First partial-width upload switches UNPACK_ROW_LENGTH to stride/4 (1920)
    t.set({
      gen: 2,
      flags: 0,
      wins: [{ ...full, fresh: false }],
      upds: [{ lid: 1, x0: 10, y0: 20, x1: 210, y1: 120 }],
    });
    t.p.present();
    // Subsequent steady-state partial-width present requires only 2 GL calls: texSubImage2D + drawArrays
    const callsBefore = t.p.stats.glCalls;
    t.calls.length = 0;
    t.set({
      gen: 3,
      flags: 0,
      wins: [{ ...full, fresh: false }],
      upds: [{ lid: 1, x0: 10, y0: 20, x1: 210, y1: 120 }],
    });
    expect(t.p.present()).toBe(1);
    expect(names(t.calls)).toEqual(['texSubImage2D', 'drawArrays']);
    expect(t.p.stats.glCalls - callsBefore).toBe(2);
  });
  it('GPU blitFramebuffer scroll shifts scrolled interior in VRAM before uploading only the exposed edge strip, reuses scratch FBOs/texture, and unbinds FBOs before drawArrays', () => {
    const t = setup();
    const win: W = { lid: 5, x: 100, y: 50, w: 1000, h: 600, bits: 0x8000, stride: 1000 * 4, fresh: true };
    t.set({
      gen: 1,
      flags: SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE,
      wins: [win],
      upds: [{ lid: 5, x0: 0, y0: 0, x1: 1000, y1: 600 }],
    });
    t.p.present();
    // Scroll [10, 20, 970, 580) by (-20, -10) -> src [30, 30, 990, 590), plus exposed 20px right edge strip only
    t.set({
      gen: 2,
      flags: 0,
      wins: [{ ...win, fresh: false }],
      scrolls: [{ lid: 5, x0: 10, y0: 20, x1: 970, y1: 580, dx: -20, dy: -10 }],
      upds: [{ lid: 5, x0: 970, y0: 20, x1: 990, y1: 580 }],
    });
    const parsed = readScene(t.mem, 4096);
    expect(parsed?.scrolls).toEqual([{ lid: 5, x0: 10, y0: 20, x1: 970, y1: 580, dx: -20, dy: -10 }]);
    const bytesBefore = t.p.stats.uploadBytes;
    t.calls.length = 0;
    expect(t.p.present()).toBe(2);
    const blits = t.calls.filter((c) => c[0] === 'blitFramebuffer');
    expect(blits).toHaveLength(2);
    expect(blits[0]?.slice(1, 9)).toEqual([30, 30, 990, 590, 0, 0, 960, 560]);
    expect(blits[1]?.slice(1, 9)).toEqual([0, 0, 960, 560, 10, 20, 970, 580]);
    const n = names(t.calls);
    expect(n.lastIndexOf('blitFramebuffer')).toBeLessThan(n.indexOf('texSubImage2D'));
    expect(n.lastIndexOf('bindFramebuffer')).toBeLessThan(n.indexOf('drawArrays'));
    // Last two bindFramebuffer calls restore READ/DRAW to null before drawArrays
    const binds = t.calls.filter((c) => c[0] === 'bindFramebuffer');
    expect(binds.slice(-2)).toEqual([
      ['bindFramebuffer', 30, null],
      ['bindFramebuffer', 31, null],
    ]);
    // Only the 20x560 exposed strip (44,800 B) was uploaded via texSubImage2D (not the 2.15 MB scrolled interior!)
    expect(t.p.stats.uploadBytes - bytesBefore).toBe(20 * 560 * 4);
    // Second scroll reuses scratch texture + FBOs with zero new allocations
    t.calls.length = 0;
    t.set({
      gen: 3,
      flags: 0,
      wins: [{ ...win, fresh: false }],
      scrolls: [{ lid: 5, x0: 10, y0: 20, x1: 970, y1: 580, dx: -16, dy: 0 }],
      upds: [],
    });
    expect(t.p.present()).toBe(1);
    expect(names(t.calls)).not.toContain('texStorage2D');
    expect(names(t.calls)).not.toContain('createFramebuffer');
    expect(names(t.calls)).not.toContain('texSubImage2D');
    expect(t.calls.filter((c) => c[0] === 'blitFramebuffer')).toHaveLength(2);
    // resync cleans up FBOs + scratch texture
    t.calls.length = 0;
    t.p.resync();
    expect(t.calls.filter((c) => c[0] === 'deleteFramebuffer')).toHaveLength(2);
    expect(t.calls.filter((c) => c[0] === 'deleteTexture')).toHaveLength(1);
  });
});

describe('webgl2Probe (the condition for showing the desktop with WebGL2)', () => {
  const usable = (make: Parameters<typeof webgl2Probe>[0]): boolean => webgl2Probe(make).usable;
  it('asks the platform for a context with a major performance caveat allowed (a software renderer answers a context and is used: the headless Chrome and Firefox of decision 0240 do)', () => {
    const seen: unknown[] = [];
    expect(
      usable(() => ({
        getContext: (_k: string, a?: unknown) => {
          seen.push(a);
          return null;
        },
      })),
    ).toBe(false);
    expect(seen).toEqual([{ failIfMajorPerformanceCaveat: false }]);
  });
  const ctx = (max: number, lose?: () => void): unknown => ({
    MAX_TEXTURE_SIZE: 0x0d33,
    getParameter: (p: number) => (p === 0x0d33 ? max : undefined),
    getExtension: (n: string) => (n === 'WEBGL_lose_context' ? { loseContext: lose ?? (() => {}) } : null),
  });
  it('a context whose largest texture holds the biggest screen: usable, and the scratch context is given up', () => {
    let lost = 0;
    expect(usable(() => ({ getContext: () => ctx(16384, () => lost++) as never }))).toBe(true);
    expect(lost).toBe(1);
  });
  it('no WebGL2, a texture limit below the floor, or a throwing browser: not usable (the desktop is then an error, not a 2D picture)', () => {
    expect(usable(() => ({ getContext: () => null }))).toBe(false);
    expect(usable(() => ({ getContext: () => ctx(GL_MIN_TEXTURE_SIZE - 1) as never }))).toBe(false);
    expect(usable(() => ({ getContext: () => ctx(GL_MIN_TEXTURE_SIZE) as never }))).toBe(true);
    expect(
      usable(() => {
        throw new Error('no OffscreenCanvas');
      }),
    ).toBe(false);
  });
  it('webgl2Probe distinguishes hardware GPUs from CPU software renderers (SwiftShader / llvmpipe)', () => {
    const mk = (renderer: string): unknown => ({
      MAX_TEXTURE_SIZE: 0x0d33,
      RENDERER: 0x1f01,
      getParameter: (p: number) => (p === 0x0d33 ? 16384 : p === 0x9246 ? renderer : 'WebGL'),
      getExtension: (n: string) =>
        n === 'WEBGL_debug_renderer_info'
          ? { UNMASKED_RENDERER_WEBGL: 0x9246 }
          : n === 'WEBGL_lose_context'
            ? { loseContext: () => {} }
            : null,
    });
    expect(
      webgl2Probe(() => ({
        getContext: () => mk('ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 Direct3D11 vs_5_0 ps_5_0)') as never,
      })),
    ).toMatchObject({ usable: true, software: false });
    expect(
      webgl2Probe(() => ({
        getContext: () => mk('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))') as never,
      })),
    ).toMatchObject({ usable: true, software: true });
    expect(webgl2Probe(() => ({ getContext: () => mk('llvmpipe (LLVM 19.1.0, 256 bits)') as never }))).toMatchObject({
      usable: true,
      software: true,
    });
  });
  it('a failure to give up the scratch context (loseContext throws) does not change a largest texture that holds the biggest screen', () => {
    const r = webgl2Probe(() => ({
      getContext: () =>
        ctx(16384, () => {
          throw new Error('context already lost');
        }) as never,
    }));
    expect(r).toMatchObject({ context: true, usable: true, maxTexture: 16384 });
  });
  it('a context that cannot be read is not usable, says so, and still gives up the scratch context', () => {
    let lost = 0;
    const r = webgl2Probe(() => ({
      getContext: () =>
        ({
          getParameter: () => {
            throw new Error('GL_INVALID_ENUM');
          },
          getExtension: (n: string) => (n === 'WEBGL_lose_context' ? { loseContext: () => lost++ } : null),
        }) as never,
    }));
    expect(r).toMatchObject({ context: true, usable: false, maxTexture: null });
    expect(r.reason).toContain('could not be read');
    expect(r.reason).toContain('GL_INVALID_ENUM');
    expect(lost).toBe(1);
  });
  it('a largest texture under the floor is not usable, and the detail names the value that was measured', () => {
    expect(webgl2Probe(() => ({ getContext: () => ctx(4096) as never }))).toMatchObject({
      context: true,
      usable: false,
      maxTexture: 4096,
      reason: 'largest texture 4096 texels',
    });
  });
  it('a refused context says so with the status the browser gave, and a request that throws says that it threw', () => {
    const refused = webgl2Probe(() => {
      let listener: ((ev: Event) => void) | undefined;
      return {
        addEventListener: (_t: string, fn: (ev: Event) => void) => {
          listener = fn;
        },
        getContext: () => {
          listener?.({ statusMessage: 'GPU process was killed' } as unknown as Event);
          return null;
        },
      };
    });
    expect(refused).toMatchObject({ context: false, usable: false, maxTexture: null });
    expect(refused.reason).toBe('getContext returned null (statusMessage: GPU process was killed)');
    expect(webgl2Probe(() => ({ getContext: () => null })).reason).toBe('getContext returned null');
    expect(
      webgl2Probe(() => {
        throw new Error('no canvas');
      }),
    ).toMatchObject({ context: null, usable: false });
    expect(
      webgl2Probe(() => {
        throw new Error('no canvas');
      }).reason,
    ).toContain('threw: Error: no canvas');
  });
  it('asks with the attributes it is given: the probe default allows a software renderer, and an empty set asks for the defaults', () => {
    const seen: unknown[] = [];
    const surface = {
      getContext: (_k: string, a?: unknown) => {
        seen.push(a);
        return null;
      },
    };
    webgl2Probe(() => surface);
    webgl2Probe(() => surface, {});
    expect(seen).toEqual([{ failIfMajorPerformanceCaveat: false }, {}]);
  });
});
