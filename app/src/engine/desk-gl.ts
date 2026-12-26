// Decision 0240 (gpu1): the desktop is shown by WebGL2 from the runtime's scene description. There is no other way to show it: a canvas that gives no usable WebGL2 is an error (render-worker.ts makeDeskPresenter), not a fallback.
// The runtime (lift/runtime/ss_desk.c, ss_desk_scene) does not compose: it describes the scene - the windows bottom to top with the origin on the picture, the surface (address, stride, size), the layering - and the rectangles of
// the surfaces that were written since the last call. This file keeps one texture per window the runtime names and does exactly what the description says: texSubImage2D of each written rectangle straight from the engine's linear
// memory (UNPACK_ROW_LENGTH = the surface's stride; no JS copy and no conversion: the surface is B, G, R, X and the fragment shader reorders the bytes), then draws the windows as quads in the order given: only the rectangles that were written are drawn again (a scissor box each; the canvas keeps the rest of its picture), and an arrangement change draws the whole screen. It knows nothing about
// window classes: the engine worker marks the windows that get a frame (contrastFrame), and nothing else is decided here. Moving, restacking or hiding a window uploads no pixel.
import type { DeskPresentStats, DeskState } from './desk.ts';
import { GlBridge, type GlFrame, type GlRecord } from './gl-bridge.ts';
import type { GlRecovery } from './gl-recovery.ts';

export const SCENE_MAGIC = 0x4e454353; // bytes 'S' 'C' 'E' 'N'
export const SCENE_VERSION = 3;
export const SCENE_MAX_WINDOWS = 64;
export const SCENE_MAX_UPDATES = 64;
export const SCENE_MAX_SCROLLS = 16;
export const SCENE_HEADER_BYTES = 64; // 16 words: magic, version, width, height, gen, n_windows, n_updates, flags, background, n_scrolls, reserved[6]
export const SCENE_WIN_BYTES = 80; // 20 words: lid, x, y, w, h, bits, stride, layer, alpha, key, fresh, detached lid, gx0, gy0, gx1, gy1, cl, ct, cr, cb
export const SCENE_UPD_BYTES = 20; // 5 words: lid, x0, y0, x1, y1
export const SCENE_SCROLL_BYTES = 28; // 7 words: lid, x0, y0, x1, y1, dx, dy
export const SCENE_FLAG_WHOLE = 1;
export const SCENE_FLAG_CHANGED = 2;
export const SCENE_LAYERED = 8;
export const SCENE_ALPHA = 1;
export const SCENE_KEY = 2;
export const SCENE_PREMUL = 4;
export const SCENE_GLASS = 16;
export const SCENE_HOSTED = 32;

