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

/**
 * Issue #3212: a call of an engine export that the page makes directly, outside any promising frame (a JSPI suspend import throws SuspendError there).
 * A throw is the same error, with `[direct entry: <name>]` appended to its message, so the export that was called is named in the log.
 * The class and name of the error (e.g. SuspendError, ExitStatus) are kept; a value that is not an Error is wrapped, and the value is its cause.
 */
export function directEntry<T>(name: string, call: () => T): T {
  try {
    return call();
  } catch (e) {
    const tag = `[direct entry: ${name}]`;
    if (e instanceof Error) {
      e.message = e.message ? `${e.message} ${tag}` : tag;
      throw e;
    }
    throw new Error(`${String(e)} ${tag}`, { cause: e });
  }
}
