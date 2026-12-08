// Issue #1597: what the Worker tells the page about the detached windows, the guest windows that were taken off their parent (lift/runtime/ss_win.c ss_win_detached_windows, read by sig-engine.ts).
// The list is sent when it CHANGED (a window came, went, or changed its size). The first answer, the empty list, is what the page assumes, so it is not sent.

/** One detached window; geometry is in guest physical pixels. */
export interface DetachedWindowInfo {
  lid: number;
  hwnd: number;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
}

export class DetachedReport {
  private last = '';

  /** `now`: the engine's list. Returns the list to post to the page, or null when nothing changed */
  next(now: DetachedWindowInfo[]): DetachedWindowInfo[] | null {
    const key = now.map((d) => `${d.lid}:${d.hwnd}:${d.x},${d.y}:${d.w}x${d.h}:${+d.visible}`).join(',');
    if (key === this.last) return null;
    this.last = key;
    return now;
  }
}
