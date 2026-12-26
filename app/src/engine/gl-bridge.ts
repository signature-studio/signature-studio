// Issue #2516: replay the guest's programmable OpenGL subset on the compositor's WebGL2 context.
// SwapBuffers rotates GPU textures; the desktop samples the front texture without CPU readback.

export const GL_FRAME_MAGIC = 0x52464c47; // bytes 'G' 'L' 'F' 'R'
export const GL_FRAME_VERSION = 5;
export const GL_FRAME_HEADER_WORDS = 11;
export const GL_BATCH_WORDS = 4096;
const GL_PAYLOAD_BYTES = 16 * 1024 * 1024;

export const GL_OP_VIEWPORT = 1;
export const GL_OP_SCISSOR = 2;
export const GL_OP_CLEAR_COLOR = 3;
export const GL_OP_CLEAR = 4;
export const GL_OP_ENABLE = 5;
export const GL_OP_DISABLE = 6;
export const GL_OP_BLEND_FUNC = 7;
export const GL_OP_SWAP = 8;
export const GL_OP_CONTEXT_DELETE = 9;
export const GL_OP_BIND = 10;
export const GL_OP_SHARE = 11;
export const GL_OP_SURFACE = 12;
export const GL_OP_NEW = 13;
export const GL_OP_DELETE = 14;
export const GL_OP_BIND_BUFFER = 15;
export const GL_OP_BUFFER_DATA = 16;
export const GL_OP_SHADER_SOURCE = 17;
export const GL_OP_COMPILE = 18;
export const GL_OP_ATTACH = 19;
export const GL_OP_LINK = 20;
export const GL_OP_USE = 21;
export const GL_OP_UNIFORM_LOCATION = 22;
export const GL_OP_UNIFORM = 23;
export const GL_OP_BIND_TEXTURE = 24;
export const GL_OP_TEX_IMAGE = 25;
export const GL_OP_TEX_SUB_IMAGE = 26;
export const GL_OP_TEX_PARAMETER = 27;
export const GL_OP_ATTRIB_POINTER = 28;
export const GL_OP_ATTRIB_ENABLE = 29;
export const GL_OP_DRAW_ARRAYS = 30;
export const GL_OP_DRAW_ELEMENTS = 31;
export const GL_OP_ACTIVE_TEXTURE = 32;
export const GL_OP_UNPACK_ALIGNMENT = 33;
export const GL_OP_BIND_ATTRIB_LOCATION = 34;
export const GL_OP_CONTEXT_CREATE = 35;
export const GL_OP_BIND_VERTEX_ARRAY = 36;
export const GL_OP_BUFFER_SUB_DATA = 37;
export const GL_OP_DRAW_ARRAYS_INSTANCED = 38;
export const GL_OP_DRAW_ELEMENTS_INSTANCED = 39;
export const GL_OP_VERTEX_ATTRIB_DIVISOR = 40;
export const GL_OP_GENERATE_MIPMAP = 41;
export const GL_OP_BLEND_FUNC_SEPARATE = 42;
export const GL_OP_BLEND_EQUATION_SEPARATE = 43;
export const GL_OP_DETACH = 44;
export const GL_OP_BIND_FRAMEBUFFER = 45;
export const GL_OP_BIND_RENDERBUFFER = 46;
export const GL_OP_RENDERBUFFER_STORAGE = 47;
export const GL_OP_FRAMEBUFFER_TEXTURE = 48;
export const GL_OP_FRAMEBUFFER_RENDERBUFFER = 49;
export const GL_OP_BLIT_FRAMEBUFFER = 50;
export const GL_OP_DRAW_BUFFERS = 51;
export const GL_OP_READ_BUFFER = 52;
export const GL_OP_RASTER = 53;
export const GL_OP_ATTRIB_VALUE = 54;
export const GL_OP_QUERY = 55;
export const GL_OP_FLUSH = 56;
export const GL_OP_TEX_PARAMETER_FLOAT = 57;
export const GL_OP_VALIDATE = 58;

export const GlQuery = {
  Shader: 0,
  Program: 1,
  ShaderLog: 2,
  ProgramLog: 3,
  AttribLocation: 4,
  ActiveAttrib: 5,
  ActiveUniform: 6,
  Framebuffer: 7,
  Finish: 8,
} as const;
export const GlRaster = {
  ColorMask: 0,
  DepthMask: 1,
  DepthFunc: 2,
  CullFace: 3,
  FrontFace: 4,
  StencilFunc: 5,
  StencilOp: 6,
  StencilMask: 7,
  ClearDepth: 8,
  ClearStencil: 9,
} as const;

const QUERY_EPOCH = 5;
const REPLY_STATE = 6;
const REPLY_TEXT = 12;
const REPLY_BYTES = 4096;
const REPLY_PENDING = 1;
const REPLY_READY = 2;
const GL_INVALID_ENUM = 0x0500;
const GL_INVALID_VALUE = 0x0501;
const GL_INVALID_OPERATION = 0x0502;
export interface GlQueryReply {
  error?: number;
  value?: number;
  size?: number;
  type?: number;
  text?: string;
}
export type GlReply = (result: GlQueryReply) => void;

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
const GL_ARRAY_BUFFER = 0x8892;
const GL_ELEMENT_ARRAY_BUFFER = 0x8893;
const GL_NEAREST = 0x2600;
const GL_TEXTURE_2D = 0x0de1;
const GL_TEXTURE_MAG_FILTER = 0x2800;
const GL_TEXTURE_MIN_FILTER = 0x2801;
const GL_RGBA = 0x1908;
const GL_RGBA8 = 0x8058;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_RED = 0x1903;
const GL_RG = 0x8227;
const GL_RGB = 0x1907;
const GL_UNSIGNED_SHORT_5_6_5 = 0x8363;
const GL_UNSIGNED_SHORT_4_4_4_4 = 0x8033;
const GL_UNSIGNED_SHORT_5_5_5_1 = 0x8034;
const GL_FRAMEBUFFER = 0x8d40;
export const GL_READ_FRAMEBUFFER = 0x8ca8;
export const GL_DRAW_FRAMEBUFFER = 0x8ca9;
const GL_READ_FRAMEBUFFER_BINDING = 0x8caa;
const GL_RENDERBUFFER = 0x8d41;
const GL_COLOR_ATTACHMENT0 = 0x8ce0;
const GL_DEPTH_STENCIL_ATTACHMENT = 0x821a;
const GL_DEPTH24_STENCIL8 = 0x88f0;
const GL_STENCIL_TEST = 0x0b90;
const GL_FRAMEBUFFER_BINDING = 0x8ca6;
const GL_RENDERBUFFER_BINDING = 0x8ca7;
const GL_TEXTURE_BINDING_2D = 0x8069;
const GL_VIEWPORT = 0x0ba2;
const GL_SCISSOR_BOX = 0x0c10;
const GL_COLOR_CLEAR_VALUE = 0x0c22;
const GL_MAX_TEXTURE_SIZE = 0x0d33;
const GL_MAX_RENDERBUFFER_SIZE = 0x84e8;
const GL_BLEND_SRC_RGB = 0x80c9;
const GL_BLEND_DST_RGB = 0x80c8;
const GL_BLEND_SRC_ALPHA = 0x80cb;
const GL_BLEND_DST_ALPHA = 0x80ca;
const GL_BLEND_EQUATION_RGB = 0x8009;
const GL_BLEND_EQUATION_ALPHA = 0x883d;
const GL_FUNC_ADD = 0x8006;
const CAPS = [GL_BLEND, GL_CULL_FACE, GL_DEPTH_TEST, GL_SCISSOR_TEST];
const BUFFER = 1;
const TEXTURE = 2;
const SHADER = 3;
const PROGRAM = 4;
const VERTEX_ARRAY = 5;
export const FRAMEBUFFER = 6;
export const RENDERBUFFER = 7;
/** The texture units the guest is told of (ss_opengl.c reports them as supported and refuses any other). The page context binds and restores only these. */
export const TEXTURE_UNITS = 8;
const NO_DATA = 0xffffffff;

export interface GlFrame {
  gen: number;
  words: Uint32Array<ArrayBufferLike>;
  payload: Uint8Array<ArrayBufferLike>;
  /** The DC handle of the SwapBuffers that ended the frame (the window whose picture the frame's swap shows). */
  dc: number;
  /** Pin an immutable upload batch before acknowledging it. Only the queue reader supplies this. */
  retainPayload?: () => { cost: number; release: () => void };
}

/** A context that SwapBuffers presented, with the DC (the window) it was presented to. */
export interface GlPresent {
  ctx: number;
  dc: number;
}

export interface GlWindow {
  lid: number;
  rect: [x: number, y: number, width: number, height: number];
  clip: [left: number, top: number, right: number, bottom: number];
  visible: boolean;
}

