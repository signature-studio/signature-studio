import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  GL_FRAME_HEADER_WORDS,
  GL_FRAME_MAGIC,
  GL_FRAME_VERSION,
  GL_OP_BIND,
  GL_OP_BLEND_FUNC,
  GL_OP_BLEND_FUNC_SEPARATE,
  GL_OP_BLEND_EQUATION_SEPARATE,
  GL_OP_CLEAR,
  GL_OP_CLEAR_COLOR,
  GL_OP_CONTEXT_CREATE,
  GL_OP_CONTEXT_DELETE,
  GL_OP_BIND_VERTEX_ARRAY,
  GL_OP_DELETE,
  GL_OP_DISABLE,
  GL_OP_ENABLE,
  GL_OP_SCISSOR,
  GL_OP_SWAP,
  GL_OP_VIEWPORT,
  GL_OP_NEW,
  GL_OP_SHARE,
  GL_OP_SURFACE,
  GL_OP_SHADER_SOURCE,
  GL_OP_COMPILE,
  GL_OP_ATTACH,
  GL_OP_LINK,
  GL_OP_USE,
  GL_OP_UNIFORM_LOCATION,
  GL_OP_UNIFORM,
  GL_OP_BIND_BUFFER,
  GL_OP_BUFFER_DATA,
  GL_OP_ACTIVE_TEXTURE,
  GL_OP_BIND_TEXTURE,
  GL_OP_TEX_IMAGE,
  GL_OP_TEX_SUB_IMAGE,
  GL_OP_TEX_PARAMETER,
  GL_OP_ATTRIB_POINTER,
  GL_OP_ATTRIB_ENABLE,
  GL_OP_DRAW_ARRAYS,
  GL_OP_DRAW_ELEMENTS,
  GL_OP_BUFFER_SUB_DATA,
  GL_OP_DRAW_ARRAYS_INSTANCED,
  GL_OP_DRAW_ELEMENTS_INSTANCED,
  GL_OP_VERTEX_ATTRIB_DIVISOR,
  GL_OP_GENERATE_MIPMAP,
  GL_OP_DETACH,
  GL_OP_BIND_FRAMEBUFFER,
  GL_OP_BIND_RENDERBUFFER,
  GL_OP_RENDERBUFFER_STORAGE,
  GL_OP_FRAMEBUFFER_TEXTURE,
  GL_OP_FRAMEBUFFER_RENDERBUFFER,
  GL_OP_BLIT_FRAMEBUFFER,
  GL_OP_DRAW_BUFFERS,
  GL_OP_READ_BUFFER,
  GL_OP_RASTER,
  GL_OP_QUERY,
  GL_READ_FRAMEBUFFER,
  GL_DRAW_FRAMEBUFFER,
  FRAMEBUFFER,
  RENDERBUFFER,
  GlQuery,
  GlRaster,
  GL_BATCH_WORDS,
  GlBridge,
  TEXTURE_UNITS,
  type GlCore,
  type GlStateApi,
  type GlFrame,
  GlQueueReader,
  decodeGlRecords,
  glFloatOf,
  readGlFrame,
  texelLayout,
  toEssl300,
} from '../../src/engine/gl-bridge.ts';
import { GlRecovery } from '../../src/engine/gl-recovery.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const header = fs.readFileSync(path.join(REPO, 'lift/runtime/ss_opengl.h'), 'utf8');
const def = (n: string): number => Number(new RegExp(`#define ${n}\\s+(0x[0-9a-fA-F]+|\\d+)u?`).exec(header)?.[1]);

/** A record as ss_opengl.c writes it: the header word (context, argument count, opcode), then the arguments. */
function record(ctx: number, op: number, ...args: number[]): number[] {
  return [ctx * 2 ** 24 + args.length * 2 ** 16 + op, ...args];
}

/** The gen of the next frame made by glFrame: the frames of a test are replayed in the order they are made, from gen 1. */
let nextGen = 1;
/** The client size of the test window, the surface of every DC (null: a window with no surface). A test resizes the window by setting it. */
let surface: { width: number; height: number } | null = { width: 640, height: 480 };
const surfaceOf = (): { width: number; height: number } | null => surface;
beforeEach(() => {
  nextGen = 1;
  surface = { width: 640, height: 480 };
});

function glFrame(words: ArrayLike<number>, dc = 0, payload: GlFrame['payload'] = new Uint8Array()): GlFrame {
  return { gen: nextGen++, words: Uint32Array.from(words), dc, payload };
}

function firstFrame(words: number[], dc = 0): GlFrame {
  return glFrame([...record(1, GL_OP_CONTEXT_CREATE), ...words], dc);
}

/** The page's own WebGL2 state, as getParameter and isEnabled answer it: the default FBO, no texture, the viewport and scissor of a 300 x 150 canvas. */
const PAGE: Record<number, unknown> = {
  0x8ca6: null, // FRAMEBUFFER_BINDING
  0x8069: null, // TEXTURE_BINDING_2D
  0x8ca7: null, // RENDERBUFFER_BINDING
  0x0ba2: new Int32Array([0, 0, 300, 150]), // VIEWPORT
  0x0c10: new Int32Array([0, 0, 300, 150]), // SCISSOR_BOX
  0x0c22: new Float32Array([0, 0, 0, 0]), // COLOR_CLEAR_VALUE
  0x80c9: 1, // BLEND_SRC_RGB
  0x80c8: 0, // BLEND_DST_RGB
  0x80cb: 1, // BLEND_SRC_ALPHA
  0x80ca: 0, // BLEND_DST_ALPHA
  0x8009: 0x8006, // BLEND_EQUATION_RGB (FUNC_ADD)
  0x883d: 0x8006, // BLEND_EQUATION_ALPHA (FUNC_ADD)
  0x0d33: 16384, // MAX_TEXTURE_SIZE
  0x84e8: 8192, // MAX_RENDERBUFFER_SIZE
};

/** A WebGL2 double. Each call is logged by name and its numeric arguments; null is logged, an object (a WebGL object) is left out. */
function recorder(): { gl: GlCore; log: string[] } {
  const log: string[] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) => {
      const parts = args.flatMap((a) => (typeof a === 'number' ? [String(a)] : a === null ? ['null'] : []));
      log.push(parts.length ? `${name}:${parts.join(',')}` : name);
    };
  const fbo = {} as WebGLFramebuffer;
  const rb = {} as WebGLRenderbuffer;
  const gl: GlStateApi = {
    viewport: note('viewport'),
    scissor: note('scissor'),
    clearColor: note('clearColor'),
    clear: note('clear'),
    enable: note('enable'),
    disable: note('disable'),
    blendFunc: note('blendFunc'),
    blendFuncSeparate: note('blendFuncSeparate'),
    blendEquationSeparate: note('blendEquationSeparate'),
    getParameter: (pname: number) => PAGE[pname],
    isEnabled: () => false,
    createFramebuffer: () => {
      log.push('createFramebuffer');
      return fbo;
    },
    deleteFramebuffer: note('deleteFramebuffer'),
    bindFramebuffer: note('bindFramebuffer'),
    checkFramebufferStatus: () => 0x8cd5,
    createTexture: () => {
      log.push('createTexture');
      return {} as WebGLTexture;
    },
    deleteTexture: note('deleteTexture'),
    bindTexture: note('bindTexture'),
    texParameteri: note('texParameteri'),
    texImage2D: (...args: unknown[]) => {
      log.push(`texImage2D:${String(args[3])}x${String(args[4])}`);
    },
    framebufferTexture2D: note('framebufferTexture2D'),
    createRenderbuffer: () => {
      log.push('createRenderbuffer');
      return rb;
    },
    deleteRenderbuffer: note('deleteRenderbuffer'),
    bindRenderbuffer: note('bindRenderbuffer'),
    renderbufferStorage: (...args: unknown[]) => {
      log.push(`renderbufferStorage:${String(args[2])}x${String(args[3])}`);
    },
    framebufferRenderbuffer: note('framebufferRenderbuffer'),
  };
  return { gl: gl as GlCore, log };
}

function recordObjectState(gl: GlCore): void {
  Object.assign(gl, {
    activeTexture: () => {},
    pixelStorei: () => {},
    useProgram: () => {},
    bindVertexArray: () => {},
    bindBuffer: () => {},
  });
}

/** The calls of the last clear: from the bind of its FBO to the clear itself (the restore of the page's state follows it). */
function lastClear(log: string[]): string[] {
  const end = log.map((l) => l.startsWith('clear:')).lastIndexOf(true);
  return log.slice(log.lastIndexOf('bindFramebuffer:36160', end), end + 1);
}

/** The calls that restore the page's state after a clear (see GlBridge.restoreState). */
const RESTORE = [
  'bindFramebuffer:36160,null',
  'bindTexture:3553,null',
  'bindRenderbuffer:36161,null',
  'viewport:0,0,300,150',
  'scissor:0,0,300,150',
  'clearColor:0,0,0,0',
  'blendFuncSeparate:1,0,1,0',
  'blendEquationSeparate:32774,32774',
  'disable:3042',
  'disable:2884',
  'disable:2929',
  'disable:3089',
];

describe('the layout is the one of lift/runtime/ss_opengl.h (read from the file)', () => {
  it('the opcodes, the frame magic and version, and the ring size', () => {
    expect(def('SS_GL_OP_VIEWPORT')).toBe(GL_OP_VIEWPORT);
    expect(def('SS_GL_OP_SCISSOR')).toBe(GL_OP_SCISSOR);
    expect(def('SS_GL_OP_CLEAR_COLOR')).toBe(GL_OP_CLEAR_COLOR);
    expect(def('SS_GL_OP_CLEAR')).toBe(GL_OP_CLEAR);
    expect(def('SS_GL_OP_ENABLE')).toBe(GL_OP_ENABLE);
    expect(def('SS_GL_OP_DISABLE')).toBe(GL_OP_DISABLE);
    expect(def('SS_GL_OP_BLEND_FUNC')).toBe(GL_OP_BLEND_FUNC);
    expect(def('SS_GL_OP_SWAP')).toBe(GL_OP_SWAP);
    expect(def('SS_GL_OP_CONTEXT_DELETE')).toBe(GL_OP_CONTEXT_DELETE);
    expect(def('SS_GL_OP_BIND')).toBe(GL_OP_BIND);
    expect(def('SS_GL_FRAME_MAGIC')).toBe(GL_FRAME_MAGIC);
    expect(def('SS_GL_FRAME_VERSION')).toBe(GL_FRAME_VERSION);
    expect(def('SS_GL_BATCH_WORDS')).toBe(GL_BATCH_WORDS);
    expect(def('SS_GL_OP_CONTEXT_CREATE')).toBe(GL_OP_CONTEXT_CREATE);
    expect(def('SS_GL_OP_BIND_VERTEX_ARRAY')).toBe(GL_OP_BIND_VERTEX_ARRAY);
    expect(def('SS_GL_OP_BUFFER_SUB_DATA')).toBe(GL_OP_BUFFER_SUB_DATA);
    expect(def('SS_GL_OP_DRAW_ARRAYS_INSTANCED')).toBe(GL_OP_DRAW_ARRAYS_INSTANCED);
    expect(def('SS_GL_OP_DRAW_ELEMENTS_INSTANCED')).toBe(GL_OP_DRAW_ELEMENTS_INSTANCED);
    expect(def('SS_GL_OP_VERTEX_ATTRIB_DIVISOR')).toBe(GL_OP_VERTEX_ATTRIB_DIVISOR);
    expect(def('SS_GL_OP_GENERATE_MIPMAP')).toBe(GL_OP_GENERATE_MIPMAP);
    expect(def('SS_GL_OP_BLEND_FUNC_SEPARATE')).toBe(GL_OP_BLEND_FUNC_SEPARATE);
    expect(def('SS_GL_OP_BLEND_EQUATION_SEPARATE')).toBe(GL_OP_BLEND_EQUATION_SEPARATE);
    expect(def('SS_GL_OP_DETACH')).toBe(GL_OP_DETACH);
    expect(def('SS_GL_OP_BIND_FRAMEBUFFER')).toBe(GL_OP_BIND_FRAMEBUFFER);
    expect(def('SS_GL_OP_FRAMEBUFFER_RENDERBUFFER')).toBe(GL_OP_FRAMEBUFFER_RENDERBUFFER);
    expect(def('SS_GL_OP_FRAMEBUFFER_TEXTURE')).toBe(GL_OP_FRAMEBUFFER_TEXTURE);
    expect(def('SS_GL_OP_RASTER')).toBe(GL_OP_RASTER);
    expect(def('SS_GL_OP_QUERY')).toBe(GL_OP_QUERY);
  });
  it('the FIFO directory and its linked batch header have matching C layouts', () => {
    const queue = /typedef struct \{([^}]*)\} ss_gl_queue;/.exec(header)?.[1] ?? '';
    expect(queue.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ')).toContain(
      'uint32_t head, acknowledged, failed; uint32_t reader_lost; uint32_t release_epoch; uint32_t query_epoch, reply_state, reply_error, reply_value, reply_size, reply_type, reply_length; uint8_t reply_text[SS_GL_REPLY_BYTES];',
    );
    const st = /typedef struct \{([^}]*)\} ss_gl_frame;/.exec(header)?.[1] ?? '';
    const flat = st.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ');
    expect(flat).toContain(
      'uint32_t magic, version; uint32_t gen, words, next; uint32_t dc_lo, dc_hi; uint32_t payload_ptr, payload_bytes; uint32_t leased, cost; uint32_t ring[];',
    );
    expect(GL_FRAME_HEADER_WORDS).toBe(11);
  });
});

