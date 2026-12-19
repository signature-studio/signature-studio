import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GL_FRAME_HEADER_WORDS,
  GL_FRAME_MAGIC,
  GL_FRAME_VERSION,
  GL_OP_BLEND_FUNC,
  GL_OP_CLEAR,
  GL_OP_CLEAR_COLOR,
  GL_OP_CONTEXT_DELETE,
  GL_OP_DISABLE,
  GL_OP_ENABLE,
  GL_OP_SCISSOR,
  GL_OP_SWAP,
  GL_OP_VIEWPORT,
  GL_RING_WORDS,
  GlBridge,
  type GlCore,
  decodeGlRecords,
  glFloatOf,
  glslToEssl300,
  readGlFrame,
} from '../../src/engine/gl-bridge.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const header = fs.readFileSync(path.join(REPO, 'lift/runtime/ss_opengl.h'), 'utf8');
const def = (n: string): number => Number(new RegExp(`#define ${n}\\s+(0x[0-9a-fA-F]+|\\d+)u?`).exec(header)?.[1]);

/** A record as ss_opengl.c writes it: the header word (context, argument count, opcode), then the arguments. */
function record(ctx: number, op: number, ...args: number[]): number[] {
  return [ctx * 2 ** 24 + args.length * 2 ** 16 + op, ...args];
}

/** A WebGL2 double. Each call is logged by name and its numeric arguments (the objects are left out). */
function recorder(): { gl: GlCore; log: string[] } {
  const log: string[] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) => {
      const nums = args.filter((a): a is number => typeof a === 'number');
      log.push(nums.length ? `${name}:${nums.join(',')}` : name);
    };
  const fbo = {} as WebGLFramebuffer;
  const tex = {} as WebGLTexture;
  const rb = {} as WebGLRenderbuffer;
  const gl: GlCore = {
    viewport: note('viewport'),
    scissor: note('scissor'),
    clearColor: note('clearColor'),
    clear: note('clear'),
    enable: note('enable'),
    disable: note('disable'),
    blendFunc: note('blendFunc'),
    createFramebuffer: () => {
      log.push('createFramebuffer');
      return fbo;
    },
    deleteFramebuffer: note('deleteFramebuffer'),
    bindFramebuffer: note('bindFramebuffer'),
    createTexture: () => {
      log.push('createTexture');
      return tex;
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
  return { gl, log };
}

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
    expect(def('SS_GL_FRAME_MAGIC')).toBe(GL_FRAME_MAGIC);
    expect(def('SS_GL_FRAME_VERSION')).toBe(GL_FRAME_VERSION);
    expect(def('SS_GL_RING_WORDS')).toBe(GL_RING_WORDS);
  });
  it('the frame header is 8 words before the ring (magic, version, gen, words, dropped, reserved[3])', () => {
    const st = /typedef struct \{([^}]*)\} ss_gl_frame;/.exec(header)?.[1] ?? '';
    const flat = st.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ');
    expect(flat).toContain(
      'uint32_t magic, version; uint32_t gen; uint32_t words; uint32_t dropped; uint32_t reserved[3]; uint32_t ring[SS_GL_RING_WORDS];',
    );
    expect(GL_FRAME_HEADER_WORDS).toBe(8);
  });
});

