// What the browser must have for the real engine (engine.kind signature-studio-v1), checked BEFORE the big downloads start, so that a missing feature is reported by name.
//  - JSPI: WebAssembly.Suspending / WebAssembly.promising. The engine's cooperative guest threads, its idle wait and its window loop switch stacks with them (decisions 0122, 0124).
//  - WebAssembly.compileStreaming: the engine wasm is compiled while it downloads (the 250-670 MB module is never held twice).
//  - WebAssembly exceptions (the legacy encoding emcc 6.0.12 emits for -sSUPPORT_LONGJMP=wasm): the module does not validate without them.
//  - Worker + OffscreenCanvas: the engine runs in a module Worker and shows the desktop on an OffscreenCanvas there (decisions 0223 and desk2: the only display method of the real engine; the page draws nothing).
//  - Atomics.waitAsync (A-14): the input ring and the engine's deadline waits (input/ring.ts, engine/deadline-wait.ts) wait on it without blocking the page.
//  - HTMLCanvasElement.transferControlToOffscreen (A-14): the desktop canvas is handed to the render Worker with it (engine/client.ts).
//  - SharedArrayBuffer on a cross-origin isolated page (WEB-04): the input ring is a SharedArrayBuffer (engine/client.ts).
//  - WebGL2 with the texture size the desktop needs (WEB-04): the desktop is presented with it (desk-gl.ts); no 2D picture stands in for it.
//  - OPFS FileSystemFileHandle (WEB-04): the engine keeps its files there. createSyncAccessHandle exists only in a Worker, so the page cannot check it and the engine Worker is where it is used.
//  - Web Locks, navigator.locks (WEB-06): the session lock that keeps a second tab from running the engine on the same files (start-state.ts).
// The function takes the global object as a parameter so that the unit tests can describe a browser that lacks one of them.
import { GL_MIN_TEXTURE_SIZE, webgl2Probe } from './desk-gl.ts';

/** the name of the feature that a page without SharedArrayBuffer (or not cross-origin isolated) lacks: the boot reports that failure with its own kind */
export const SHARED_MEMORY_FEATURE = 'SharedArrayBuffer (cross-origin isolated page)';

export interface Feature {
  name: string;
  ok: boolean;
  detail: string;
}
export interface FeatureReport {
  ok: boolean;
  features: Feature[];
  missing: Feature[];
}

export interface FeatureEnv {
  WebAssembly?: Partial<Record<'Suspending' | 'promising' | 'compileStreaming' | 'validate' | 'Tag', unknown>>;
  Worker?: unknown;
  OffscreenCanvas?: unknown;
  Atomics?: Partial<Record<'waitAsync', unknown>>;
  HTMLCanvasElement?: { prototype?: Partial<Record<'transferControlToOffscreen', unknown>> };
  SharedArrayBuffer?: unknown;
  crossOriginIsolated?: boolean;
  FileSystemFileHandle?: unknown;
  navigator?: { locks?: { request?: unknown } };
  document?: { createElement?: (tag: 'canvas') => { getContext(id: string): unknown } };
}

// (module (func try catch_all end)) in the legacy exception encoding: magic, version, type section (func () -> ()), function section, code section with `try (0x06) 0x40 catch_all (0x19) end end`
const LEGACY_EH_PROBE = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 0x06, 0x40, 0x19, 0x0b, 0x0b,
]);

function has(v: unknown): boolean {
  return typeof v === 'function';
}

/** WEB-04: the WebGL2 context of a canvas, with the largest texture the desktop needs (the probe of desk-gl.ts) */
function webgl2Feature(doc: FeatureEnv['document']): Feature {
  const createElement = doc?.createElement;
  if (typeof createElement !== 'function')
    return {
      name: 'WebGL2',
      ok: false,
      detail: 'document.createElement is missing, so no canvas can be probed for WebGL2',
    };
  const usable = webgl2Probe(() => createElement.call(doc, 'canvas') as HTMLCanvasElement).usable;
  return {
    name: 'WebGL2',
    ok: usable,
    detail: usable
      ? `a WebGL2 context with textures of at least ${GL_MIN_TEXTURE_SIZE} texels`
      : `missing, or its largest texture is under ${GL_MIN_TEXTURE_SIZE} texels; the desktop is presented with WebGL2 and no other picture is drawn`,
  };
}