/** The client size of the window of a DC: the surface that a clear covers, as the window's default framebuffer does. Null for a DC with no window or none. */
export type GlSurfaceOf = (dc: number) => { width: number; height: number } | null;

export interface GlRecord {
  ctx: number;
  op: number;
  args: Uint32Array<ArrayBufferLike>;
}

export interface GlRecoveryRecord {
  record: GlRecord;
  payload: Uint8Array<ArrayBufferLike>;
  side?: 0 | 1;
  resetSurface?: boolean;
}

export interface GlRecoveryContext {
  slot: number;
  id: number;
  back: 0 | 1;
  drawn: boolean;
  dc?: number;
  presented: GlWindow | null;
}

/** The part of the WebGL2 API this file calls: WebGL2RenderingContext satisfies it; a test passes a recorder. */
export interface GlStateApi {
  viewport(x: number, y: number, width: number, height: number): void;
  scissor(x: number, y: number, width: number, height: number): void;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clear(mask: number): void;
  enable(cap: number): void;
  disable(cap: number): void;
  blendFunc(sfactor: number, dfactor: number): void;
  blendFuncSeparate(srcRGB: number, dstRGB: number, srcAlpha: number, dstAlpha: number): void;
  blendEquationSeparate(modeRGB: number, modeAlpha: number): void;
  getParameter(pname: number): unknown;
  isEnabled(cap: number): boolean;
  createFramebuffer(): WebGLFramebuffer | null;
  deleteFramebuffer(fb: WebGLFramebuffer | null): void;
  bindFramebuffer(target: number, fb: WebGLFramebuffer | null): void;
  checkFramebufferStatus(target: number): number;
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
    pixels: ArrayBufferView | null,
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

export type GlCore = GlStateApi &
  Pick<
    WebGL2RenderingContext,
    | 'createBuffer'
    | 'deleteBuffer'
    | 'bindBuffer'
    | 'bufferData'
    | 'createShader'
    | 'deleteShader'
    | 'shaderSource'
    | 'compileShader'
    | 'getShaderParameter'
    | 'getShaderInfoLog'
    | 'createProgram'
    | 'deleteProgram'
    | 'attachShader'
    | 'detachShader'
    | 'bindAttribLocation'
    | 'linkProgram'
    | 'useProgram'
    | 'getProgramParameter'
    | 'getProgramInfoLog'
    | 'getUniformLocation'
    | 'uniform1fv'
    | 'uniform2fv'
    | 'uniform3fv'
    | 'uniform4fv'
    | 'uniform1iv'
    | 'uniform2iv'
    | 'uniform3iv'
    | 'uniform4iv'
    | 'uniform1uiv'
    | 'uniform2uiv'
    | 'uniform3uiv'
    | 'uniform4uiv'
    | 'uniformMatrix2fv'
    | 'uniformMatrix3fv'
    | 'uniformMatrix4fv'
    | 'uniformMatrix2x3fv'
    | 'uniformMatrix2x4fv'
    | 'uniformMatrix3x2fv'
    | 'uniformMatrix3x4fv'
    | 'uniformMatrix4x2fv'
    | 'uniformMatrix4x3fv'
    | 'activeTexture'
    | 'pixelStorei'
    | 'texSubImage2D'
    | 'createVertexArray'
    | 'deleteVertexArray'
    | 'bindVertexArray'
    | 'vertexAttribPointer'
    | 'enableVertexAttribArray'
    | 'disableVertexAttribArray'
    | 'drawArrays'
    | 'drawElements'
    | 'bufferSubData'
    | 'drawArraysInstanced'
    | 'drawElementsInstanced'
    | 'vertexAttribDivisor'
    | 'generateMipmap'
    | 'blitFramebuffer'
    | 'drawBuffers'
    | 'readBuffer'
    | 'colorMask'
    | 'depthMask'
    | 'depthFunc'
    | 'cullFace'
    | 'frontFace'
    | 'stencilFunc'
    | 'stencilOp'
    | 'stencilMask'
    | 'stencilFuncSeparate'
    | 'stencilOpSeparate'
    | 'stencilMaskSeparate'
    | 'clearDepth'
    | 'clearStencil'
    | 'vertexAttrib4f'
    | 'getVertexAttrib'
    | 'getAttribLocation'
    | 'getActiveAttrib'
    | 'getActiveUniform'
    | 'getAttachedShaders'
    | 'getShaderSource'
    | 'validateProgram'
    | 'texParameterf'
    | 'flush'
    | 'finish'
  >;

export interface GlTarget {
  fbo: WebGLFramebuffer;
  color: WebGLTexture;
  depth: WebGLRenderbuffer;
  width: number;
  height: number;
}

interface GlContextState {
  /** The DC the context is bound to (its last SS_GL_OP_BIND); 0 before the first bind. surfaceOf is asked about this DC only when no SURFACE record has reached the context. */
  drawable: number;
  /** null until glViewport: the viewport is then the whole window, as it is in OpenGL. */
  viewport: [number, number, number, number] | null;
  /** null until glScissor: the scissor box is then the whole target, as the window is in OpenGL. */
  scissor: [number, number, number, number] | null;
  clearColor: [number, number, number, number];
  caps: Set<number>;
  /** The blend factors: source and destination for the colour, then for the alpha (glBlendFunc sets all four). */
  blend: [number, number, number, number];
  blendEquation: [number, number];
  raster: Map<number, number[]>;
  attribValues: Map<number, [number, number, number, number]>;
  framebuffers: Map<number, WebGLFramebuffer>;
  readFramebuffer: number;
  drawFramebuffer: number;
  renderbuffer: number;
  defaultReadBuffer?: number;
  defaultDrawBuffers?: number[];
  target: GlTarget | null;
  front: GlTarget | null;
  drawn: boolean;
  window: GlWindow | null;
  presented: GlWindow | null;
  objects: GlObjects;
  /** The WebGL2 VAO of the default vertex array (name 0). */
  vao: WebGLVertexArrayObject | null;
  /** The guest vertex arrays of the context, by name. They are not shared with other contexts (wglShareLists shares only objects). */
  vertexArrays: Map<number, WebGLVertexArrayObject>;
  /** The guest vertex array bound by the last GL_OP_BIND_VERTEX_ARRAY; 0 for the default one. */
  vertexArray: number;
  arrayBuffer: number;
  program: number;
  activeTexture: number;
  textures: number[];
  unpack: number;
}

type GlObject =
  | { kind: typeof BUFFER; handle: WebGLBuffer }
  | { kind: typeof TEXTURE; handle: WebGLTexture }
  | { kind: typeof RENDERBUFFER; handle: WebGLRenderbuffer }
  | { kind: typeof SHADER; handle: WebGLShader; fragment: boolean }
  | {
      kind: typeof PROGRAM;
      handle: WebGLProgram;
      attempted: boolean;
      linked: boolean;
      uniforms: Map<number, WebGLUniformLocation | null>;
    };

interface GlObjects {
  users: number;
  names: Map<number, GlObject>;
}

/** The WebGL2 state that a clear and the FBO setup change. It is saved before and restored after, because the page draws on the same context. */
interface GlSavedState {
  framebuffer: WebGLFramebuffer | null;
  readFramebuffer: WebGLFramebuffer | null;
  texture: WebGLTexture | null;
  renderbuffer: WebGLRenderbuffer | null;
  viewport: [number, number, number, number];
  scissor: [number, number, number, number];
  clearColor: [number, number, number, number];
  blend: [number, number, number, number];
  blendEquation: [number, number];
  caps: boolean[];
}

/** The records applyObject replays: NEW to BIND_ATTRIB_LOCATION, and the ones added after BIND_VERTEX_ARRAY (which applies to the state). */
function isObjectOp(op: number): boolean {
  return (
    (op >= GL_OP_NEW && op <= GL_OP_BIND_ATTRIB_LOCATION) ||
    (op >= GL_OP_BUFFER_SUB_DATA && op <= GL_OP_GENERATE_MIPMAP) ||
    op === GL_OP_DETACH ||
    op === GL_OP_TEX_PARAMETER_FLOAT ||
    op === GL_OP_VALIDATE
  );
}

function quad(v: unknown): [number, number, number, number] {
  const a = v as ArrayLike<number>;
  return [a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a[3] ?? 0];
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Minimal desktop GLSL conversion: programmable vertex/fragment shaders, one legacy fragment output. */
export function toEssl300(source: string, fragment: boolean): string {
  let output = false;
  const body = source
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => comment.replace(/[^\r\n]/g, ' '))
    .replace(/^[\t ]*#[\t ]*version\b[^\n]*/m, '')
    .replace(
      /^[\t ]*#[\t ]*extension\s+(?:GL_ARB_explicit_attrib_location|GL_OES_standard_derivatives)\s*:[^\n]*/gm,
      '',
    )
    .replace(/\b(attribute|varying|texture2D|texture2DProj|textureCube|gl_FragColor)\b/g, (word) => {
      switch (word) {
        case 'attribute':
          return 'in';
        case 'varying':
          return fragment ? 'in' : 'out';
        case 'texture2DProj':
          return 'textureProj';
        case 'texture2D':
        case 'textureCube':
          return 'texture';
        default:
          if (!fragment) return word;
          output = true;
          return 'ss_FragColor';
      }
    });
  return `#version 300 es\nprecision highp float;\nprecision highp int;\n${output ? 'layout(location=0) out vec4 ss_FragColor;\n' : ''}${body}`;
}

/** The float whose IEEE 754 bit pattern is `bits` (a clear colour is sent as bits). */
export function glFloatOf(bits: number): number {
  u32[0] = bits;
  return f32[0] ?? 0;
}

const BYTE_CHANNELS = new Map<number, number>([
  [GL_RED, 1],
  [GL_RG, 2],
  [GL_RGB, 3],
  [GL_RGBA, 4],
]);
/** The one format each packed 16-bit type takes (the GL ES 3.0 table of glTexImage2D). */
const PACKED_FORMAT = new Map<number, number>([
  [GL_UNSIGNED_SHORT_5_6_5, GL_RGB],
  [GL_UNSIGNED_SHORT_4_4_4_4, GL_RGBA],
  [GL_UNSIGNED_SHORT_5_5_5_1, GL_RGBA],
]);

/** The bytes of one texel and the typed array of its pixels, for the (format, type) pairs that ss_opengl.c sends; it refuses any other pair first. */
export function texelLayout(format: number, type: number): { bytes: number; pixels: 'u8' | 'u16' | 'u32' } {
  if (type === GL_UNSIGNED_BYTE && BYTE_CHANNELS.has(format))
    return { bytes: BYTE_CHANNELS.get(format)!, pixels: 'u8' };
  if (PACKED_FORMAT.get(type) === format) return { bytes: 2, pixels: 'u16' };
  if (format === 0x1902 && type === 0x1403) return { bytes: 2, pixels: 'u16' }; // DEPTH_COMPONENT / UNSIGNED_SHORT
  if ((format === 0x1902 && type === 0x1405) || (format === 0x84f9 && type === 0x84fa))
    return { bytes: 4, pixels: 'u32' };
  throw new Error(`gl-bridge: no texel layout for format 0x${format.toString(16)} and type 0x${type.toString(16)}`);
}

/** Views of a published node; valid until the consumer acknowledges a successor. */
export function readGlFrame(buffer: ArrayBufferLike, ptr: number): GlFrame | null {
  if (!ptr || ptr % 4 || ptr + GL_FRAME_HEADER_WORDS * 4 > buffer.byteLength) return null;
  const head = new DataView(buffer, ptr, GL_FRAME_HEADER_WORDS * 4);
  const gen = head.getUint32(8, true);
  if (gen === 0 || head.getUint32(0, true) !== GL_FRAME_MAGIC || head.getUint32(4, true) !== GL_FRAME_VERSION)
    return null;
  const words = head.getUint32(12, true);
  const at = head.getUint32(28, true);
  const bytes = head.getUint32(32, true);
  if (
    words > GL_BATCH_WORDS ||
    ptr + (GL_FRAME_HEADER_WORDS + words) * 4 > buffer.byteLength ||
    bytes > GL_PAYLOAD_BYTES ||
    at % 4 ||
    at + bytes > buffer.byteLength ||
    (bytes > 0 && !at)
  )
    return null;
  return {
    gen,
    words: new Uint32Array(buffer, ptr + GL_FRAME_HEADER_WORDS * 4, words),
    payload: new Uint8Array(buffer, at, bytes),
    dc: head.getUint32(20, true) + head.getUint32(24, true) * 2 ** 32,
  };
}

/** Single consumer. The acknowledged node remains pinned as the cursor for the next drain. */
export class GlQueueReader {
  private cursor = 0;
  private gen = 0;
  private readonly queue: { memory: WebAssembly.Memory; ptr: number };

  constructor(queue: { memory: WebAssembly.Memory; ptr: number }) {
    this.queue = queue;
  }

  get querySignal(): Int32Array<SharedArrayBuffer> {
    const { memory, ptr } = this.queue;
    const buffer: ArrayBufferLike = memory.buffer;
    if (!(buffer instanceof SharedArrayBuffer)) throw new Error('GL queue requires shared memory');
    return new Int32Array(buffer, ptr + QUERY_EPOCH * 4, 1);
  }

  reply(result: GlQueryReply): void {
    const { memory, ptr } = this.queue;
    const words = new Int32Array(memory.buffer, ptr, REPLY_TEXT);
    if (Atomics.load(words, REPLY_STATE) !== REPLY_PENDING) return;
    const text = new Uint8Array(memory.buffer, ptr + REPLY_TEXT * 4, REPLY_BYTES);
    const { written } = encoder.encodeInto(result.text ?? '', text);
    words.set([result.error ?? 0, result.value ?? 0, result.size ?? 0, result.type ?? 0, written], REPLY_STATE + 1);
    Atomics.store(words, REPLY_STATE, REPLY_READY);
    Atomics.notify(words, REPLY_STATE, 1);
  }

  drain(take: (frame: GlFrame) => void): boolean {
    const { memory, ptr } = this.queue;
    const directory = new Uint32Array(memory.buffer, ptr, 5);
    // Bound work per render tick even if the producer keeps publishing concurrently.
    for (let i = 0; i < 32; i++) {
      if (Atomics.load(directory, 2)) throw new Error('guest GL command storage exhausted; replay stopped');
      const addr = this.cursor
        ? Atomics.load(new Uint32Array(memory.buffer, this.cursor + 16, 1), 0)
        : Atomics.load(directory, 0);
      if (!addr) return false;
      // The acquire above may have observed an allocation in freshly grown memory.
      const frame = readGlFrame(memory.buffer, addr);
      if (!frame || frame.gen !== this.gen + 1) throw new Error(`invalid GL batch after generation ${this.gen}`);
      if (frame.payload.length) {
        const lease = new Uint32Array(memory.buffer, addr + 36, 2);
        frame.retainPayload = () => {
          const cost = lease[1]!;
          if (cost < frame.payload.length || cost > GL_PAYLOAD_BYTES + GL_BATCH_WORDS * 4 + 256)
            throw new Error('invalid GL payload allocation');
          Atomics.store(lease, 0, 1);
          return {
            cost,
            release: () => {
              Atomics.store(lease, 0, 0);
              Atomics.add(directory, 4, 1);
            },
          };
        };
      }
      take(frame);
      this.cursor = addr;
      this.gen = frame.gen;
      Atomics.store(directory, 1, this.gen);
    }
    return true;
  }

  /** The reader stopped replaying one window's GL for good: the count of stopped windows rises by one, and the producer shows the user a notice for the rise (ss_opengl.c report_stream). */
  reportLoss(): void {
    const { memory, ptr } = this.queue;
    Atomics.add(new Uint32Array(memory.buffer, ptr, 4), 3, 1);
  }

  get producerFailed(): boolean {
    const { memory, ptr } = this.queue;
    return Atomics.load(new Uint32Array(memory.buffer, ptr, 3), 2) !== 0;
  }
}

/** Splits the records of a frame. A record that runs past the end of the frame is an error (the frame is not complete). */
export function decodeGlRecords(words: Uint32Array<ArrayBufferLike>): GlRecord[] {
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

export function glWindow(args: Uint32Array<ArrayBufferLike>): GlWindow {
  const a = (i: number): number => args[i] ?? 0;
  return {
    lid: a(0),
    rect: [a(1) | 0, a(2) | 0, a(3), a(4)],
    clip: [a(5) | 0, a(6) | 0, a(7) | 0, a(8) | 0],
    visible: a(9) !== 0,
  };
}

/**
 * Replays the records of the frames on one WebGL2 context. The state of each GL context (viewport, scissor, clear colour, enabled caps, blend function)
 * is kept here. A clear draws into the context's FBO, whose size is the client size of the window of its last SS_GL_OP_SURFACE record, as the window's
 * default framebuffer is: a viewport smaller than the window draws inside it, and the picture is the whole window.
 * Protocol: ss_opengl.c (record_surface) sends the SURFACE record of a context before each clear or draw whose DC has a window, so the production bridge
 * takes no lookup from a DC. A context with no SURFACE record takes no clear and no draw. surfaceOf is a fixture seam for the unit tests only.
 */
export class GlBridge {
  private readonly gl: GlCore;
  private readonly surfaceOf: GlSurfaceOf;
  private readonly report: (message: string) => void;
  private readonly contexts = new Map<number, GlContextState>();
  private readonly frontByDc = new Map<number, number>();
  /** The largest side of a context's FBO: the smaller of the texture and the renderbuffer limits of the page's WebGL2 context. A larger surface is clamped to it. */
  private readonly maxSize: number;
  private lastGen = 0;

  constructor(gl: GlCore, surfaceOf: GlSurfaceOf = () => null, report: (message: string) => void = () => {}) {
    this.gl = gl;
    this.surfaceOf = surfaceOf;
    this.report = report;
    this.maxSize = Math.min(
      gl.getParameter(GL_MAX_TEXTURE_SIZE) as number,
      gl.getParameter(GL_MAX_RENDERBUFFER_SIZE) as number,
    );
  }

  /** The generation the next batch must carry. */
  get nextGen(): number {
    return this.lastGen + 1;
  }

  /** Replay only contiguous batches. Never draw using guessed state after a gap. */
  replay(frame: GlFrame, records = decodeGlRecords(frame.words), reply?: GlReply): GlPresent[] {
    if (frame.gen !== this.lastGen + 1) throw new Error(`GL bridge is missing generation ${this.lastGen + 1}`);
    const presented: GlPresent[] = [];
    let restore: (() => void) | undefined;
    try {
      for (const record of records) {
        if (record.op === GL_OP_SWAP) {
          if (record.ctx !== 0) {
            const st = this.state(record.ctx);
            if (st.drawn) {
              [st.front, st.target] = [st.target, st.front];
              st.drawn = false;
            }
            st.presented = st.window;
            for (const [dc, ctx] of this.frontByDc) if (ctx === record.ctx) this.frontByDc.delete(dc);
            this.frontByDc.set(frame.dc, record.ctx);
            presented.push({ ctx: record.ctx, dc: frame.dc });
          }
          continue;
        }
        if (isObjectOp(record.op)) restore ??= this.saveObjects();
        if (record.op === GL_OP_QUERY) {
          if (reply) reply(this.query(this.state(record.ctx), record, frame.payload));
        } else this.applyRecord(record, frame.payload);
      }
    } finally {
      restore?.();
    }
    this.lastGen = frame.gen;
    return presented;
  }

  /** Install a checkpoint on a fresh GPU. Archive context IDs keep reused WGL slots distinct. */
  restore(gen: number, records: Iterable<GlRecoveryRecord>, contexts: GlRecoveryContext[]): void {
    if (this.lastGen || this.contexts.size) throw new Error('GL checkpoint requires a fresh bridge');
    const activeSide = new Map<number, 0 | 1>();
    const select = (id: number, side: 0 | 1): void => {
      if ((activeSide.get(id) ?? 0) === side) return;
      const st = this.state(id);
      [st.front, st.target] = [st.target, st.front];
      activeSide.set(id, side);
    };
    const restore = this.saveObjects();
    try {
      for (const { record, payload, side, resetSurface } of records) {
        if (side !== undefined) select(record.ctx, side);
        if (resetSurface) this.state(record.ctx).window = null;
        this.applyRecord(record, payload);
      }
      const live = new Map(contexts.map(({ id, slot }) => [id, slot]));
      const states = new Map<number, GlContextState>();
      for (const { slot, id, back, drawn, presented } of contexts) {
        select(id, back);
        const st = this.state(id);
        st.drawn = drawn && st.target !== null;
        st.presented = presented;
        states.set(slot, st);
      }
      for (const id of this.contexts.keys()) if (!live.has(id)) this.release(id);
      this.contexts.clear();
      for (const [slot, st] of states) this.contexts.set(slot, st);
      for (const { slot, dc } of contexts) if (dc !== undefined) this.frontByDc.set(dc, slot);
    } finally {
      restore();
    }
    this.lastGen = gen;
  }

  private applyRecord(record: GlRecord, payload: Uint8Array<ArrayBufferLike>): void {
    if (record.ctx === 0) throw new Error(`gl-bridge: opcode ${record.op} has no context`);
    if (record.op === GL_OP_CONTEXT_CREATE) {
      if (this.contexts.has(record.ctx)) throw new Error(`GL context ${record.ctx} already exists`);
      this.contexts.set(record.ctx, this.newState());
    } else if (record.op === GL_OP_CONTEXT_DELETE) {
      this.release(record.ctx);
    } else {
      const st = this.state(record.ctx);
      if (isObjectOp(record.op)) this.applyObject(st, record, payload);
      else this.apply(st, record);
    }
  }

  /** The front texture of a context. The current back target is never sampled. */
  texture(ctx: number): WebGLTexture | null {
    return this.contexts.get(ctx)?.front?.color ?? null;
  }

  windows(lid: number): { texture: WebGLTexture; window: GlWindow }[] {
    const out: { texture: WebGLTexture; window: GlWindow }[] = [];
    for (const ctx of this.frontByDc.values()) {
      const window = this.contexts.get(ctx)?.presented;
      const texture = this.texture(ctx);
      if (texture && window?.visible && window.lid === lid) out.push({ window, texture });
    }
    return out;
  }

  /** Frees the FBO, the texture, the depth buffer and the vertex arrays of a context (its wglDeleteContext). */
  release(ctx: number): void {
    const st = this.contexts.get(ctx);
    if (!st) return;
    for (const target of [st.target, st.front]) {
      if (!target) continue;
      this.gl.deleteFramebuffer(target.fbo);
      this.gl.deleteTexture(target.color);
      this.gl.deleteRenderbuffer(target.depth);
    }
    if (st.vao) this.gl.deleteVertexArray(st.vao);
    for (const vao of st.vertexArrays.values()) this.gl.deleteVertexArray(vao);
    for (const fb of st.framebuffers.values()) this.gl.deleteFramebuffer(fb);
    if (--st.objects.users === 0) for (const object of st.objects.names.values()) this.deleteObject(object);
    for (const [dc, owner] of this.frontByDc) if (owner === ctx) this.frontByDc.delete(dc);
    this.contexts.delete(ctx);
  }

  dispose(): void {
    for (const ctx of this.contexts.keys()) this.release(ctx);
  }

  private state(ctx: number): GlContextState {
    const st = this.contexts.get(ctx);
    if (!st) throw new Error(`GL context ${ctx} has not been created`);
    return st;
  }

  private newState(): GlContextState {
    return {
      drawable: 0,
      viewport: null,
      scissor: null,
      clearColor: [0, 0, 0, 0],
      caps: new Set(),
      blend: [GL_ONE, GL_ZERO, GL_ONE, GL_ZERO],
      blendEquation: [GL_FUNC_ADD, GL_FUNC_ADD],
      raster: new Map(),
      attribValues: new Map(),
      framebuffers: new Map(),
      readFramebuffer: 0,
      drawFramebuffer: 0,
      renderbuffer: 0,
      target: null,
      front: null,
      drawn: false,
      window: null,
      presented: null,
      objects: { users: 1, names: new Map() },
      vao: null,
      vertexArrays: new Map(),
      vertexArray: 0,
      arrayBuffer: 0,
      program: 0,
      activeTexture: 0,
      textures: [],
      unpack: 4,
    };
  }

  private apply(st: GlContextState, record: GlRecord): void {
    const a = (i: number): number => record.args[i] ?? 0;
    switch (record.op) {
      case GL_OP_BIND:
        if (st.drawable !== a(0) + a(1) * 2 ** 32) st.window = null;
        st.drawable = a(0) + a(1) * 2 ** 32;
        return;
      case GL_OP_SHARE: {
        const source = this.state(a(0)).objects;
        if (source === st.objects) return;
        if (--st.objects.users === 0) for (const object of st.objects.names.values()) this.deleteObject(object);
        st.objects = source;
        st.objects.users++;
        return;
      }
      case GL_OP_SURFACE:
        st.window = glWindow(record.args);
        return;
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
        this.withTarget(st, () => this.gl.clear(a(0) & ~GL_ACCUM_BUFFER_BIT));
        return;
      case GL_OP_ENABLE:
        st.caps.add(a(0));
        return;
      case GL_OP_DISABLE:
        st.caps.delete(a(0));
        return;
      case GL_OP_BLEND_FUNC:
        st.blend = [a(0), a(1), a(0), a(1)];
        return;
      case GL_OP_BLEND_FUNC_SEPARATE:
        st.blend = [a(0), a(1), a(2), a(3)];
        return;
      case GL_OP_BLEND_EQUATION_SEPARATE:
        st.blendEquation = [a(0), a(1)];
        return;
      case GL_OP_BIND_VERTEX_ARRAY:
        st.vertexArray = a(0);
        return;
      case GL_OP_RASTER:
        st.raster.set(a(0), Array.from(record.args.subarray(1)));
        return;
      case GL_OP_ATTRIB_VALUE:
        st.attribValues.set(a(0), [glFloatOf(a(1)), glFloatOf(a(2)), glFloatOf(a(3)), glFloatOf(a(4))]);
        return;
      case GL_OP_BIND_FRAMEBUFFER:
        if (a(0) !== GL_READ_FRAMEBUFFER) st.drawFramebuffer = a(1);
        if (a(0) !== GL_DRAW_FRAMEBUFFER) st.readFramebuffer = a(1);
        return;
      case GL_OP_BIND_RENDERBUFFER:
        st.renderbuffer = a(0);
        return;
      case GL_OP_RENDERBUFFER_STORAGE: {
        const rb = st.objects.names.get(st.renderbuffer);
        if (rb?.kind !== RENDERBUFFER) return;
        const gl = this.gl;
        const saved = gl.getParameter(GL_RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
        try {
          gl.bindRenderbuffer(GL_RENDERBUFFER, rb.handle);
          gl.renderbufferStorage(GL_RENDERBUFFER, a(0) === 0x84f9 ? GL_DEPTH24_STENCIL8 : a(0), a(1), a(2));
        } finally {
          gl.bindRenderbuffer(GL_RENDERBUFFER, saved);
        }
        return;
      }
      case GL_OP_FRAMEBUFFER_TEXTURE:
      case GL_OP_FRAMEBUFFER_RENDERBUFFER: {
        const obj = st.objects.names.get(a(2));
        const gl = this.gl;
        this.withFramebuffer(st, a(0), (target) => {
          if (record.op === GL_OP_FRAMEBUFFER_TEXTURE) {
            if (!a(2) || obj?.kind === TEXTURE)
              gl.framebufferTexture2D(target, a(1), GL_TEXTURE_2D, (obj?.handle as WebGLTexture) ?? null, a(3));
          } else if (!a(2) || obj?.kind === RENDERBUFFER) {
            gl.framebufferRenderbuffer(target, a(1), GL_RENDERBUFFER, (obj?.handle as WebGLRenderbuffer) ?? null);
          }
        });
        return;
      }
      case GL_OP_DRAW_BUFFERS:
        if (st.drawFramebuffer) this.withFramebuffer(st, GL_DRAW_FRAMEBUFFER, () => this.gl.drawBuffers(record.args));
        else st.defaultDrawBuffers = Array.from(record.args, (mode) => (mode === 0x0405 ? GL_COLOR_ATTACHMENT0 : mode));
        return;
      case GL_OP_READ_BUFFER:
        if (st.readFramebuffer) this.withFramebuffer(st, GL_READ_FRAMEBUFFER, () => this.gl.readBuffer(a(0)));
        else st.defaultReadBuffer = a(0) === 0x0405 ? GL_COLOR_ATTACHMENT0 : a(0);
        return;
      case GL_OP_BLIT_FRAMEBUFFER:
        this.blit(st, record.args);
        return;
      case GL_OP_FLUSH:
        this.gl.flush();
        return;
      default:
        return;
    }
  }

  private deleteObject(object: GlObject): void {
    const gl = this.gl;
    switch (object.kind) {
      case BUFFER:
        gl.deleteBuffer(object.handle);
        break;
      case TEXTURE:
        gl.deleteTexture(object.handle);
        break;
      case RENDERBUFFER:
        gl.deleteRenderbuffer(object.handle);
        break;
      case SHADER:
        gl.deleteShader(object.handle);
        break;
      case PROGRAM:
        gl.deleteProgram(object.handle);
        break;
    }
  }

  private saveObjects(): () => void {
    const gl = this.gl;
    const program = gl.getParameter(0x8b8d) as WebGLProgram | null;
    const vao = gl.getParameter(0x85b5) as WebGLVertexArrayObject | null;
    const array = gl.getParameter(0x8894) as WebGLBuffer | null;
    const active = gl.getParameter(0x84e0) as number;
    const alignment = gl.getParameter(0x0cf5) as number;
    const row = gl.getParameter(0x0cf2) as number;
    const textures: (WebGLTexture | null)[] = [];
    for (let i = 0; i < TEXTURE_UNITS; i++) {
      gl.activeTexture(0x84c0 + i);
      textures.push(gl.getParameter(GL_TEXTURE_BINDING_2D) as WebGLTexture | null);
    }
    gl.activeTexture(active);
    gl.pixelStorei(0x0cf2, 0);
    return () => {
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.bindBuffer(0x8892, array);
      textures.forEach((texture, i) => {
        gl.activeTexture(0x84c0 + i);
        gl.bindTexture(GL_TEXTURE_2D, texture);
      });
      gl.activeTexture(active);
      gl.pixelStorei(0x0cf5, alignment);
      gl.pixelStorei(0x0cf2, row);
    };
  }

  private applyObject(st: GlContextState, record: GlRecord, payload: Uint8Array<ArrayBufferLike>): void {
    const gl = this.gl;
    const a = (i: number): number => record.args[i] ?? 0;
    const bytes = (offset: number, length: number, align = 1): Uint8Array<ArrayBufferLike> => {
      // A fresh empty array: a view at an odd payload offset cannot be re-typed as a Uint16Array or Float32Array, even with no elements.
      if (!length) return new Uint8Array(0);
      if (offset + length > payload.length) throw new Error('gl-bridge: command payload is out of bounds');
      if ((payload.byteOffset + offset) % align)
        throw new Error(`gl-bridge: command payload at offset ${offset} is not ${align}-byte aligned`);
      return payload.subarray(offset, offset + length);
    };
    const names = st.objects.names;
    const array = (id: number): WebGLBuffer | null => {
      const buffer = names.get(id);
      return buffer?.kind === BUFFER ? buffer.handle : null;
    };
    const bindTexture = (unit: number): void => {
      const texture = names.get(st.textures[unit] ?? 0);
      gl.activeTexture(0x84c0 + unit);
      gl.bindTexture(GL_TEXTURE_2D, texture?.kind === TEXTURE ? texture.handle : null);
    };
    // Attribute and element-buffer state is per VAO, so every such call binds the guest's current vertex array first.
    const bindVao = (): boolean => {
      let vao: WebGLVertexArrayObject | null | undefined;
      if (st.vertexArray) vao = st.vertexArrays.get(st.vertexArray);
      else vao = st.vao ??= gl.createVertexArray();
      if (!vao) return false;
      gl.bindVertexArray(vao);
      return true;
    };
    const obj = names.get(a(0));
    switch (record.op) {
      case GL_OP_NEW: {
        const id = a(1);
        if (a(0) === BUFFER) {
          const handle = gl.createBuffer();
          if (handle) names.set(id, { kind: BUFFER, handle });
        } else if (a(0) === TEXTURE) {
          const handle = gl.createTexture();
          if (handle) names.set(id, { kind: TEXTURE, handle });
        } else if (a(0) === SHADER) {
          const handle = gl.createShader(a(2));
          if (handle) names.set(id, { kind: SHADER, handle, fragment: a(2) === 0x8b30 });
        } else if (a(0) === PROGRAM) {
          const handle = gl.createProgram();
          if (handle) names.set(id, { kind: PROGRAM, handle, attempted: false, linked: false, uniforms: new Map() });
        } else if (a(0) === VERTEX_ARRAY) {
          const handle = gl.createVertexArray();
          if (handle) st.vertexArrays.set(id, handle);
        } else if (a(0) === FRAMEBUFFER) {
          const handle = gl.createFramebuffer();
          if (handle) st.framebuffers.set(id, handle);
        } else if (a(0) === RENDERBUFFER) {
          const handle = gl.createRenderbuffer();
          if (handle) names.set(id, { kind: RENDERBUFFER, handle });
        }
        break;
      }
      case GL_OP_DELETE: {
        if (a(0) === FRAMEBUFFER) {
          const fb = st.framebuffers.get(a(1));
          if (fb) gl.deleteFramebuffer(fb);
          st.framebuffers.delete(a(1));
          if (st.drawFramebuffer === a(1)) st.drawFramebuffer = 0;
          if (st.readFramebuffer === a(1)) st.readFramebuffer = 0;
          break;
        }
        if (a(0) === VERTEX_ARRAY) {
          const vao = st.vertexArrays.get(a(1));
          if (vao) gl.deleteVertexArray(vao);
          st.vertexArrays.delete(a(1));
          if (st.vertexArray === a(1)) st.vertexArray = 0;
          break;
        }
        const object = names.get(a(1));
        if (object?.kind === a(0)) {
          this.deleteObject(object);
          names.delete(a(1));
          if (object.kind === RENDERBUFFER && st.renderbuffer === a(1)) st.renderbuffer = 0;
        }
        break;
      }
      // Only the two targets ss_opengl.c sends (buffer_binding) are bound. Any other target would bind on the page's shared context,
      // and saveObjects restores neither it nor the page's binding, so it is dropped.
      case GL_OP_BIND_BUFFER:
        if (a(0) === GL_ARRAY_BUFFER) st.arrayBuffer = a(1);
        else if (a(0) === GL_ELEMENT_ARRAY_BUFFER && bindVao()) gl.bindBuffer(a(0), array(a(1)));
        break;
      case GL_OP_BUFFER_DATA:
        if (a(0) === GL_ARRAY_BUFFER) gl.bindBuffer(a(0), array(st.arrayBuffer));
        else if (a(0) !== GL_ELEMENT_ARRAY_BUFFER || !bindVao()) break;
        if (a(3) === NO_DATA) gl.bufferData(a(0), a(1), a(2));
        else gl.bufferData(a(0), bytes(a(3), a(1)), a(2));
        break;
      case GL_OP_BUFFER_SUB_DATA:
        if (a(0) === GL_ARRAY_BUFFER) gl.bindBuffer(a(0), array(st.arrayBuffer));
        else if (a(0) !== GL_ELEMENT_ARRAY_BUFFER || !bindVao()) break;
        gl.bufferSubData(a(0), a(1), bytes(a(3), a(2)));
        break;
      case GL_OP_SHADER_SOURCE:
        if (obj?.kind === SHADER)
          gl.shaderSource(obj.handle, toEssl300(decoder.decode(Uint8Array.from(bytes(a(2), a(1)))), obj.fragment));
        break;
      case GL_OP_COMPILE:
        if (obj?.kind === SHADER) {
          gl.compileShader(obj.handle);
          if (!gl.getShaderParameter(obj.handle, 0x8b81))
            this.report(`shader ${a(0)}: ${gl.getShaderInfoLog(obj.handle)}`);
        }
        break;
      case GL_OP_ATTACH: {
        const shader = names.get(a(1));
        if (obj?.kind === PROGRAM && shader?.kind === SHADER) gl.attachShader(obj.handle, shader.handle);
        break;
      }
      case GL_OP_DETACH: {
        const shader = names.get(a(1));
        if (obj?.kind === PROGRAM && shader?.kind === SHADER) gl.detachShader(obj.handle, shader.handle);
        break;
      }
      case GL_OP_BIND_ATTRIB_LOCATION:
        if (obj?.kind === PROGRAM)
          gl.bindAttribLocation(obj.handle, a(1), decoder.decode(Uint8Array.from(bytes(a(3), a(2)))));
        break;
      case GL_OP_LINK:
        if (obj?.kind === PROGRAM) {
          obj.attempted = true;
          gl.linkProgram(obj.handle);
          obj.linked = Boolean(gl.getProgramParameter(obj.handle, 0x8b82));
          obj.uniforms.clear();
          if (!obj.linked) this.report(`program ${a(0)}: ${gl.getProgramInfoLog(obj.handle)}`);
        }
        break;
      case GL_OP_VALIDATE:
        if (obj?.kind === PROGRAM) gl.validateProgram(obj.handle);
        break;
      case GL_OP_USE:
        st.program = a(0);
        break;
      case GL_OP_UNIFORM_LOCATION:
        if (obj?.kind === PROGRAM && obj.linked)
          obj.uniforms.set(a(1), gl.getUniformLocation(obj.handle, decoder.decode(Uint8Array.from(bytes(a(3), a(2))))));
        break;
      case GL_OP_UNIFORM: {
        const p = names.get(st.program);
        if (p?.kind !== PROGRAM || !p.linked) break;
        const loc = p.uniforms.get(a(0));
        if (!loc) break;
        gl.useProgram(p.handle);
        this.uniform(loc, a(1), a(2), a(3), a(4), a(5) !== 0, bytes(a(6), a(2) * a(3) * a(4) * 4, 4));
        break;
      }
      // st.activeTexture is the only unit the texture records bind, so refusing a unit here bounds all of them. A unit above the limit would bind
      // on the page's shared context, which saveObjects neither saves nor restores; the throw stops this window's GL (runGl reports it).
      case GL_OP_ACTIVE_TEXTURE:
        if (a(0) >= TEXTURE_UNITS) throw new Error(`gl-bridge: texture unit ${a(0)} is not one the guest is told of`);
        st.activeTexture = a(0);
        break;
      case GL_OP_BIND_TEXTURE:
        st.textures[st.activeTexture] = a(1);
        break;
      case GL_OP_UNPACK_ALIGNMENT:
        st.unpack = a(0);
        break;
      case GL_OP_TEX_IMAGE:
      case GL_OP_TEX_SUB_IMAGE: {
        bindTexture(st.activeTexture);
        gl.pixelStorei(0x0cf5, st.unpack);
        const format = a(6),
          type = a(7);
        const texel = texelLayout(format, type);
        const row = a(4) * texel.bytes;
        const length = a(5) ? Math.ceil(row / st.unpack) * st.unpack * (a(5) - 1) + row : 0;
        const align = texel.pixels === 'u32' ? 4 : texel.pixels === 'u16' ? 2 : 1;
        const data = a(8) === NO_DATA ? null : bytes(a(8), length, align);
        const pixels =
          !data || align === 1
            ? data
            : align === 2
              ? new Uint16Array(data.buffer, data.byteOffset, length / 2)
              : new Uint32Array(data.buffer, data.byteOffset, length / 4);
        if (record.op === GL_OP_TEX_IMAGE) {
          const internal =
            a(2) === 3
              ? 0x1907
              : a(2) === 4
                ? GL_RGBA
                : a(2) === 0x1903
                  ? 0x8229
                  : a(2) === 0x8227
                    ? 0x822b
                    : a(2) === 0x1902
                      ? type === 0x1403
                        ? 0x81a5
                        : 0x81a6
                      : a(2) === 0x84f9
                        ? GL_DEPTH24_STENCIL8
                        : a(2);
          gl.texImage2D(a(0), a(1), internal, a(4), a(5), 0, format, type, pixels);
        } else if (pixels) {
          gl.texSubImage2D(a(0), a(1), a(2), a(3), a(4), a(5), format, type, pixels);
        }
        break;
      }
      case GL_OP_TEX_PARAMETER:
        bindTexture(st.activeTexture);
        gl.texParameteri(a(0), a(1), a(2) === 0x2900 ? 0x812f : a(2)); // GL_CLAMP -> CLAMP_TO_EDGE
        break;
      case GL_OP_TEX_PARAMETER_FLOAT:
        bindTexture(st.activeTexture);
        gl.texParameterf(a(0), a(1), glFloatOf(a(2)));
        break;
      // Only GL_TEXTURE_2D is sent (ss_opengl.c refuses any other target), and it is bound as the texture records bind it.
      case GL_OP_GENERATE_MIPMAP:
        if (a(0) !== GL_TEXTURE_2D) break;
        bindTexture(st.activeTexture);
        gl.generateMipmap(a(0));
        break;
      case GL_OP_ATTRIB_POINTER:
        if (bindVao()) {
          gl.bindBuffer(0x8892, array(st.arrayBuffer));
          gl.vertexAttribPointer(a(0), a(1), a(2), a(3) !== 0, a(4), a(5));
        }
        break;
      case GL_OP_ATTRIB_ENABLE:
        if (bindVao()) {
          if (a(1)) gl.enableVertexAttribArray(a(0));
          else gl.disableVertexAttribArray(a(0));
        }
        break;
      case GL_OP_VERTEX_ATTRIB_DIVISOR:
        if (bindVao()) gl.vertexAttribDivisor(a(0), a(1));
        break;
      case GL_OP_DRAW_ARRAYS:
      case GL_OP_DRAW_ELEMENTS:
      case GL_OP_DRAW_ARRAYS_INSTANCED:
      case GL_OP_DRAW_ELEMENTS_INSTANCED: {
        const p = names.get(st.program);
        if (p?.kind !== PROGRAM || !p.attempted || !bindVao()) break;
        // A program that failed to link draws nothing, but the frame still counts as drawn: GlRecovery swaps on the same condition.
        this.withTarget(st, () => {
          if (!p.linked) return;
          gl.useProgram(p.handle);
          for (let i = 0; i < TEXTURE_UNITS; i++) bindTexture(i);
          const attribs = Array.from(st.attribValues, ([index, value]) => {
            const saved = quad(gl.getVertexAttrib(index, 0x8626)); // CURRENT_VERTEX_ATTRIB
            gl.vertexAttrib4f(index, ...value);
            return { index, saved };
          });
          try {
            if (record.op === GL_OP_DRAW_ARRAYS) gl.drawArrays(a(0), a(1), a(2));
            else if (record.op === GL_OP_DRAW_ELEMENTS) gl.drawElements(a(0), a(1), a(2), a(3));
            else if (record.op === GL_OP_DRAW_ARRAYS_INSTANCED) gl.drawArraysInstanced(a(0), a(1), a(2), a(3));
            else gl.drawElementsInstanced(a(0), a(1), a(2), a(3), a(4));
          } finally {
            for (const { index, saved } of attribs) gl.vertexAttrib4f(index, ...saved);
          }
        });
        break;
      }
    }
  }

  private uniform(
    loc: WebGLUniformLocation,
    type: number,
    cols: number,
    rows: number,
    count: number,
    transpose: boolean,
    data: Uint8Array<ArrayBufferLike>,
  ): void {
    const gl = this.gl;
    const length = data.byteLength / 4;
    if (type === 0) {
      const v = new Float32Array(data.buffer, data.byteOffset, length);
      if (cols === 1) gl.uniform1fv(loc, v);
      else if (cols === 2) gl.uniform2fv(loc, v);
      else if (cols === 3) gl.uniform3fv(loc, v);
      else if (cols === 4) gl.uniform4fv(loc, v);
    } else if (type === 1) {
      const v = new Int32Array(data.buffer, data.byteOffset, length);
      if (cols === 1) gl.uniform1iv(loc, v);
      else if (cols === 2) gl.uniform2iv(loc, v);
      else if (cols === 3) gl.uniform3iv(loc, v);
      else if (cols === 4) gl.uniform4iv(loc, v);
    } else if (type === 2) {
      const v = new Uint32Array(data.buffer, data.byteOffset, length);
      if (cols === 1) gl.uniform1uiv(loc, v);
      else if (cols === 2) gl.uniform2uiv(loc, v);
      else if (cols === 3) gl.uniform3uiv(loc, v);
      else if (cols === 4) gl.uniform4uiv(loc, v);
    } else if (type === 3) {
      let v = new Float32Array(data.buffer, data.byteOffset, length);
      if (transpose) {
        const t = new Float32Array(length);
        for (let i = 0; i < count; i++) {
          const base = i * cols * rows;
          for (let x = 0; x < cols; x++)
            for (let y = 0; y < rows; y++) t[base + x * rows + y] = v[base + y * cols + x]!;
        }
        v = t;
      }
      switch (cols * 10 + rows) {
        case 22:
          gl.uniformMatrix2fv(loc, false, v);
          break;
        case 23:
          gl.uniformMatrix2x3fv(loc, false, v);
          break;
        case 24:
          gl.uniformMatrix2x4fv(loc, false, v);
          break;
        case 32:
          gl.uniformMatrix3x2fv(loc, false, v);
          break;
        case 33:
          gl.uniformMatrix3fv(loc, false, v);
          break;
        case 34:
          gl.uniformMatrix3x4fv(loc, false, v);
          break;
        case 42:
          gl.uniformMatrix4x2fv(loc, false, v);
          break;
        case 43:
          gl.uniformMatrix4x3fv(loc, false, v);
          break;
        case 44:
          gl.uniformMatrix4fv(loc, false, v);
          break;
      }
    }
  }

  private query(st: GlContextState, record: GlRecord, payload: GlFrame['payload']): GlQueryReply {
    const [kind, id = 0, param = 0, offset = 0] = record.args;
    const gl = this.gl;
    if (kind === GlQuery.Finish) {
      gl.finish();
      return {};
    }
    if (kind === GlQuery.Framebuffer) {
      const binding = id === GL_READ_FRAMEBUFFER ? st.readFramebuffer : st.drawFramebuffer;
      if (!binding) return { value: this.surface(st) ? 0x8cd5 : 0x8219 }; // COMPLETE / UNDEFINED
      let result: GlQueryReply = { error: GL_INVALID_OPERATION };
      this.withFramebuffer(st, id, (target) => {
        result = { value: gl.checkFramebufferStatus(target) };
      });
      return result;
    }
    const obj = st.objects.names.get(id);
    if (!obj) return { error: GL_INVALID_VALUE };
    const logLength = (log: string | null): number => (log ? encoder.encode(log).length + 1 : 0);
    if (kind === GlQuery.Shader || kind === GlQuery.ShaderLog) {
      if (obj.kind !== SHADER) return { error: GL_INVALID_OPERATION };
      if (kind === GlQuery.ShaderLog) return { text: gl.getShaderInfoLog(obj.handle) ?? '' };
      if (param === 0x8b84) return { value: logLength(gl.getShaderInfoLog(obj.handle)) };
      if (param === 0x8b88) return { value: logLength(gl.getShaderSource(obj.handle)) }; // SHADER_SOURCE_LENGTH
      if (param === 0x8b4f || param === 0x8b80 || param === 0x8b81)
        return { value: Number(gl.getShaderParameter(obj.handle, param)) };
      return { error: GL_INVALID_ENUM };
    }
    if (obj.kind !== PROGRAM) return { error: GL_INVALID_OPERATION };
    if (kind === GlQuery.ProgramLog) return { text: gl.getProgramInfoLog(obj.handle) ?? '' };
    if (kind === GlQuery.AttribLocation) {
      if (!obj.linked) return { error: GL_INVALID_OPERATION };
      if (param && offset + param > payload.length) return { error: GL_INVALID_VALUE };
      const name = param ? decoder.decode(Uint8Array.from(payload.subarray(offset, offset + param))) : '';
      return { value: gl.getAttribLocation(obj.handle, name) };
    }
    if (kind === GlQuery.ActiveAttrib || kind === GlQuery.ActiveUniform) {
      const info =
        kind === GlQuery.ActiveAttrib ? gl.getActiveAttrib(obj.handle, param) : gl.getActiveUniform(obj.handle, param);
      return info ? { size: info.size, type: info.type, text: info.name } : { error: GL_INVALID_VALUE };
    }
    if (kind === GlQuery.Program) {
      if (param === 0x8b84) return { value: logLength(gl.getProgramInfoLog(obj.handle)) };
      if (param === 0x8b85) return { value: gl.getAttachedShaders(obj.handle)?.length ?? 0 };
      if (param === 0x8b87 || param === 0x8b8a) {
        const uniforms = param === 0x8b87;
        const count = Number(gl.getProgramParameter(obj.handle, uniforms ? 0x8b86 : 0x8b89));
        let max = 0;
        for (let i = 0; i < count; i++) {
          const info = uniforms ? gl.getActiveUniform(obj.handle, i) : gl.getActiveAttrib(obj.handle, i);
          max = Math.max(max, logLength(info?.name ?? null));
        }
        return { value: max };
      }
      if (param === 0x8b80 || param === 0x8b82 || param === 0x8b83 || param === 0x8b86 || param === 0x8b89)
        return { value: Number(gl.getProgramParameter(obj.handle, param)) };
    }
    return { error: GL_INVALID_ENUM };
  }

  private withFramebuffer(st: GlContextState, target: number, run: (effective: number) => void): void {
    const gl = this.gl;
    const read = target === GL_READ_FRAMEBUFFER;
    const fb = st.framebuffers.get(read ? st.readFramebuffer : st.drawFramebuffer);
    if (!fb) return;
    const effective = read ? GL_READ_FRAMEBUFFER : GL_DRAW_FRAMEBUFFER;
    const saved = gl.getParameter(
      read ? GL_READ_FRAMEBUFFER_BINDING : GL_FRAMEBUFFER_BINDING,
    ) as WebGLFramebuffer | null;
    try {
      gl.bindFramebuffer(effective, fb);
      run(effective);
    } finally {
      gl.bindFramebuffer(effective, saved);
    }
  }

  private surface(st: GlContextState): { width: number; height: number } | null {
    const surface = st.window ? { width: st.window.rect[2], height: st.window.rect[3] } : this.surfaceOf(st.drawable);
    if (!surface || surface.width <= 0 || surface.height <= 0) return null;
    return { width: Math.min(surface.width, this.maxSize), height: Math.min(surface.height, this.maxSize) };
  }

  private blit(st: GlContextState, args: GlRecord['args']): void {
    const gl = this.gl;
    const surface = this.surface(st);
    if ((!st.readFramebuffer || !st.drawFramebuffer) && !surface) return;
    const saved = this.saveState();
    try {
      const window =
        surface && (!st.readFramebuffer || !st.drawFramebuffer) ? this.target(st, surface.width, surface.height) : null;
      const read = st.readFramebuffer ? st.framebuffers.get(st.readFramebuffer) : window?.fbo;
      const draw = st.drawFramebuffer ? st.framebuffers.get(st.drawFramebuffer) : window?.fbo;
      if (!read || !draw) return;
      gl.bindFramebuffer(GL_READ_FRAMEBUFFER, read);
      gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, draw);
      if (!st.readFramebuffer && st.defaultReadBuffer !== undefined) gl.readBuffer(st.defaultReadBuffer);
      if (!st.drawFramebuffer && st.defaultDrawBuffers) gl.drawBuffers(st.defaultDrawBuffers);
      if (st.caps.has(GL_SCISSOR_TEST)) gl.enable(GL_SCISSOR_TEST);
      else gl.disable(GL_SCISSOR_TEST);
      gl.scissor(...(st.scissor ?? [0, 0, surface?.width ?? 0, surface?.height ?? 0]));
      const a = (i: number): number => (args[i] ?? 0) | 0;
      gl.blitFramebuffer(a(0), a(1), a(2), a(3), a(4), a(5), a(6), a(7), a(8), a(9));
      if (!st.drawFramebuffer) st.drawn = true;
    } finally {
      this.restoreState(saved);
    }
  }

  private applyRaster(st: GlContextState): () => void {
    const gl = this.gl;
    const restore: (() => void)[] = [];
    const p = (key: number): number => Number(gl.getParameter(key));
    const stencil = !!gl.isEnabled(GL_STENCIL_TEST);
    if (stencil !== st.caps.has(GL_STENCIL_TEST)) {
      if (stencil) gl.disable(GL_STENCIL_TEST);
      else gl.enable(GL_STENCIL_TEST);
      restore.push(() => (stencil ? gl.enable(GL_STENCIL_TEST) : gl.disable(GL_STENCIL_TEST)));
    }
    for (const [key, [x = 0, y = 0, z = 0, w = 0]] of st.raster) {
      switch (key) {
        case GlRaster.ColorMask: {
          const old = quad(gl.getParameter(0x0c23));
          restore.push(() => gl.colorMask(!!old[0], !!old[1], !!old[2], !!old[3]));
          gl.colorMask(!!x, !!y, !!z, !!w);
          break;
        }
        case GlRaster.DepthMask: {
          const old = p(0x0b72);
          restore.push(() => gl.depthMask(!!old));
          gl.depthMask(!!x);
          break;
        }
        case GlRaster.DepthFunc: {
          const old = p(0x0b74);
          restore.push(() => gl.depthFunc(old));
          gl.depthFunc(x);
          break;
        }
        case GlRaster.CullFace: {
          const old = p(0x0b45);
          restore.push(() => gl.cullFace(old));
          gl.cullFace(x);
          break;
        }
        case GlRaster.FrontFace: {
          const old = p(0x0b46);
          restore.push(() => gl.frontFace(old));
          gl.frontFace(x);
          break;
        }
        case GlRaster.StencilFunc: {
          const front = [p(0x0b92), p(0x0b97), p(0x0b93)] as const;
          const back = [p(0x8800), p(0x8ca3), p(0x8ca4)] as const;
          restore.push(() => {
            gl.stencilFuncSeparate(0x0404, ...front);
            gl.stencilFuncSeparate(0x0405, ...back);
          });
          gl.stencilFunc(x, y | 0, z);
          break;
        }
        case GlRaster.StencilOp: {
          const front = [p(0x0b94), p(0x0b95), p(0x0b96)] as const;
          const back = [p(0x8801), p(0x8802), p(0x8803)] as const;
          restore.push(() => {
            gl.stencilOpSeparate(0x0404, ...front);
            gl.stencilOpSeparate(0x0405, ...back);
          });
          gl.stencilOp(x, y, z);
          break;
        }
        case GlRaster.StencilMask: {
          const front = p(0x0b98),
            back = p(0x8ca5);
          restore.push(() => {
            gl.stencilMaskSeparate(0x0404, front);
            gl.stencilMaskSeparate(0x0405, back);
          });
          gl.stencilMask(x);
          break;
        }
        case GlRaster.ClearDepth: {
          const old = p(0x0b73);
          restore.push(() => gl.clearDepth(old));
          gl.clearDepth(glFloatOf(x));
          break;
        }
        case GlRaster.ClearStencil: {
          const old = p(0x0b91);
          restore.push(() => gl.clearStencil(old));
          gl.clearStencil(x | 0);
          break;
        }
      }
    }
    return () => {
      for (const reset of restore) reset();
    };
  }

  /**
   * Draws the clear into the FBO of the context, then restores the state the page left (a clear changes nothing the page can see). The FBO covers the
   * window of the DC the context is bound to; a window with no surface (or an empty one) takes no clear.
   */
  private withTarget(st: GlContextState, draw: () => void): void {
    const surface = this.surface(st);
    if (!surface && !st.drawFramebuffer) return;
    const { width, height } = surface ?? { width: 0, height: 0 };
    const saved = this.saveState();
    let restoreRaster: (() => void) | undefined;
    try {
      const gl = this.gl;
      if (st.drawFramebuffer) {
        const fb = st.framebuffers.get(st.drawFramebuffer);
        if (!fb) return;
        gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, fb);
      } else {
        gl.bindFramebuffer(GL_FRAMEBUFFER, this.target(st, width, height).fbo);
        if (st.defaultDrawBuffers) gl.drawBuffers(st.defaultDrawBuffers);
      }
      gl.viewport(...(st.viewport ?? [0, 0, width, height]));
      gl.scissor(...(st.scissor ?? [0, 0, width, height]));
      for (const cap of CAPS) {
        if (st.caps.has(cap)) gl.enable(cap);
        else gl.disable(cap);
      }
      gl.blendFuncSeparate(...st.blend);
      gl.blendEquationSeparate(...st.blendEquation);
      gl.clearColor(...st.clearColor);
      restoreRaster = this.applyRaster(st);
      draw();
      if (!st.drawFramebuffer) st.drawn = true;
    } finally {
      restoreRaster?.();
      this.restoreState(saved);
    }
  }

  private saveState(): GlSavedState {
    const gl = this.gl;
    return {
      framebuffer: gl.getParameter(GL_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      readFramebuffer: (gl.getParameter(GL_READ_FRAMEBUFFER_BINDING) ?? null) as WebGLFramebuffer | null,
      texture: gl.getParameter(GL_TEXTURE_BINDING_2D) as WebGLTexture | null,
      renderbuffer: gl.getParameter(GL_RENDERBUFFER_BINDING) as WebGLRenderbuffer | null,
      viewport: quad(gl.getParameter(GL_VIEWPORT)),
      scissor: quad(gl.getParameter(GL_SCISSOR_BOX)),
      clearColor: quad(gl.getParameter(GL_COLOR_CLEAR_VALUE)),
      blend: [
        gl.getParameter(GL_BLEND_SRC_RGB) as number,
        gl.getParameter(GL_BLEND_DST_RGB) as number,
        gl.getParameter(GL_BLEND_SRC_ALPHA) as number,
        gl.getParameter(GL_BLEND_DST_ALPHA) as number,
      ],
      blendEquation: [
        gl.getParameter(GL_BLEND_EQUATION_RGB) as number,
        gl.getParameter(GL_BLEND_EQUATION_ALPHA) as number,
      ],
      caps: CAPS.map((cap) => gl.isEnabled(cap)),
    };
  }

  private restoreState(s: GlSavedState): void {
    const gl = this.gl;
    if (s.framebuffer === s.readFramebuffer) gl.bindFramebuffer(GL_FRAMEBUFFER, s.framebuffer);
    else {
      gl.bindFramebuffer(GL_DRAW_FRAMEBUFFER, s.framebuffer);
      gl.bindFramebuffer(GL_READ_FRAMEBUFFER, s.readFramebuffer);
    }
    gl.bindTexture(GL_TEXTURE_2D, s.texture);
    gl.bindRenderbuffer(GL_RENDERBUFFER, s.renderbuffer);
    gl.viewport(...s.viewport);
    gl.scissor(...s.scissor);
    gl.clearColor(...s.clearColor);
    gl.blendFuncSeparate(s.blend[0], s.blend[1], s.blend[2], s.blend[3]);
    gl.blendEquationSeparate(s.blendEquation[0], s.blendEquation[1]);
    CAPS.forEach((cap, i) => {
      if (s.caps[i]) gl.enable(cap);
      else gl.disable(cap);
    });
  }

  /** The FBO of a context, created at its first use and resized when the window's size changes. The size is within the GPU limit (see clear). */
  private target(st: GlContextState, width: number, height: number): GlTarget {
    const gl = this.gl;
    if (st.target === null) {
      const fbo = gl.createFramebuffer();
      const color = gl.createTexture();
      const depth = gl.createRenderbuffer();
      if (!fbo || !color || !depth) {
        if (fbo) gl.deleteFramebuffer(fbo);
        if (color) gl.deleteTexture(color);
        if (depth) gl.deleteRenderbuffer(depth);
        throw new Error('gl-bridge: a WebGL2 target could not be created');
      }
      st.target = { fbo, color, depth, width: 0, height: 0 };
      gl.bindFramebuffer(GL_FRAMEBUFFER, fbo);
      gl.bindTexture(GL_TEXTURE_2D, color);
      gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
      gl.texParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
      gl.framebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, color, 0);
      gl.bindRenderbuffer(GL_RENDERBUFFER, depth);
      gl.framebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_STENCIL_ATTACHMENT, GL_RENDERBUFFER, depth);
    }
    const target = st.target;
    if (target.width !== width || target.height !== height) {
      gl.bindTexture(GL_TEXTURE_2D, target.color);
      gl.texImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, null);
      gl.bindRenderbuffer(GL_RENDERBUFFER, target.depth);
      gl.renderbufferStorage(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, width, height);
      gl.bindFramebuffer(GL_FRAMEBUFFER, target.fbo);
      if (gl.checkFramebufferStatus(GL_FRAMEBUFFER) !== 0x8cd5) throw new Error('gl-bridge: incomplete WebGL2 target');
      target.width = width;
      target.height = height;
    }
    return target;
  }
}
