import { describe, expect, it } from 'vitest';
import {
  backingSize,
  DetachedDesktop,
  DetachedSession,
  mountFullWindowCanvas,
  openDetachedWindow,
  routeDetached,
  type DetachedDocument,
  type DetachedHost,
  type DetachedTarget,
} from '../../src/engine/detached-window.ts';
import { IN } from '../../src/input/events.ts';
import { clientToScreen } from '../../src/input/tracker.ts';

// issue #1597: a detached guest window opens as a Picture-in-Picture window when the browser has that API, and as a plain popup otherwise. Its one canvas is sized in device pixels, and the page
// hears of the window's resize and end once each.

const win = (): Window => ({}) as unknown as Window;

describe('openDetachedWindow', () => {
  it('opens a Picture-in-Picture window at the size when the browser has the API, and no popup', async () => {
    const requested: { width: number; height: number }[] = [];
    const host: DetachedHost = {
      documentPictureInPicture: {
        requestWindow: async (o) => {
          requested.push(o);
          return win();
        },
      },
      open: () => {
        throw new Error('a popup must not be opened');
      },
    };
    const r = await openDetachedWindow(host, { width: 640, height: 480 });
    expect(r?.kind).toBe('pip');
    expect(requested).toEqual([{ width: 640, height: 480 }]);
  });

  it('falls back to a popup with the size in its features when there is no Picture-in-Picture', async () => {
    const opened: string[][] = [];
    const host: DetachedHost = {
      open: (url, target, features) => {
        opened.push([url, target, features]);
        return win();
      },
    };
    const r = await openDetachedWindow(host, { width: 640, height: 480 });
    expect(r?.kind).toBe('popup');
    expect(opened).toEqual([['about:blank', '', 'popup,width=640,height=480']]);
  });

  it('returns null when the browser blocks the popup', async () => {
    const host: DetachedHost = { open: () => null };
    expect(await openDetachedWindow(host, { width: 640, height: 480 })).toBeNull();
  });

  it('does not replace the current PiP when opening a second panel', async () => {
    const host: DetachedHost = {
      open: win,
      documentPictureInPicture: {
        requestWindow: () => {
          throw new Error('already in use');
        },
      },
    };
    expect((await openDetachedWindow(host, { width: 640, height: 480 }, true))?.kind).toBe('popup');
  });

  it('returns null when the Picture-in-Picture request is refused, and does not try a popup', async () => {
    let popups = 0;
    const host: DetachedHost = {
      documentPictureInPicture: { requestWindow: () => Promise.reject(new Error('NotAllowedError')) },
      open: () => {
        popups++;
        return win();
      },
    };
    expect(await openDetachedWindow(host, { width: 640, height: 480 })).toBeNull();
    expect(popups).toBe(0);
  });
});

describe('backingSize: the guest gets the physical dimensions of the browser window', () => {
  it('multiplies the CSS size by the device pixel ratio', () => {
    expect(backingSize({ width: 300, height: 200 }, 1.5)).toEqual({ width: 450, height: 300 });
  });

  it('rounds to whole device pixels', () => {
    expect(backingSize({ width: 301, height: 201 }, 1.5)).toEqual({ width: 452, height: 302 });
  });

  it('counts a missing or invalid ratio as 1, and never gives a size below 1', () => {
    expect(backingSize({ width: 300, height: 200 }, Number.NaN)).toEqual({ width: 300, height: 200 });
    expect(backingSize({ width: 300, height: 200 }, 0)).toEqual({ width: 300, height: 200 });
    expect(backingSize({ width: 0, height: Number.NaN }, 2)).toEqual({ width: 1, height: 1 });
  });

  it('routes CSS input through the rendered physical size to the detached HWND', () => {
    const css = { left: 10, top: 20, width: 301, height: 201 };
    const rendered = backingSize(css, 1.5);
    const { x, y } = clientToScreen(110, 100, css, rendered);
    const hwnd = 0x7f990524;
    expect(routeDetached(hwnd, { k: 'mouse', kind: IN.WHEEL, x, y, data: -120 })).toEqual({
      k: 'detached',
      kind: IN.WHEEL,
      hwnd,
      a: 150,
      b: 120,
      c: -120,
    });
    expect(routeDetached(hwnd, { k: 'key', kind: IN.KDOWN, vk: 0x27, scan: 0x4d, ext: 1 })).toEqual({
      k: 'detached',
      kind: IN.KDOWN,
      hwnd,
      a: 0x27,
      b: 0x4d,
      c: 1,
    });
  });
});

