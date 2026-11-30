// The host imports the guest calls from wasm_instantiated to its first idle: per name, the number of calls and the time inside them (a call that calls back into the guest counts its time too).
// Counted: the functions of the imports' env and wasi_snapshot_preview1 objects that are put there before the separate modules' forwarders (the glue's and hostfiles.ts's). Not counted: the f_<va> imports
// (xmod.ts): the guest calls them without a JavaScript frame, and a counter there would be a frame. The return values and the order of the calls are those of the function called.
// At most MAX_NAMES names have a row of their own; the other names share the row '(others)'. The counting is kept for the start-up only (finish() at the first idle).
export interface ImportCallRow {
  name: string;
  calls: number;
  ms: number;
}

const MAX_NAMES = 256;
const OTHERS = '(others)';

export class StartupImportCounts {
  private counting = false;
  private readonly rows = new Map<string, { calls: number; ms: number }>();

  /** puts the counters over the functions of the imports (before the forwarders are added) */
  wrap(imports: WebAssembly.Imports): void {
    const seen = new Set<object>();
    for (const k of ['env', 'wasi_snapshot_preview1']) {
      const ns = imports[k] as Record<string, unknown> | undefined;
      if (!ns || seen.has(ns)) continue;
      seen.add(ns);
      for (const name of Object.keys(ns)) {
        const fn = ns[name];
        if (typeof fn !== 'function') continue;
        ns[name] = this.counted(name, fn as (...a: unknown[]) => unknown);
      }
    }
    this.counting = true;
  }

  /** forgets the calls counted so far (the instantiation's calls are not the start-up's: the window is from wasm_instantiated) */
  reset(): void {
    this.rows.clear();
  }

  /** the window's rows, the most time first; counting stops */
  finish(): ImportCallRow[] {
    this.counting = false;
    return [...this.rows]
      .map(([name, r]) => ({ name, calls: r.calls, ms: Math.round(r.ms * 10) / 10 }))
      .sort((a, b) => b.ms - a.ms);
  }

  private counted(name: string, fn: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    return (...a: unknown[]) => {
      if (!this.counting) return fn(...a);
      const t = performance.now();
      try {
        return fn(...a);
      } finally {
        this.add(name, performance.now() - t);
      }
    };
  }

  private add(name: string, ms: number): void {
    const key = this.rows.has(name) || this.rows.size < MAX_NAMES ? name : OTHERS;
    const r = this.rows.get(key) ?? { calls: 0, ms: 0 };
    r.calls++;
    r.ms += ms;
    this.rows.set(key, r);
  }
}
