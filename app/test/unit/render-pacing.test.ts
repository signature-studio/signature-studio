import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DeskGate, newDeskControl } from '../../src/engine/desk-link.ts';
import type { EngineToRender, ToRender } from '../../src/engine/protocol.ts';

const { upload, commit } = vi.hoisted(() => ({ upload: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/engine/desk-gl.ts', () => ({
  GL_MIN_TEXTURE_SIZE: 1,
  GlDeskPresenter: class {
    upload = upload;
    commit = commit;
    stats = { composeMs: 0 };
  },
  webgl2Probe: () => ({ usable: true, software: false }),
}));

const src = readFileSync(new URL('../../src/engine/render-worker.ts', import.meta.url), 'utf8');

describe('the render loop is paced at the page rate (Issue #2517, render-worker.ts)', () => {
  it('GUARD: a Worker without requestAnimationFrame is paced by nextFrameDue at framePeriod, not by a fixed 16 ms timer', () => {
    expect(src).not.toMatch(/setTimeout\(frame, 16\)/);
    expect(src).toMatch(
      /nextFrameAt = nextFrameDue\(nextFrameAt, now, framePeriod\);\s*\n\s*setTimeout\(frame, nextFrameAt - now\);/,
    );
  });
  it('GUARD: the frame period starts at the rate in the render handover (init) and follows each later rate (cmd hz)', () => {
    expect(src).toMatch(/function init\(desk[^)]*\): void \{[\s\S]*?framePeriod = framePeriodMs\(desk\.hz\);/);
    expect(src).toMatch(/case 'hz':\s*\n\s*framePeriod = framePeriodMs\(m\.hz\);/);
  });

  it('uploads and releases the scene before the timer frame, requests the next compose before committing, and switches to 120 Hz', async () => {
    const order: string[] = [];
    const worker = { onmessage: (_ev: { data: ToRender }) => {}, postMessage: vi.fn() };
    const port = {
      onmessage: (_ev: { data: EngineToRender }) => {},
      postMessage: vi.fn(() => order.push('want')),
    };
    const canvas = { addEventListener: vi.fn() };
    let now = 100;
    const frames: { cb: () => void; delay: number }[] = [];
    const runFrame = (): void => {
      const next = frames.shift()!;
      now += next.delay;
      next.cb();
    };
    vi.stubGlobal('self', worker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('performance', { now: () => now, timeOrigin: 0 });
    upload.mockImplementation(() => order.push('upload'));
    commit.mockImplementation(() => order.push('commit'));
    try {
      await import('../../src/engine/render-worker.ts');
      vi.stubGlobal('setTimeout', (cb: () => void, delay: number) => frames.push({ cb, delay }));
      const ctl = newDeskControl();
      worker.onmessage({
        data: {
          cmd: 'init',
          desk: { canvas: canvas as unknown as OffscreenCanvas, port: port as unknown as MessagePort, ctl, hz: 60 },
        },
      });
      port.onmessage({ data: { t: 'desk-ready', scene: true } });
      runFrame();
      expect(frames[0]?.delay).toBeCloseTo(1000 / 60);

      const gate = new DeskGate(ctl);
      gate.publish(1);
      port.onmessage({
        data: {
          t: 'frame',
          changed: true,
          ptr: 1,
          gen: 1,
          buffer: new SharedArrayBuffer(8),
          composeMs: 0,
          ringReads: 0,
          wakes: 0,
        },
      });
      expect(gate.busy).toBe(false);
      expect(order).toEqual(['want', 'upload']);

      worker.onmessage({ data: { cmd: 'hz', hz: 120 } });
      runFrame();
      expect(order).toEqual(['want', 'upload', 'want', 'commit']);
      expect(frames[0]?.delay).toBeCloseTo(1000 / 120);
      runFrame();
      expect(frames[0]?.delay).toBeCloseTo(1000 / 120);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