it('copies metadata to the shared reply slot only while a query is pending', () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
  const ptr = 128;
  const queue = new GlQueueReader({ memory, ptr });
  const words = new Int32Array(memory.buffer, ptr, 12);
  expect(queue.querySignal.byteOffset).toBe(ptr + 20);
  queue.reply({ value: 7 });
  expect(words[6]).toBe(0);
  Atomics.store(words, 6, 1);
  queue.reply({ value: -1, size: 2, type: 0x1406, text: '灯' });
  expect(words.slice(6)).toEqual(Int32Array.of(2, 0, -1, 2, 0x1406, 3));
  expect(new TextDecoder().decode(new Uint8Array(memory.buffer, ptr + 48, 3).slice())).toBe('灯');
  queue.reply({ error: 0x0502 });
  expect(words[7]).toBe(0);
});

it('reports actual compile/link failure, diagnostics and linked-program reflection at query boundaries', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  let linked = false;
  Object.assign(gl, {
    createShader: () => ({}),
    createProgram: () => ({}),
    compileShader: () => {},
    linkProgram: () => {},
    getShaderParameter: () => false,
    getProgramParameter: () => linked,
    getShaderInfoLog: () => 'bad source',
    getProgramInfoLog: () => (linked ? '' : 'bad link'),
    getAttribLocation: (_program: unknown, name: string) => (name === 'position' ? 3 : -1),
    getActiveAttrib: () => ({ size: 1, type: 0x8b51, name: 'position' }),
    getActiveUniform: () => ({ size: 2, type: 0x8b52, name: 'color[0]' }),
  });
  const bridge = new GlBridge(gl);
  const replies: unknown[] = [];
  const reply = (r: unknown): void => {
    replies.push(r);
  };
  const query = (q: number, id: number, param = 0, offset = 0): number[] =>
    record(1, GL_OP_QUERY, q, id, param, offset);
  bridge.replay(
    firstFrame([
      ...record(1, GL_OP_NEW, 3, 1, 0x8b31),
      ...record(1, GL_OP_NEW, 4, 2, 0),
      ...record(1, GL_OP_COMPILE, 1),
      ...record(1, GL_OP_LINK, 2),
      ...query(GlQuery.Shader, 1, 0x8b81),
      ...query(GlQuery.Program, 2, 0x8b82),
      ...query(GlQuery.Shader, 1, 0x8b84),
      ...query(GlQuery.ShaderLog, 1),
      ...query(GlQuery.ProgramLog, 2),
      ...query(GlQuery.AttribLocation, 2),
    ]),
    undefined,
    reply,
  );
  expect(replies).toEqual([
    { value: 0 },
    { value: 0 },
    { value: 11 },
    { text: 'bad source' },
    { text: 'bad link' },
    { error: 0x0502 },
  ]);
  linked = true;
  replies.length = 0;
  bridge.replay(
    glFrame(
      [
        ...record(1, GL_OP_LINK, 2),
        ...query(GlQuery.Program, 2, 0x8b82),
        ...query(GlQuery.AttribLocation, 2, 8, 0),
        ...query(GlQuery.ActiveAttrib, 2),
        ...query(GlQuery.ActiveUniform, 2),
      ],
      0,
      new TextEncoder().encode('position'),
    ),
    undefined,
    reply,
  );
  expect(replies).toEqual([
    { value: 1 },
    { value: 3 },
    { size: 1, type: 0x8b51, text: 'position' },
    { size: 2, type: 0x8b52, text: 'color[0]' },
  ]);
});

it('draws to a real guest FBO, blits to the window, and restores split compositor bindings and the checkpoint', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const pageRead = { name: 'page-read' },
    pageDraw = { name: 'page-draw' };
  let read = pageRead,
    draw = pageDraw,
    created = 0;
  const calls: unknown[][] = [];
  const get = gl.getParameter.bind(gl);
  const color = 0x8ce0;
  let attached = false;
  Object.assign(gl, {
    createFramebuffer: () => ({ name: `fb${++created}` }),
    bindFramebuffer: (target: number, fb: typeof read) => {
      if (target !== GL_READ_FRAMEBUFFER) draw = fb;
      if (target !== GL_DRAW_FRAMEBUFFER) read = fb;
    },
    getParameter: (key: number) =>
      key === 0x8caa ? read : key === 0x8ca6 ? draw : key === 0x0c23 ? [true, true, true, true] : get(key),
    checkFramebufferStatus: (target: number) => (target === 0x8d40 || attached ? 0x8cd5 : 0x8cd7),
    framebufferTexture2D: (target: number, attachment: number, _tt: number, texture: WebGLTexture, level: number) => {
      calls.push(['texture', target, attachment, texture, level]);
      if (target !== 0x8d40) attached = true;
    },
    framebufferRenderbuffer: (target: number) => calls.push(['rb', target]),
    readBuffer: (mode: number) => calls.push(['read', mode, read.name]),
    drawBuffers: (modes: number[]) => calls.push(['draw', ...modes, draw.name]),
    colorMask: (...m: boolean[]) => calls.push(['mask', ...m]),
    clear: () => calls.push(['clear', draw.name]),
    blitFramebuffer: (...args: number[]) => calls.push(['blit', read.name, draw.name, ...args]),
  });
  const bridge = new GlBridge(gl, surfaceOf);
  const recovery = new GlRecovery();
  const f = firstFrame(
    [
      ...record(1, GL_OP_SURFACE, 9, 0, 0, 64, 32, 0, 0, 64, 32, 1),
      ...record(1, GL_OP_NEW, FRAMEBUFFER, 11, 0),
      ...record(1, GL_OP_NEW, RENDERBUFFER, 12, 0),
      ...record(1, GL_OP_NEW, 2, 13, 0),
      ...record(1, GL_OP_BIND_FRAMEBUFFER, 0x8d40, 11),
      ...record(1, GL_OP_QUERY, GlQuery.Framebuffer, 0x8d40, 0, 0),
      ...record(1, GL_OP_BIND_RENDERBUFFER, 12),
      ...record(1, GL_OP_RENDERBUFFER_STORAGE, 0x88f0, 64, 32),
      ...record(1, GL_OP_FRAMEBUFFER_RENDERBUFFER, 0x8d40, 0x821a, 12),
      ...record(1, GL_OP_FRAMEBUFFER_TEXTURE, 0x8d40, color, 13, 0),
      ...record(1, GL_OP_DRAW_BUFFERS, color),
      ...record(1, GL_OP_READ_BUFFER, color),
      ...record(1, GL_OP_QUERY, GlQuery.Framebuffer, GL_READ_FRAMEBUFFER, 0, 0),
      ...record(1, GL_OP_RASTER, GlRaster.ColorMask, 1, 0, 1, 1),
      ...record(1, GL_OP_CLEAR, 0x4000),
      ...record(1, GL_OP_SWAP),
    ],
    42,
  );
  const result: unknown[] = [];
  bridge.replay(f, undefined, (r) => {
    result.push(r);
  });
  recovery.capture(f);
  expect(result).toEqual([{ value: 0x8cd7 }, { value: 0x8cd5 }]);
  expect(bridge.texture(1)).toBeNull(); // Offscreen writes do not rotate the window textures.
  const b = glFrame(
    [
      ...record(1, GL_OP_BIND_FRAMEBUFFER, GL_DRAW_FRAMEBUFFER, 0),
      ...record(1, GL_OP_BLIT_FRAMEBUFFER, 0, 0, 64, 32, 0, 0, 64, 32, 0x4000, 0x2600),
      ...record(1, GL_OP_SWAP),
    ],
    42,
  );
  bridge.replay(b);
  recovery.capture(b);
  expect(bridge.windows(9)).toHaveLength(1);
  expect(calls).toContainEqual(['texture', GL_DRAW_FRAMEBUFFER, color, expect.any(Object), 0]);
  expect(calls).toContainEqual(['rb', GL_DRAW_FRAMEBUFFER]);
  expect(calls).toContainEqual(['draw', color, 'fb1']);
  expect(calls).toContainEqual(['read', color, 'fb1']);
  expect(calls).toContainEqual(['clear', 'fb1']);
  expect(calls.filter(([name]) => name === 'mask')).toEqual([
    ['mask', true, false, true, true],
    ['mask', true, true, true, true],
  ]);
  expect(calls).toContainEqual(['blit', 'fb1', 'fb2', 0, 0, 64, 32, 0, 0, 64, 32, 0x4000, 0x2600]);
  expect(read).toBe(pageRead);
  expect(draw).toBe(pageDraw);
  const restored = new GlBridge(gl);
  calls.length = 0;
  recovery.restore(restored);
  expect(calls).toContainEqual(['clear', 'fb3']);
  expect(calls).toContainEqual(['blit', 'fb3', 'fb4', 0, 0, 64, 32, 0, 0, 64, 32, 0x4000, 0x2600]);
  expect(restored.windows(9)).toHaveLength(1);
});

