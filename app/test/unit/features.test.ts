import { describe, expect, it } from 'vitest';
import {
  blockingMissing,
  describeMissing,
  detectFeatures,
  SHARED_MEMORY_FEATURE,
  type FeatureEnv,
} from '../../src/engine/features.ts';

const fn = () => undefined;
/** a WebGL2 context whose largest texture is `maxTexture` texels */
const gl = (maxTexture = 16384) => ({
  MAX_TEXTURE_SIZE: 0x0d33,
  RENDERER: 0x1f01,
  getParameter: (p: number) => (p === 0x0d33 ? maxTexture : ''),
  getExtension: () => null,
});
/** a document whose canvases give `context` for 'webgl2' (null: no WebGL2) */
const canvasWith = (context: unknown): FeatureEnv['document'] => ({
  createElement: () =>
    ({ getContext: (kind: string) => (kind === 'webgl2' ? context : null) }) as unknown as HTMLCanvasElement,
});
const full = (): FeatureEnv => ({
  WebAssembly: { Suspending: fn, promising: fn, compileStreaming: fn, validate: () => true, Tag: fn },
  Worker: fn,
  OffscreenCanvas: fn,
  Atomics: { waitAsync: fn },
  HTMLCanvasElement: { prototype: { transferControlToOffscreen: fn } },
  SharedArrayBuffer: fn,
  crossOriginIsolated: true,
  FileSystemFileHandle: fn,
  navigator: { locks: { request: fn } },
  document: canvasWith(gl()),
});

