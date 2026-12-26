// The engine's pointer while the browser's pointer is locked (Issue #3484, Pointer Lock). A drag of the left mouse button on the desktop, while the engine holds the mouse capture, asks for the lock (pointer.ts),
// so a drag of a plugin's knob is not stopped by the edge of the screen: while the lock holds, the browser freezes clientX / clientY and reports the move as movementX / movementY, and the engine's pointer is the start point
// of the lock plus the sum of those moves. Each move is in CSS pixels, so it is scaled by the desktop view the way the absolute path scales a position (tracker.ts clientToScreen), and kept on the virtual screen.
// The move is sent through the input ring as an ordinary mouse move.
// When the lock ends, the browser puts the cursor back where the lock began: `release` gives that point, and the absolute path takes over again.
import { SCREEN } from './events.ts';
import type { ViewRect } from './tracker.ts';

export interface ScreenPoint {
  x: number;
  y: number;
}

export class LockedPointer {
  // the position keeps its fraction: a move of less than one screen pixel (a small view) adds up over the moves instead of being lost
  private x: number;
  private y: number;
  private readonly size: { width: number; height: number };
  private readonly from: ScreenPoint;
  constructor(start: ScreenPoint, screen: { width: number; height: number } = SCREEN) {
    this.size = screen;
    this.from = { x: this.clamp(start.x, screen.width), y: this.clamp(start.y, screen.height) };
    this.x = this.from.x;
    this.y = this.from.y;
  }

  private clamp(v: number, max: number): number {
    return Math.max(0, Math.min(max - 1, v));
  }

  /** one relative move of the locked pointer (movementX, movementY, CSS px) on the desktop view `view`: the engine's new position. The move is scaled as clientToScreen scales a position (a view that is not shown moves it 1:1); an event with no movement (a synthetic pointer) moves nothing */
  move(dx: number, dy: number, view: ViewRect): ScreenPoint {
    const sx = view.width > 0 ? this.size.width / view.width : 1;
    const sy = view.height > 0 ? this.size.height / view.height : 1;
    this.x = this.clamp(this.x + (Number.isFinite(dx) ? dx * sx : 0), this.size.width);
    this.y = this.clamp(this.y + (Number.isFinite(dy) ? dy * sy : 0), this.size.height);
    return this.position;
  }

  /** the engine's position while the lock holds (whole screen pixels, as the absolute path gives) */
  get position(): ScreenPoint {
    return { x: Math.floor(this.x), y: Math.floor(this.y) };
  }

  /** the lock ends: the point where it began, where the browser puts the cursor back */
  release(): ScreenPoint {
    return { ...this.from };
  }
}
