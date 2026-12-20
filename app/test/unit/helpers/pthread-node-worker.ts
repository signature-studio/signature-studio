import { parentPort } from 'node:worker_threads';

const port = parentPort!;
const scope = {
  onmessage: (_event: { data: unknown }): void => {},
  postMessage: (data: unknown) => port.postMessage(data),
  close: () => port.close(),
};
Object.defineProperty(globalThis, 'self', { value: scope });
await import('../../../src/engine/pthread-worker.ts');
port.on('message', (data: unknown) => scope.onmessage({ data }));
