import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  resyncAfterFailure,
  resyncWait,
  watchContextLoss,
  type ContextLossTarget,
} from '../../src/engine/ctx-resync.ts';

// decision 0201: a canvas that lost its context (contextlost / contextrestored) is empty afterwards. The Worker asks the desktop compositor for the whole picture again (GlDeskPresenter.resync, decision 0223).

class FakeTarget implements ContextLossTarget {
  readonly listeners = new Map<string, ((ev: Event) => void)[]>();
  addEventListener(type: 'contextlost' | 'contextrestored', fn: (ev: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: 'contextlost' | 'contextrestored'): { prevented: boolean } {
    let prevented = false;
    const ev = {
      type,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event;
    for (const f of this.listeners.get(type) ?? []) f(ev);
    return {
      get prevented() {
        return prevented;
      },
    };
  }
}

describe('watchContextLoss', () => {
  it('cancels contextlost (Chrome restores a 2D context only then) and tells the hooks; contextrestored is not cancelled', () => {
    const t = new FakeTarget(),
      calls: string[] = [];
    watchContextLoss(t, { lost: () => calls.push('lost'), restored: () => calls.push('restored') });
    expect(t.fire('contextlost').prevented).toBe(true);
    expect(calls).toEqual(['lost']);
    t.fire('contextrestored');
    expect(calls).toEqual(['lost', 'restored']);
  });
});

describe('resyncAfterFailure (A-09)', () => {
  it('asks the presenter for the whole picture when an upload or a commit failed, and reports nothing', () => {
    let resyncs = 0;
    const reports: string[] = [];
    resyncAfterFailure(
      {
        resync: () => {
          resyncs++;
        },
      },
      (m) => reports.push(m),
    );
    expect(resyncs).toBe(1);
    expect(reports).toEqual([]);
  });

  it('a resync that throws is reported and does not escape', () => {
    const reports: string[] = [];
    expect(() =>
      resyncAfterFailure(
        {
          resync: () => {
            throw new Error('context gone');
          },
        },
        (m) => reports.push(m),
      ),
    ).not.toThrow();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('context gone');
  });

  it('without a presenter there is nothing to ask', () => {
    const reports: string[] = [];
    resyncAfterFailure(null, (m) => reports.push(m));
    expect(reports).toEqual([]);
  });
});

describe('resyncWait (A-09)', () => {
  it('a request inside the window waits for its end; the first request, and one after the window, is sent at once', () => {
    expect(resyncWait(0, 100, 250)).toBe(150);
    expect(resyncWait(0, 250, 250)).toBe(0);
    expect(resyncWait(0, 900, 250)).toBe(0);
    expect(resyncWait(Number.NEGATIVE_INFINITY, 5, 250)).toBe(0);
  });
});

describe('the failures of the desktop reach resyncAfterFailure (A-09, render-worker.ts)', () => {
  const src = readFileSync(new URL('../../src/engine/render-worker.ts', import.meta.url), 'utf8');
  it('GUARD: a failed upload (presentFrame) and a failed commit (commitPending) both call resyncDesk, which asks the presenter for the whole picture', () => {
    expect(src).toMatch(/desktop present failed[^\n]*\n\s*resyncDesk\(\);/);
    expect(src).toMatch(/desktop commit failed[^\n]*\n\s*resyncDesk\(\);/);
    expect(src).toMatch(/function resyncDesk\(\): void \{[\s\S]*?resyncAfterFailure\(presenter, /);
  });
  it('GUARD: the requests after failures are spaced by resyncWait (a failing GL path does not ask for the whole picture at every frame)', () => {
    expect(src).toMatch(/const wait = resyncWait\(resyncSentAt, performance\.now\(\), RESYNC_MIN_MS\);/);
  });
});

describe('the GL FIFO is drained while the opener is hidden (render-worker.ts)', () => {
  const src = readFileSync(new URL('../../src/engine/render-worker.ts', import.meta.url), 'utf8');
  it('GUARD: a hidden opener replays the GL FIFO from a timer with or without a detached canvas (frame() does not run while hidden, and a full FIFO stops GL)', () => {
    expect(src).toMatch(
      /function syncHiddenPoll\(\): void \{[\s\S]*?if \(openerHidden\) \{\s*hiddenPoll \?\?= setInterval\(\(\) => \{\s*replayPluginGl\(\);/,
    );
  });
});
