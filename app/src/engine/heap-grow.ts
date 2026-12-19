export const WASM_PAGE_BYTES = 65536;
/** The most the heap grows ahead of a request (the engine and its pthread Workers share it). */
export const HEAP_GROW_STEP_BYTES = 32 * 1024 * 1024;

/** emscripten_resize_heap: grows `memory` to at least `requestedSize` bytes, ahead by one step when it can. Returns 1, or 0 when not possible. */
export function resizeHeap(memory: WebAssembly.Memory, requestedSize: number, maxPages: number): number {
  const want = requestedSize >>> 0;
  const maxBytes = maxPages * WASM_PAGE_BYTES;
  if (want > maxBytes) return 0;
  const oldBytes = memory.buffer.byteLength;
  if (want <= oldBytes) return 1;
  const exactBytes = Math.ceil(want / WASM_PAGE_BYTES) * WASM_PAGE_BYTES;
  const growStep = Math.min(oldBytes, HEAP_GROW_STEP_BYTES);
  const target = Math.min(maxBytes, Math.max(exactBytes, oldBytes + growStep));
  try {
    memory.grow((target - oldBytes) / WASM_PAGE_BYTES);
    return 1;
  } catch {
    // The step is speculative: the browser may refuse it while the exact need still fits (or another thread grew the memory).
    if (want <= memory.buffer.byteLength) return 1;
    if (target === exactBytes) return 0;
    try {
      memory.grow((exactBytes - memory.buffer.byteLength) / WASM_PAGE_BYTES);
      return 1;
    } catch {
      return 0;
    }
  }
}
