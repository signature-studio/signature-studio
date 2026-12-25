import { describe, expect, it } from 'vitest';
import { directEntry } from '../../src/engine/jspi.ts';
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
});