describe('readGlFrame', () => {
  /** A frame in a buffer at byte offset 16 (the address 0 means no frame). */
  function frameAt(
    words: number[],
    gen: number,
    magic = GL_FRAME_MAGIC,
    dc: [number, number] = [0, 0],
  ): { buf: ArrayBuffer; ptr: number } {
    const ptr = 16;
    const buf = new ArrayBuffer(ptr + (GL_FRAME_HEADER_WORDS + words.length) * 4);
    const dv = new DataView(buf);
    [magic, GL_FRAME_VERSION, gen, words.length, 0, dc[0], dc[1]].forEach((v, i) => dv.setUint32(ptr + i * 4, v, true));
    words.forEach((w, i) => dv.setUint32(ptr + (GL_FRAME_HEADER_WORDS + i) * 4, w, true));
    return { buf, ptr };
  }
  it('reads the published records and generation', () => {
    const { buf, ptr } = frameAt([0x01000008], 3);
    const frame = readGlFrame(buf, ptr);
    expect(frame?.gen).toBe(3);
    expect(Array.from(frame?.words ?? [])).toEqual([0x01000008]);
  });
  it('reads the DC handle of the frame from its low and high words', () => {
    const low = frameAt([], 1, GL_FRAME_MAGIC, [0x1000, 0]);
    expect(readGlFrame(low.buf, low.ptr)?.dc).toBe(0x1000);
    const high = frameAt([], 1, GL_FRAME_MAGIC, [0x10, 2]);
    expect(readGlFrame(high.buf, high.ptr)?.dc).toBe(0x10 + 2 * 2 ** 32);
  });
  it('rejects absent, incompatible, incomplete and out-of-bounds batches', () => {
    expect(readGlFrame(new ArrayBuffer(64), 0)).toBeNull();
    const { buf, ptr } = frameAt([], 1, 0x1234);
    expect(readGlFrame(buf, ptr)).toBeNull();
    const pending = frameAt([0x01000008], 0);
    expect(readGlFrame(pending.buf, pending.ptr)).toBeNull();
    const invalid = frameAt([], 1);
    new DataView(invalid.buf).setUint32(invalid.ptr + 32, 4, true);
    expect(readGlFrame(invalid.buf, invalid.ptr)).toBeNull();
  });
  it('reads the FIFO command and payload views directly from shared memory', () => {
    const { buf, ptr } = frameAt([0x01000008], 3);
    const shared = new SharedArrayBuffer(buf.byteLength + 4);
    const bytes = new Uint8Array(shared);
    bytes.set(new Uint8Array(buf));
    const fields = new Uint32Array(shared, ptr, GL_FRAME_HEADER_WORDS);
    fields[7] = buf.byteLength;
    fields[8] = 4;
    bytes.set([20, 30, 40, 50], buf.byteLength);
    const frame = readGlFrame(shared, ptr)!;
    expect(frame.words.buffer).toBe(shared);
    expect(frame.payload.buffer).toBe(shared);
    expect(Array.from(frame.payload)).toEqual([20, 30, 40, 50]);
  });
  it('rejects a payload that does not start on a 4-byte boundary, since its Float32Array and Uint16Array views need one', () => {
    const { buf, ptr } = frameAt([0x01000008], 3);
    const shared = new SharedArrayBuffer(buf.byteLength + 8);
    new Uint8Array(shared).set(new Uint8Array(buf));
    const fields = new Uint32Array(shared, ptr, GL_FRAME_HEADER_WORDS);
    fields[8] = 4;
    fields[7] = buf.byteLength + 1;
    expect(readGlFrame(shared, ptr)).toBeNull();
    fields[7] = buf.byteLength;
    expect(readGlFrame(shared, ptr)?.payload.byteOffset).toBe(buf.byteLength);
  });
});

describe('decodeGlRecords', () => {
  it('splits the records by their argument counts and keeps the context and opcode', () => {
    const words = Uint32Array.from([
      ...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480),
      ...record(1, GL_OP_CLEAR, 0x4000),
      ...record(1, GL_OP_SWAP),
    ]);
    expect(decodeGlRecords(words).map((r) => [r.ctx, r.op, Array.from(r.args)])).toEqual([
      [1, GL_OP_VIEWPORT, [0, 0, 640, 480]],
      [1, GL_OP_CLEAR, [0x4000]],
      [1, GL_OP_SWAP, []],
    ]);
  });
  it('refuses a record that runs past the end of the frame', () => {
    expect(() => decodeGlRecords(Uint32Array.from(record(1, GL_OP_VIEWPORT, 0, 0).slice(0, 2)))).toThrow(
      /runs past the frame/,
    );
  });
  it('reads a float argument from its bit pattern', () => {
    expect(glFloatOf(0x3f800000)).toBe(1);
    expect(glFloatOf(0x3f000000)).toBe(0.5);
  });
});

describe('texture uploads by (format, type)', () => {
  /** A recorder whose calls the upload does not check are no-ops (the state restore after a replay calls more than the upload). */
  function uploadGl(): { gl: GlCore; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const { gl } = recorder();
    Object.assign(gl, {
      activeTexture: () => {},
      pixelStorei: () => {},
      texImage2D: (...args: unknown[]) => calls.push(['texImage2D', ...args]),
    });
    const proxy = new Proxy(gl, {
      get: (t, k) => (k in t ? (t as unknown as Record<PropertyKey, unknown>)[k] : () => {}),
    });
    return { gl: proxy as GlCore, calls };
  }

  it('sizes a texel, and types its pixels, for each pair the guest may send', () => {
    expect(texelLayout(0x1908, 0x1401)).toEqual({ bytes: 4, pixels: 'u8' });
    expect(texelLayout(0x1907, 0x1401)).toEqual({ bytes: 3, pixels: 'u8' });
    expect(texelLayout(0x8227, 0x1401)).toEqual({ bytes: 2, pixels: 'u8' });
    expect(texelLayout(0x1903, 0x1401)).toEqual({ bytes: 1, pixels: 'u8' });
    expect(texelLayout(0x1907, 0x8363)).toEqual({ bytes: 2, pixels: 'u16' });
    expect(texelLayout(0x1908, 0x8033)).toEqual({ bytes: 2, pixels: 'u16' });
    expect(texelLayout(0x1908, 0x8034)).toEqual({ bytes: 2, pixels: 'u16' });
  });

  it('refuses a packed type with another format, and a float type the wire does not carry', () => {
    expect(() => texelLayout(0x1908, 0x8363)).toThrow(/no texel layout/);
    expect(() => texelLayout(0x1907, 0x8033)).toThrow(/no texel layout/);
    expect(() => texelLayout(0x1908, 0x1406)).toThrow(/no texel layout/);
  });

  it('uploads a 5_6_5 texture as 16-bit pixels, the rows sized by the texel and the alignment', () => {
    const { gl, calls } = uploadGl();
    const bridge = new GlBridge(gl);
    const payload = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    bridge.replay(
      glFrame(
        [
          ...record(1, GL_OP_CONTEXT_CREATE),
          ...record(1, GL_OP_NEW, 2, 7, 0),
          ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
          ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1907, 0, 2, 2, 0x1907, 0x8363, 8),
        ],
        0,
        payload,
      ),
    );
    expect(calls).toEqual([
      ['texImage2D', 0xde1, 0, 0x1907, 2, 2, 0, 0x1907, 0x8363, new Uint16Array([0x0201, 0x0403, 0x0605, 0x0807])],
    ]);
  });

  it('refuses an upload whose pair has no texel layout instead of guessing its size', () => {
    const { gl } = uploadGl();
    const bridge = new GlBridge(gl);
    const frame = glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1406, 0),
      ],
      0,
      new Uint8Array(16),
    );
    expect(() => bridge.replay(frame)).toThrow(/no texel layout/);
  });

  it('refuses a 16-bit upload at an odd payload offset, naming the offset instead of a typed-array RangeError', () => {
    const { gl, calls } = uploadGl();
    const bridge = new GlBridge(gl);
    const frame = glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1907, 0, 2, 2, 0x1907, 0x8363, 9),
      ],
      0,
      new Uint8Array(24),
    );
    expect(() => bridge.replay(frame)).toThrow('gl-bridge: command payload at offset 9 is not 2-byte aligned');
    expect(calls).toEqual([]);
  });

  it('replays an empty 16-bit upload from a payload at an odd byte offset without a typed-array RangeError', () => {
    const { gl, calls } = uploadGl();
    const bridge = new GlBridge(gl);
    const frame = glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1907, 0, 2, 0, 0x1907, 0x8363, 0),
      ],
      0,
      new Uint8Array(new ArrayBuffer(25)).subarray(1),
    );
    expect(() => bridge.replay(frame)).not.toThrow();
    expect(calls).toEqual([['texImage2D', 0xde1, 0, 0x1907, 2, 0, 0, 0x1907, 0x8363, new Uint16Array(0)]]);
  });
});

describe('GlQueueReader', () => {
  function queueFixture() {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const base = 16;
    const dir = new Uint32Array(memory.buffer, base, 5);
    const queue = new GlQueueReader({ memory, ptr: base });
    let last = 0;
    function publish(gen: number, ptr: number): void {
      new Uint32Array(memory.buffer, ptr, GL_FRAME_HEADER_WORDS).set([GL_FRAME_MAGIC, GL_FRAME_VERSION, gen]);
      if (last) Atomics.store(new Uint32Array(memory.buffer, last + 16, 1), 0, ptr);
      else Atomics.store(dir, 0, ptr);
      last = ptr;
    }
    return { memory, dir, queue, publish };
  }

  it('consumes more than four unread generations in order and acknowledges only after consumption', () => {
    const { memory, dir, queue, publish } = queueFixture();
    for (let gen = 1; gen <= 8; gen++) publish(gen, gen * 64);
    const seen: number[] = [];
    queue.drain(({ gen }) => {
      expect(Atomics.load(dir, 1)).toBe(gen - 1);
      seen.push(gen);
    });
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Atomics.load(dir, 1)).toBe(8);
    queue.drain(({ gen }) => seen.push(gen));
    expect(seen).toHaveLength(8);
    memory.grow(1);
    publish(9, 65536);
    queue.drain(({ gen }) => seen.push(gen));
    expect(seen.at(-1)).toBe(9);
  });

  it('does not acknowledge a batch when consumption throws', () => {
    const { dir, queue, publish } = queueFixture();
    publish(1, 64);
    expect(() =>
      queue.drain(() => {
        throw new Error('replay failed');
      }),
    ).toThrow('replay failed');
    expect(Atomics.load(dir, 1)).toBe(0);
  });

  it('lends upload bytes from the queue before acknowledgement and returns the lease after memory growth', () => {
    const { memory, dir, queue, publish } = queueFixture();
    publish(1, 64);
    const headerWords = new Uint32Array(memory.buffer, 64, GL_FRAME_HEADER_WORDS);
    headerWords.set([4096, 4, 0, 512], 7);
    new Uint8Array(memory.buffer, 4096, 4).set([1, 2, 3, 4]);
    let release: (() => void) | undefined;
    let payload: GlFrame['payload'] | undefined;
    queue.drain((frame) => {
      expect(dir[1]).toBe(0);
      const lease = frame.retainPayload!();
      release = lease.release;
      payload = frame.payload;
      expect(lease.cost).toBe(512);
      expect(Atomics.load(headerWords, 9)).toBe(1);
    });
    expect(dir[1]).toBe(1);
    memory.grow(1);
    publish(2, 65536);
    queue.drain(() => {});
    expect(dir[1]).toBe(2);
    expect(payload?.byteOffset).toBe(4096);
    expect(Array.from(payload!)).toEqual([1, 2, 3, 4]);
    release!();
    expect(Atomics.load(headerWords, 9)).toBe(0);
    expect(Atomics.load(dir, 4)).toBe(1);
  });

  it('stops at a gap or producer failure even if there is no successor to read', () => {
    const { dir, queue, publish } = queueFixture();
    publish(1, 64);
    publish(3, 128);
    const seen: number[] = [];
    expect(() => queue.drain(({ gen }) => seen.push(gen))).toThrow(/after generation 1/);
    expect(seen).toEqual([1]);
    const stalled = queueFixture();
    Atomics.store(stalled.dir, 2, 1);
    expect(() => stalled.queue.drain(({ gen }) => seen.push(gen))).toThrow(/storage exhausted/);
    expect(Atomics.load(dir, 1)).toBe(1);
  });
});