export function detectFeatures(env: FeatureEnv = globalThis as unknown as FeatureEnv): FeatureReport {
  const wa = env.WebAssembly;
  const jspi = !!wa && has(wa.Suspending) && has(wa.promising);
  const missingJspi = [
    !wa || !has(wa.Suspending) ? 'WebAssembly.Suspending' : '',
    !wa || !has(wa.promising) ? 'WebAssembly.promising' : '',
  ]
    .filter(Boolean)
    .join(' and ');
  let eh = false;
  let ehDetail = 'WebAssembly.validate is not available';
  if (wa && has(wa.validate)) {
    try {
      eh = (wa.validate as (b: Uint8Array) => boolean)(LEGACY_EH_PROBE);
      ehDetail = eh
        ? 'a module with try/catch_all validates'
        : 'a module with try/catch_all (legacy exception handling) does not validate';
    } catch (e) {
      ehDetail = `validate threw: ${String(e)}`;
    }
  }
  const waitAsync = has(env.Atomics?.waitAsync);
  const transfer = has(env.HTMLCanvasElement?.prototype?.transferControlToOffscreen);
  const sharedMemory = has(env.SharedArrayBuffer) && env.crossOriginIsolated === true;
  const sharedMemoryWhy = [
    has(env.SharedArrayBuffer) ? '' : 'SharedArrayBuffer is not defined',
    env.crossOriginIsolated === true ? '' : 'the page is not cross-origin isolated',
  ]
    .filter(Boolean)
    .join(' and ');
  const features: Feature[] = [
    {
      name: 'JSPI (WebAssembly JavaScript Promise Integration)',
      ok: jspi,
      detail: jspi
        ? 'WebAssembly.Suspending and WebAssembly.promising exist'
        : `${missingJspi} ${missingJspi.includes(' and ') ? 'are' : 'is'} missing; the engine switches its guest threads and waits on stack switching and cannot run without it`,
    },
    {
      name: 'WebAssembly.compileStreaming',
      ok: !!wa && has(wa.compileStreaming),
      detail: wa && has(wa.compileStreaming) ? 'present' : 'missing; the engine wasm is compiled while it downloads',
    },
    { name: 'WebAssembly exception handling (legacy encoding)', ok: eh, detail: ehDetail },
    { name: 'module Worker', ok: has(env.Worker), detail: has(env.Worker) ? 'present' : 'Worker is missing' },
    {
      name: 'OffscreenCanvas',
      ok: has(env.OffscreenCanvas),
      detail: has(env.OffscreenCanvas)
        ? 'present'
        : 'missing; the engine is shown on an OffscreenCanvas in its Worker and there is no other way to show it',
    },
    {
      name: 'Atomics.waitAsync',
      ok: waitAsync,
      detail: waitAsync ? 'present' : 'missing; the input ring and the engine deadline waits cannot wait without it',
    },
    {
      name: 'HTMLCanvasElement.transferControlToOffscreen',
      ok: transfer,
      detail: transfer ? 'present' : 'missing; the desktop canvas cannot be handed to the render Worker without it',
    },
    {
      name: SHARED_MEMORY_FEATURE,
      ok: sharedMemory,
      detail: sharedMemory
        ? 'present, and the page is cross-origin isolated'
        : `missing: ${sharedMemoryWhy}; the engine takes its input through a SharedArrayBuffer`,
    },
    webgl2Feature(env.document),
    {
      name: 'OPFS (FileSystemFileHandle)',
      ok: has(env.FileSystemFileHandle),
      detail: has(env.FileSystemFileHandle)
        ? 'present; createSyncAccessHandle exists only in a Worker, where the engine opens its files'
        : 'missing; the engine keeps its files in OPFS and cannot start without them',
    },
    {
      name: 'Web Locks (navigator.locks)',
      ok: has(env.navigator?.locks?.request),
      detail: has(env.navigator?.locks?.request)
        ? 'present'
        : 'missing; this page cannot tell whether another tab runs the engine on the same files',
    },
  ];
  const missing = features.filter((f) => !f.ok);
  return { ok: missing.length === 0, features, missing };
}

/** the features without which the real engine cannot run at all: every feature above (since desk2 the page has no display method that needs no OffscreenCanvas) */
export function blockingMissing(report: FeatureReport): Feature[] {
  return report.missing;
}

export function describeMissing(missing: readonly Feature[]): { what: string; where: string } {
  return {
    what: `This browser lacks what the FL engine needs: ${missing.map((f) => `${f.name} - ${f.detail}`).join('; ')}. The app was measured with Chrome 156 (V8 15.6) only.`,
    where: 'feature check (before any download)',
  };
}