describe('mountFullWindowCanvas: the window holds one canvas and nothing else (L-106)', () => {
  it('puts the canvas alone in the body, with no margin and no scrollbar', () => {
    const children: unknown[] = [];
    const body = {
      style: { margin: '8px', overflow: 'auto' },
      replaceChildren: (...nodes: unknown[]) => {
        children.splice(0, children.length, ...nodes);
      },
    };
    const doc = {
      createElement: () => ({ style: { cssText: '' } }),
      body,
    } as unknown as DetachedDocument;
    const canvas = mountFullWindowCanvas(doc);
    expect(children).toEqual([canvas]);
    expect(body.style).toEqual({ margin: '0', overflow: 'hidden' });
    expect((canvas as unknown as { style: { cssText: string } }).style.cssText).toContain('position:fixed');
  });
});

class FakeWindow implements DetachedTarget {
  innerWidth = 640;
  innerHeight = 480;
  devicePixelRatio = 1;
  closed = false;
  closeCalls = 0;
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: 'resize' | 'pagehide', listener: () => void): void {
    this.listeners.set(type, new Set([...(this.listeners.get(type) ?? []), listener]));
  }
  removeEventListener(type: 'resize' | 'pagehide', listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  close(): void {
    this.closeCalls++;
    this.closed = true;
  }
  fire(type: 'resize' | 'pagehide'): void {
    for (const l of this.listeners.get(type) ?? []) l();
  }
  get listenerCount(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}

describe('DetachedSession: the life of one detached window', () => {
  it('reports each resize with the CSS size and the device pixel ratio while the window is open', () => {
    const w = new FakeWindow();
    const reports: [{ width: number; height: number }, number][] = [];
    const s = new DetachedSession(w, { resized: (css, dpr) => reports.push([css, dpr]), ended: () => {} });
    w.innerWidth = 800;
    w.innerHeight = 600;
    w.devicePixelRatio = 1.25;
    w.fire('resize');
    expect(reports).toEqual([[{ width: 800, height: 600 }, 1.25]]);
    expect(s.open).toBe(true);
  });

  it('reports the end once when the user closes the window, and then nothing more reaches the page', () => {
    const w = new FakeWindow();
    const ended: string[] = [];
    let resizes = 0;
    const s = new DetachedSession(w, { resized: () => resizes++, ended: (by) => ended.push(by) });
    w.fire('pagehide');
    w.fire('pagehide');
    w.fire('resize');
    expect(ended).toEqual(['user']);
    expect(resizes).toBe(0);
    expect(s.open).toBe(false);
    expect(w.listenerCount).toBe(0);
  });

  it('closes the window from the page side once, and a second close does nothing', () => {
    const w = new FakeWindow();
    const ended: string[] = [];
    const s = new DetachedSession(w, { resized: () => {}, ended: (by) => ended.push(by) });
    s.close();
    s.close();
    expect(ended).toEqual(['page']);
    expect(w.closeCalls).toBe(1);
    expect(w.listenerCount).toBe(0);
  });

  it('does not close a window the user already closed', () => {
    const w = new FakeWindow();
    const ended: string[] = [];
    const s = new DetachedSession(w, { resized: () => {}, ended: (by) => ended.push(by) });
    w.closed = true;
    s.close();
    expect(ended).toEqual(['page']);
    expect(w.closeCalls).toBe(0);
    expect(s.open).toBe(false);
  });

  it('reports the end as unknown, not as the user close, when the window was already closed before the session started', () => {
    const w = new FakeWindow();
    w.closed = true;
    const ended: string[] = [];
    const s = new DetachedSession(w, { resized: () => {}, ended: (by) => ended.push(by) });
    s.close();
    expect(ended).toEqual(['unknown']);
    expect(s.open).toBe(false);
    expect(w.listenerCount).toBe(0);
  });
});

describe('DetachedDesktop: a window that did not open is tried again on the next gesture (Issue A-12)', () => {
  const trusted = { isTrusted: true } as Event;
  const info = { lid: 1, hwnd: 7, x: 0, y: 0, w: 640, h: 480, visible: true };
  const hooks = {
    enabled: () => true,
    attach: () => {},
    remove: () => {},
    send: () => {},
    cursor: () => 'default',
    warn: () => {},
  };
  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
  const desktopWith = (open: () => Window | null): DetachedDesktop =>
    new DetachedDesktop(
      { navigator: { userActivation: { isActive: true } }, devicePixelRatio: 1, open } as unknown as Window,
      hooks,
    );

  it('opens the window again after the browser refused the popup (null)', async () => {
    let opens = 0;
    const desktop = desktopWith(() => {
      opens++;
      return null;
    });
    desktop.report([info]);
    desktop.gesture(trusted);
    await settle();
    expect(opens).toBe(1);
    desktop.gesture(trusted);
    await settle();
    expect(opens).toBe(2);
  });

  it('opens the window again after opening it threw an error', async () => {
    let opens = 0;
    const desktop = desktopWith(() => {
      opens++;
      if (opens === 1) throw new Error('popup failed');
      return null;
    });
    desktop.report([info]);
    desktop.gesture(trusted);
    await settle();
    desktop.gesture(trusted);
    await settle();
    expect(opens).toBe(2);
  });
});