describe('desktop GLSL conversion', () => {
  it('rewrites desktop vertex input/output qualifiers but not identifier substrings', () => {
    const s = toEssl300('// example\n#version 120\nattribute vec2 a; varying vec2 v; vec2 attribute_x;', false);
    expect(s.startsWith('#version 300 es\n')).toBe(true);
    expect(s).not.toContain('#version 120');
    expect(s).toContain('in vec2 a; out vec2 v; vec2 attribute_x;');
  });
  it('selects one legacy fragment output and preserves modern explicit outputs', () => {
    const old = toEssl300('#version 120\nvarying vec2 v; void main() { gl_FragColor = texture2D(tex,v); }', true);
    expect(old).toContain('layout(location=0) out vec4 ss_FragColor;');
    expect(old).toContain('in vec2 v; void main() { ss_FragColor = texture(tex,v); }');
    const modern = toEssl300('#version 330 core\nlayout(location = 0) out vec4 color;', true);
    expect(modern).toContain('layout(location = 0) out vec4 color;');
    expect(modern).not.toContain('ss_FragColor');
  });
});

it('replays programmable objects in shared namespaces, with per-context bindings and compositor state restored', () => {
  const { gl, log } = recorder();
  const vertex = {} as WebGLShader;
  const program = {} as WebGLProgram;
  const pageProgram = {} as WebGLProgram;
  const loc = {} as WebGLUniformLocation;
  const buffer = {} as WebGLBuffer;
  const vao = {} as WebGLVertexArrayObject;
  const calls: unknown[][] = [];
  const note =
    (n: string) =>
    (...v: unknown[]) => {
      calls.push([n, ...v]);
    };
  const get = gl.getParameter.bind(gl);
  Object.assign(gl, {
    getParameter: (p: number) =>
      p === 0x8b8d ? pageProgram : p === 0x84e0 ? 0x84c0 : p === 0x0cf5 ? 4 : p === 0x0cf2 ? 17 : get(p),
    activeTexture: note('activeTexture'),
    pixelStorei: note('pixelStorei'),
    createBuffer: () => buffer,
    bindBuffer: note('bindBuffer'),
    bufferData: note('bufferData'),
    deleteBuffer: note('deleteBuffer'),
    createShader: () => vertex,
    shaderSource: note('shaderSource'),
    compileShader: note('compileShader'),
    getShaderParameter: () => true,
    deleteShader: note('deleteShader'),
    createProgram: () => program,
    attachShader: note('attachShader'),
    linkProgram: note('linkProgram'),
    useProgram: note('useProgram'),
    getProgramParameter: () => true,
    deleteProgram: note('deleteProgram'),
    getUniformLocation: (p: WebGLProgram, name: string) => {
      calls.push(['uniformLocation', p, name]);
      return loc;
    },
    uniform1fv: note('uniform1fv'),
    createVertexArray: () => vao,
    bindVertexArray: note('bindVertexArray'),
    deleteVertexArray: note('deleteVertexArray'),
    vertexAttribPointer: note('vertexAttribPointer'),
    enableVertexAttribArray: note('enableVertexAttribArray'),
    texSubImage2D: note('texSubImage2D'),
    drawArrays: note('drawArrays'),
    drawElements: note('drawElements'),
  });
  const payload = new Uint8Array(128);
  const shader = new TextEncoder().encode('#version 120\nvoid main() {}');
  payload.set(shader);
  const replacement = new TextEncoder().encode('#version 120\nvoid main() { float later = 1.0; }');
  payload.set(replacement, 64);
  payload.set(new TextEncoder().encode('u_x'), 32);
  new Float32Array(payload.buffer, 40, 1)[0] = 0.125;
  payload.set([1, 2, 3, 4], 44);
  const bridge = new GlBridge(gl);
  const recovery = new GlRecovery();
  const publish = (frame: GlFrame): void => {
    bridge.replay(frame);
    recovery.capture(frame);
  };
  const startup = glFrame(
    [
      ...record(1, GL_OP_CONTEXT_CREATE),
      ...record(2, GL_OP_CONTEXT_CREATE),
      ...record(1, GL_OP_NEW, 1, 10, 0),
      ...record(1, GL_OP_NEW, 3, 11, 0x8b31),
      ...record(1, GL_OP_NEW, 4, 12, 0),
      ...record(1, GL_OP_NEW, 2, 13, 0),
      ...record(1, GL_OP_SHADER_SOURCE, 11, shader.length, 0),
      ...record(1, GL_OP_COMPILE, 11),
      ...record(1, GL_OP_ATTACH, 12, 11),
      ...record(1, GL_OP_LINK, 12),
      ...record(1, GL_OP_UNIFORM_LOCATION, 12, 1, 3, 32),
      ...record(1, GL_OP_SHADER_SOURCE, 11, replacement.length, 64),
      ...record(1, GL_OP_COMPILE, 11), // the linked executable still uses the earlier compile
      ...record(1, GL_OP_DELETE, 3, 11), // the linked program still uses the deleted shader
      ...record(2, GL_OP_SHARE, 1),
      ...record(1, GL_OP_CONTEXT_DELETE),
      ...record(1, GL_OP_CONTEXT_CREATE), // reused WGL slot, unrelated namespace
      ...record(2, GL_OP_BIND, 0x1000, 0),
      ...record(2, GL_OP_SURFACE, 9, 1, 2, 32, 16, 1, 2, 33, 18, 1),
      ...record(2, GL_OP_USE, 12),
      ...record(2, GL_OP_UNIFORM, 1, 0, 1, 1, 1, 0, 40),
      ...record(2, GL_OP_BIND_BUFFER, 0x8892, 10),
      ...record(2, GL_OP_BUFFER_DATA, 0x8892, 4, 0x88e4, 44),
      ...record(2, GL_OP_ATTRIB_POINTER, 0, 2, 0x1406, 0, 0, 0),
      ...record(2, GL_OP_ATTRIB_ENABLE, 0, 1),
      ...record(2, GL_OP_BIND_TEXTURE, 0xde1, 13),
      ...record(2, GL_OP_TEX_PARAMETER, 0xde1, 0x2801, 0x2600),
      ...record(2, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1401, 44),
      ...record(2, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, 0, 0, 1, 1, 0x1908, 0x1401, 44),
    ],
    0,
    payload,
  );
  publish(startup);
  for (let i = 0; i < 6; i++) publish(glFrame(record(0, GL_OP_SWAP)));
  const draw = glFrame(
    [
      ...record(2, GL_OP_DRAW_ARRAYS, 4, 0, 3),
      ...record(2, GL_OP_DRAW_ELEMENTS, 4, 3, 0x1403, 4),
      ...record(2, GL_OP_SWAP),
    ],
    0x1000,
  );
  publish(draw);
  expect(calls).toContainEqual(['shaderSource', vertex, expect.stringContaining('#version 300 es')]);
  expect(calls).toContainEqual(['attachShader', program, vertex]);
  expect(calls).toContainEqual(['uniformLocation', program, 'u_x']);
  expect(calls).toContainEqual(['uniform1fv', loc, new Float32Array([0.125])]);
  expect(calls).toContainEqual(['bufferData', 0x8892, new Uint8Array([1, 2, 3, 4]), 0x88e4]);
  expect(calls).toContainEqual(['texSubImage2D', 0xde1, 0, 0, 0, 1, 1, 0x1908, 0x1401, new Uint8Array([1, 2, 3, 4])]);
  expect(calls).toContainEqual(['vertexAttribPointer', 0, 2, 0x1406, false, 0, 0]);
  expect(calls).toContainEqual(['drawArrays', 4, 0, 3]);
  expect(calls).toContainEqual(['drawElements', 4, 3, 0x1403, 4]);
  expect(calls.filter(([n]) => n === 'useProgram').at(-1)).toEqual(['useProgram', pageProgram]);
  expect(calls.at(-1)).toEqual(['pixelStorei', 0x0cf2, 17]);
  expect(log).toContain('texImage2D:32x16');
  expect(bridge.windows(9)).toEqual([
    { texture: bridge.texture(2), window: { lid: 9, rect: [1, 2, 32, 16], clip: [1, 2, 33, 18], visible: true } },
  ]);
  expect(calls).not.toContainEqual(['deleteProgram', program]);
  // A new GPU is seeded with the live namespace and the presented picture even if the guest is idle.
  const restored = new GlBridge(gl);
  calls.length = 0;
  recovery.restore(restored);
  expect(calls.filter(([name]) => name === 'shaderSource' || name === 'linkProgram')).toEqual([
    ['shaderSource', vertex, expect.stringContaining('void main() {}')],
    ['linkProgram', program],
    ['shaderSource', vertex, expect.stringContaining('float later = 1.0;')],
  ]);
  expect(calls).toContainEqual(['attachShader', program, vertex]);
  expect(calls).toContainEqual(['deleteShader', vertex]);
  expect(calls).toContainEqual(['uniform1fv', loc, new Float32Array([0.125])]);
  expect(calls).toContainEqual(['bufferData', 0x8892, new Uint8Array([1, 2, 3, 4]), 0x88e4]);
  const upload = calls.find(([name]) => name === 'texSubImage2D')?.[9] as Uint8Array;
  expect(upload.buffer).toBe(payload.buffer);
  expect(Array.from(upload)).toEqual([1, 2, 3, 4]);
  expect(calls).toContainEqual(['drawArrays', 4, 0, 3]);
  expect(restored.texture(2)).not.toBe(bridge.texture(2));
  expect(restored.windows(9)).toHaveLength(1);
  expect(restored.nextGen).toBe(draw.gen + 1);
  calls.length = 0;
  restored.replay(glFrame([...record(2, GL_OP_DRAW_ARRAYS, 4, 0, 6), ...record(2, GL_OP_SWAP)], 0x1000));
  expect(calls).toContainEqual(['drawArrays', 4, 0, 6]);
  expect(restored.windows(9)).toHaveLength(1);
  calls.length = 0;
  bridge.release(2);
  expect(bridge.windows(9)).toHaveLength(0);
  expect(calls).toContainEqual(['deleteProgram', program]);
  expect(calls).toContainEqual(['deleteBuffer', buffer]);
});

