// A detached guest window (issue #1597): a guest window that is taken off the main form is shown in a browser window of its own. The page opens it with Document Picture-in-Picture when the browser has that API,
// and with a plain popup otherwise. The window holds one full-window canvas and nothing else (L-106); the picture on that canvas is drawn from the engine's shared memory (L-107).
// This file holds what does not depend on the engine: how the window is opened, the canvas size in device pixels, and the end of the window (closed by the user or by the page).
import { IN, type DetachedRaw, type RawInput } from '../input/events.ts';
import { attachDesktopInput } from '../input/pointer.ts';
import type { InputMeta } from '../ui/latency.ts';
import type { DetachedWindowInfo } from './detached-report.ts';

export interface CssSize {
  width: number;
  height: number;
}

export type DetachedKind = 'pip' | 'popup';

/** the Document Picture-in-Picture API: `requestWindow` opens a window from a user gesture and rejects when the browser refuses */
export interface PipHost {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

/** the parts of `window` that open a detached window */
export interface DetachedHost {
  documentPictureInPicture?: PipHost;
  open(url: string, target: string, features: string): Window | null;
}

/**
 * Opens the detached window at `size` CSS pixels. It must run inside a user gesture, or the browser refuses it.
 * null: the browser refused (the Picture-in-Picture request failed, or the popup was blocked). A refused Picture-in-Picture request is not retried as a popup: the popup would be refused too.
 */
export async function openDetachedWindow(
  host: DetachedHost,
  size: CssSize,
  pipBusy = false,
): Promise<{ win: Window; kind: DetachedKind } | null> {
  const pip = host.documentPictureInPicture;
  if (pip && !pipBusy) {
    try {
      return { win: await pip.requestWindow({ width: size.width, height: size.height }), kind: 'pip' };
    } catch {
      return null;
    }
  }
  const win = host.open('about:blank', '', `popup,width=${size.width},height=${size.height}`);
  return win ? { win, kind: 'popup' } : null;
}

/** the canvas's drawing size in device pixels: the CSS size times the device pixel ratio, in whole pixels and at least 1 (a missing or invalid ratio counts as 1) */
export function backingSize(css: CssSize, dpr: number): CssSize {
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const px = (v: number): number => (Number.isFinite(v) ? Math.max(1, Math.round(v * scale)) : 1);
  return { width: px(css.width), height: px(css.height) };
}

/** the part of the window's document that the canvas is put in */
export interface DetachedDocument {
  createElement(tag: 'canvas'): HTMLCanvasElement;
  readonly body: { replaceChildren(...nodes: Node[]): void; style: { margin: string; overflow: string } };
}

/** the window's only content: one canvas that fills the window, with no margin and no scrollbar (L-106). The caller hands it to the render Worker. */
export function mountFullWindowCanvas(doc: DetachedDocument): HTMLCanvasElement {
  const canvas = doc.createElement('canvas');
  canvas.style.cssText = 'display:block;position:fixed;inset:0;width:100%;height:100%;margin:0';
  doc.body.style.margin = '0';
  doc.body.style.overflow = 'hidden';
  doc.body.replaceChildren(canvas);
  return canvas;
}

/** the part of the detached window that a session uses (a Window has these) */
export interface DetachedTarget {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly devicePixelRatio: number;
  readonly closed: boolean;
  addEventListener(type: 'resize' | 'pagehide', listener: () => void): void;
  removeEventListener(type: 'resize' | 'pagehide', listener: () => void): void;
  close(): void;
}

/** `user`: the user closed the window (the guest is told, so that it can re-dock or close the window); `page`: the page closed it with close(); `unknown`: the window was already closed when the session started, so no one is known to have closed it */
export type DetachedEnd = 'user' | 'page' | 'unknown';

export interface DetachedHooks {
  resized(css: CssSize, dpr: number): void;
  ended(by: DetachedEnd): void;
}

/**
 * The life of one detached window. It reports each resize and the end of the window exactly once, and it removes its listeners when the window ends,
 * so that neither a closed window nor a second close can reach the guest again.
 */
export class DetachedSession {
  private readonly win: DetachedTarget;
  private readonly hooks: DetachedHooks;
  private ended = false;
  private readonly onResize = (): void => {
    if (!this.ended)
      this.hooks.resized({ width: this.win.innerWidth, height: this.win.innerHeight }, this.win.devicePixelRatio);
  };
  private readonly onHide = (): void => this.finish('user');