export interface SceneWin {
  lid: number;
  x: number;
  y: number;
  w: number;
  h: number;
  bits: number;
  stride: number;
  layer: number;
  alpha: number;
  key: number;
  fresh: boolean;
  detachedLid: number;
  gx0: number;
  gy0: number;
  gx1: number;
  gy1: number;
  cl: number;
  ct: number;
  cr: number;
  cb: number;
  contrastFrame?: boolean;
}
export interface SceneUpd {
  lid: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface SceneScroll {
  lid: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  dx: number;
  dy: number;
}
export interface SceneState {
  width: number;
  height: number;
  gen: number;
  flags: number;
  background: number;
  windows: SceneWin[];
  updates: SceneUpd[];
  scrolls: SceneScroll[];
}

export function readScene(buffer: ArrayBufferLike, ptr: number, framedLids?: ReadonlySet<number>): SceneState | null {
  const base = ptr >>> 0;
  if (base === 0) return null;
  const baseBytes = SCENE_HEADER_BYTES + SCENE_MAX_WINDOWS * SCENE_WIN_BYTES + SCENE_MAX_UPDATES * SCENE_UPD_BYTES;
  const dv = new DataView(buffer, base, baseBytes);
  if (dv.getUint32(0, true) !== SCENE_MAGIC || dv.getUint32(4, true) !== SCENE_VERSION) return null;
  const nw = Math.min(dv.getUint32(20, true), SCENE_MAX_WINDOWS),
    nu = Math.min(dv.getUint32(24, true), SCENE_MAX_UPDATES),
    ns = Math.min(dv.getUint32(36, true), SCENE_MAX_SCROLLS);
  const windows: SceneWin[] = [];
  for (let i = 0; i < nw; i++) {
    const b = SCENE_HEADER_BYTES + i * SCENE_WIN_BYTES;
    const lid = dv.getUint32(b, true);
    const win: SceneWin = {
      lid,
      x: dv.getInt32(b + 4, true),
      y: dv.getInt32(b + 8, true),
      w: dv.getUint32(b + 12, true),
      h: dv.getUint32(b + 16, true),
      bits: dv.getUint32(b + 20, true),
      stride: dv.getUint32(b + 24, true),
      layer: dv.getUint32(b + 28, true),
      alpha: dv.getUint32(b + 32, true),
      key: dv.getUint32(b + 36, true),
      fresh: dv.getUint32(b + 40, true) !== 0,
      detachedLid: dv.getUint32(b + 44, true),
      gx0: dv.getInt32(b + 48, true),
      gy0: dv.getInt32(b + 52, true),
      gx1: dv.getInt32(b + 56, true),
      gy1: dv.getInt32(b + 60, true),
      cl: dv.getInt32(b + 64, true),
      ct: dv.getInt32(b + 68, true),
      cr: dv.getInt32(b + 72, true),
      cb: dv.getInt32(b + 76, true),
    };
    if (framedLids?.has(lid)) win.contrastFrame = true;
    windows.push(win);
  }
  const updates: SceneUpd[] = [];
  const ub = SCENE_HEADER_BYTES + SCENE_MAX_WINDOWS * SCENE_WIN_BYTES;
  for (let i = 0; i < nu; i++) {
    const b = ub + i * SCENE_UPD_BYTES;
    updates.push({
      lid: dv.getUint32(b, true),
      x0: dv.getInt32(b + 4, true),
      y0: dv.getInt32(b + 8, true),
      x1: dv.getInt32(b + 12, true),
      y1: dv.getInt32(b + 16, true),
    });
  }
  const scrolls: SceneScroll[] = [];
  if (ns > 0 && base + baseBytes + ns * SCENE_SCROLL_BYTES <= buffer.byteLength) {
    const sdv = new DataView(buffer, base + baseBytes, ns * SCENE_SCROLL_BYTES);
    for (let i = 0; i < ns; i++) {
      const b = i * SCENE_SCROLL_BYTES;
      scrolls.push({
        lid: sdv.getUint32(b, true),
        x0: sdv.getInt32(b + 4, true),
        y0: sdv.getInt32(b + 8, true),
        x1: sdv.getInt32(b + 12, true),
        y1: sdv.getInt32(b + 16, true),
        dx: sdv.getInt32(b + 20, true),
        dy: sdv.getInt32(b + 24, true),
      });
    }
  }
  return {
    width: dv.getUint32(8, true),
    height: dv.getUint32(12, true),
    gen: dv.getUint32(16, true),
    flags: dv.getUint32(28, true),
    background: dv.getUint32(32, true),
    windows,
    updates,
    scrolls,
  };
}

/** Same frozen surfaces and update records, in the coordinate space of one browser canvas. */
export function projectScene(sc: SceneState, lid: number): SceneState | null {
  let windows: SceneWin[],
    width = sc.width,
    height = sc.height;
  if (lid === 0) {
    if (!sc.windows.some((w) => (w.layer & SCENE_HOSTED) !== 0)) return sc;
    windows = sc.windows.filter((w) => (w.layer & SCENE_HOSTED) === 0);
  } else {
    const root = sc.windows.find((w) => w.lid === lid && w.detachedLid === lid);
    if (!root) return null;
    width = root.w;
    height = root.h;
    windows = sc.windows.filter((w) => w.detachedLid === lid).map((w) => ({ ...w, x: w.x - root.x, y: w.y - root.y }));
  }
  const lids = new Set(windows.map((w) => w.lid));
  return {
    ...sc,
    width,
    height,
    windows,
    updates: sc.updates.filter((u) => lids.has(u.lid)),
    scrolls: sc.scrolls.filter((s) => lids.has(s.lid)),
  };
}

/** the generation of the scene at `ptr` (the header's gen word); see deskGen (desk.ts) */
export function sceneGen(buffer: ArrayBufferLike, ptr: number): number {
  return new DataView(buffer, ptr >>> 0, SCENE_HEADER_BYTES).getUint32(16, true);
}

/** Only a layout change can bring a new top-level window into the scene. */
export function sceneLayoutLids(buffer: ArrayBufferLike, ptr: number): number[] | null {
  const header = new DataView(buffer, ptr >>> 0, SCENE_HEADER_BYTES);
  if (!(header.getUint32(28, true) & (SCENE_FLAG_WHOLE | SCENE_FLAG_CHANGED))) return null;
  const count = Math.min(header.getUint32(20, true), SCENE_MAX_WINDOWS);
  const wins = new DataView(buffer, (ptr >>> 0) + SCENE_HEADER_BYTES, count * SCENE_WIN_BYTES);
  return Array.from({ length: count }, (_, i) => wins.getUint32(i * SCENE_WIN_BYTES, true));
}

/** the part of the engine's exports the GL presenter uses (on top of the compositor's resync / describe) */
export interface SceneApi {
  /** ss_desk_scene(): the address of the description */
  scene(): number;
  /** ss_desk_scene_mode(on) */
  sceneMode(on: number): void;
  resync(): void;
  describe(): string;
}

// The backing canvas uses device pixels, independent of its CSS size. The outline replaces the guest bevel.
const FRAME_PX = 2;
const VERT = `#version 300 es
uniform vec4 u_rect;
uniform vec2 u_screen;
out vec2 v_uv;
out vec2 v_px;
void main() {
  vec2 p = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  v_uv = p;
  v_px = p * u_rect.zw;
  vec2 px = u_rect.xy + v_px;
  gl_Position = vec4(px.x / u_screen.x * 2.0 - 1.0, 1.0 - px.y / u_screen.y * 2.0, 0.0, 1.0);
}`;
// mode 0: an ordinary window, opaque (the surface is B, G, R, X: the fourth byte is not an alpha); mode 3: a window with an extended frame (decision 0244): opaque inside the inner box, a premultiplied ARGB over what is below outside it;
// mode 1: LWA_ALPHA / UpdateLayeredWindow's constant alpha and LWA_COLORKEY; mode 2: UpdateLayeredWindow with a per-pixel alpha
// (Src = Src * SCA, Dst = Src + (1 - Src.A) * Dst, which is blendFunc(ONE, ONE_MINUS_SRC_ALPHA) on the scaled source)
// mode 4: opaque surface with a FRAME_PX device px frame on its four sides (a selected Settings window, see the worker)
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform int u_mode;
uniform vec4 u_rect;
uniform float u_alpha;
uniform int u_use_key;
uniform vec3 u_key;
uniform vec4 u_inner;
uniform vec4 u_region;
in vec2 v_uv;
in vec2 v_px;
out vec4 o;
void main() {
  vec2 p = floor(v_px);
  if (p.x < u_region.x || p.y < u_region.y || p.x >= u_region.z || p.y >= u_region.w) discard;
  int mode = u_mode & 7;
  bool fromGl = u_mode >= 8;
  if (mode == 4) {
    vec2 edge = min(p, u_rect.zw - 1.0 - p);
    if (min(edge.x, edge.y) < ${FRAME_PX}.0) { o = vec4(vec3(0.04), 1.0); return; }
  }
  vec4 t = texture(u_tex, fromGl ? vec2(v_uv.x, 1.0 - v_uv.y) : v_uv);
  vec3 c = fromGl ? t.rgb : t.bgr;
  if (mode == 0 || mode == 4) { o = vec4(c, 1.0); return; }
  if (mode == 3) {
    if (p.x >= u_inner.x && p.y >= u_inner.y && p.x < u_inner.z && p.y < u_inner.w) { o = vec4(c, 1.0); return; }
    o = vec4(c, t.a);
    return;
  }
  if (mode == 1) {
    if (u_use_key != 0 && all(lessThan(abs(c - u_key), vec3(0.5 / 255.0)))) discard;
    o = vec4(c * u_alpha, u_alpha);
    return;
  }
  o = vec4(c * u_alpha, t.a * u_alpha);
}`;

/**
 * The condition for showing the desktop with WebGL2, decided by a scratch canvas before the desktop canvas is touched. The context is asked for with a major performance caveat allowed (`failIfMajorPerformanceCaveat: false`):
 * a software renderer (SwiftShader, llvmpipe) gives a WebGL2 context too, and it is used with partial scissor redraw (SOFTWARE_GL_RE). MEASURED: the headless Chrome 156 (SwiftShader) answers with a context whose largest texture is 8192; Firefox 158 (llvmpipe) answered with a context in decision 0240.
 * Its largest texture is at least GL_MIN_TEXTURE_SIZE (a window's surface is a texture; the guest's screen can be up to 8K: 7680 wide, and the main form is a few pixels larger than the screen). A platform that fails this is an error, not a 2D picture.
 * The platform decides; no person, URL or setting does.
 */
export const GL_MIN_TEXTURE_SIZE = 8192;
/** asked for by default: a software renderer (SwiftShader, llvmpipe) answers with a context too, and it is used with partial redraw (SOFTWARE_GL_RE) */
const PROBE_ATTRS: WebGLContextAttributes = { failIfMajorPerformanceCaveat: false };
const SOFTWARE_GL_RE = /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render|lavapipe/i;

/** the part of a canvas or an OffscreenCanvas the probe asks for a WebGL2 context */
export interface GlProbeSurface {
  getContext(kind: 'webgl2', attrs?: WebGLContextAttributes): Gl | null;
  addEventListener?(type: 'webglcontextcreationerror', listener: (ev: Event) => void): void;
}
/** the answer of one probe. `context`: true, a context was given; false, the request gave null; null, the request threw */
export interface GlProbe {
  context: boolean | null;
  usable: boolean;
  software: boolean;
  /** the largest texture the context reports, or null when it was not read */
  maxTexture: number | null;
  /** what decided it, for the feature report: the status of a refused context, the texture limit read, or the exception */
  reason: string;
}

/** Asks one surface for a WebGL2 context and reads its largest texture. The context is released at the end, whatever the answer: a failure to release it never changes the answer. */
export function webgl2Probe(make: () => GlProbeSurface, attrs: WebGLContextAttributes = PROBE_ATTRS): GlProbe {
  let gl: Gl | null;
  let status = '';
  try {
    const surface = make();
    surface.addEventListener?.('webglcontextcreationerror', (ev) => {
      const s = (ev as { statusMessage?: unknown }).statusMessage;
      status = typeof s === 'string' ? s : '';
    });
    gl = surface.getContext('webgl2', attrs);
  } catch (e) {
    return {
      context: null,
      usable: false,
      software: false,
      maxTexture: null,
      reason: `the request for a WebGL2 context threw: ${String(e)}`,
    };
  }
  if (!gl) {
    return {
      context: false,
      usable: false,
      software: false,
      maxTexture: null,
      reason: status ? `getContext returned null (statusMessage: ${status})` : 'getContext returned null',
    };
  }
  let maxTexture: number | null = null;
  let renderer = '';
  let readError = '';
  try {
    maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_RENDERER_WEBGL?: number } | null;
      if (dbg && typeof dbg.UNMASKED_RENDERER_WEBGL === 'number') {
        const u = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        if (typeof u === 'string') renderer = u;
      }
      if (!renderer && typeof gl.RENDERER === 'number') {
        const r = gl.getParameter(gl.RENDERER);
        if (typeof r === 'string') renderer = r;
      }
    } catch {
      /* the renderer name is best-effort */
    }
  } catch (e) {
    readError = String(e);
  }
  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    /* the probe is over and its answer is already read */
  }
  const usable = maxTexture !== null && maxTexture >= GL_MIN_TEXTURE_SIZE;
  return {
    context: true,
    usable,
    software: SOFTWARE_GL_RE.test(renderer),
    maxTexture,
    reason: readError !== '' ? `the context could not be read: ${readError}` : `largest texture ${maxTexture} texels`,
  };
}

/** the part of the WebGL2 API this file calls: WebGL2RenderingContext satisfies it; a test passes a recorder */
export type Gl = WebGL2RenderingContext;
export interface GlSurface {
  width: number;
  height: number;
  getContext(kind: 'webgl2', attrs?: WebGLContextAttributes): Gl | null;
}
export interface GlDeskOptions {
  /** Only enable preserveDrawingBuffer + scissor partial redraw on CPU software GL (SwiftShader/llvmpipe); real GPUs use zero-copy swapchain flip (preserveDrawingBuffer: false). */
  partialScissor?: boolean;
}

interface Tex {
  tex: WebGLTexture;
  w: number;
  h: number;
}
interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** more written rectangles than this in one present (software GL path only) are drawn as their bounding box */
const MERGE_ABOVE = 8;

/** the written rectangles on the screen, clipped to it and without the empty ones */
function screenRects(list: Rect[], w: number, h: number): Rect[] {
  const out = list
    .map((r) => ({ x0: Math.max(0, r.x0), y0: Math.max(0, r.y0), x1: Math.min(w, r.x1), y1: Math.min(h, r.y1) }))
    .filter((r) => r.x0 < r.x1 && r.y0 < r.y1);
  if (out.length <= MERGE_ABOVE) return out;
  return [
    out.reduce((b, r) => ({
      x0: Math.min(b.x0, r.x0),
      y0: Math.min(b.y0, r.y0),
      x1: Math.max(b.x1, r.x1),
      y1: Math.max(b.y1, r.y1),
    })),
  ];
}

export class GlDeskPresenter {
  private pluginGl: GlBridge | null = null;
  /** The window missed a batch: its GL is off for the rest of the session, and the desk is still presented. */
  private glUnavailable = false;
  readonly stats: DeskPresentStats & {
    drawMs: number;
    uploads: number;
    draws: number;
    texAllocs: number;
    uploadBytes: number;
    drawPixels: number;
    glCalls: number;
  } = {
    presents: 0,
    rects: 0,
    pixels: 0,
    composeMs: 0,
    putMs: 0,
    whole: 0,
    drawMs: 0,
    uploads: 0,
    draws: 0,
    texAllocs: 0,
    uploadBytes: 0,
    drawPixels: 0,
    glCalls: 0,
  };
  lastState: DeskState | null = null;
  private gl: Gl;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private texs = new Map<number, Tex>();
  private readFbo: WebGLFramebuffer | null = null;
  private drawFbo: WebGLFramebuffer | null = null;
  private scrollScratch: Tex | null = null;
  private readonly liveSet = new Set<number>();
  private readonly winByLid = new Map<number, SceneWin>();
  private readonly writtenRects: Rect[] = [];
  private readonly fullUploadLids = new Set<number>();
  private lastGen = -1;
  private lastW = -1;
  private lastH = -1;
  private blendOn = true;
  private boundTex: WebGLTexture | null = null;
  private unpackRow = 0;
  private clearBg = -1;
  private uMode = -1;
  private uRect0 = Number.NaN;
  private uRect1 = Number.NaN;
  private uRect2 = Number.NaN;
  private uRect3 = Number.NaN;
  private uInner0 = Number.NaN;
  private uInner1 = Number.NaN;
  private uInner2 = Number.NaN;
  private uInner3 = Number.NaN;
  private uReg0 = Number.NaN;
  private uReg1 = Number.NaN;
  private uReg2 = Number.NaN;
  private uReg3 = Number.NaN;
  private uAlpha = Number.NaN;
  private uUseKey = -1;
  private uKey = -1;
  private scene: SceneState | null = null;
  private pending: { sc: SceneState; whole: boolean; rects: Rect[]; count: number } | null = null;
  private heap: { buffer: ArrayBufferLike; u8: Uint8Array } | null = null;
  private needDraw = true;
  private lost = false;
  private readonly partialScissor: boolean;
  private readonly surface: GlSurface;
  private readonly api: SceneApi;
  private readonly memory: () => ArrayBufferLike | null;
  private readonly now: () => number;

  constructor(
    surface: GlSurface,
    api: SceneApi,
    memory: () => ArrayBufferLike | null,
    now: () => number = () => performance.now(),
    opts?: GlDeskOptions,
  ) {
    this.surface = surface;
    this.api = api;
    this.memory = memory;
    this.now = now;
    this.partialScissor = opts?.partialScissor === true;
    // Real GPUs: preserveDrawingBuffer: false enables zero-copy swapchain flip; each changed frame draws visible window quads once from GPU textures.
    // Software GL (SwiftShader/llvmpipe): preserveDrawingBuffer: true + scissor dirty rects avoids full-4K CPU fill.
    const gl = surface.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: this.partialScissor,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('no webgl2 context for the desktop canvas');
    this.gl = gl;
    this.build();
    api.sceneMode(1);
  }

  private resetGlStateCache(): void {
    this.lastW = -1;
    this.lastH = -1;
    this.boundTex = null;
    this.unpackRow = 0;
    this.clearBg = -1;
    this.uMode = -1;
    this.uRect0 = this.uRect1 = this.uRect2 = this.uRect3 = Number.NaN;
    this.uInner0 = this.uInner1 = this.uInner2 = this.uInner3 = Number.NaN;
    this.uReg0 = this.uReg1 = this.uReg2 = this.uReg3 = Number.NaN;
    this.uAlpha = Number.NaN;
    this.uUseKey = -1;
    this.uKey = -1;
  }

  private build(): void {
    const gl = this.gl;
    this.resetGlStateCache();
    const sh = (kind: number, src: string): WebGLShader => {
      const s = gl.createShader(kind) as WebGLShader;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`desktop shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram() as WebGLProgram;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`desktop program: ${gl.getProgramInfoLog(p)}`);
    for (const n of ['u_rect', 'u_screen', 'u_tex', 'u_mode', 'u_alpha', 'u_use_key', 'u_key', 'u_inner', 'u_region'])
      this.loc[n] = gl.getUniformLocation(p, n);
    gl.useProgram(p);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.loc.u_tex as WebGLUniformLocation, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.DITHER);
    gl.enable(gl.BLEND);
    this.blendOn = true;
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  private bindTex(tex: WebGLTexture): void {
    if (this.boundTex !== tex) {
      this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
      this.boundTex = tex;
      this.stats.glCalls++;
    }
  }

  get generation(): number {
    return this.lastGen;
  }

  /** the canvas lost its context or got it back empty: every texture is made again and uploaded in full at the next present */
  resync(): void {
    if (this.readFbo) {
      this.gl.deleteFramebuffer(this.readFbo);
      this.readFbo = null;
    }
    if (this.drawFbo) {
      this.gl.deleteFramebuffer(this.drawFbo);
      this.drawFbo = null;
    }
    if (this.scrollScratch) {
      this.gl.deleteTexture(this.scrollScratch.tex);
      this.scrollScratch = null;
    }
    this.texs.clear();
    this.pending = null;
    this.boundTex = null;
    this.lastW = -1;
    this.lastH = -1;
    this.needDraw = true;
    this.api.resync();
  }
  setLost(lost: boolean): void {
    this.lost = lost;
    this.pending = null;
    if (lost) this.pluginGl = null;
    if (!lost) {
      this.readFbo = null;
      this.drawFbo = null;
      this.scrollScratch = null;
      this.gl = this.surface.getContext('webgl2') as Gl;
      this.build();
      this.texs.clear();
      this.resync();
    }
  }

  private u8(): Uint8Array {
    const buf = this.memory() as ArrayBufferLike;
    if (!this.heap || this.heap.buffer !== buf) this.heap = { buffer: buf, u8: new Uint8Array(buf) };
    return this.heap.u8;
  }

  /** Shifts scrolled window rectangles purely in GPU VRAM via a reusable scratch texture + two blitFramebuffer passes (spec-compliant: avoids overlapping self-blit feedback loops). */
  private applyScrolls(sc: SceneState, byLid: Map<number, SceneWin>, whole: boolean, written: Rect[]): void {
    const gl = this.gl;
    if (!this.readFbo) {
      this.readFbo = gl.createFramebuffer();
      this.stats.glCalls++;
    }
    if (!this.drawFbo) {
      this.drawFbo = gl.createFramebuffer();
      this.stats.glCalls++;
    }
    if (!this.readFbo || !this.drawFbo) return;
    let blitted = false;
    for (const s of sc.scrolls) {
      const w = byLid.get(s.lid),
        t = this.texs.get(s.lid);
      if (!w || !t || w.fresh) continue;
      const cw = s.x1 - s.x0,
        ch = s.y1 - s.y0;
      const sx0 = s.x0 - s.dx,
        sy0 = s.y0 - s.dy,
        sx1 = s.x1 - s.dx,
        sy1 = s.y1 - s.dy;
      if (cw <= 0 || ch <= 0 || s.x0 < 0 || s.y0 < 0 || s.x1 > t.w || s.y1 > t.h) continue;
      if (sx0 < 0 || sy0 < 0 || sx1 > t.w || sy1 > t.h) continue;
      if (!this.scrollScratch || this.scrollScratch.w < cw || this.scrollScratch.h < ch) {
        const sw = Math.max(this.scrollScratch?.w ?? 0, cw);
        const sh = Math.max(this.scrollScratch?.h ?? 0, ch);
        if (this.scrollScratch) {
          gl.deleteTexture(this.scrollScratch.tex);
          this.stats.glCalls++;
          if (this.boundTex === this.scrollScratch.tex) this.boundTex = null;
        }
        const stex = gl.createTexture() as WebGLTexture;
        this.stats.glCalls++;
        this.bindTex(stex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, sw, sh);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.stats.glCalls += 5;
        this.scrollScratch = { tex: stex, w: sw, h: sh };
        this.stats.texAllocs++;
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.readFbo);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.drawFbo);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.scrollScratch.tex, 0);
      gl.blitFramebuffer(sx0, sy0, sx1, sy1, 0, 0, cw, ch, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.scrollScratch.tex, 0);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      gl.blitFramebuffer(0, 0, cw, ch, s.x0, s.y0, s.x1, s.y1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      this.stats.glCalls += 8;
      blitted = true;
      if (!whole) written.push({ x0: w.x + s.x0, y0: w.y + s.y0, x1: w.x + s.x1, y1: w.y + s.y1 });
    }
    if (blitted) {
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      this.stats.glCalls += 4;
    }
  }

  /** Phase 1 (immediate on frame arrival): reads the scene, syncs window textures, applies GPU-side scroll blits, uploads dirty rects via texSubImage2D, and queues the scene for rAF-aligned commit(). */
  upload(snapshot?: SceneState, framedLids?: ReadonlySet<number>): number {
    if (!this.memory() || this.lost) return 0;
    const t0 = this.now();
    const ptr = this.api.scene();
    const raw = snapshot ?? readScene(this.memory() as ArrayBufferLike, ptr, framedLids);
    const sc = raw && (snapshot ? raw : projectScene(raw, 0));
    const t1 = this.now();
    this.stats.composeMs += t1 - t0;
    if (!sc) return 0;
    if (this.surface.width !== sc.width || this.surface.height !== sc.height) {
      this.surface.width = sc.width;
      this.surface.height = sc.height;
      this.lastW = -1;
      this.lastH = -1;
      this.needDraw = true;
      if (!snapshot) this.api.resync();
    }
    const changed = (sc.flags & (SCENE_FLAG_CHANGED | SCENE_FLAG_WHOLE)) !== 0;
    if (sc.updates.length === 0 && sc.scrolls.length === 0 && !changed && !this.needDraw) return 0;
    const whole = !this.partialScissor || this.needDraw || changed || this.arrangementChanged(sc);
    const gl = this.gl;
    const live = this.liveSet;
    live.clear();
    const fullUpload = this.fullUploadLids;
    fullUpload.clear();
    for (const w of sc.windows) live.add(w.lid);
    for (const [lid, t] of this.texs)
      if (!live.has(lid)) {
        gl.deleteTexture(t.tex);
        this.stats.glCalls++;
        if (this.boundTex === t.tex) this.boundTex = null;
        this.texs.delete(lid);
      }
    for (const w of sc.windows) {
      const have = this.texs.get(w.lid);
      if (!have || have.w !== w.w || have.h !== w.h || w.fresh) {
        if (have) {
          gl.deleteTexture(have.tex);
          this.stats.glCalls++;
          if (this.boundTex === have.tex) this.boundTex = null;
        }
        const tex = gl.createTexture() as WebGLTexture;
        this.stats.glCalls++;
        this.bindTex(tex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w.w, w.h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.stats.glCalls += 5;
        this.texs.set(w.lid, { tex, w: w.w, h: w.h });
        this.stats.texAllocs++;
        // A surface can enter this projection without being new to the runtime. Seed the texture
        // from the final snapshot (so neither scrolling nor earlier deltas apply to this texture).
        if (
          !w.fresh ||
          !sc.updates.some((u) => u.lid === w.lid && u.x0 === 0 && u.y0 === 0 && u.x1 === w.w && u.y1 === w.h)
        )
          fullUpload.add(w.lid);
      }
    }
    const heap = this.u8();
    let px = 0;
    const byLid = this.winByLid;
    byLid.clear();
    for (const w of sc.windows) byLid.set(w.lid, w);
    const written = this.writtenRects;
    written.length = 0;
    if (sc.scrolls.length > 0)
      this.applyScrolls(
        fullUpload.size ? { ...sc, scrolls: sc.scrolls.filter((s) => !fullUpload.has(s.lid)) } : sc,
        byLid,
        whole,
        written,
      );
    const updates = fullUpload.size ? sc.updates.filter((u) => !fullUpload.has(u.lid)) : sc.updates;
    for (const lid of fullUpload) {
      const w = byLid.get(lid)!;
      updates.push({ lid, x0: 0, y0: 0, x1: w.w, y1: w.h });
    }
    for (const u of updates) {
      const w = byLid.get(u.lid),
        t = this.texs.get(u.lid);
      if (!w || !t) continue;
      const cw = u.x1 - u.x0,
        ch = u.y1 - u.y0;
      if (cw <= 0 || ch <= 0) continue;
      this.bindTex(t.tex);
      const stridePx = w.stride >> 2;
      const row = cw === stridePx ? 0 : stridePx;
      if (row !== this.unpackRow) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, row);
        this.unpackRow = row;
        this.stats.glCalls++;
      }
      const off = w.bits + u.y0 * w.stride + u.x0 * 4;
      const bytes = (ch - 1) * w.stride + cw * 4;
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        u.x0,
        u.y0,
        cw,
        ch,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        heap.subarray(off, off + bytes),
        0,
      );
      this.stats.glCalls++;
      px += cw * ch;
      this.stats.uploads++;
      this.stats.uploadBytes += cw * ch * 4;
      if (!whole) written.push({ x0: w.x + u.x0, y0: w.y + u.y0, x1: w.x + u.x1, y1: w.y + u.y1 });
    }
    const t2 = this.now();
    this.stats.rects += sc.updates.length;
    this.stats.pixels += px;
    if ((sc.flags & SCENE_FLAG_WHOLE) !== 0) this.stats.whole++;
    this.stats.putMs += t2 - t1;
    this.lastGen = sc.gen;
    const count = Math.max(1, sc.updates.length + sc.scrolls.length);
    if (this.pending === null) {
      this.pending = { sc, whole, rects: whole ? [] : written.slice(), count };
    } else {
      this.pending.sc = sc;
      this.pending.whole = this.pending.whole || whole;
      if (!this.pending.whole) for (const r of written) this.pending.rects.push(r);
      this.pending.count += count;
    }
    return count;
  }

  /** Phase 2 (inside requestAnimationFrame): draws the uploaded scene quads onto the WebGL drawing buffer so swapchain presentation stays vsync-aligned and tear-free. */
  commit(): number {
    if (this.lost || !this.pending) return 0;
    const p = this.pending;
    this.pending = null;
    const t2 = this.now();
    this.stats.drawPixels += this.draw(p.sc, p.whole ? null : screenRects(p.rects, p.sc.width, p.sc.height));
    const t3 = this.now();
    this.scene = p.sc;
    this.needDraw = false;
    this.stats.presents++;
    this.stats.drawMs += t3 - t2;
    return p.count;
  }

  present(): number {
    return this.upload() > 0 ? this.commit() : 0;
  }

  /** Bring up a restored or newly attached canvas even when the guest is idle. */
  syncGl(recovery: GlRecovery, report: (message: string) => void, lost: () => void): boolean {
    if (this.pluginGl || !recovery.gen) return false;
    return this.runGl(report, lost, (bridge) => recovery.restore(bridge));
  }

  /** Replay outside the GDI scene gate. The next commit samples the swapped GPU front buffers. */
  replayGl(
    frame: GlFrame,
    report: (message: string) => void,
    lost: () => void,
    records?: GlRecord[],
    reply?: import('./gl-bridge.ts').GlReply,
  ): boolean {
    return this.runGl(report, lost, (bridge) => {
      bridge.replay(
        frame,
        records,
        reply &&
          ((result) => {
            if (!this.gl.isContextLost()) reply?.(result);
          }),
      );
    });
  }

  private runGl(report: (message: string) => void, lost: () => void, run: (bridge: GlBridge) => void): boolean {
    if (this.glUnavailable || this.pluginContextLost()) return false;
    try {
      this.pluginGl ??= new GlBridge(this.gl, undefined, report);
      run(this.pluginGl);
      if (this.pluginContextLost()) return false;
      return this.redrawGl();
    } catch (e) {
      if (this.pluginContextLost()) return false;
      this.glUnavailable = true;
      report(String(e));
      lost();
      return this.stopGl();
    }
  }

  private pluginContextLost(): boolean {
    if (this.lost) return true;
    if (!this.gl.isContextLost()) return false;
    // Loss can be observed by WebGL before the worker receives the context-loss event.
    this.pluginGl = null;
    return true;
  }

  stopGl(): boolean {
    this.pluginGl?.dispose();
    this.pluginGl = null;
    return this.redrawGl();
  }

  private redrawGl(): boolean {
    if (this.pending) {
      this.pending.whole = true;
    } else {
      if (!this.scene) return false;
      this.pending = { sc: this.scene, whole: true, rects: [], count: 1 };
    }
    return true;
  }

  dispose(): void {
    this.pluginGl?.dispose();
    this.pluginGl = null;
    this.pending = null;
    this.scene = null;
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.texs.clear();
  }

  /** the windows' place, size, layering, region and surfaces are not those of the picture drawn last: the arrangement changed, so the whole screen is drawn again */
  private arrangementChanged(sc: SceneState): boolean {
    const prev = this.scene;
    if (!prev || prev.windows.length !== sc.windows.length) return true;
    return sc.windows.some((b, i) => {
      const a = prev.windows[i];
      if (!a) return true;
      return (
        a.lid !== b.lid ||
        a.x !== b.x ||
        a.y !== b.y ||
        a.w !== b.w ||
        a.h !== b.h ||
        a.bits !== b.bits ||
        a.stride !== b.stride ||
        a.layer !== b.layer ||
        a.contrastFrame !== b.contrastFrame ||
        a.alpha !== b.alpha ||
        a.key !== b.key ||
        a.gx0 !== b.gx0 ||
        a.gy0 !== b.gy0 ||
        a.gx1 !== b.gx1 ||
        a.gy1 !== b.gy1 ||
        a.cl !== b.cl ||
        a.ct !== b.ct ||
        a.cr !== b.cr ||
        a.cb !== b.cb
      );
    });
  }

  private coversScreenOpaque(sc: SceneState): boolean {
    const w = sc.windows[0];
    if (!w) return false;
    const layered = (w.layer & SCENE_LAYERED) !== 0;
    const glass = !layered && (w.layer & SCENE_GLASS) !== 0;
    if (glass) return false;
    const keyed = layered && (w.layer & SCENE_KEY) !== 0;
    const premul = layered && (w.layer & SCENE_PREMUL) !== 0;
    const alpha = (w.layer & SCENE_ALPHA) !== 0 ? w.alpha & 255 : 255;
    if (layered && (alpha !== 255 || keyed || premul)) return false;
    return (
      w.x <= 0 &&
      w.y <= 0 &&
      w.x + w.w >= sc.width &&
      w.y + w.h >= sc.height &&
      w.cl <= 0 &&
      w.ct <= 0 &&
      w.cr >= w.w &&
      w.cb >= w.h
    );
  }

  private setClearColor(bg: number): void {
    if (this.clearBg !== bg) {
      this.gl.clearColor((bg & 255) / 255, ((bg >> 8) & 255) / 255, ((bg >> 16) & 255) / 255, 1);
      this.clearBg = bg;
      this.stats.glCalls++;
    }
  }

  /** draws all visible window quads once on real GPUs (skipping clear when bottom window covers screen); uses scissor boxes only on software GL */
  private draw(sc: SceneState, rects: Rect[] | null): number {
    const gl = this.gl;
    if (this.lastW !== sc.width || this.lastH !== sc.height) {
      this.lastW = sc.width;
      this.lastH = sc.height;
      gl.viewport(0, 0, sc.width, sc.height);
      gl.uniform2f(this.loc.u_screen as WebGLUniformLocation, sc.width, sc.height);
      this.stats.glCalls += 2;
    }
    if (rects === null) {
      if (this.partialScissor) {
        gl.disable(gl.SCISSOR_TEST);
        this.stats.glCalls++;
      }
      if (!this.coversScreenOpaque(sc)) {
        this.setClearColor(sc.background);
        gl.clear(gl.COLOR_BUFFER_BIT);
        this.stats.glCalls++;
      }
      this.drawWindows(sc);
      return sc.width * sc.height;
    }
    this.setClearColor(sc.background);
    gl.enable(gl.SCISSOR_TEST);
    this.stats.glCalls++;
    let px = 0;
    for (const r of rects) {
      gl.scissor(r.x0, sc.height - r.y1, r.x1 - r.x0, r.y1 - r.y0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      this.stats.glCalls += 2;
      this.drawWindows(sc);
      px += (r.x1 - r.x0) * (r.y1 - r.y0);
    }
    gl.disable(gl.SCISSOR_TEST);
    this.stats.glCalls++;
    return px;
  }

  /** the constant alpha (modes 1 and 2) and the colour key (mode 1) of a layered quad; each uniform is set only when it changed, and a GL child quad sets its own */
  private setLayer(mode: number, alpha: number, keyed: boolean, key: number): void {
    const gl = this.gl;
    const a = alpha / 255;
    if (this.uAlpha !== a) {
      gl.uniform1f(this.loc.u_alpha as WebGLUniformLocation, a);
      this.uAlpha = a;
      this.stats.glCalls++;
    }
    if (mode !== 1) return;
    const uk = keyed ? 1 : 0;
    if (this.uUseKey !== uk) {
      gl.uniform1i(this.loc.u_use_key as WebGLUniformLocation, uk);
      this.uUseKey = uk;
      this.stats.glCalls++;
    }
    if (keyed) {
      const k = key & 0xffffff;
      if (this.uKey !== k) {
        gl.uniform3f(
          this.loc.u_key as WebGLUniformLocation,
          (k & 255) / 255,
          ((k >> 8) & 255) / 255,
          ((k >> 16) & 255) / 255,
        );
        this.uKey = k;
        this.stats.glCalls++;
      }
    }
  }

  private drawWindows(sc: SceneState): void {
    const gl = this.gl;
    for (const w of sc.windows) {
      const t = this.texs.get(w.lid);
      if (!t) continue;
      const layered = (w.layer & SCENE_LAYERED) !== 0,
        glass = !layered && (w.layer & SCENE_GLASS) !== 0;
      const keyed = layered && (w.layer & SCENE_KEY) !== 0,
        premul = layered && (w.layer & SCENE_PREMUL) !== 0;
      const alpha = (w.layer & SCENE_ALPHA) !== 0 ? w.alpha & 255 : 255;
      const opaque = !layered || (alpha === 255 && !keyed && !premul);
      const framed = w.contrastFrame && !layered && !glass && w.cl === 0 && w.ct === 0 && w.cr === w.w && w.cb === w.h;
      const wantBlend = glass || !opaque;
      if (wantBlend !== this.blendOn) {
        if (wantBlend) gl.enable(gl.BLEND);
        else gl.disable(gl.BLEND);
        this.blendOn = wantBlend;
        this.stats.glCalls++;
      }
      this.bindTex(t.tex);
      if (this.uRect0 !== w.x || this.uRect1 !== w.y || this.uRect2 !== w.w || this.uRect3 !== w.h) {
        gl.uniform4f(this.loc.u_rect as WebGLUniformLocation, w.x, w.y, w.w, w.h);
        this.uRect0 = w.x;
        this.uRect1 = w.y;
        this.uRect2 = w.w;
        this.uRect3 = w.h;
        this.stats.glCalls++;
      }
      const mode = framed ? 4 : glass ? 3 : opaque ? 0 : premul ? 2 : 1;
      if (this.uMode !== mode) {
        gl.uniform1i(this.loc.u_mode as WebGLUniformLocation, mode);
        this.uMode = mode;
        this.stats.glCalls++;
      }
      if (this.uReg0 !== w.cl || this.uReg1 !== w.ct || this.uReg2 !== w.cr || this.uReg3 !== w.cb) {
        gl.uniform4f(this.loc.u_region as WebGLUniformLocation, w.cl, w.ct, w.cr, w.cb);
        this.uReg0 = w.cl;
        this.uReg1 = w.ct;
        this.uReg2 = w.cr;
        this.uReg3 = w.cb;
        this.stats.glCalls++;
      }
      if (mode === 3) {
        if (this.uInner0 !== w.gx0 || this.uInner1 !== w.gy0 || this.uInner2 !== w.gx1 || this.uInner3 !== w.gy1) {
          gl.uniform4f(this.loc.u_inner as WebGLUniformLocation, w.gx0, w.gy0, w.gx1, w.gy1);
          this.uInner0 = w.gx0;
          this.uInner1 = w.gy0;
          this.uInner2 = w.gx1;
          this.uInner3 = w.gy1;
          this.stats.glCalls++;
        }
      } else if (mode === 1 || mode === 2) {
        this.setLayer(mode, alpha, keyed, w.key);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.stats.draws++;
      this.stats.glCalls++;
      if (this.pluginGl) {
        for (const { texture, window } of this.pluginGl.windows(w.lid)) {
          const [x, y, width, height] = window.rect;
          const [l, t, r, b] = window.clip;
          const x0 = Math.max(w.cl, l, x),
            y0 = Math.max(w.ct, t, y);
          const x1 = Math.min(w.cr, r, x + width),
            y1 = Math.min(w.cb, b, y + height);
          if (x0 >= x1 || y0 >= y1) continue;
          this.bindTex(texture);
          gl.uniform4f(this.loc.u_rect as WebGLUniformLocation, w.x + x, w.y + y, width, height);
          gl.uniform4f(this.loc.u_region as WebGLUniformLocation, x0 - x, y0 - y, x1 - x, y1 - y);
          gl.uniform1i(this.loc.u_mode as WebGLUniformLocation, (mode === 1 || mode === 2 ? mode : 0) | 8);
          if (mode === 1 || mode === 2) this.setLayer(mode, alpha, keyed, w.key);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          this.uRect0 = this.uReg0 = Number.NaN;
          this.uMode = -1;
          this.stats.draws++;
          this.stats.glCalls += 4;
        }
      }
    }
  }

  /** a test aid: the scene drawn again and read back at once (a drawing buffer that was presented is cleared), R, G, B, A bytes, top row first */
  readPixels(): { width: number; height: number; data: Uint8Array } | null {
    const sc = this.pending?.sc ?? this.scene;
    if (!sc) return null;
    const gl = this.gl;
    this.draw(sc, null);
    const w = sc.width,
      h = sc.height;
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) out.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    this.needDraw = true;
    return { width: w, height: h, data: out };
  }
}
