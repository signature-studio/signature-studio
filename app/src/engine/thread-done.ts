// The end of a guest thread, for the thread that joins it (A-03). The thread's done word (doneFutexPtr, 4 bytes in the engine's shared memory) is set to 2 and every waiter on it is woken.
// The thread's own Worker calls it when the thread ends or fails before the guest runs (pthread-worker.ts), and the page's side calls it when that Worker dies without saying so (wasm-runtime.ts),
// so that the thread that joins it is never left waiting. Calling it again is harmless: the word stays 2.
export function releaseThreadJoin(memory: WebAssembly.Memory, doneFutexPtr: number): void {
  const p = doneFutexPtr >>> 0;
  if (p === 0) return;
  const ia = new Int32Array(memory.buffer);
  Atomics.store(ia, p >>> 2, 2);
  Atomics.notify(ia, p >>> 2, 0x7fffffff);
}