  constructor(win: DetachedTarget, hooks: DetachedHooks) {
    this.win = win;
    this.hooks = hooks;
    if (win.closed) {
      this.ended = true;
      hooks.ended('unknown');
      return;
    }
    win.addEventListener('resize', this.onResize);
    win.addEventListener('pagehide', this.onHide);
  }

  get open(): boolean {
    return !this.ended;
  }

  /** closes the window from the page's side (the guest asked for it, or the engine stopped). Calling it again does nothing. */
  close(): void {
    if (this.ended) return;
    this.finish('page');
    if (!this.win.closed) this.win.close();
  }

  private finish(by: DetachedEnd): void {
    if (this.ended) return;
    this.ended = true;
    this.win.removeEventListener('resize', this.onResize);
    this.win.removeEventListener('pagehide', this.onHide);
    this.hooks.ended(by);
  }
}

interface DetachedDesktopHooks {
  enabled(): boolean;
  attach(lid: number, id: number, canvas: HTMLCanvasElement): void;
  remove(lid: number, id: number): void;
  send(ev: DetachedRaw, from: string, meta?: InputMeta, user?: boolean): void;
  cursor(dpr: number): string;
  /** the engine holds the mouse capture (pointer.ts: the Pointer Lock of a drag) */
  captured(): boolean;
  warn(e: unknown): void;
}

interface DetachedView {
  id: number;
  win: Window;
  canvas: HTMLCanvasElement;
  kind: DetachedKind;
  life: DetachedSession;
  ready: boolean;
  resize(): void;
}

export function routeDetached(hwnd: number, ev: RawInput): DetachedRaw | null {
  // ss_input_host_detached takes the mouse kinds MOVE..WHEEL only; a horizontal wheel is not routed to a detached window
  if (ev.k === 'mouse' && ev.kind !== IN.HWHEEL)
    return { k: 'detached', hwnd, kind: ev.kind, a: ev.x, b: ev.y, c: ev.data };
  if (ev.k === 'key') return { k: 'detached', hwnd, kind: ev.kind, a: ev.vk, b: ev.scan, c: ev.ext };
  if (ev.k === 'text') return { k: 'detached', hwnd, kind: ev.kind, a: ev.op, b: ev.unit, c: ev.first ? 1 : 0 };
  return null;
}

/** Reconciles asynchronous guest window snapshots with browser user activation and render acknowledgements. */
export class DetachedDesktop {
  private infos = new Map<number, DetachedWindowInfo>();
  private readonly views = new Map<number, DetachedView>();
  private readonly attempted = new Set<number>();
  private serial = 0;
  private opening = false;
  private stopped = false;
  private gestureUntil = 0;
  private readonly host: Window;
  private readonly hooks: DetachedDesktopHooks;

  constructor(host: Window, hooks: DetachedDesktopHooks) {
    this.host = host;
    this.hooks = hooks;
  }

  gesture(e: Event): void {
    if (!e.isTrusted || !this.hooks.enabled() || this.host.navigator.userActivation?.isActive === false) return;
    // A Worker reply doesn't create activation. Use the browser's still-live activation from this gesture.
    this.gestureUntil = performance.now() + 4000;
    void this.openNext();
  }

  report(windows: DetachedWindowInfo[]): void {
    if (this.stopped) return;
    this.infos = new Map(windows.map((w) => [w.lid, w]));
    for (const [lid, view] of this.views) if (!this.infos.get(lid)?.visible) view.life.close();
    for (const lid of this.attempted) if (!this.infos.get(lid)?.visible) this.attempted.delete(lid);
    void this.openNext();
  }

  windows(): DetachedWindowInfo[] {
    return [...this.infos.values()];
  }

  canvasStatus(lid: number, id: number, ready: boolean): void {
    const view = this.views.get(lid);
    const info = this.infos.get(lid);
    if (view?.id !== id || !info?.visible) return;
    if (!ready) {
      view.life.close();
      return;
    }
    view.ready = true;
    this.control(info.hwnd, IN.DETACHED_HOST, 1);
    view.resize();
    view.canvas.dataset.detachedReady = 'true';
  }

