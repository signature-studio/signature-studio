// The end of a guest thread, for the thread that joins it (A-03). The thread's done word (doneFutexPtr, 4 bytes in the engine's shared memory) is set to 2 and every waiter on it is woken.
// The thread's own Worker calls it when the thread ends or fails before the guest runs (pthread-worker.ts), and the page's side calls it when that Worker dies without saying so (wasm-runtime.ts),
// so that the thread that joins it is never left waiting. Do not roll back the C scheduler's reclaim states (3 = reaped, 4 = reaping).
export function releaseThreadJoin(memory: WebAssembly.Memory, doneFutexPtr: number): void {
  const p = doneFutexPtr >>> 0;
  if (p === 0) return;
  const ia = new Int32Array(memory.buffer);
  const i = p >>> 2;
  let state = Atomics.load(ia, i);
  while (state < 2) {
    const previous = Atomics.compareExchange(ia, i, state, 2);
    if (previous === state) {
      Atomics.notify(ia, i, 0x7fffffff);
      return;
    }
    state = previous;
  }
}
