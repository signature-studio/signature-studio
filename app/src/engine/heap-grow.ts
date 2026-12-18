export const WASM_PAGE_BYTES = 65536;
const HEAP_GROW_STEP_BYTES = 32 * 1024 * 1024;

/** Shared implementation of emscripten_resize_heap for the engine and its pthread workers. */
export function resizeHeap(memory: WebAssembly.Memory, requestedSize: number, maxPages: number): number {
  const wantPages = Math.ceil((requestedSize >>> 0) / WASM_PAGE_BYTES);
  if (wantPages > maxPages) return 0;
  const oldPages = memory.buffer.byteLength / WASM_PAGE_BYTES;
  if (wantPages <= oldPages) return 1;

  const step = Math.min(oldPages, HEAP_GROW_STEP_BYTES / WASM_PAGE_BYTES);
  const target = Math.min(maxPages, Math.max(wantPages, oldPages + step));
  try {
    memory.grow(target - oldPages);
    return 1;
  } catch {
    // A concurrent grow may have completed, or the speculative step may exceed the browser's limit.
    const currentPages = memory.buffer.byteLength / WASM_PAGE_BYTES;
    if (wantPages <= currentPages) return 1;
    if (target === wantPages && currentPages === oldPages) return 0;
    try {
      memory.grow(wantPages - currentPages);
      return 1;
    } catch {
      return +(memory.buffer.byteLength / WASM_PAGE_BYTES >= wantPages);
    }
  }
}
