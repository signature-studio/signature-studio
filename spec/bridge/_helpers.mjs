// Stateless test helpers for project-bridge (L-140: WorkerEntrypoint shim + read-only KILL_SWITCH_KV mock; zero DO).
import { registerHooks } from 'node:module';

let installed = false;

export const installCloudflareShim = () => {
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers') {
        return { url: 'cf-shim://cloudflare-workers', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'cf-shim://cloudflare-workers') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export class WorkerEntrypoint {
              constructor(ctx, env) { this.ctx = ctx; this.env = env; }
            }
          `,
        };
      }
      return nextLoad(url, context);
    },
  });
};

export const createMemoryKv = (initial = {}) => {
  const store = new Map(Object.entries(initial));
  const writes = [];
  const deletes = [];
  return {
    store,
    writes,
    deletes,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      writes.push({ key, value });
      store.set(key, value);
    },
    async delete(key) {
      deletes.push(key);
      store.delete(key);
    },
  };
};
