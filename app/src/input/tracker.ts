// The input state machine of the page (decision 0141): DOM pointer / keyboard / wheel facts in, RawInput events out.
//  - InputTracker keeps what the page must know to stay in step with the engine: which mouse buttons and which keys it has told the engine are down, so that a lost mouse-up, a blur or a pointercancel
//    ends with a button-up / key-up for each of them and the engine never keeps a key or button "stuck";
//  - buttons are taken from the pointer event's `buttons` MASK, not from `button`: per MDN "pointerdown ... for mouse, fired when the device transitions from no buttons pressed to at least one button pressed",
//    so a second button pressed while the first is held arrives as a pointermove whose `buttons` changed;
//  - clientToScreen() maps a CSS position on the desktop view to the engine's integer screen position;
//  - WheelAccumulator turns the DOM's deltaY into the engine's wheel delta (WHEEL_DELTA 120 per notch, positive = away from the user).
import { BTN, IN, SCREEN, type RawInput } from './events.ts';
import {
  KEY_FLAG,
  KEY_UNIT_SHIFT,
  keyInfo,
  NO_TYPED,
  textRecords,
  type CompositionOp,
  type KeyInfo,
  type KeyTyped,
} from './keymap.ts';

/** the `ext` word of a key record: the extended flag of the key, the IME flag, the lock state and the typed unit (keymap.ts KEY_FLAG, KeyTyped) */
const keyFlags = (k: KeyInfo, ime: boolean, typed: KeyTyped): number =>
  (k.ext ? KEY_FLAG.EXT : 0) |
  (ime ? KEY_FLAG.IME : 0) |
  (typed.locks ? KEY_FLAG.LOCKS | (typed.locks.caps ? KEY_FLAG.CAPS : 0) | (typed.locks.num ? KEY_FLAG.NUM : 0) : 0) |
  (typed.unit << KEY_UNIT_SHIFT);

