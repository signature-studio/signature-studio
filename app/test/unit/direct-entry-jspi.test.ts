import { describe, expect, it } from 'vitest';
import { directEntry, hasJspi, inDirectEntry, wrapPromising, wrapSuspending } from '../../src/engine/jspi.ts';

// Issue #3202: a JSPI suspend reached from a direct entry (the page's call of an engine export, outside WebAssembly.promising) throws SuspendError. The guard of the
// runtime (lift/runtime/ss_thread_wasm.c ss_futex_wait32, ss_thread.c schedule_ex) asks env.ss_js_direct_entry before it suspends. This module is assembled here by hand:
// `guarded` reads the flag and suspends (env.suspend) only outside a direct entry; `unguarded` suspends at once, the path that failed.
const str = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];
const vec = (items: number[][]): number[] => [items.length, ...items.flat()];
const section = (id: number, body: number[]): number[] => [id, body.length, ...body];
const sized = (body: number[]): number[] => [body.length, ...body];

const GUARDED = [0x00, 0x10, 0x00, 0x04, 0x7f, 0x41, 0x07, 0x05, 0x10, 0x01, 0x0b, 0x0b];
const UNGUARDED = [0x00, 0x10, 0x01, 0x0b];
const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const MODULE = new Uint8Array([
  ...HEADER,
  ...section(1, vec([[0x60, 0x00, 0x01, 0x7f]])),
  ...section(
    2,
    vec([
      [...str('env'), ...str('ss_js_direct_entry'), 0x00, 0x00],
      [...str('env'), ...str('suspend'), 0x00, 0x00],
    ]),
  ),
  ...section(3, vec([[0x00], [0x00]])),
  ...section(
    7,
    vec([
      [...str('guarded'), 0x00, 0x02],
      [...str('unguarded'), 0x00, 0x03],
    ]),
  ),
  ...section(10, vec([sized(GUARDED), sized(UNGUARDED)])),
]);

function instantiate(): { guarded: () => number; unguarded: () => number } {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(MODULE), {
    env: {
      ss_js_direct_entry: (): number => (inDirectEntry() ? 1 : 0),
      suspend: wrapSuspending(async (): Promise<number> => 9),
    },
  });
  return instance.exports as { guarded: () => number; unguarded: () => number };
}

describe('a JSPI suspend inside a direct entry (#3202)', () => {
  it('is available in this JS engine', () => {
    expect(hasJspi()).toBe(true);
  });

  it('throws SuspendError when the suspending import is reached from a direct entry', () => {
    const { unguarded } = instantiate();
    let caught: unknown = null;
    try {
      directEntry('ss_g3_mouse', () => unguarded());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('SuspendError');
    expect((caught as Error).message).toContain('[direct entry: ss_g3_mouse');
  });

  it('does not suspend a guard that reads the flag in a direct entry, so the entry returns its value', () => {
    const { guarded } = instantiate();
    expect(directEntry('ss_g3_mouse', () => guarded())).toBe(7);
  });

  it('still suspends the same guard outside a direct entry, under WebAssembly.promising', async () => {
    const { guarded } = instantiate();
    const run = wrapPromising(guarded as (...args: never[]) => unknown) as () => Promise<number>;
    await expect(run()).resolves.toBe(9);
  });
});