describe('detectFeatures', () => {
  it('passes for a browser that has everything', () => {
    const r = detectFeatures(full());
    expect(r.ok).toBe(true);
    expect(r.missing).toEqual([]);
  });

  it('reports a browser without JSPI by the names of what is missing', () => {
    const env = full();
    delete env.WebAssembly!.Suspending;
    delete env.WebAssembly!.promising;
    const r = detectFeatures(env);
    expect(r.ok).toBe(false);
    const j = r.missing.find((f) => f.name.startsWith('JSPI'))!;
    expect(j.detail).toContain('WebAssembly.Suspending and WebAssembly.promising');
    expect(blockingMissing(r)).toHaveLength(1);
  });

  it('names only the one JSPI function that is missing', () => {
    const env = full();
    delete env.WebAssembly!.promising;
    const j = detectFeatures(env).missing[0]!;
    expect(j.detail).toContain('WebAssembly.promising is missing');
    expect(j.detail).not.toContain('Suspending');
  });

  it('reports a browser that cannot validate the legacy exception encoding', () => {
    const env = full();
    env.WebAssembly!.validate = () => false;
    const r = detectFeatures(env);
    expect(r.missing.map((f) => f.name)).toEqual(['WebAssembly exception handling (legacy encoding)']);
  });

  it('survives a validate that throws and a missing WebAssembly object', () => {
    const env = full();
    env.WebAssembly!.validate = () => {
      throw new Error('boom');
    };
    expect(detectFeatures(env).missing[0]!.detail).toContain('validate threw');
    const none = detectFeatures({});
    expect(none.ok).toBe(false);
    expect(none.missing.length).toBeGreaterThanOrEqual(4);
  });

  it('blocks on a missing OffscreenCanvas (desk2: the real engine is shown on one and there is no other display method)', () => {
    const env = full();
    delete env.OffscreenCanvas;
    const r = detectFeatures(env);
    expect(r.ok).toBe(false);
    expect(blockingMissing(r).map((f) => f.name)).toEqual(['OffscreenCanvas']);
    const d = describeMissing(blockingMissing(r));
    expect(d.what).toContain('OffscreenCanvas');
  });

  it('names a browser without Atomics.waitAsync before the start (A-14)', () => {
    const env = full();
    delete env.Atomics!.waitAsync;
    const r = detectFeatures(env);
    expect(r.ok).toBe(false);
    expect(r.missing.map((f) => f.name)).toEqual(['Atomics.waitAsync']);
    expect(describeMissing(blockingMissing(r)).what).toContain('Atomics.waitAsync - missing');
  });

  it('names a browser without transferControlToOffscreen before the start (A-14)', () => {
    const env = full();
    delete env.HTMLCanvasElement!.prototype!.transferControlToOffscreen;
    const r = detectFeatures(env);
    expect(r.ok).toBe(false);
    expect(r.missing.map((f) => f.name)).toEqual(['HTMLCanvasElement.transferControlToOffscreen']);
  });

  it('a browser without the canvas class at all is named by both new checks', () => {
    const r = detectFeatures({ ...full(), HTMLCanvasElement: undefined, Atomics: undefined });
    expect(r.missing.map((f) => f.name)).toEqual(['Atomics.waitAsync', 'HTMLCanvasElement.transferControlToOffscreen']);
  });

  it('blocks a page that is not cross-origin isolated, and says why (WEB-04)', () => {
    const env = full();
    env.crossOriginIsolated = false;
    const r = detectFeatures(env);
    expect(r.missing.map((f) => f.name)).toEqual([SHARED_MEMORY_FEATURE]);
    expect(r.missing[0]!.detail).toContain('the page is not cross-origin isolated');
    expect(describeMissing(blockingMissing(r)).what).toContain(SHARED_MEMORY_FEATURE);
  });

  it('blocks a browser without SharedArrayBuffer, by name (WEB-04)', () => {
    const env = full();
    delete env.SharedArrayBuffer;
    const r = detectFeatures(env);
    expect(r.missing.map((f) => f.name)).toEqual([SHARED_MEMORY_FEATURE]);
    expect(r.missing[0]!.detail).toContain('SharedArrayBuffer is not defined');
  });

  it('blocks a browser whose WebGL2 context cannot be made, by name (WEB-04)', () => {
    const r = detectFeatures({ ...full(), document: canvasWith(null) });
    expect(r.missing.map((f) => f.name)).toEqual(['WebGL2']);
    expect(describeMissing(blockingMissing(r)).what).toContain('WebGL2 - missing');
  });

  it('blocks a WebGL2 whose largest texture is under what the desktop needs (WEB-04)', () => {
    const r = detectFeatures({ ...full(), document: canvasWith(gl(4096)) });
    expect(r.missing.map((f) => f.name)).toEqual(['WebGL2']);
    expect(r.missing[0]!.detail).toContain('under 8192 texels');
  });

  it('blocks a page without a document to probe WebGL2 on (WEB-04)', () => {
    const r = detectFeatures({ ...full(), document: undefined });
    expect(r.missing.map((f) => f.name)).toEqual(['WebGL2']);
  });

  it('passes through the canvas with the default attributes when the canvas refuses the probe attributes (#3331)', () => {
    const canvas = (_kind: string, attrs?: WebGLContextAttributes) =>
      attrs?.failIfMajorPerformanceCaveat !== false ? gl() : null;
    const r = detectFeatures({ ...full(), document: { createElement: () => ({ getContext: canvas }) } });
    expect(r.ok).toBe(true);
    expect(r.webgl2.canvas).toMatchObject({ context: true, usable: true, maxTexture: 16384 });
    expect(r.webgl2.offscreen).toBeNull();
  });
  it('passes through an OffscreenCanvas when neither canvas gives a usable WebGL2 (the surface the engine Worker draws on)', () => {
    class Offscreen {
      getContext(kind: string) {
        return kind === 'webgl2' ? gl() : null;
      }
    }
    const r = detectFeatures({ ...full(), document: canvasWith(null), OffscreenCanvas: Offscreen });
    expect(r.ok).toBe(true);
    expect(r.webgl2.offscreen).toMatchObject({ context: true, usable: true, maxTexture: 16384 });
  });
  it('names each try and what it got in the detail: the status of a refused context, the texture size, and an exception (#3331)', () => {
    class Broken {
      constructor() {
        throw new Error('no OffscreenCanvas here');
      }
    }
    const canvas = () => {
      let listener: ((ev: Event) => void) | undefined;
      return {
        addEventListener: (_t: string, fn: (ev: Event) => void) => {
          listener = fn;
        },
        getContext: (_kind: string, attrs?: WebGLContextAttributes) => {
          if (attrs?.failIfMajorPerformanceCaveat !== false) return gl(4096);
          listener?.({ statusMessage: 'GPU process was killed' } as unknown as Event);
          return null;
        },
      };
    };
    const r = detectFeatures({ ...full(), document: { createElement: canvas }, OffscreenCanvas: Broken });
    expect(r.ok).toBe(false);
    const detail = r.missing[0]!.detail;
    expect(detail).toContain('under 8192 texels');
    expect(detail).toContain('a canvas: getContext returned null (statusMessage: GPU process was killed)');
    expect(detail).toContain('a canvas with the default attributes: largest texture 4096 texels');
    expect(detail).toContain(
      'an OffscreenCanvas: the request for a WebGL2 context threw: Error: no OffscreenCanvas here',
    );
  });

  it('blocks a browser without OPFS FileSystemFileHandle, before the downloads (WEB-04)', () => {
    const env = full();
    delete env.FileSystemFileHandle;
    expect(detectFeatures(env).missing.map((f) => f.name)).toEqual(['OPFS (FileSystemFileHandle)']);
  });

  it('blocks a browser without Web Locks, before the downloads (WEB-06)', () => {
    const env = full();
    delete env.navigator;
    expect(detectFeatures(env).missing.map((f) => f.name)).toEqual(['Web Locks (navigator.locks)']);
  });

  it('the error says what is missing and where', () => {
    const env = full();
    delete env.WebAssembly!.Suspending;
    const d = describeMissing(blockingMissing(detectFeatures(env)));
    expect(d.what).toContain('JSPI');
    expect(d.what).toContain('WebAssembly.Suspending is missing');
    expect(d.where).toContain('before any download');
  });

  it('really validates the exception-handling probe of this runtime', () => {
    // node 24 has JSPI and legacy exception handling; this is the check of the code against a real WebAssembly.validate
    const r = detectFeatures();
    expect(r.features.find((f) => f.name.startsWith('WebAssembly exception'))!.ok).toBe(true);
  });
});