it('applies attribute and element state to the bound guest vertex array only', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const pageVao = { page: 'vao' } as unknown as WebGLVertexArrayObject;
  const pageArray = { page: 'array' } as unknown as WebGLBuffer;
  const buffer = { buffer: 30 } as unknown as WebGLBuffer;
  const calls: unknown[][] = [];
  const note =
    (n: string) =>
    (...v: unknown[]) => {
      calls.push([n, ...v]);
    };
  let created = 0;
  const get = gl.getParameter.bind(gl);
  Object.assign(gl, {
    getParameter: (p: number) => (p === 0x85b5 ? pageVao : p === 0x8894 ? pageArray : get(p)),
    createBuffer: () => buffer,
    deleteBuffer: note('deleteBuffer'),
    createVertexArray: () => {
      calls.push(['createVertexArray']);
      return { vao: ++created } as unknown as WebGLVertexArrayObject;
    },
    bindVertexArray: note('bindVertexArray'),
    deleteVertexArray: note('deleteVertexArray'),
    bindBuffer: note('bindBuffer'),
    vertexAttribPointer: note('vertexAttribPointer'),
    enableVertexAttribArray: note('enableVertexAttribArray'),
    disableVertexAttribArray: note('disableVertexAttribArray'),
  });
  // The page's own binding is restored after each replay: its calls are left out, as the guest's are the only ones checked here.
  const guest = (): unknown[][] =>
    calls.filter(([, ...v]) => !v.some((x) => x === pageVao || x === pageArray || x === undefined));
  const bridge = new GlBridge(gl);
  bridge.replay(
    firstFrame([
      ...record(1, GL_OP_NEW, 5, 20, 0),
      ...record(1, GL_OP_NEW, 5, 21, 0),
      ...record(1, GL_OP_NEW, 1, 30, 0),
      ...record(1, GL_OP_BIND_VERTEX_ARRAY, 20),
      ...record(1, GL_OP_BIND_BUFFER, 0x8892, 30),
      ...record(1, GL_OP_ATTRIB_POINTER, 0, 3, 0x1406, 0, 12, 0),
      ...record(1, GL_OP_ATTRIB_ENABLE, 0, 1),
      ...record(1, GL_OP_BIND_VERTEX_ARRAY, 21),
      ...record(1, GL_OP_ATTRIB_ENABLE, 1, 1),
      ...record(1, GL_OP_BIND_BUFFER, 0x8893, 30),
      ...record(1, GL_OP_BIND_VERTEX_ARRAY, 0),
      ...record(1, GL_OP_ATTRIB_ENABLE, 2, 0),
      ...record(1, GL_OP_DELETE, 5, 21),
    ]),
  );
  expect(guest()).toEqual([
    ['createVertexArray'],
    ['createVertexArray'],
    ['bindVertexArray', { vao: 1 }],
    ['bindBuffer', 0x8892, buffer],
    ['vertexAttribPointer', 0, 3, 0x1406, false, 12, 0],
    ['bindVertexArray', { vao: 1 }],
    ['enableVertexAttribArray', 0],
    ['bindVertexArray', { vao: 2 }],
    ['enableVertexAttribArray', 1],
    ['bindVertexArray', { vao: 2 }],
    ['bindBuffer', 0x8893, buffer],
    ['createVertexArray'],
    ['bindVertexArray', { vao: 3 }],
    ['disableVertexAttribArray', 2],
    ['deleteVertexArray', { vao: 2 }],
  ]);
  calls.length = 0;
  bridge.release(1);
  expect(guest()).toEqual([
    ['deleteVertexArray', { vao: 3 }],
    ['deleteVertexArray', { vao: 1 }],
    ['deleteBuffer', buffer],
  ]);
});

it('a checkpoint restores each guest vertex array with its own attribute and element state, and not a deleted one', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  type Named = { name: string };
  let bound: Named | null = null;
  let arrays = 0;
  let buffers = 0;
  const calls: unknown[][] = [];
  Object.assign(gl, {
    createBuffer: () => ({ name: `buf${++buffers}` }),
    createVertexArray: () => ({ name: `vao${++arrays}` }),
    deleteVertexArray: (vao: Named) => calls.push(['deleteVertexArray', vao.name]),
    bindVertexArray: (vao: Named | null | undefined) => {
      bound = vao ?? null;
    },
    vertexAttribPointer: (index: number, size: number) => calls.push(['vertexAttribPointer', bound?.name, index, size]),
    enableVertexAttribArray: (index: number) => calls.push(['enableVertexAttribArray', bound?.name, index]),
    bindBuffer: (target: number, buffer: Named | null) => {
      if (target === 0x8893) calls.push(['elementBuffer', bound?.name, buffer?.name]);
    },
  });
  const bridge = new GlBridge(gl);
  const recovery = new GlRecovery();
  const frame = firstFrame([
    ...record(1, GL_OP_NEW, 5, 20, 0),
    ...record(1, GL_OP_NEW, 5, 21, 0),
    ...record(1, GL_OP_NEW, 1, 30, 0),
    ...record(1, GL_OP_NEW, 1, 31, 0),
    ...record(1, GL_OP_BIND_VERTEX_ARRAY, 20),
    ...record(1, GL_OP_BIND_BUFFER, 0x8892, 30),
    ...record(1, GL_OP_ATTRIB_POINTER, 0, 3, 0x1406, 0, 12, 0),
    ...record(1, GL_OP_ATTRIB_ENABLE, 0, 1),
    ...record(1, GL_OP_BIND_BUFFER, 0x8893, 30),
    ...record(1, GL_OP_BIND_VERTEX_ARRAY, 21),
    ...record(1, GL_OP_BIND_BUFFER, 0x8892, 31),
    ...record(1, GL_OP_ATTRIB_POINTER, 1, 2, 0x1406, 0, 8, 0),
    ...record(1, GL_OP_ATTRIB_ENABLE, 1, 1),
    ...record(1, GL_OP_BIND_BUFFER, 0x8893, 31),
    ...record(1, GL_OP_DELETE, 5, 21),
  ]);
  bridge.replay(frame);
  recovery.capture(frame);
  expect(calls).toEqual([
    ['vertexAttribPointer', 'vao1', 0, 3],
    ['enableVertexAttribArray', 'vao1', 0],
    ['elementBuffer', 'vao1', 'buf1'],
    ['vertexAttribPointer', 'vao2', 1, 2],
    ['enableVertexAttribArray', 'vao2', 1],
    ['elementBuffer', 'vao2', 'buf2'],
    ['deleteVertexArray', 'vao2'],
  ]);
  calls.length = 0;
  const restored = new GlBridge(gl);
  recovery.restore(restored);
  expect(calls).toEqual([
    ['vertexAttribPointer', 'vao3', 0, 3],
    ['enableVertexAttribArray', 'vao3', 0],
    ['elementBuffer', 'vao3', 'buf3'],
  ]);
  // VAO 21 was bound when it was deleted, so the bridge is bound to the default array (created here as vao4), not to VAO 20.
  calls.length = 0;
  restored.replay(glFrame(record(1, GL_OP_ATTRIB_ENABLE, 2, 1)));
  expect(calls).toEqual([['enableVertexAttribArray', 'vao4', 2]]);
});

it('replays buffer sub-data, instanced draws, the attribute divisor and the mipmap on the objects the records bind', () => {
  const { gl, log } = recorder();
  const note =
    (n: string) =>
    (...v: unknown[]) => {
      log.push(`${n}:${v.flatMap((x) => (typeof x === 'number' ? [String(x)] : [])).join(',')}`);
    };
  const program = {} as WebGLProgram;
  const buffer = {} as WebGLBuffer;
  const vao = {} as WebGLVertexArrayObject;
  Object.assign(gl, {
    createProgram: () => program,
    linkProgram: note('linkProgram'),
    getProgramParameter: () => true,
    useProgram: note('useProgram'),
    createBuffer: () => buffer,
    bindBuffer: note('bindBuffer'),
    bufferSubData: note('bufferSubData'),
    createVertexArray: () => vao,
    bindVertexArray: note('bindVertexArray'),
    vertexAttribDivisor: note('vertexAttribDivisor'),
    activeTexture: note('activeTexture'),
    pixelStorei: () => {},
    generateMipmap: note('generateMipmap'),
    drawArraysInstanced: note('drawArraysInstanced'),
    drawElementsInstanced: note('drawElementsInstanced'),
  });
  const bridge = new GlBridge(gl, surfaceOf);
  bridge.replay(
    glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 4, 12, 0),
        ...record(1, GL_OP_NEW, 1, 10, 0),
        ...record(1, GL_OP_NEW, 2, 11, 0),
        ...record(1, GL_OP_NEW, 5, 20, 0),
        ...record(1, GL_OP_LINK, 12),
        ...record(1, GL_OP_USE, 12),
        ...record(1, GL_OP_BIND_VERTEX_ARRAY, 20),
        ...record(1, GL_OP_BIND_BUFFER, 0x8892, 10),
        ...record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, 4, 8, 0),
        ...record(1, GL_OP_VERTEX_ATTRIB_DIVISOR, 1, 1),
        ...record(1, GL_OP_BIND_TEXTURE, 0x0de1, 11),
        ...record(1, GL_OP_GENERATE_MIPMAP, 0x0de1),
        ...record(1, GL_OP_DRAW_ARRAYS_INSTANCED, 4, 0, 3, 2),
        ...record(1, GL_OP_BIND_BUFFER, 0x8893, 10),
        ...record(1, GL_OP_DRAW_ELEMENTS_INSTANCED, 4, 3, 0x1403, 8, 2),
      ],
      0,
      Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    ),
  );
  expect(log).toContain('bindBuffer:34962');
  expect(log).toContain('bufferSubData:34962,4');
  expect(log).toContain('vertexAttribDivisor:1,1');
  expect(log).toContain('generateMipmap:3553');
  expect(log).toContain('drawArraysInstanced:4,0,3,2');
  expect(log).toContain('drawElementsInstanced:4,3,5123,8,2');
  expect(log.indexOf('vertexAttribDivisor:1,1')).toBeLessThan(log.indexOf('drawArraysInstanced:4,0,3,2'));
});

it('binds only the array and element buffer targets, so the page keeps its other buffer bindings', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const buffer = {} as WebGLBuffer;
  const calls: unknown[][] = [];
  Object.assign(gl, {
    createBuffer: () => buffer,
    createVertexArray: () => ({}),
    bindBuffer: (...args: unknown[]) => calls.push(['bindBuffer', ...args]),
    bufferData: (...args: unknown[]) => calls.push(['bufferData', ...args]),
  });
  const bridge = new GlBridge(gl);
  bridge.replay(
    glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 1, 35, 0),
        ...record(1, GL_OP_BIND_BUFFER, 0x88ec, 35), // PIXEL_UNPACK_BUFFER: never sent by ss_opengl.c
        ...record(1, GL_OP_BUFFER_DATA, 0x88ec, 4, 0x88e4, 0),
        ...record(1, GL_OP_BIND_BUFFER, 0x8893, 35),
        ...record(1, GL_OP_BUFFER_DATA, 0x8893, 4, 0x88e4, 0),
      ],
      0,
      Uint8Array.of(1, 2, 3, 4),
    ),
  );
  expect(calls.filter(([, target]) => target === 0x88ec)).toEqual([]);
  expect(calls).toContainEqual(['bindBuffer', 0x8893, buffer]);
  expect(calls).toContainEqual(['bufferData', 0x8893, new Uint8Array([1, 2, 3, 4]), 0x88e4]);
});

