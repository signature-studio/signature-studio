// WebAssembly JSPI helpers shared by Worker #1 (wasm-runtime.ts) and the dedicated OS pthread Workers (pthread-worker.ts).
// Kept apart from wasm-runtime.ts so that an OS Worker does not load the whole runtime.

interface JspiWebAssembly {
  Suspending?: new <T extends (...args: never[]) => unknown>(fn: T) => T;
  promising?: <T extends (...args: never[]) => unknown>(
    fn: T,
  ) => (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>>;
}

export function wrapSuspending<T extends (...args: never[]) => unknown>(fn: T): T {
  const jspi = WebAssembly as unknown as JspiWebAssembly;
  return typeof jspi.Suspending === 'function' ? new jspi.Suspending(fn) : fn;
}

export function wrapPromising<T extends (...args: never[]) => unknown>(
  fn: T,
): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> {
  const jspi = WebAssembly as unknown as JspiWebAssembly;
  if (typeof jspi.promising === 'function') return jspi.promising(fn);
  return async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> =>
    await (fn(...args) as Promise<Awaited<ReturnType<T>>>);
}

/** True when this JS engine supports WebAssembly JSPI (Suspending + promising). */
export function hasJspi(): boolean {
  const jspi = WebAssembly as unknown as JspiWebAssembly;
  return typeof jspi.Suspending === 'function' && typeof jspi.promising === 'function';
}

/** the first wasm frame of a stack, as V8 prints it on a frame line (`    at ... wasm-function[<N>]:0x<hex>`) */
const WASM_FRAME_RE = /^[ \t]+at .*?(wasm-function\[\d+\]:0x[0-9a-fA-F]+)/m;

/** the position of the first wasm frame in a thrown value's stack, or undefined when there is none (a diagnostic, not the cause) */
const wasmFrameOf = (e: unknown): string | undefined => {
  const s = (e as { stack?: unknown } | null | undefined)?.stack;
  return typeof s === 'string' ? WASM_FRAME_RE.exec(s)?.[1] : undefined;
};

/** the number of direct entries that run on this JS thread now (directEntry, nested calls included) */
let directDepth = 0;

/**
 * Issue #3202: true while a direct entry runs. No promising frame is active then, so a guest wait there must not suspend the stack (ss_futex_wait32 blocks
 * synchronously instead, lift/runtime/ss_thread_wasm.c). Read by the wasm import ss_js_direct_entry.
 */
export function inDirectEntry(): boolean {
  return directDepth > 0;
}

/**
 * Issue #3212: a call of an engine export that the page makes directly, outside any promising frame (a JSPI suspend import throws SuspendError there).
 * A throw is the same error, with `[direct entry: <name>]` appended to its message, so the export that was called is named in the log.
 * When the stack has a wasm frame, the tag also gives its position: `[direct entry: <name> at wasm-function[<N>]:0x<hex>]`.
 * The class and name of the error (e.g. SuspendError, ExitStatus) are kept; a value that is not an Error is wrapped, and the value is its cause.
 */
export function directEntry<T>(name: string, call: () => T): T {
  directDepth++;
  try {
    return call();
  } catch (e) {
    const frame = wasmFrameOf(e);
    const tag = frame ? `[direct entry: ${name} at ${frame}]` : `[direct entry: ${name}]`;
    if (e instanceof Error) {
      e.message = e.message ? `${e.message} ${tag}` : tag;
      throw e;
    }
    throw new Error(`${String(e)} ${tag}`, { cause: e });
  } finally {
    directDepth--;
  }
}