export interface ViewRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** the engine's screen position (integers, clamped to the virtual screen) under a CSS client position of the desktop view; `inside` says whether the position was on the view at all */
export function clientToScreen(
  clientX: number,
  clientY: number,
  rect: ViewRect,
  screen: { width: number; height: number } = SCREEN,
): { x: number; y: number; inside: boolean } {
  if (!(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0, inside: false };
  const fx = (clientX - rect.left) / rect.width,
    fy = (clientY - rect.top) / rect.height;
  const inside = fx >= 0 && fx < 1 && fy >= 0 && fy < 1;
  const clamp = (f: number, max: number): number => Math.max(0, Math.min(max - 1, Math.floor(f * max)));
  return { x: clamp(fx, screen.width), y: clamp(fy, screen.height), inside };
}

/** DOM `buttons` mask bit -> engine button (BTN_*) */
const MASK_BUTTONS: readonly [number, number][] = [
  [1, BTN.L],
  [2, BTN.R],
  [4, BTN.M],
];

export interface PointerFact {
  x: number;
  y: number;
  buttons: number;
}

export class InputTracker {
  private mask = 0;
  private lastX = -1;
  private lastY = -1;
  private readonly held = new Map<string, { k: KeyInfo; ime: boolean }>();
  private readonly emit: (e: RawInput) => void;
  constructor(emit: (e: RawInput) => void) {
    this.emit = emit;
  }

  get buttonsDown(): number {
    return this.mask;
  }
  get keysDown(): string[] {
    return [...this.held.keys()];
  }

  private move(x: number, y: number): void {
    if (x === this.lastX && y === this.lastY) return;
    this.lastX = x;
    this.lastY = y;
    this.emit({ k: 'mouse', kind: IN.MOVE, x, y, data: 0 });
  }

  /** a pointermove / pointerdown / pointerup: the position first (when it changed), then the buttons that changed, ups before downs */
  pointer(p: PointerFact): void {
    this.move(p.x, p.y);
    const now = p.buttons & 7;
    const changed = now ^ this.mask;
    if (changed === 0) return;
    for (const [bit, btn] of MASK_BUTTONS)
      if (changed & bit && !(now & bit)) this.emit({ k: 'mouse', kind: IN.BUP, x: p.x, y: p.y, data: btn });
    for (const [bit, btn] of MASK_BUTTONS)
      if (changed & bit && now & bit) this.emit({ k: 'mouse', kind: IN.BDOWN, x: p.x, y: p.y, data: btn });
    this.mask = now;
  }

  /** pointercancel: the pointer will send nothing more, so every button the engine believes down is released where the pointer last was */
  pointerCancel(): void {
    this.pointer({ x: Math.max(0, this.lastX), y: Math.max(0, this.lastY), buttons: 0 });
  }

  /** the last position the engine was told (clamped to the screen as the engine clamps it): the point of a button event sent while the pointer is locked, where the engine's own position is */
  get point(): { x: number; y: number } {
    return { x: Math.max(0, this.lastX), y: Math.max(0, this.lastY) };
  }

  /** Issue #2252: a motion under Pointer Lock by (dx, dy) screen pixels. The point is clamped to the screen the engine has now (decision 0212), and the MOVE_REL sent is the change of that clamped point (none when it is 0), so the engine's position, which adds up what it gets, is this point again: a run of motions that crosses the edge never leaves the two apart */
  relative(dx: number, dy: number, screen: { width: number; height: number } = SCREEN): void {
    const p = this.point;
    const x = Math.max(0, Math.min(screen.width - 1, p.x + dx));
    const y = Math.max(0, Math.min(screen.height - 1, p.y + dy));
    this.lastX = x;
    this.lastY = y;
    if (x === p.x && y === p.y) return;
    this.emit({ k: 'mouse', kind: IN.MOVE_REL, x: x - p.x, y: y - p.y, data: 0 });
  }

  wheel(x: number, y: number, delta: number): void {
    if (delta === 0) return;
    this.move(x, y);
    this.emit({ k: 'mouse', kind: IN.WHEEL, x, y, data: delta });
  }

  /** a keydown for a key code the policy forwards (auto-repeats too: the engine derives "previous key state" from its own state); `ime`: an IME took the key (keymap.ts KEY_FLAG.IME); `typed`: the character and locks of the event (keymap.ts keyTyped) */
  keyDown(code: string, ime = false, typed: KeyTyped = NO_TYPED): boolean {
    const k = keyInfo(code);
    if (!k) return false;
    this.held.set(code, { k, ime });
    this.emit({ k: 'key', kind: IN.KDOWN, vk: k.vk, scan: k.scan, ext: keyFlags(k, ime, typed) });
    return true;
  }

  /** the key-up carries the flag its key-down had (`held`), so a key goes up as it went down; the flag of the event serves a key that was not held. A key-up types nothing: its unit is 0 */
  keyUp(code: string, ime = false, typed: KeyTyped = NO_TYPED): boolean {
    const k = keyInfo(code);
    if (!k) return false;
    const down = this.held.get(code);
    this.held.delete(code);
    this.emit({
      k: 'key',
      kind: IN.KUP,
      vk: k.vk,
      scan: k.scan,
      ext: keyFlags(k, down ? down.ime : ime, { ...typed, unit: 0 }),
    });
    return true;
  }

  /** the text of a composition or of inserted text: one record per UTF-16 code unit (keymap.ts textRecords) */
  text(op: CompositionOp): void {
    for (const r of textRecords(op)) this.emit({ k: 'text', kind: IN.TEXT, ...r });
  }

  /** the desktop lost the focus (blur, hidden tab, window deactivated): release every key (last pressed first) and every button */
  releaseAll(): void {
    for (const [, h] of [...this.held.entries()].reverse())
      this.emit({ k: 'key', kind: IN.KUP, vk: h.k.vk, scan: h.k.scan, ext: keyFlags(h.k, h.ime, NO_TYPED) });
    this.held.clear();
    if (this.mask !== 0) this.pointerCancel();
  }
}

/** DOM wheel -> engine wheel. deltaMode 0 (pixels): 100 px = one notch of WHEEL_DELTA = 120 (Chrome's usual detent), remainders add up so that a trackpad's small steps still turn into notches; 1 (lines): 120 per line; 2 (pages): 120 * 3 per page. Positive deltaY scrolls DOWN in the DOM, the engine's positive delta is "forward" (up), so the sign flips. */
export class WheelAccumulator {
  private rest = 0;
  private lastAt = -Infinity;
  private readonly resetMs: number;
  constructor(resetMs = 1000) {
    this.resetMs = resetMs;
  }
  add(deltaY: number, deltaMode: number, at: number): number {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
    if (at - this.lastAt > this.resetMs) this.rest = 0;
    this.lastAt = at;
    const notches = deltaMode === 1 ? deltaY : deltaMode === 2 ? deltaY * 3 : deltaY / 100;
    const step = -notches * 120;
    if (this.rest !== 0 && Math.sign(step) !== Math.sign(this.rest)) this.rest = 0;
    this.rest += step;
    const q = this.rest / 120;
    const nearest = Math.round(q);
    const whole = (Math.abs(q - nearest) < 1e-6 ? nearest : Math.trunc(q)) * 120 || 0; // (|| 0: no negative zero)
    this.rest -= whole;
    if (Math.abs(this.rest) < 1e-6) this.rest = 0;
    return whole;
  }
}