it('refuses a texture unit the guest is not told of, before the page context binds it', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, { activeTexture: (unit: number) => log.push(`activeTexture:${unit}`) });
  const bridge = new GlBridge(gl);
  expect(() =>
    bridge.replay(
      firstFrame([
        ...record(1, GL_OP_ACTIVE_TEXTURE, TEXTURE_UNITS),
        ...record(1, GL_OP_TEX_PARAMETER, 0xde1, 0x2801, 0x2601),
      ]),
    ),
  ).toThrow(`texture unit ${TEXTURE_UNITS} is not one the guest is told of`);
  expect(log).not.toContain(`activeTexture:${0x84c0 + TEXTURE_UNITS}`);
  expect(log).not.toContain('texParameteri:3553,10241,9729');
});

it('binds the last texture unit the guest is told of on the page context', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, { activeTexture: (unit: number) => log.push(`activeTexture:${unit}`) });
  const bridge = new GlBridge(gl);
  bridge.replay(
    firstFrame([
      ...record(1, GL_OP_ACTIVE_TEXTURE, TEXTURE_UNITS - 1),
      ...record(1, GL_OP_TEX_PARAMETER, 0xde1, 0x2801, 0x2601),
    ]),
  );
  expect(log).toContain(`activeTexture:${0x84c0 + TEXTURE_UNITS - 1}`);
  expect(log).toContain('texParameteri:3553,10241,9729');
});

it('releases superseded upload leases and restores just the last buffer definition', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const uploads: unknown[] = [];
  Object.assign(gl, { createBuffer: () => ({}), bufferData: (_target: number, input: unknown) => uploads.push(input) });
  const recovery = new GlRecovery();
  recovery.capture(firstFrame([...record(1, GL_OP_NEW, 1, 35, 0), ...record(1, GL_OP_BIND_BUFFER, 0x8892, 35)]));
  const leases = new Set<number>();
  let newest: Uint8Array | undefined;
  for (let i = 0; i < 1500; i++) {
    newest = Uint8Array.of(i, i >>> 8, 3, 4);
    const batch = glFrame(record(1, GL_OP_BUFFER_DATA, 0x8892, 4, 0x88e8, 0), 0, newest);
    batch.retainPayload = () => {
      leases.add(i);
      return {
        cost: 4096,
        release: () => {
          expect(leases.delete(i)).toBe(true);
        },
      };
    };
    recovery.capture(batch);
  }
  // Compaction runs during steady-state decoding, before a new canvas asks for replay.
  expect(leases.size).toBeLessThan(500);
  recovery.restore(new GlBridge(gl));
  expect(leases).toEqual(new Set([1499]));
  expect(uploads).toEqual([newest]);
  expect((uploads[0] as Uint8Array).buffer).toBe(newest?.buffer);
  recovery.capture(glFrame(record(1, GL_OP_CONTEXT_DELETE)));
  expect(leases.size).toBe(0);
});

it('a checkpoint that binds a texture unit the guest is not told of is refused on restore, as the live stream is', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, { activeTexture: (unit: number) => log.push(`activeTexture:${unit}`) });
  const recovery = new GlRecovery();
  recovery.capture(
    firstFrame([
      ...record(1, GL_OP_NEW, 2, 7, 0),
      ...record(1, GL_OP_ACTIVE_TEXTURE, TEXTURE_UNITS),
      ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
    ]),
  );
  expect(() => recovery.restore(new GlBridge(gl))).toThrow(`texture unit ${TEXTURE_UNITS}`);
  expect(log).not.toContain(`activeTexture:${0x84c0 + TEXTURE_UNITS}`);
});

it('sheds the sub-image patches of a texture streamed into distinct regions, and restores it bounded', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const calls: unknown[][] = [];
  Object.assign(gl, { texSubImage2D: (...args: unknown[]) => calls.push(args) });
  const recovery = new GlRecovery();
  recovery.capture(
    firstFrame([
      ...record(1, GL_OP_NEW, 2, 7, 0),
      ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
      ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 256, 256, 0x1908, 0x1401, 0xffffffff),
    ]),
  );
  const leases = new Set<number>();
  let peak = 0;
  for (let i = 0; i < 2000; i++) {
    const patch = glFrame(
      record(1, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, i % 256, Math.floor(i / 256), 1, 1, 0x1908, 0x1401, 0),
      0,
      Uint8Array.of(i, 0, 0, 255),
    );
    patch.retainPayload = () => {
      leases.add(i);
      return {
        cost: 65536,
        release: () => {
          expect(leases.delete(i)).toBe(true);
        },
      };
    };
    recovery.capture(patch);
    peak = Math.max(peak, leases.size);
  }
  // A level keeps a bounded number of patches; the frames of the others are released, not pinned.
  expect(peak).toBeLessThanOrEqual(128);
  recovery.restore(new GlBridge(gl));
  expect(calls).toEqual([]);
  expect(leases.size).toBe(0);
  // A full upload makes the level replayable again, and a patch after it is restored with it.
  recovery.capture(glFrame(record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 256, 256, 0x1908, 0x1401, 0xffffffff)));
  recovery.capture(
    glFrame(record(1, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, 5, 5, 1, 1, 0x1908, 0x1401, 0), 0, Uint8Array.of(9, 9, 9, 255)),
  );
  recovery.restore(new GlBridge(gl));
  expect(calls).toEqual([[0xde1, 0, 5, 5, 1, 1, 0x1908, 0x1401, new Uint8Array([9, 9, 9, 255])]]);
});

it('a mip chain is restored from the base level it was made from, before a later re-upload of that level', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, {
    activeTexture: () => {},
    generateMipmap: (target: number) => log.push(`generateMipmap:${target}`),
    texImage2D: (...args: unknown[]) => log.push(`texImage2D:${(args[8] as Uint8Array)[0]}`),
  });
  const recovery = new GlRecovery();
  recovery.capture(
    glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1401, 0),
      ],
      0,
      Uint8Array.of(1, 1, 1, 255),
    ),
  );
  recovery.capture(glFrame(record(1, GL_OP_GENERATE_MIPMAP, 0xde1)));
  recovery.capture(
    glFrame(record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1401, 0), 0, Uint8Array.of(2, 2, 2, 255)),
  );
  recovery.restore(new GlBridge(gl));
  expect(log.filter((line) => /^(texImage2D|generateMipmap)/.test(line))).toEqual([
    'texImage2D:1',
    'generateMipmap:3553',
    'texImage2D:2',
  ]);
});

it('a mip chain is restored from the sub-image patches of its base level too, which a later re-upload of that level drops', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, {
    activeTexture: () => {},
    generateMipmap: (target: number) => log.push(`generateMipmap:${target}`),
    texImage2D: (...args: unknown[]) => log.push(`texImage2D:${(args[8] as Uint8Array)[0]}`),
    texSubImage2D: (...args: unknown[]) => log.push(`texSubImage2D:${(args[8] as Uint8Array)[0]}`),
  });
  const recovery = new GlRecovery();
  recovery.capture(
    glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1401, 0),
      ],
      0,
      Uint8Array.of(1, 1, 1, 255),
    ),
  );
  recovery.capture(
    glFrame(record(1, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, 0, 0, 1, 1, 0x1908, 0x1401, 0), 0, Uint8Array.of(5, 5, 5, 255)),
  );
  recovery.capture(glFrame(record(1, GL_OP_GENERATE_MIPMAP, 0xde1)));
  recovery.capture(
    glFrame(record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 1, 1, 0x1908, 0x1401, 0), 0, Uint8Array.of(2, 2, 2, 255)),
  );
  recovery.restore(new GlBridge(gl));
  expect(log.filter((line) => /^(texImage2D|texSubImage2D|generateMipmap)/.test(line))).toEqual([
    'texImage2D:1',
    'texSubImage2D:5',
    'generateMipmap:3553',
    'texImage2D:2',
  ]);
});

it('restores the range updates of a buffer after its upload, a later range replacing the ranges it covers', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const calls: unknown[][] = [];
  Object.assign(gl, {
    createBuffer: () => ({}),
    bufferData: (...args: unknown[]) => calls.push(['data', ...args]),
    bufferSubData: (...args: unknown[]) => calls.push(['sub', ...args]),
  });
  const recovery = new GlRecovery();
  recovery.capture(firstFrame([...record(1, GL_OP_NEW, 1, 35, 0), ...record(1, GL_OP_BIND_BUFFER, 0x8892, 35)]));
  recovery.capture(
    glFrame(record(1, GL_OP_BUFFER_DATA, 0x8892, 8, 0x88e4, 0), 0, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)),
  );
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, 2, 4, 0), 0, Uint8Array.of(9, 9, 9, 9)));
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, 3, 1, 0), 0, Uint8Array.of(5)));
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, 2, 4, 0), 0, Uint8Array.of(6, 6, 6, 6)));
  recovery.restore(new GlBridge(gl));
  expect(calls).toEqual([
    ['data', 0x8892, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 0x88e4],
    ['sub', 0x8892, 2, new Uint8Array([6, 6, 6, 6])],
  ]);
});

it('sheds a buffer streamed into too many ranges, and restores it again only after its next full upload', () => {
  const { gl } = recorder();
  recordObjectState(gl);
  const calls: unknown[][] = [];
  Object.assign(gl, {
    createBuffer: () => ({}),
    bufferData: (...args: unknown[]) => calls.push(['data', ...args]),
    bufferSubData: (...args: unknown[]) => calls.push(['sub', ...args]),
  });
  const recovery = new GlRecovery();
  recovery.capture(firstFrame([...record(1, GL_OP_NEW, 1, 35, 0), ...record(1, GL_OP_BIND_BUFFER, 0x8892, 35)]));
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_DATA, 0x8892, 128, 0x88e4, 0), 0, new Uint8Array(128).fill(1)));
  for (let i = 0; i < 70; i++)
    recovery.capture(glFrame(record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, i, 1, 0), 0, Uint8Array.of(i)));
  recovery.restore(new GlBridge(gl));
  expect(calls).toEqual([]);
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_DATA, 0x8892, 128, 0x88e4, 0), 0, new Uint8Array(128).fill(1)));
  recovery.capture(glFrame(record(1, GL_OP_BUFFER_SUB_DATA, 0x8892, 5, 1, 0), 0, Uint8Array.of(9)));
  recovery.restore(new GlBridge(gl));
  expect(calls).toEqual([
    ['data', 0x8892, new Uint8Array(128).fill(1), 0x88e4],
    ['sub', 0x8892, 5, new Uint8Array([9])],
  ]);
});

it('a mip chain is not restored from a base level that the sub-image cap sheds', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  Object.assign(gl, {
    activeTexture: () => {},
    generateMipmap: (target: number) => log.push(`generateMipmap:${target}`),
    texImage2D: (...args: unknown[]) => log.push(`texImage2D:${(args[8] as Uint8Array)[0]}`),
    texSubImage2D: (...args: unknown[]) => log.push(`texSubImage2D:${(args[8] as Uint8Array)[0]}`),
  });
  const base = new Uint8Array(256 * 256 * 4);
  base[0] = 1;
  const recovery = new GlRecovery();
  recovery.capture(
    glFrame(
      [
        ...record(1, GL_OP_CONTEXT_CREATE),
        ...record(1, GL_OP_NEW, 2, 7, 0),
        ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
        ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 256, 256, 0x1908, 0x1401, 0),
      ],
      0,
      base,
    ),
  );
  recovery.capture(glFrame(record(1, GL_OP_GENERATE_MIPMAP, 0xde1)));
  for (let i = 0; i < 70; i++)
    recovery.capture(
      glFrame(
        record(1, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, i % 256, Math.floor(i / 256), 1, 1, 0x1908, 0x1401, 0),
        0,
        Uint8Array.of(i, 0, 0, 255),
      ),
    );
  recovery.restore(new GlBridge(gl));
  // The base level is shed with its patches, so the mip chain made from it is dropped too: a restore must not rebuild the pre-shed texture from it.
  expect(log.filter((line) => /^(texImage2D|texSubImage2D|generateMipmap)/.test(line))).toEqual([]);
});

