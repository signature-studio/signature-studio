import { describe, expect, it } from 'vitest';
import { LockedPointer } from '../../src/input/pointer-lock.ts';

// a desktop view that shows the whole 1920 x 1080 screen at 1:1 (a CSS px is a screen px)
const FULL = { left: 0, top: 0, width: 1920, height: 1080 };
// a desktop view of half the screen size: a CSS px is two screen px
const HALF = { left: 100, top: 50, width: 960, height: 540 };

describe('LockedPointer: the engine pointer under Pointer Lock (issue #3484)', () => {
  it('starts where the lock began and adds up the relative moves', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.position).toEqual({ x: 400, y: 300 });
    expect(p.move(10, 5, FULL)).toEqual({ x: 410, y: 305 });
    expect(p.move(-3, 2, FULL)).toEqual({ x: 407, y: 307 });
    expect(p.move(0, 0, FULL)).toEqual({ x: 407, y: 307 });
    expect(p.position).toEqual({ x: 407, y: 307 });
  });

  it('scales a move by the view as the absolute path does: on a view of half the screen a CSS px is two screen px', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.move(10, 5, HALF)).toEqual({ x: 420, y: 310 });
    expect(p.move(-4, 0, HALF)).toEqual({ x: 412, y: 310 });
    expect(p.position).toEqual({ x: 412, y: 310 });
  });

  it('a move of less than one screen pixel adds up over the moves (the fraction is kept, the position is whole)', () => {
    const view = { left: 0, top: 0, width: 1000, height: 1080 }; // 1.92 screen px per CSS px across
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.move(1, 0, view)).toEqual({ x: 401, y: 300 });
    expect(p.move(1, 0, view)).toEqual({ x: 403, y: 300 });
    expect(p.move(1, 0, view)).toEqual({ x: 405, y: 300 });
  });

  it('an unshown view (no size) moves the pointer 1:1', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.move(10, 5, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 410, y: 305 });
  });

  it('keeps to the virtual screen like the absolute path: a move past an edge stops at it and comes back from it', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.move(1500, 0, FULL)).toEqual({ x: 1900, y: 300 });
    expect(p.move(100, 900, FULL)).toEqual({ x: 1919, y: 1079 });
    expect(p.move(-5000, -5000, FULL)).toEqual({ x: 0, y: 0 });
    expect(p.move(-1, -1, FULL)).toEqual({ x: 0, y: 0 });
    expect(p.move(3, 4, FULL)).toEqual({ x: 3, y: 4 });
  });

  it('uses the size of the screen it is given', () => {
    const p = new LockedPointer({ x: 1, y: 1 }, { width: 640, height: 480 });
    expect(p.move(1000, 1000, { left: 0, top: 0, width: 640, height: 480 })).toEqual({ x: 639, y: 479 });
  });

  it('a start point off the screen is put on it', () => {
    expect(new LockedPointer({ x: -5, y: 2000 }).position).toEqual({ x: 0, y: 1079 });
  });

  it('an event with no movement (a synthetic pointer) moves nothing', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    expect(p.move(Number.NaN, 5, FULL)).toEqual({ x: 400, y: 305 });
    expect(p.move(undefined as unknown as number, undefined as unknown as number, FULL)).toEqual({ x: 400, y: 305 });
  });

  it('the lock ends at the point it began, however far the pointer went: the browser puts the cursor back there', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    p.move(900, -250, FULL);
    p.move(-2000, 999, FULL);
    expect(p.release()).toEqual({ x: 400, y: 300 });
  });

  it('release gives a copy: changing it does not move the start', () => {
    const p = new LockedPointer({ x: 400, y: 300 });
    const back = p.release();
    back.x = 1;
    expect(p.release()).toEqual({ x: 400, y: 300 });
  });
});
