import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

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
            export class DurableObject {
              constructor(ctx, env) { this.ctx = ctx; this.env = env; }
            }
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

export const createMemorySql = () => {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    exec(query, ...bindings) {
      const trimmed = query.trim();
      const stmt = db.prepare(trimmed);
      if (/^SELECT\b/i.test(trimmed)) {
        const rows = stmt.all(...bindings).map((r) => ({ ...r }));
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
};

export const createMockDoStorage = (sql = createMemorySql()) => {
  let alarm = null;
  const alarms = [];
  let txDepth = 0;
  return {
    sql,
    alarms,
    transactionSync(fn) {
      if (txDepth > 0) return fn();
      txDepth++;
      sql.exec('BEGIN IMMEDIATE');
      try {
        const res = fn();
        sql.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          sql.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      } finally {
        txDepth--;
      }
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(ts) {
      alarm = ts;
      alarms.push(ts);
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
};

export const wrapDoStub = (doInst) => ({
  fetch: (input, init) => doInst.fetch(input instanceof Request ? input : new Request(input, init)),
});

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