it('a picture drawn with a texture shed by the sub-image cap is replayed again only after a full clear', () => {
  const recovery = new GlRecovery();
  recovery.capture(
    firstFrame([
      ...record(1, GL_OP_SURFACE, 5, 0, 0, 640, 480, 0, 0, 640, 480, 1),
      ...record(1, GL_OP_NEW, 2, 7, 0),
      ...record(1, GL_OP_BIND_TEXTURE, 0xde1, 7),
      ...record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 256, 256, 0x1908, 0x1401, 0xffffffff),
      ...record(1, GL_OP_NEW, 4, 12, 0),
      ...record(1, GL_OP_LINK, 12),
      ...record(1, GL_OP_USE, 12),
    ]),
  );
  for (let i = 0; i < 70; i++)
    recovery.capture(
      glFrame(
        record(1, GL_OP_TEX_SUB_IMAGE, 0xde1, 0, i % 256, Math.floor(i / 256), 1, 1, 0x1908, 0x1401, 0),
        0,
        Uint8Array.of(i, 0, 0, 255),
      ),
    );
  const draw = () => glFrame(record(1, GL_OP_DRAW_ARRAYS, 4, 0, 3));
  const replayed = (): number[] => {
    const ops: number[] = [];
    const bridge = {
      restore: (_gen: number, records: Iterable<{ record: { op: number } }>) => {
        for (const { record } of records) ops.push(record.op);
      },
    };
    recovery.restore(bridge as unknown as GlBridge);
    return ops.filter((op) => op === GL_OP_DRAW_ARRAYS);
  };
  recovery.capture(draw());
  // The shed texture cannot be rebuilt, so the picture drawn with it is not replayed; the draws that follow are not either.
  expect(replayed()).toEqual([]);
  recovery.capture(glFrame(record(1, GL_OP_TEX_IMAGE, 0xde1, 0, 0x1908, 0, 256, 256, 0x1908, 0x1401, 0xffffffff)));
  recovery.capture(draw());
  expect(replayed()).toEqual([]);
  recovery.capture(glFrame(record(1, GL_OP_CLEAR, 0x4000)));
  recovery.capture(draw());
  expect(replayed()).toEqual([GL_OP_DRAW_ARRAYS]);
});

it('a delete of a context the stream never created is a no-op in both the replay and the recovery stream', () => {
  const { gl, log } = recorder();
  recordObjectState(gl);
  const bridge = new GlBridge(gl, surfaceOf);
  const recovery = new GlRecovery();
  const created = firstFrame([
    ...record(1, GL_OP_SURFACE, 5, 0, 0, 640, 480, 0, 0, 640, 480, 1),
    ...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4),
    ...record(1, GL_OP_CLEAR, 0x4000),
    ...record(1, GL_OP_SWAP),
  ]);
  const stray = glFrame(record(2, GL_OP_CONTEXT_DELETE));
  bridge.replay(created);
  recovery.capture(created);
  const before = log.length;
  expect(bridge.replay(stray)).toEqual([]);
  expect(log.length).toBe(before);
  expect(() => recovery.capture(stray)).not.toThrow();
  expect(bridge.texture(1)).not.toBeNull();
  const restored = new GlBridge(gl, surfaceOf);
  recovery.restore(restored);
  expect(restored.texture(1)).not.toBeNull();
});

