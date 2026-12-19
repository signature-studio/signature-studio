// Issue #2516 (Phase 1): the OpenGL command records of lift/runtime/ss_opengl.c, replayed on a WebGL2 context. This file reads a frame (the layout is pinned to
// lift/runtime/ss_opengl.h by test/unit/gl-bridge.test.ts), decodes its records, and keeps for each GL context ONE framebuffer object with a colour texture and a
// depth renderbuffer. The colour texture is the window's picture: the compositor samples it as a texture, so no pixel is copied or read back by JS (L-107).
// The buffer, shader, texture and draw calls are not replayed yet (the next step); an opcode this file does not know is skipped by its argument count.

export const GL_FRAME_MAGIC = 0x52464c47; // bytes 'G' 'L' 'F' 'R'
export const GL_FRAME_VERSION = 1;
export const GL_FRAME_HEADER_WORDS = 8;
export const GL_RING_WORDS = 4096;

export const GL_OP_VIEWPORT = 1;
export const GL_OP_SCISSOR = 2;
export const GL_OP_CLEAR_COLOR = 3;
export const GL_OP_CLEAR = 4;
export const GL_OP_ENABLE = 5;
export const GL_OP_DISABLE = 6;
export const GL_OP_BLEND_FUNC = 7;
export const GL_OP_SWAP = 8;
export const GL_OP_CONTEXT_DELETE = 9;

const RECORD_CTX_SHIFT = 24;
const RECORD_ARGC_SHIFT = 16;
const RECORD_ARGC_MASK = 0xff;
const RECORD_OP_MASK = 0xffff;

// The values of the OpenGL and WebGL2 specifications (a test does not need a browser for them).
const GL_ACCUM_BUFFER_BIT = 0x0200; // not in WebGL2: the bit is dropped
const GL_BLEND = 0x0be2;
const GL_CULL_FACE = 0x0b44;
const GL_DEPTH_TEST = 0x0b71;
const GL_SCISSOR_TEST = 0x0c11;
const GL_ONE = 1;
const GL_ZERO = 0;
const GL_NEAREST = 0x2600;
const GL_TEXTURE_2D = 0x0de1;
const GL_TEXTURE_MAG_FILTER = 0x2800;
const GL_TEXTURE_MIN_FILTER = 0x2801;
const GL_RGBA = 0x1908;
const GL_RGBA8 = 0x8058;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_DEPTH_COMPONENT24 = 0x81a6;
const GL_FRAMEBUFFER = 0x8d40;
const GL_RENDERBUFFER = 0x8d41;
const GL_COLOR_ATTACHMENT0 = 0x8ce0;
const GL_DEPTH_ATTACHMENT = 0x8d00;
const CAPS = [GL_BLEND, GL_CULL_FACE, GL_DEPTH_TEST, GL_SCISSOR_TEST];

export interface GlFrame {
  gen: number;
  words: Uint32Array;
  dropped: number;
}

export interface GlRecord {
  ctx: number;
  op: number;
  args: Uint32Array;
}

/** The part of the WebGL2 API this file calls: WebGL2RenderingContext satisfies it; a test passes a recorder. */
export interface GlCore {
  viewport(x: number, y: number, width: number, height: number): void;
  scissor(x: number, y: number, width: number, height: number): void;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clear(mask: number): void;
  enable(cap: number): void;
  disable(cap: number): void;
  blendFunc(sfactor: number, dfactor: number): void;
  createFramebuffer(): WebGLFramebuffer | null;
  deleteFramebuffer(fb: WebGLFramebuffer | null): void;
  bindFramebuffer(target: number, fb: WebGLFramebuffer | null): void;
  createTexture(): WebGLTexture | null;
  deleteTexture(tex: WebGLTexture | null): void;
  bindTexture(target: number, tex: WebGLTexture | null): void;
  texParameteri(target: number, pname: number, param: number): void;
  texImage2D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: null,
  ): void;
  framebufferTexture2D(
    target: number,
    attachment: number,
    textarget: number,
    tex: WebGLTexture | null,
    level: number,
  ): void;
  createRenderbuffer(): WebGLRenderbuffer | null;
  deleteRenderbuffer(rb: WebGLRenderbuffer | null): void;
  bindRenderbuffer(target: number, rb: WebGLRenderbuffer | null): void;
  renderbufferStorage(target: number, internalformat: number, width: number, height: number): void;
  framebufferRenderbuffer(target: number, attachment: number, rbtarget: number, rb: WebGLRenderbuffer | null): void;
}

export interface GlTarget {
  fbo: WebGLFramebuffer;
  color: WebGLTexture;
  depth: WebGLRenderbuffer;
  width: number;
  height: number;
}

