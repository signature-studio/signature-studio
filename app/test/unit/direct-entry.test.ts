import { describe, expect, it } from 'vitest';
import { directEntry, inDirectEntry } from '../../src/engine/jspi.ts';
import { classifyEngineError } from '../../src/engine/sig-engine.ts';

function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (e) {
    return e;
  }
  throw new Error('the call did not throw');
}

describe('directEntry (#3212: a direct call of an engine export)', () => {
  it('returns the value of a call that succeeds, with the same arguments and effects', () => {
    const seen: number[] = [];
    const value = directEntry('ss_g3_mouse', () => {
      seen.push(3);
      return 42;
    });
    expect(value).toBe(42);
    expect(seen).toEqual([3]);
  });

  it('names the export after a JSPI suspend error, keeping the error and its message', () => {
    const suspend = Object.assign(new Error('trying to suspend without WebAssembly.promising'), {
      name: 'SuspendError',
    });
    const caught = thrownBy(() =>
      directEntry('ss_g3_mouse', () => {
        throw suspend;
      }),
    );
    expect(caught).toBe(suspend);
    expect(suspend.name).toBe('SuspendError');
    expect(suspend.message).toBe('trying to suspend without WebAssembly.promising [direct entry: ss_g3_mouse]');
    expect(classifyEngineError(suspend.message).kind).toBe('jspi');
  });

  it('keeps the message of an error without the JSPI wording, and its class', () => {
    const range = new RangeError('offset is out of bounds');
    const caught = thrownBy(() =>
      directEntry('ss_desk_compose', () => {
        throw range;
      }),
    );
    expect(caught).toBe(range);
    expect(caught).toBeInstanceOf(RangeError);
    expect((caught as Error).message).toBe('offset is out of bounds [direct entry: ss_desk_compose]');
  });

  it('wraps a thrown value that is not an Error, and keeps its text', () => {
    const caught = thrownBy(() =>
      directEntry('malloc', () => {
        throw 'out of memory';
      }),
    );
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('out of memory [direct entry: malloc]');
    expect((caught as Error).cause).toBe('out of memory');
  });

  it('gives the position of the first wasm frame of the stack in the tag, keeping the error', () => {
    const suspend = Object.assign(new Error('trying to suspend without WebAssembly.promising'), {
      name: 'SuspendError',
    });
    suspend.stack = [
      'SuspendError: trying to suspend without WebAssembly.promising',
      '    at wasm-function[812]:0x3a4f',
      '    at wasm-function[40]:0x1c0',
      '    at ss_g3_mouse (wasm://wasm/9f2c1d:wasm-function[7]:0x10)',
    ].join('\n');
    const caught = thrownBy(() =>
      directEntry('ss_g3_mouse', () => {
        throw suspend;
      }),
    );
    expect(caught).toBe(suspend);
    expect(suspend.name).toBe('SuspendError');
    expect(suspend.message).toBe(
      'trying to suspend without WebAssembly.promising [direct entry: ss_g3_mouse at wasm-function[812]:0x3a4f]',
    );
    expect(classifyEngineError(suspend.message).kind).toBe('jspi');
  });

  it('keeps the plain tag when the stack has no wasm frame', () => {
    const range = new RangeError('offset is out of bounds');
    range.stack = ['RangeError: offset is out of bounds', '    at f (/assets/app.js:10:5)'].join('\n');
    const caught = thrownBy(() =>
      directEntry('ss_desk_compose', () => {
        throw range;
      }),
    );
    expect(caught).toBe(range);
    expect((caught as Error).message).toBe('offset is out of bounds [direct entry: ss_desk_compose]');
  });

  it('keeps the plain tag when the stack is not a string', () => {
    const range = Object.assign(new RangeError('offset is out of bounds'), { stack: 12 });
    const caught = thrownBy(() =>
      directEntry('ss_desk_compose', () => {
        throw range;
      }),
    );
    expect(caught).toBe(range);
    expect((caught as Error).message).toBe('offset is out of bounds [direct entry: ss_desk_compose]');
  });

  it('keeps the plain tag for a thrown string, which has no stack', () => {
    const caught = thrownBy(() =>
      directEntry('malloc', () => {
        throw 'out of memory';
      }),
    );
    expect((caught as Error).message).toBe('out of memory [direct entry: malloc]');
  });
});

// Issue #3202: a guest wait inside a direct entry must see that no promising frame is active (ss_js_direct_entry), or it suspends and throws SuspendError
describe('inDirectEntry (#3202: the guest wait of a direct entry blocks synchronously)', () => {
  it('is false outside a direct entry, true inside it, and false again after it returns', () => {
    expect(inDirectEntry()).toBe(false);
    let inside = false;
    directEntry('ss_desk_scene', () => {
      inside = inDirectEntry();
    });
    expect(inside).toBe(true);
    expect(inDirectEntry()).toBe(false);
  });

  it('is true in a nested direct entry and stays true until the outer one returns', () => {
    const seen: boolean[] = [];
    directEntry('ss_g3_mouse', () => {
      directEntry('malloc', () => seen.push(inDirectEntry()));
      seen.push(inDirectEntry());
    });
    expect(seen).toEqual([true, true]);
    expect(inDirectEntry()).toBe(false);
  });

  it('is false again after a direct entry throws, so a later wait can suspend as before', () => {
    const suspend = Object.assign(new Error('trying to suspend without WebAssembly.promising'), {
      name: 'SuspendError',
    });
    thrownBy(() =>
      directEntry('ss_desk_scene', () => {
        throw suspend;
      }),
    );
    expect(inDirectEntry()).toBe(false);
  });
});
