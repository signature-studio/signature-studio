/** The step of emscripten_resize_heap: the linear memory grows by its own size, up to this many bytes at a time. */
export const HEAP_GROW_STEP_BYTES = 32 * 1024 * 1024;

/** The size the linear memory grows to when the heap asks for `want` bytes: at least `want`, and at least one step past `oldBytes`, within `maxBytes`. */
export const heapGrowTarget = (oldBytes: number, want: number, maxBytes: number, pageBytes: number): number => {
  const growStep = Math.min(oldBytes, HEAP_GROW_STEP_BYTES);
  return Math.min(maxBytes, Math.ceil(Math.max(want, oldBytes + growStep) / pageBytes) * pageBytes);
};

/** emscripten_resize_heap: 1 when the linear memory holds `requestedSize` bytes after the call, 0 when it cannot grow that far. */
export const resizeHeap = (
  memory: WebAssembly.Memory,
  requestedSize: number,
  maxPages: number,
  pageBytes: number,
): number => {
  const want = requestedSize >>> 0;
  const maxBytes = maxPages * pageBytes;
  if (want > maxBytes) return 0;
  const oldBytes = memory.buffer.byteLength;
  if (want <= oldBytes) return 1;

  const target = heapGrowTarget(oldBytes, want, maxBytes, pageBytes);
  try {
    memory.grow((target - oldBytes) / pageBytes);
    return 1;
  } catch {
    return 0;
  }
};