interface GlContextState {
  viewport: [number, number, number, number];
  /** null until glScissor: the scissor box is then the whole target, as the window is in OpenGL. */
  scissor: [number, number, number, number] | null;
  clearColor: [number, number, number, number];
  caps: Set<number>;
  blend: [number, number];
  target: GlTarget | null;
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** The float whose IEEE 754 bit pattern is `bits` (a clear colour is sent as bits). */
export function glFloatOf(bits: number): number {
  u32[0] = bits;
  return f32[0] ?? 0;
}

/**
 * Reads the frame at `ptr` (a frame of ss_gl_frame_at). Null when there is no frame, the frame is not one of this layout, or its gen is 0 (not complete).
 * The words are copied, and the gen is read again after the copy: a frame that the runtime overwrote meanwhile is an error (the reader lagged by the queue
 * size), not a frame. The caller replays every gen in order, since the state of a context is kept from one frame to the next.
 */
export function readGlFrame(buffer: ArrayBufferLike, ptr: number): GlFrame | null {
  if (ptr === 0) return null;
  const head = new DataView(buffer, ptr, GL_FRAME_HEADER_WORDS * 4);
  if (head.getUint32(0, true) !== GL_FRAME_MAGIC || head.getUint32(4, true) !== GL_FRAME_VERSION) return null;
  const gen = head.getUint32(8, true);
  if (gen === 0) return null;
  const words = head.getUint32(12, true);
  if (words > GL_RING_WORDS)
    throw new Error(`gl-bridge: the frame has ${words} words, the ring holds ${GL_RING_WORDS}`);
  const copy = new Uint32Array(buffer, ptr + GL_FRAME_HEADER_WORDS * 4, words).slice();
  const dropped = head.getUint32(16, true);
  if (new DataView(buffer, ptr, 12).getUint32(8, true) !== gen)
    throw new Error(`gl-bridge: frame ${gen} was overwritten while it was read (the reader lagged)`);
  return { gen, words: copy, dropped };
}

/** Splits the records of a frame. A record that runs past the end of the frame is an error (the frame is not complete). */
export function decodeGlRecords(words: Uint32Array): GlRecord[] {
  const out: GlRecord[] = [];
  let i = 0;
  while (i < words.length) {
    const header = words[i] ?? 0;
    const argc = (header >>> RECORD_ARGC_SHIFT) & RECORD_ARGC_MASK;
    if (i + 1 + argc > words.length)
      throw new Error(`gl-bridge: the record at word ${i} runs past the frame (${words.length} words)`);
    out.push({
      ctx: header >>> RECORD_CTX_SHIFT,
      op: header & RECORD_OP_MASK,
      args: words.subarray(i + 1, i + 1 + argc),
    });
    i += 1 + argc;
  }
  return out;
}

/** Converts a desktop GLSL 1.00 to 1.30 shader (what a FLEX plug-in ships) to ESSL 3.00. Only the names that changed are rewritten: attribute and varying, texture2D, gl_FragColor. */
export function glslToEssl300(src: string, stage: 'vertex' | 'fragment'): string {
  if (/^\s*#version\s+300\s+es\b/m.test(src)) return src;
  const version = /^\s*#version\s+(\d+)/m.exec(src)?.[1];
  if (version !== undefined && !['100', '110', '120', '130'].includes(version))
    throw new Error(`gl-bridge: #version ${version} is not converted`);
  let body = src.replace(/^\s*#version[^\n]*\n?/gm, '');
  if (stage === 'vertex') body = body.replace(/\battribute\b/g, 'in').replace(/\bvarying\b/g, 'out');
  else body = body.replace(/\bvarying\b/g, 'in');
  body = body.replace(/\btexture2D\b/g, 'texture');
  const usesFragColor = stage === 'fragment' && /\bgl_FragColor\b/.test(body);
  if (usesFragColor) body = body.replace(/\bgl_FragColor\b/g, 'fragColor');
  const head = ['#version 300 es'];
  if (stage === 'fragment') head.push('precision highp float;');
  if (usesFragColor) head.push('out vec4 fragColor;');
  return `${head.join('\n')}\n${body}`;
}

/**
 * Replays the records of the frames on one WebGL2 context. The state of each GL context (viewport, scissor, clear colour, enabled caps, blend function)
 * is kept here; a clear draws into the context's FBO, whose size is the viewport's size (a clear before any glViewport changes nothing).
 */
export class GlBridge {
  private readonly gl: GlCore;
  private readonly contexts = new Map<number, GlContextState>();

  constructor(gl: GlCore) {
    this.gl = gl;
  }

  /** Replays one frame in order. Returns the contexts that SwapBuffers presented (a swap with no current context presents nothing). */
  replay(words: Uint32Array): number[] {
    const presented: number[] = [];
    for (const record of decodeGlRecords(words)) {
      if (record.op === GL_OP_SWAP) {
        if (record.ctx !== 0) presented.push(record.ctx);
        continue;
      }
      if (record.ctx === 0) throw new Error(`gl-bridge: opcode ${record.op} has no context`);
      if (record.op === GL_OP_CONTEXT_DELETE) {
        this.release(record.ctx);
        continue;
      }
      this.apply(this.state(record.ctx), record);
    }
    return presented;
  }

  /** The colour texture of a context: the window's picture, for the compositor to sample. Null before the first clear. */
  texture(ctx: number): WebGLTexture | null {
    return this.contexts.get(ctx)?.target?.color ?? null;
  }

  /** Frees the FBO, the texture and the depth buffer of a context (its wglDeleteContext). */
  release(ctx: number): void {
    const st = this.contexts.get(ctx);
    if (!st) return;
    if (st.target) {
      this.gl.deleteFramebuffer(st.target.fbo);
      this.gl.deleteTexture(st.target.color);
      this.gl.deleteRenderbuffer(st.target.depth);
    }
    this.contexts.delete(ctx);
  }

  private state(ctx: number): GlContextState {
    let st = this.contexts.get(ctx);
    if (!st) {
      st = {
        viewport: [0, 0, 0, 0],
        scissor: null,
        clearColor: [0, 0, 0, 0],
        caps: new Set(),
        blend: [GL_ONE, GL_ZERO],
        target: null,
      };
      this.contexts.set(ctx, st);
    }
    return st;
  }

  private apply(st: GlContextState, record: GlRecord): void {
    const a = (i: number): number => record.args[i] ?? 0;
    switch (record.op) {
      case GL_OP_VIEWPORT:
        st.viewport = [a(0) | 0, a(1) | 0, a(2) | 0, a(3) | 0];
        return;
      case GL_OP_SCISSOR:
        st.scissor = [a(0) | 0, a(1) | 0, a(2) | 0, a(3) | 0];
        return;
      case GL_OP_CLEAR_COLOR:
        st.clearColor = [glFloatOf(a(0)), glFloatOf(a(1)), glFloatOf(a(2)), glFloatOf(a(3))];
        return;
      case GL_OP_CLEAR:
        this.clear(st, a(0));
        return;
      case GL_OP_ENABLE:
        st.caps.add(a(0));
        return;
      case GL_OP_DISABLE:
        st.caps.delete(a(0));
        return;
      case GL_OP_BLEND_FUNC:
        st.blend = [a(0), a(1)];
        return;
      default:
        return;
    }
  }

  private clear(st: GlContextState, mask: number): void {
    const [, , width, height] = st.viewport;
    if (width <= 0 || height <= 0) return;
    const target = this.target(st, width, height);
    const gl = this.gl;
    gl.bindFramebuffer(GL_FRAMEBUFFER, target.fbo);
    gl.viewport(...st.viewport);
    gl.scissor(...(st.scissor ?? [0, 0, width, height]));
    for (const cap of CAPS) {
      if (st.caps.has(cap)) gl.enable(cap);
      else gl.disable(cap);
    }
    gl.blendFunc(st.blend[0], st.blend[1]);
    gl.clearColor(...st.clearColor);
    gl.clear(mask & ~GL_ACCUM_BUFFER_BIT);
  }

  /** The FBO of a context, created at its first use and resized when the viewport's size changes. */
  private target(st: GlContextState, width: number, height: number): GlTarget {
    const gl = this.gl;
    if (st.target === null) {
      const fbo = gl.createFramebuffer();
      const color = gl.createTexture();
      const depth = gl.createRenderbuffer();
      if (!fbo || !color || !depth) throw new Error('gl-bridge: a WebGL2 object could not be created');
      st.target = { fbo, color, depth, width: 0, height: 0 };
      gl.bindFramebuffer(GL_FRAMEBUFFER, fbo);
      gl.bindTexture(GL_TEXTURE_2D, color);
      gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
      gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
      gl.framebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, color, 0);
      gl.bindRenderbuffer(GL_RENDERBUFFER, depth);
      gl.framebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, depth);
    }
    const target = st.target;
    if (target.width !== width || target.height !== height) {
      gl.bindTexture(GL_TEXTURE_2D, target.color);
      gl.texImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, null);
      gl.bindRenderbuffer(GL_RENDERBUFFER, target.depth);
      gl.renderbufferStorage(GL_RENDERBUFFER, GL_DEPTH_COMPONENT24, width, height);
      target.width = width;
      target.height = height;
    }
    return target;
  }
}