describe('GlBridge.replay', () => {
  it('a clear makes the FBO of the context once, then draws into it with the state of the records', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    const words = [
      ...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480),
      ...record(1, GL_OP_CLEAR_COLOR, 0x3f000000, 0x3f800000, 0, 0x3f800000),
      ...record(1, GL_OP_CLEAR, 0x4100),
    ];
    expect(bridge.replay(firstFrame(words))).toEqual([]);
    expect(log).toEqual([
      'createFramebuffer',
      'createTexture',
      'createRenderbuffer',
      'bindFramebuffer:36160',
      'bindTexture:3553',
      'texParameteri:3553,10241,9728',
      'texParameteri:3553,10240,9728',
      'framebufferTexture2D:36160,36064,3553,0',
      'bindRenderbuffer:36161',
      'framebufferRenderbuffer:36160,33306,36161',
      'bindTexture:3553',
      'texImage2D:640x480',
      'bindRenderbuffer:36161',
      'renderbufferStorage:640x480',
      'bindFramebuffer:36160',
      'bindFramebuffer:36160',
      'viewport:0,0,640,480',
      'scissor:0,0,640,480',
      'disable:3042',
      'disable:2884',
      'disable:2929',
      'disable:3089',
      'blendFuncSeparate:1,0,1,0',
      'blendEquationSeparate:32774,32774',
      'clearColor:0.5,1,0,1',
      'clear:16640',
      ...RESTORE,
    ]);
  });
  it('a clear rebinds the framebuffer the page had bound, not the FBO of the context', () => {
    const { gl } = recorder();
    const page = {} as WebGLFramebuffer;
    const bound: unknown[] = [];
    const bridge = new GlBridge(
      {
        ...gl,
        getParameter: (pname: number) => (pname === 0x8ca6 || pname === 0x8caa ? page : gl.getParameter(pname)),
        bindFramebuffer: (target: number, fb: WebGLFramebuffer | null) => {
          bound.push(fb);
          gl.bindFramebuffer(target, fb);
        },
      },
      surfaceOf,
    );
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(bound.at(-1)).toBe(page);
    expect(bound.at(-2)).not.toBe(page);
  });
  it('a resize of the window reuses the FBO and resizes the texture and the depth buffer', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480), ...record(1, GL_OP_CLEAR, 0x4000)]));
    surface = { width: 800, height: 600 };
    bridge.replay(glFrame(record(1, GL_OP_CLEAR, 0x4000)));
    expect(log.filter((l) => l === 'createFramebuffer')).toHaveLength(1);
    expect(log).toContain('texImage2D:800x600');
    expect(log).toContain('renderbufferStorage:800x600');
  });
  it('the colour texture of the context is handed to the compositor without a copy', () => {
    const bridge = new GlBridge(recorder().gl, surfaceOf);
    expect(bridge.texture(1)).toBeNull();
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 8, 8), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(bridge.texture(1)).toBeNull();
    bridge.replay(glFrame(record(1, GL_OP_SWAP)));
    const tex = bridge.texture(1);
    expect(tex).not.toBeNull();
    bridge.replay(glFrame(record(1, GL_OP_CLEAR, 0x4000)));
    expect(bridge.texture(1)).toBe(tex);
    bridge.replay(glFrame(record(1, GL_OP_SWAP)));
    expect(bridge.texture(1)).not.toBeNull();
    expect(bridge.texture(1)).not.toBe(tex);
  });
  it('without glScissor the scissor box is the whole target, and it follows a resize; glScissor sets it', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(
      firstFrame([
        ...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480),
        ...record(1, GL_OP_ENABLE, 0x0c11),
        ...record(1, GL_OP_CLEAR, 0x4000),
      ]),
    );
    expect(log).toContain('scissor:0,0,640,480');
    surface = { width: 800, height: 600 };
    bridge.replay(glFrame(record(1, GL_OP_CLEAR, 0x4000)));
    expect(lastClear(log)).toContain('scissor:0,0,800,600');
    bridge.replay(glFrame([...record(1, GL_OP_SCISSOR, 10, 20, 30, 40), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(lastClear(log)).toContain('scissor:10,20,30,40');
  });
  it('a clear before any glViewport clears the whole window; the accumulation bit is dropped (WebGL2 has none)', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame(record(1, GL_OP_CLEAR, 0x4000)));
    expect(lastClear(log)).toContain('viewport:0,0,640,480');
    expect(lastClear(log)).toContain('scissor:0,0,640,480');
    bridge.replay(glFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000 | 0x0200)]));
    expect(lastClear(log).at(-1)).toBe('clear:16384');
  });
  it('the FBO is the size of the window, not of the viewport: a smaller viewport draws inside the window-sized target', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 10, 20, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(log).toContain('texImage2D:640x480');
    expect(lastClear(log)).toContain('viewport:10,20,4,4');
  });
  it('a clear sizes the FBO from the DC its context is bound to, not from the DC of the swap that ends the frame', () => {
    const { gl, log } = recorder();
    const sizes = new Map([
      [0x1000, { width: 800, height: 600 }],
      [0x1001, { width: 320, height: 240 }],
    ]);
    const bridge = new GlBridge(gl, (dc) => sizes.get(dc) ?? null);
    const bind = (dc: number) => record(1, GL_OP_BIND, dc, 0);
    bridge.replay(
      firstFrame(
        [
          ...bind(0x1001),
          ...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4),
          ...record(1, GL_OP_CLEAR, 0x4000),
          ...record(1, GL_OP_SWAP),
        ],
        0x1000,
      ),
    );
    expect(log).toContain('texImage2D:320x240');
    expect(log).not.toContain('texImage2D:800x600');
    expect(lastClear(log)).toContain('scissor:0,0,320,240');
  });
  it('a context bound to a DC after a record of another DC in the same frame takes the later binding', () => {
    const { gl, log } = recorder();
    const sizes = new Map([
      [0x1000, { width: 800, height: 600 }],
      [0x1001, { width: 320, height: 240 }],
    ]);
    const bridge = new GlBridge(gl, (dc) => sizes.get(dc) ?? null);
    bridge.replay(
      firstFrame([
        ...record(1, GL_OP_BIND, 0x1000, 0),
        ...record(1, GL_OP_CLEAR, 0x4000),
        ...record(1, GL_OP_BIND, 0x1001, 0),
        ...record(1, GL_OP_CLEAR, 0x4000),
      ]),
    );
    expect(log.filter((l) => l === 'createFramebuffer')).toHaveLength(1);
    expect(log).toContain('texImage2D:800x600');
    expect(log).toContain('texImage2D:320x240');
    expect(lastClear(log)).toContain('scissor:0,0,320,240');
  });
  it('a window with no surface, or an empty one, takes no clear and no object is made', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    surface = null;
    bridge.replay(firstFrame(record(1, GL_OP_CLEAR, 0x4000)));
    surface = { width: 0, height: 480 };
    bridge.replay(glFrame(record(1, GL_OP_CLEAR, 0x4000)));
    expect(log).toEqual([]);
    expect(bridge.texture(1)).toBeNull();
  });
  it('the production bridge (no DC lookup) draws a clear and presents the window once the frame carries its SURFACE record', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    const presented = bridge.replay(
      firstFrame(
        [
          ...record(1, GL_OP_BIND, 0x1000, 0),
          ...record(1, GL_OP_SURFACE, 5, 0, 0, 640, 480, 0, 0, 640, 480, 1),
          ...record(1, GL_OP_CLEAR, 0x4000),
          ...record(1, GL_OP_SWAP),
        ],
        0x1000,
      ),
    );
    expect(presented).toEqual([{ ctx: 1, dc: 0x1000 }]);
    expect(log).toContain('texImage2D:640x480');
    expect(lastClear(log)).toContain('scissor:0,0,640,480');
    expect(bridge.windows(5)).toHaveLength(1);
  });
  it('the production bridge takes no clear and presents no picture for a context with no SURFACE record', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(
      firstFrame(
        [...record(1, GL_OP_BIND, 0x1000, 0), ...record(1, GL_OP_CLEAR, 0x4000), ...record(1, GL_OP_SWAP)],
        0x1000,
      ),
    );
    expect(log.filter((l) => l.startsWith('clear') || l.startsWith('texImage2D'))).toEqual([]);
    expect(bridge.texture(1)).toBeNull();
    expect(bridge.windows(5)).toEqual([]);
  });
  it('an opcode it does not know is skipped by its argument count; enables and blend are kept per context', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(
      firstFrame([
        ...record(1, 0x99, 1, 2),
        ...record(2, GL_OP_CONTEXT_CREATE),
        ...record(2, GL_OP_VIEWPORT, 0, 0, 2, 2),
        ...record(2, GL_OP_ENABLE, 0x0c11),
        ...record(2, GL_OP_BLEND_FUNC, 0x0302, 0x0303),
        ...record(2, GL_OP_CLEAR, 0x4000),
      ]),
    );
    expect(log).toContain('enable:3089');
    expect(log).toContain('blendFuncSeparate:770,771,770,771');
  });
  it('replays glBlendFuncSeparate and glBlendEquationSeparate per draw; a later glBlendFunc replaces the separate factors', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(
      firstFrame([
        ...record(1, GL_OP_BLEND_FUNC_SEPARATE, 0x0302, 0x0303, 0x0001, 0x0000),
        ...record(1, GL_OP_BLEND_EQUATION_SEPARATE, 0x8006, 0x8007),
        ...record(1, GL_OP_CLEAR, 0x4000),
        ...record(1, GL_OP_BLEND_FUNC, 0x0302, 0x0303),
        ...record(1, GL_OP_CLEAR, 0x4000),
      ]),
    );
    const drawn = log.filter((l) => /^blend(FuncSeparate|EquationSeparate):/.test(l) && !RESTORE.includes(l));
    expect(drawn).toEqual([
      'blendFuncSeparate:770,771,1,0',
      'blendEquationSeparate:32774,32775',
      'blendFuncSeparate:770,771,770,771',
      'blendEquationSeparate:32774,32775',
    ]);
  });
  it('a swap presents the context that is current, to the DC of its frame; a swap with no current context presents nothing', () => {
    const bridge = new GlBridge(recorder().gl, surfaceOf);
    expect(bridge.replay(firstFrame([...record(1, GL_OP_CLEAR, 0), ...record(1, GL_OP_SWAP)], 0x1000))).toEqual([
      { ctx: 1, dc: 0x1000 },
    ]);
    expect(bridge.replay(glFrame(record(0, GL_OP_SWAP), 0x1001))).toEqual([]);
  });
  it('a window over the GPU limit is drawn at the limit (the smaller of the texture and renderbuffer sizes), and the frame is replayed', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    surface = { width: 8193, height: 4 };
    expect(() =>
      bridge.replay(firstFrame([...record(1, GL_OP_CLEAR, 0x4000), ...record(1, GL_OP_SWAP)])),
    ).not.toThrow();
    expect(log).toContain('texImage2D:8192x4');
    expect(bridge.texture(1)).not.toBeNull();
  });
  it('keeps persistent state across a burst of swaps, without defaulting clear, viewport, scissor or blend', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(
      firstFrame([
        ...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4),
        ...record(1, GL_OP_SCISSOR, 1, 2, 3, 4),
        ...record(1, GL_OP_CLEAR_COLOR, 0x3f000000, 0, 0, 0x3f800000),
        ...record(1, GL_OP_ENABLE, 0x0c11),
        ...record(1, GL_OP_BLEND_FUNC, 0x0302, 0x0303),
      ]),
    );
    for (let i = 0; i < 32; i++) bridge.replay(glFrame(record(0, GL_OP_SWAP)));
    bridge.replay(glFrame([...record(1, GL_OP_CLEAR, 0x4000), ...record(1, GL_OP_SWAP)]));
    expect(lastClear(log)).toEqual(
      expect.arrayContaining([
        'viewport:0,0,4,4',
        'scissor:1,2,3,4',
        'clearColor:0.5,0,0,1',
        'enable:3089',
        'blendFuncSeparate:770,771,770,771',
      ]),
    );
    expect(bridge.texture(1)).not.toBeNull();
  });
  it('refuses to draw or reset state if a generation is missing', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame(record(1, GL_OP_VIEWPORT, 0, 0, 4, 4)));
    const missing = glFrame(record(1, GL_OP_CLEAR_COLOR, 0x3f000000, 0, 0, 0x3f800000));
    const later = glFrame(record(1, GL_OP_CLEAR, 0x4000));
    expect(() => bridge.replay(later)).toThrow(/missing generation 2/);
    expect(log).toEqual([]);
    bridge.replay(missing);
    bridge.replay(later);
    expect(lastClear(log)).toContain('viewport:0,0,4,4');
    expect(lastClear(log)).toContain('clearColor:0.5,0,0,1');
  });
  it('a late bridge restores the checkpoint and continues at the next generation, without bypassing gap detection', () => {
    const { gl, log } = recorder();
    recordObjectState(gl);
    const recovery = new GlRecovery();
    recovery.capture(
      firstFrame([
        ...record(1, GL_OP_SURFACE, 5, 0, 0, 640, 480, 0, 0, 640, 480, 1),
        ...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4),
        ...record(1, GL_OP_CLEAR, 0x4000),
        ...record(1, GL_OP_SWAP),
      ]),
    );
    recovery.capture(
      glFrame([...record(1, GL_OP_CLEAR_COLOR, 0x3f800000, 0, 0, 0x3f800000), ...record(1, GL_OP_CLEAR, 0x4000)]),
    );
    const late = new GlBridge(gl, surfaceOf);
    recovery.restore(late);
    const front = late.texture(1);
    expect(front).not.toBeNull();
    expect(lastClear(log)).toContain('viewport:0,0,4,4');
    expect(lastClear(log)).toContain('clearColor:1,0,0,1');
    late.replay(glFrame(record(1, GL_OP_SWAP)));
    expect(late.texture(1)).not.toBeNull();
    expect(late.texture(1)).not.toBe(front);
    expect(log.filter((call) => call === 'clear:16384')).toHaveLength(2);
    const before = log.length;
    expect(() => late.replay({ ...glFrame(record(1, GL_OP_CLEAR, 0x4000)), gen: 5 })).toThrow(/missing generation 4/);
    expect(log).toHaveLength(before);
  });
  it('a program that fails to link still swaps the frame, so a restored bridge presents the front the live one presents', () => {
    const { gl } = recorder();
    recordObjectState(gl);
    const made: WebGLTexture[] = [];
    Object.assign(gl, {
      createTexture: () => {
        const texture = {} as WebGLTexture;
        made.push(texture);
        return texture;
      },
      createProgram: () => ({}) as WebGLProgram,
      linkProgram: () => {},
      getProgramParameter: () => false,
      getProgramInfoLog: () => 'link failed',
      createVertexArray: () => ({}) as WebGLVertexArrayObject,
    });
    const cleared = firstFrame([
      ...record(1, GL_OP_SURFACE, 5, 0, 0, 640, 480, 0, 0, 640, 480, 1),
      ...record(1, GL_OP_CLEAR, 0x4000),
      ...record(1, GL_OP_SWAP),
    ]);
    const broken = glFrame([
      ...record(1, GL_OP_NEW, 4, 12, 0),
      ...record(1, GL_OP_LINK, 12),
      ...record(1, GL_OP_USE, 12),
      ...record(1, GL_OP_DRAW_ARRAYS, 4, 0, 3),
      ...record(1, GL_OP_SWAP),
    ]);
    const live = new GlBridge(gl, surfaceOf);
    live.replay(cleared);
    live.replay(broken);
    expect(live.texture(1)).toBe(made[1]);
    const recovery = new GlRecovery();
    recovery.capture(cleared);
    recovery.capture(broken);
    made.length = 0;
    const restored = new GlBridge(gl, surfaceOf);
    recovery.restore(restored);
    expect(restored.texture(1)).toBe(made[1]);
  });
  it('a call with no context is refused (ss_opengl.c writes none)', () => {
    const bridge = new GlBridge(recorder().gl, surfaceOf);
    expect(() => bridge.replay(glFrame(record(0, GL_OP_CLEAR, 0x4000)))).toThrow(/has no context/);
  });
  it('a context deleted in a frame (wglDeleteContext) frees its objects in the replay, in the order of the records', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    const before = log.length;
    expect(bridge.replay(glFrame([...record(1, GL_OP_CLEAR, 0x4000), ...record(1, GL_OP_CONTEXT_DELETE)]))).toEqual([]);
    expect(log.slice(before)).toEqual([
      'bindFramebuffer:36160',
      'viewport:0,0,4,4',
      'scissor:0,0,640,480',
      'disable:3042',
      'disable:2884',
      'disable:2929',
      'disable:3089',
      'blendFuncSeparate:1,0,1,0',
      'blendEquationSeparate:32774,32774',
      'clearColor:0,0,0,0',
      'clear:16384',
      ...RESTORE,
      'deleteFramebuffer',
      'deleteTexture',
      'deleteRenderbuffer',
    ]);
    expect(bridge.texture(1)).toBeNull();
    expect(() => bridge.replay(glFrame(record(0, GL_OP_CONTEXT_DELETE)))).toThrow(/has no context/);
  });
  it('release deletes the FBO, the texture and the depth buffer of the context', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl, surfaceOf);
    bridge.replay(firstFrame([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    bridge.release(1);
    expect(log.slice(-3)).toEqual(['deleteFramebuffer', 'deleteTexture', 'deleteRenderbuffer']);
    expect(bridge.texture(1)).toBeNull();
  });
});

describe('glDetachShader', () => {
  it('detaches the shader on the page context, and a checkpoint no longer attaches it', () => {
    const { gl } = recorder();
    const calls: unknown[][] = [];
    const program = {} as WebGLProgram;
    const vertex = {} as WebGLShader;
    recordObjectState(gl);
    Object.assign(gl, {
      createProgram: () => program,
      createShader: () => vertex,
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      attachShader: (...v: unknown[]) => calls.push(['attachShader', ...v]),
      detachShader: (...v: unknown[]) => calls.push(['detachShader', ...v]),
      getProgramParameter: () => true,
      linkProgram: () => {},
      deleteProgram: () => {},
      deleteShader: () => {},
    });
    const bridge = new GlBridge(gl, surfaceOf);
    const recovery = new GlRecovery();
    const frame = firstFrame([
      ...record(1, GL_OP_NEW, 4, 12, 0),
      ...record(1, GL_OP_NEW, 3, 11, 0x8b31),
      ...record(1, GL_OP_ATTACH, 12, 11),
      ...record(1, GL_OP_DETACH, 12, 11),
    ]);
    bridge.replay(frame);
    recovery.capture(frame);
    expect(calls).toEqual([
      ['attachShader', program, vertex],
      ['detachShader', program, vertex],
    ]);
    const restored = new GlBridge(gl, surfaceOf);
    calls.length = 0;
    recovery.restore(restored);
    expect(calls.filter(([name]) => name === 'attachShader')).toEqual([]);
  });
});