describe('readGlFrame', () => {
  /** A frame in a buffer at byte offset 16 (the address 0 means no frame). */
  function frameAt(
    words: number[],
    gen: number,
    dropped: number,
    magic = GL_FRAME_MAGIC,
  ): { buf: ArrayBuffer; ptr: number } {
    const ptr = 16;
    const buf = new ArrayBuffer(ptr + (GL_FRAME_HEADER_WORDS + words.length) * 4);
    const dv = new DataView(buf);
    [magic, GL_FRAME_VERSION, gen, words.length, dropped].forEach((v, i) => dv.setUint32(ptr + i * 4, v, true));
    words.forEach((w, i) => dv.setUint32(ptr + (GL_FRAME_HEADER_WORDS + i) * 4, w, true));
    return { buf, ptr };
  }
  it('reads the published records, the swap count and the drop count', () => {
    const { buf, ptr } = frameAt([0x01000008], 3, 2);
    const frame = readGlFrame(buf, ptr);
    expect(frame?.gen).toBe(3);
    expect(frame?.dropped).toBe(2);
    expect(Array.from(frame?.words ?? [])).toEqual([0x01000008]);
  });
  it('is null without a frame address, for a frame of another layout, and for a slot that is not complete (gen 0)', () => {
    expect(readGlFrame(new ArrayBuffer(64), 0)).toBeNull();
    const { buf, ptr } = frameAt([], 1, 0, 0x1234);
    expect(readGlFrame(buf, ptr)).toBeNull();
    const pending = frameAt([0x01000008], 0, 0);
    expect(readGlFrame(pending.buf, pending.ptr)).toBeNull();
  });
  it('copies the words, so a later swap that overwrites the slot does not change the frame read', () => {
    const { buf, ptr } = frameAt([0x01000008], 3, 0);
    const frame = readGlFrame(buf, ptr);
    new DataView(buf).setUint32(ptr + GL_FRAME_HEADER_WORDS * 4, 0x01000004, true);
    expect(Array.from(frame?.words ?? [])).toEqual([0x01000008]);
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

describe('GlBridge.replay', () => {
  it('a clear makes the FBO of the context once, then draws into it with the state of the records', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    const words = Uint32Array.from([
      ...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480),
      ...record(1, GL_OP_CLEAR_COLOR, 0x3f000000, 0x3f800000, 0, 0x3f800000),
      ...record(1, GL_OP_CLEAR, 0x4100),
    ]);
    expect(bridge.replay(words)).toEqual([]);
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
      'framebufferRenderbuffer:36160,36096,36161',
      'bindTexture:3553',
      'texImage2D:640x480',
      'bindRenderbuffer:36161',
      'renderbufferStorage:640x480',
      'bindFramebuffer:36160',
      'viewport:0,0,640,480',
      'scissor:0,0,640,480',
      'disable:3042',
      'disable:2884',
      'disable:2929',
      'disable:3089',
      'blendFunc:1,0',
      'clearColor:0.5,1,0,1',
      'clear:16640',
    ]);
  });
  it('a resize reuses the FBO and resizes the texture and the depth buffer', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(Uint32Array.from(record(1, GL_OP_VIEWPORT, 0, 0, 640, 480)));
    bridge.replay(Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 800, 600), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(log.filter((l) => l === 'createFramebuffer')).toHaveLength(1);
    expect(log).toContain('texImage2D:800x600');
    expect(log).toContain('renderbufferStorage:800x600');
  });
  it('the colour texture of the context is handed to the compositor without a copy', () => {
    const bridge = new GlBridge(recorder().gl);
    expect(bridge.texture(1)).toBeNull();
    bridge.replay(Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 8, 8), ...record(1, GL_OP_CLEAR, 0x4000)]));
    const tex = bridge.texture(1);
    expect(tex).not.toBeNull();
    bridge.replay(Uint32Array.from(record(1, GL_OP_CLEAR, 0x4000)));
    expect(bridge.texture(1)).toBe(tex);
  });
  it('without glScissor the scissor box is the whole target, and it follows a resize; glScissor sets it', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(
      Uint32Array.from([
        ...record(1, GL_OP_VIEWPORT, 0, 0, 640, 480),
        ...record(1, GL_OP_ENABLE, 0x0c11),
        ...record(1, GL_OP_CLEAR, 0x4000),
      ]),
    );
    expect(log).toContain('scissor:0,0,640,480');
    bridge.replay(Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 800, 600), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(log.filter((l) => l.startsWith('scissor:')).at(-1)).toBe('scissor:0,0,800,600');
    bridge.replay(Uint32Array.from([...record(1, GL_OP_SCISSOR, 10, 20, 30, 40), ...record(1, GL_OP_CLEAR, 0x4000)]));
    expect(log.filter((l) => l.startsWith('scissor:')).at(-1)).toBe('scissor:10,20,30,40');
  });
  it('a clear before any glViewport changes nothing; the accumulation bit is dropped (WebGL2 has none)', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(Uint32Array.from(record(1, GL_OP_CLEAR, 0x4000)));
    expect(log).toEqual([]);
    bridge.replay(
      Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000 | 0x0200)]),
    );
    expect(log.at(-1)).toBe('clear:16384');
  });
  it('an opcode it does not know is skipped by its argument count; enables and blend are kept per context', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(
      Uint32Array.from([
        ...record(1, 0x99, 1, 2),
        ...record(2, GL_OP_VIEWPORT, 0, 0, 2, 2),
        ...record(2, GL_OP_ENABLE, 0x0c11),
        ...record(2, GL_OP_BLEND_FUNC, 0x0302, 0x0303),
        ...record(2, GL_OP_CLEAR, 0x4000),
      ]),
    );
    expect(log).toContain('enable:3089');
    expect(log).toContain('blendFunc:770,771');
  });
  it('a swap presents the context that is current; a swap with no current context presents nothing', () => {
    const bridge = new GlBridge(recorder().gl);
    expect(bridge.replay(Uint32Array.from([...record(1, GL_OP_CLEAR, 0), ...record(1, GL_OP_SWAP)]))).toEqual([1]);
    expect(bridge.replay(Uint32Array.from(record(0, GL_OP_SWAP)))).toEqual([]);
  });
  it('a call with no context is refused (ss_opengl.c writes none)', () => {
    const bridge = new GlBridge(recorder().gl);
    expect(() => bridge.replay(Uint32Array.from(record(0, GL_OP_CLEAR, 0x4000)))).toThrow(/has no context/);
  });
  it('a context deleted in a frame (wglDeleteContext) frees its objects in the replay, in the order of the records', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    const before = log.length;
    expect(
      bridge.replay(Uint32Array.from([...record(1, GL_OP_CLEAR, 0x4000), ...record(1, GL_OP_CONTEXT_DELETE)])),
    ).toEqual([]);
    expect(log.slice(before)).toEqual([
      'bindFramebuffer:36160',
      'viewport:0,0,4,4',
      'scissor:0,0,4,4',
      'disable:3042',
      'disable:2884',
      'disable:2929',
      'disable:3089',
      'blendFunc:1,0',
      'clearColor:0,0,0,0',
      'clear:16384',
      'deleteFramebuffer',
      'deleteTexture',
      'deleteRenderbuffer',
    ]);
    expect(bridge.texture(1)).toBeNull();
    expect(() => bridge.replay(Uint32Array.from(record(0, GL_OP_CONTEXT_DELETE)))).toThrow(/has no context/);
  });
  it('release deletes the FBO, the texture and the depth buffer of the context', () => {
    const { gl, log } = recorder();
    const bridge = new GlBridge(gl);
    bridge.replay(Uint32Array.from([...record(1, GL_OP_VIEWPORT, 0, 0, 4, 4), ...record(1, GL_OP_CLEAR, 0x4000)]));
    bridge.release(1);
    expect(log.slice(-3)).toEqual(['deleteFramebuffer', 'deleteTexture', 'deleteRenderbuffer']);
    expect(bridge.texture(1)).toBeNull();
  });
});

