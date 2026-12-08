import { describe, expect, it } from 'vitest';
import { DetachedReport } from '../../src/engine/detached-report.ts';

const a = { lid: 3, hwnd: 0x7f99000c, x: -30, y: 72, w: 640, h: 480, visible: true };

// Issue #1597: the Worker posts the guest windows taken off their parent when the list changed (src/engine/worker.ts). The first answer, the empty list, is not sent.

describe('DetachedReport', () => {
  it('does not send the empty list the page already assumes', () => {
    const r = new DetachedReport();
    expect(r.next([])).toBeNull();
  });

  it('sends a list once, when it changes', () => {
    const r = new DetachedReport();
    expect(r.next([a])).toEqual([a]);
    expect(r.next([{ ...a }])).toBeNull();
  });

  it('sends changes of geometry and visibility, and omission on reparent or destruction', () => {
    const r = new DetachedReport();
    r.next([a]);
    const moved = { ...a, x: 300, w: 800 };
    expect(r.next([moved])).toEqual([moved]);
    const hidden = { ...moved, visible: false };
    expect(r.next([hidden])).toEqual([hidden]);
    expect(r.next([])).toEqual([]);
    expect(r.next([])).toBeNull();
  });
});