  updateCursor(): void {
    for (const view of this.views.values()) view.canvas.style.cursor = this.hooks.cursor(view.win.devicePixelRatio);
  }

  close(): void {
    this.stopped = true;
    for (const view of this.views.values()) view.life.close();
    this.infos.clear();
    this.attempted.clear();
  }

  private control(hwnd: number, kind: number, a = 0, b = 0): void {
    this.hooks.send({ k: 'detached', hwnd, kind, a, b, c: 0 }, 'detached-window', undefined, false);
  }

  private async openNext(): Promise<void> {
    if (
      this.stopped ||
      this.opening ||
      performance.now() > this.gestureUntil ||
      this.host.navigator.userActivation?.isActive === false
    )
      return;
    const info = [...this.infos.values()].find((w) => w.visible && w.w > 0 && w.h > 0 && !this.attempted.has(w.lid));
    if (!info) return;
    const { lid } = info;
    this.attempted.add(lid);
    this.gestureUntil = 0; // one window per gesture (also for popup implementations that don't consume activation)
    this.opening = true;
    let opened: Awaited<ReturnType<typeof openDetachedWindow>> = null;
    try {
      const dpr = this.host.devicePixelRatio;
      opened = await openDetachedWindow(
        this.host,
        {
          width: Math.max(1, Math.round(info.w / dpr)),
          height: Math.max(1, Math.round(info.h / dpr)),
        },
        [...this.views.values()].some((v) => v.kind === 'pip'),
      );
      if (!opened || opened.win.closed) return;
      if (this.stopped || !this.infos.get(lid)?.visible) {
        opened.win.close();
        return;
      }
      this.mount(info, opened.win, opened.kind);
    } catch (e) {
      const view = this.views.get(lid);
      if (view) view.life.close();
      else opened?.win.close();
      this.hooks.warn(e);
    } finally {
      this.opening = false;
    }
  }

  private mount(info: DetachedWindowInfo, win: Window, kind: DetachedKind): void {
    const { lid, hwnd } = info;
    const id = ++this.serial;
    const canvas = mountFullWindowCanvas(win.document);
    canvas.width = info.w;
    canvas.height = info.h;
    canvas.tabIndex = 0;
    canvas.style.outline = 'none';
    canvas.style.touchAction = 'none';
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    const input = attachDesktopInput(canvas, {
      document: win.document,
      enabled: () => !!this.views.get(lid)?.ready && this.hooks.enabled(),
      sendTab: () => true,
      rect: () => canvas.getBoundingClientRect(),
      screen: () => {
        const geometry = this.infos.get(lid) ?? info;
        return { width: geometry.w, height: geometry.h };
      },
      captured: () => this.hooks.captured(),
      onRaw: (ev, from, meta) => {
        const raw = routeDetached(hwnd, ev);
        if (raw) this.hooks.send(raw, from, meta);
      },
    });
    const resize = (): void => {
      if (!this.views.get(lid)?.ready) return;
      canvas.style.cursor = this.hooks.cursor(win.devicePixelRatio);
      const { width, height } = backingSize({ width: win.innerWidth, height: win.innerHeight }, win.devicePixelRatio);
      this.control(hwnd, IN.DETACHED_SIZE, Math.min(width, 7680), Math.min(height, 4320));
    };
    let media = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
    const dpi = (): void => {
      media.removeEventListener('change', dpi);
      media = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
      media.addEventListener('change', dpi);
      resize();
    };
    media.addEventListener('change', dpi);
    const life = new DetachedSession(win, {
      resized: resize,
      ended: (by) => {
        const view = this.views.get(lid);
        this.views.delete(lid);
        media.removeEventListener('change', dpi);
        if (view?.ready && this.hooks.enabled()) input.tracker.releaseAll();
        input.detach();
        this.hooks.remove(lid, id);
        if (view?.ready && !this.stopped) this.control(hwnd, by === 'user' ? IN.DETACHED_CLOSE : IN.DETACHED_HOST);
      },
    });
    if (!life.open) return;
    this.views.set(lid, { id, win, canvas, kind, life, ready: false, resize });
    this.hooks.attach(lid, id, canvas);
    canvas.focus({ preventScroll: true });
  }
}