describe('glslToEssl300', () => {
  it('a vertex shader: attribute and varying become in and out, under the ESSL 3.00 version line', () => {
    const out = glslToEssl300(
      '#version 120\nattribute vec4 pos;\nvarying vec2 uv;\nvoid main() { uv = pos.xy; gl_Position = pos; }\n',
      'vertex',
    );
    expect(out.startsWith('#version 300 es\n')).toBe(true);
    expect(out).toContain('in vec4 pos;');
    expect(out).toContain('out vec2 uv;');
    expect(out).not.toContain('attribute');
  });
  it('a fragment shader: the default precision, the out colour, and texture2D becomes texture', () => {
    const out = glslToEssl300(
      'varying vec2 uv;\nuniform sampler2D s;\nvoid main() { gl_FragColor = texture2D(s, uv); }\n',
      'fragment',
    );
    expect(out.startsWith('#version 300 es\nprecision highp float;\nout vec4 fragColor;\n')).toBe(true);
    expect(out).toContain('in vec2 uv;');
    expect(out).toContain('fragColor = texture(s, uv);');
    expect(out).not.toContain('gl_FragColor');
  });
  it('a shader that is ESSL 3.00 already is passed on unchanged; another version is refused', () => {
    const essl = '#version 300 es\nout vec4 c;\nvoid main() { c = vec4(1.0); }\n';
    expect(glslToEssl300(essl, 'fragment')).toBe(essl);
    expect(() => glslToEssl300('#version 150\nvoid main() {}\n', 'vertex')).toThrow(/#version 150 is not converted/);
  });
});
