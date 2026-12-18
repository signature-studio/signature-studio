import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BTN, IN, TEXT_OP, type RawInput } from '../../src/input/events.ts';
import { attachDesktopInput } from '../../src/input/pointer.ts';
import type { InputMeta } from '../../src/ui/latency.ts';

// A desktop element of 960 x 540 CSS px at (100, 50) (half size), made of node's EventTarget: the listeners of attachDesktopInput run on events built here
class FakeEl extends EventTarget {
  focused = 0;
  captured: number[] = [];
  style: Record<string, string> = {};
  contentEditable = 'false';
  spellcheck = true;
  childNodes: { nodeType: number; remove(): void }[] = [];
  focus(): void {
    this.focused++;
  }
  setPointerCapture(id: number): void {
    this.captured.push(id);
  }
}
// an element that allows a shadow root (the desktop is a div): the desktop must not get one, its canvas is a light-DOM child (a shadow root without a slot hides it)
class ShadowEl extends FakeEl {
  shadowCalls = 0;
  attachShadow(): never {
    this.shadowCalls++;
    throw new Error('a shadow root of the desktop would hide its canvas');
  }
}
let winT: EventTarget, docT: EventTarget & { visibilityState: string };
const saved: Record<string, unknown> = {};
beforeEach(() => {
  winT = new EventTarget();
  docT = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  for (const k of ['window', 'document']) saved[k] = (globalThis as Record<string, unknown>)[k];
  (globalThis as Record<string, unknown>).window = winT;
  (globalThis as Record<string, unknown>).document = docT;
});
afterEach(() => {
  for (const k of ['window', 'document']) (globalThis as Record<string, unknown>)[k] = saved[k];
});

const rect = { left: 100, top: 50, width: 960, height: 540 };
function make(enabled = true, sendTab = false, guestHidden = false) {
  const el = new FakeEl();
  const raws: [RawInput, string][] = [];
  const on = { enabled, sendTab, guestHidden };
  const h = attachDesktopInput(el as unknown as HTMLElement, {
    enabled: () => on.enabled,
    sendTab: () => on.sendTab,
    onRaw: (r, from) => raws.push([r, from]),
    rect: () => rect,
    guestCursorHidden: () => on.guestHidden,
  });
  return { el, raws, h, on };
}
function ptr(type: string, o: Record<string, unknown> = {}): Event & Record<string, unknown> {
  const e = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  Object.assign(e, { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 0, ...o });
  return e;
}
function key(type: string, code: string, o: Record<string, unknown> = {}): Event & Record<string, unknown> {
  const e = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  Object.assign(e, {
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    keyCode: 0,
    ...o,
  });
  return e;
}

describe('attachDesktopInput', () => {
  it('decision 0260: the browser moves the focus from the desktop to another control on its own: the desktop gets it back; not after a pointer press or a Tab, not from a text field', async () => {
    const { el } = make();
    let contains = false;
    const other = Object.assign(new FakeEl(), { tagName: 'BUTTON', contains: (): boolean => contains });
    const field = Object.assign(new FakeEl(), { tagName: 'INPUT', contains: (): boolean => false });
    const doc = docT as unknown as { activeElement: unknown };
    el.focus = (): void => {
      el.focused++;
      doc.activeElement = el;
    }; // as an element does: focus() makes it the active element
    const out = async (to: unknown, before?: () => void): Promise<void> => {
      doc.activeElement = el;
      before?.();
      doc.activeElement = to;
      const ev = new Event('focusout');
      Object.assign(ev, { relatedTarget: to });
      el.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 30));
    };
    await new Promise((r) => setTimeout(r, 1050)); // the start: no user move in the last second
    await out(other);
    expect(el.focused).toBe(1); // on its own: back
    expect(doc.activeElement).toBe(el);
    await out(field);
    expect(el.focused).toBe(1); // a text field keeps it
    await out(other, () => docT.dispatchEvent(ptr('pointerdown')));
    expect(el.focused).toBe(2); // a press on the desktop itself (the click that opened a menu) does not excuse a move to another control
    await new Promise((r) => setTimeout(r, 1050));
    contains = true; // the press was on that control
    await out(other, () => docT.dispatchEvent(ptr('pointerdown')));
    expect(el.focused).toBe(2);
    expect(doc.activeElement).toBe(other);
    contains = false;
    await new Promise((r) => setTimeout(r, 1050));
    await out(other, () => docT.dispatchEvent(key('keydown', 'Tab')));
    expect(el.focused).toBe(2); // Tab
    await new Promise((r) => setTimeout(r, 1050));
    // the focus fell to the page body (no control to go to)
    let inside = false;
    (el as unknown as { contains: () => boolean }).contains = (): boolean => inside;
    const fall = async (before?: () => void): Promise<void> => {
      doc.activeElement = el;
      before?.();
      doc.activeElement = null;
      const gone = new Event('focusout');
      Object.assign(gone, { relatedTarget: null });
      el.dispatchEvent(gone);
      await new Promise((r) => setTimeout(r, 30));
    };
    await fall();
    expect(el.focused).toBe(3); // on its own: back
    await new Promise((r) => setTimeout(r, 1050));
    await fall(() => docT.dispatchEvent(ptr('pointerdown')));
    expect(el.focused).toBe(3); // a press outside the desktop (a click on the page background): the user's
    await new Promise((r) => setTimeout(r, 1050));
    inside = true;
    await fall(() => docT.dispatchEvent(ptr('pointerdown')));
    expect(el.focused).toBe(4); // a press on the desktop itself does not excuse the fall
  });
  it("a non-text descendant of the desktop is no text entry though it inherits the desktop's editability (a WebView2 face is an iframe under it): the focus comes back; an element editable itself keeps it", async () => {
    const { el } = make();
    const doc = docT as unknown as { activeElement: unknown };
    el.focus = (): void => {
      el.focused++;
      doc.activeElement = el;
    };
    const face = Object.assign(new FakeEl(), {
      tagName: 'IFRAME',
      isContentEditable: true,
      contains: (): boolean => false,
    });
    face.contentEditable = 'inherit';
    const field = Object.assign(new FakeEl(), { tagName: 'DIV', contains: (): boolean => false });
    field.contentEditable = 'plaintext-only';
    const out = async (to: FakeEl): Promise<void> => {
      doc.activeElement = el;
      doc.activeElement = to;
      const ev = new Event('focusout');
      Object.assign(ev, { relatedTarget: to });
      el.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 30));
    };
    await out(face);
    expect(el.focused).toBe(1);
    expect(doc.activeElement).toBe(el);
    await out(field);
    expect(el.focused).toBe(1);
  });
  it('a real click sequence: pointerdown focuses and captures, the events carry screen coordinates, pointerup ends it', () => {
    const { el, raws } = make();
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 479, clientY: 50 + 299 }));
    const d = ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 });
    el.dispatchEvent(d);
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 479, clientY: 50 + 299, buttons: 0 }));
    expect(raws.map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 958, y: 598, data: 0 },
      { k: 'mouse', kind: IN.BDOWN, x: 958, y: 598, data: BTN.L },
      { k: 'mouse', kind: IN.BUP, x: 958, y: 598, data: BTN.L },
    ]);
    expect(el.focused).toBe(1);
    expect(el.captured).toEqual([1]);
    expect(d.defaultPrevented).toBe(true);
  });
  it("the browser's context menu is not the desktop's to cancel: it is cancelled for the page (context-menu.ts), enabled or not", () => {
    const a = make(true);
    const e1 = new Event('contextmenu', { cancelable: true });
    a.el.dispatchEvent(e1);
    expect(e1.defaultPrevented).toBe(false);
  });
  it('a disabled desktop (engine starting or stopped) sends nothing and keeps every key and click for the browser', () => {
    const { el, raws } = make(false);
    el.dispatchEvent(ptr('pointerdown', { clientX: 200, clientY: 100, buttons: 1 }));
    const k = key('keydown', 'Space');
    el.dispatchEvent(k);
    expect(raws).toHaveLength(0);
    expect(k.defaultPrevented).toBe(false);
  });
  it('Enter, Space and F5 are forwarded and their browser action suppressed; Tab and Ctrl+W are left alone and not forwarded', () => {
    const { el, raws } = make();
    const enter = key('keydown', 'Enter'),
      space = key('keydown', 'Space'),
      tab = key('keydown', 'Tab'),
      f5 = key('keydown', 'F5'),
      cw = key('keydown', 'KeyW', { ctrlKey: true });
    for (const e of [enter, space, tab, f5, cw]) el.dispatchEvent(e);
    expect(raws.map(([r]) => (r.k === 'key' ? r.vk : -1))).toEqual([0x0d, 0x20, 0x74]);
    expect([
      enter.defaultPrevented,
      space.defaultPrevented,
      tab.defaultPrevented,
      f5.defaultPrevented,
      cw.defaultPrevented,
    ]).toEqual([true, true, false, true, false]);
  });
  it('a disabled desktop keeps F5 for the browser (the engine cannot take it yet: the reload is the way out of a stopped page)', () => {
    const { el, raws } = make(false);
    const f5 = key('keydown', 'F5');
    el.dispatchEvent(f5);
    expect(raws).toHaveLength(0);
    expect(f5.defaultPrevented).toBe(false);
  });
  it.each([false, true])('with sendTab on, the desk forwards Tab down and up (Shift held: %s)', (shiftKey) => {
    const { el, raws } = make(true, true);
    const down = key('keydown', 'Tab', { key: 'Tab', shiftKey });
    const up = key('keyup', 'Tab', { key: 'Tab', shiftKey });
    el.dispatchEvent(down);
    el.dispatchEvent(up);
    expect(down.defaultPrevented).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    expect(raws).toEqual([
      [{ k: 'key', kind: IN.KDOWN, vk: 0x09, scan: 0x0f, ext: 0 }, 'keydown'],
      [{ k: 'key', kind: IN.KUP, vk: 0x09, scan: 0x0f, ext: 0 }, 'keyup'],
    ]);
  });
  it.each([false, true])(
    'with sendTab off (the desktop, main.ts), the desk leaves Tab to the browser (Shift held: %s)',
    (shiftKey) => {
      const { el, raws } = make(true, false);
      const down = key('keydown', 'Tab', { key: 'Tab', shiftKey });
      const up = key('keyup', 'Tab', { key: 'Tab', shiftKey });
      el.dispatchEvent(down);
      el.dispatchEvent(up);
      expect(down.defaultPrevented).toBe(false);
      expect(up.defaultPrevented).toBe(false);
      expect(raws).toEqual([]);
    },
  );
  it('blur of the desktop, of the window, and a hidden tab release the held keys and buttons', () => {
    for (const trigger of [
      (m: ReturnType<typeof make>) => m.el.dispatchEvent(new Event('blur')),
      () => winT.dispatchEvent(new Event('blur')),
      () => {
        docT.visibilityState = 'hidden';
        docT.dispatchEvent(new Event('visibilitychange'));
      },
    ]) {
      docT.visibilityState = 'visible';
      const m = make();
      m.el.dispatchEvent(key('keydown', 'ShiftLeft'));
      m.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
      m.raws.length = 0;
      trigger(m);
      expect(m.raws.map(([r]) => r)).toEqual([
        { k: 'key', kind: IN.KUP, vk: 0xa0, scan: 0x2a, ext: 0 },
        { k: 'mouse', kind: IN.BUP, x: 400, y: 300, data: BTN.L },
      ]);
      expect(m.raws.every(([, from]) => from === 'blur')).toBe(true);
      m.h.detach();
    }
  });
  it('a visible tab does not release anything', () => {
    const m = make();
    m.el.dispatchEvent(key('keydown', 'KeyA'));
    m.raws.length = 0;
    docT.dispatchEvent(new Event('visibilitychange'));
    expect(m.raws).toHaveLength(0);
  });
  it('pointercancel releases the buttons', () => {
    const m = make();
    m.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    m.raws.length = 0;
    m.el.dispatchEvent(ptr('pointercancel'));
    expect(m.raws.map(([r]) => r)).toEqual([{ k: 'mouse', kind: IN.BUP, x: 400, y: 300, data: BTN.L }]);
  });
  it('the wheel is suppressed and sent as -120 per 100 px, at the pointer', () => {
    const { el, raws } = make();
    const w = Object.assign(new Event('wheel', { cancelable: true }), {
      clientX: 100,
      clientY: 50,
      deltaY: 100,
      deltaMode: 0,
    });
    el.dispatchEvent(w);
    expect(w.defaultPrevented).toBe(true);
    expect(raws.map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 0, y: 0, data: 0 },
      { k: 'mouse', kind: IN.WHEEL, x: 0, y: 0, data: -120 },
    ]);
  });
  it('a second pointer of a touch (not primary) is ignored', () => {
    const { el, raws } = make();
    el.dispatchEvent(
      ptr('pointerdown', { pointerType: 'touch', isPrimary: false, buttons: 1, clientX: 200, clientY: 100 }),
    );
    expect(raws).toHaveLength(0);
  });
  it('detach removes the listeners', () => {
    const m = make();
    m.h.detach();
    m.el.dispatchEvent(key('keydown', 'KeyA'));
    expect(m.raws).toHaveLength(0);
  });
});

// Issue #2252: a drag at the edge of the desktop view goes on under Pointer Lock while the guest hides its cursor (a knob drag); the motion under the lock is relative (MOVE_REL), and the lock is left with the button
describe('attachDesktopInput: a drag at the edge continues under Pointer Lock (issue #2252)', () => {
  type LockDoc = { pointerLockElement: unknown; exitPointerLock(): void };
  const lockable = (el: FakeEl, asked: { n: number }): void => {
    (el as unknown as { requestPointerLock: () => void }).requestPointerLock = (): void => {
      asked.n++;
    };
  };
  it('the edge asks for the lock; under it the motion is relative and the button up carries the engine point; the up leaves the lock', () => {
    const { el, raws } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    const asked = { n: 0 };
    lockable(el, asked);
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 })); // the right edge of the view
    expect(asked.n).toBe(1);
    doc.pointerLockElement = el; // the browser grants the lock; its position is held at the edge, its motion is not
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 30, movementY: -10 }),
    );
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -100, movementY: 0 }),
    );
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    expect(raws.map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 958, y: 598, data: 0 },
      { k: 'mouse', kind: IN.BDOWN, x: 958, y: 598, data: BTN.L },
      { k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: 0, y: -20, data: 0 }, // the 60 px to the right are past the edge: not sent
      { k: 'mouse', kind: IN.MOVE_REL, x: -200, y: 0, data: 0 },
      { k: 'mouse', kind: IN.BUP, x: 1719, y: 578, data: BTN.L },
    ]);
    expect(asked.n).toBe(1); // the lock is asked once, not per move
    expect(doc.pointerLockElement).toBeNull(); // the button up left the lock
  });
  it('a drag at the edge with the guest cursor shown asks for no lock (a window move or a selection keeps the absolute path)', () => {
    const { el, raws } = make(true, false, false);
    const asked = { n: 0 };
    lockable(el, asked);
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 30 }));
    expect(asked.n).toBe(0);
    expect(raws.at(-1)?.[0]).toEqual({ k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 });
  });
  it('a lock granted after the button is up is given back at once', () => {
    const { el } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    let exited = 0;
    lockable(el, { n: 0 });
    doc.exitPointerLock = (): void => {
      exited++;
      doc.pointerLockElement = null;
    };
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    doc.pointerLockElement = el; // the request resolves after the release
    docT.dispatchEvent(new Event('pointerlockchange'));
    expect(exited).toBe(1);
    expect(doc.pointerLockElement).toBeNull();
  });
  it('the browser leaves the lock while the button is down (Escape): the press asks for it again at the edge', () => {
    const { el } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    const asked = { n: 0 };
    lockable(el, asked);
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    expect(asked.n).toBe(1);
    doc.pointerLockElement = el;
    doc.pointerLockElement = null; // the browser's own release
    docT.dispatchEvent(new Event('pointerlockchange'));
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 0, movementY: 0 }),
    );
    expect(asked.n).toBe(2);
  });
  it('the browser releases the lock mid-drag: the motion stays relative from the engine point until the button is up', () => {
    const { el, raws } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    lockable(el, { n: 0 });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -20, movementY: 0 }),
    );
    doc.pointerLockElement = null; // Escape: the browser releases it with the button still down
    docT.dispatchEvent(new Event('pointerlockchange'));
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -20, movementY: 0 }),
    );
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    expect(raws.slice(2).map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: -40, y: 0, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: -40, y: 0, data: 0 }, // not the absolute 1919 the browser's position would give
      { k: 'mouse', kind: IN.BUP, x: 1839, y: 598, data: BTN.L },
    ]);
  });
  it('a disabled engine gives the lock back: a press that ends while it is stopped leaves no lock behind, and a detach leaves none either', () => {
    const { el, on } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    let exited = 0;
    lockable(el, { n: 0 });
    doc.exitPointerLock = (): void => {
      exited++;
      doc.pointerLockElement = null;
    };
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    on.enabled = false;
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    expect(exited).toBe(1);
    expect(doc.pointerLockElement).toBeNull();
    const again = make(true, false, true);
    lockable(again.el, { n: 0 });
    again.el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    again.el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = again.el;
    again.h.detach();
    expect(exited).toBe(2);
    expect(doc.pointerLockElement).toBeNull();
  });
  it('the guest shows its cursor again during the lock: the lock is left and the absolute path goes on', () => {
    const { el, raws, on } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    lockable(el, { n: 0 });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    on.guestHidden = false;
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 96, clientY: 50 + 54, buttons: 1, movementX: 30 }));
    expect(doc.pointerLockElement).toBeNull();
    expect(raws.slice(2).map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 },
      { k: 'mouse', kind: IN.MOVE, x: 192, y: 108, data: 0 },
    ]);
  });
  it('a refused lock (a rejected request, or none at all) leaves the absolute path as it was', async () => {
    const doc = docT as unknown as LockDoc;
    const { el, raws } = make(true, false, true);
    (el as unknown as { requestPointerLock: () => Promise<void> }).requestPointerLock = (): Promise<void> =>
      Promise.reject(new Error('refused'));
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 30 }));
    await new Promise((r) => setTimeout(r, 0));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 96, clientY: 50 + 54, buttons: 1, movementX: 30 }));
    expect(doc.pointerLockElement).toBeUndefined();
    expect(raws.slice(2).map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 },
      { k: 'mouse', kind: IN.MOVE, x: 192, y: 108, data: 0 },
    ]);
    const bare = make(true, false, true); // a desktop that cannot ask for a lock at all
    bare.el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    bare.el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 30 }));
    expect(bare.raws.map(([r]) => r).at(-1)).toEqual({ k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 });
  });
  it('a motion under the lock keeps the part of a pixel it is short of for the next one', () => {
    const el = new FakeEl();
    const raws: RawInput[] = [];
    const doc = docT as unknown as LockDoc;
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    lockable(el, { n: 0 });
    attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => true,
      onRaw: (r) => raws.push(r),
      rect: () => rect,
      screen: () => ({ width: 1000, height: 540 }), // 1 pixel of the view is 1000 / 960 of the screen's
      guestCursorHidden: () => true,
    });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    for (let k = 0; k < 24; k++)
      el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -1 }));
    const moved = raws.filter((r) => r.k === 'mouse' && r.kind === IN.MOVE_REL);
    expect(moved.reduce((n, r) => n + (r.k === 'mouse' ? r.x : 0), 0)).toBe(-25);
  });
  it('the motion under the lock is clamped to the screen the engine has now (decision 0212), not to 1920 x 1080: a point past 1919 stays where the engine puts it', () => {
    const el = new FakeEl();
    const raws: RawInput[] = [];
    const doc = docT as unknown as LockDoc;
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    lockable(el, { n: 0 });
    attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => true,
      onRaw: (r) => raws.push(r),
      rect: () => rect,
      screen: () => ({ width: 2560, height: 1440 }),
      guestCursorHidden: () => true,
    });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: 100, movementY: 0 }),
    );
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -100, movementY: 0 }),
    );
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    expect(raws).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 1277, y: 797, data: 0 },
      { k: 'mouse', kind: IN.BDOWN, x: 1277, y: 797, data: BTN.L },
      { k: 'mouse', kind: IN.MOVE, x: 2559, y: 797, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: -267, y: 0, data: 0 }, // the 267 px to the right were past the edge: not sent
      { k: 'mouse', kind: IN.BUP, x: 2292, y: 797, data: BTN.L },
    ]);
  });
  it('a second button pressed during the lock is sent at the engine point, and the lock is left only when the last button is up', () => {
    const { el, raws } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    lockable(el, { n: 0 });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 }));
    doc.pointerLockElement = el;
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 3, movementX: -30, movementY: 0 }),
    );
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 2 }));
    expect(doc.pointerLockElement).toBe(el); // the right button is still down
    el.dispatchEvent(ptr('pointerup', { clientX: 100 + 960, clientY: 50 + 299, buttons: 0 }));
    expect(raws.slice(2).map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 1919, y: 598, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: -60, y: 0, data: 0 },
      { k: 'mouse', kind: IN.BDOWN, x: 1859, y: 598, data: BTN.R },
      { k: 'mouse', kind: IN.BUP, x: 1859, y: 598, data: BTN.L },
      { k: 'mouse', kind: IN.BUP, x: 1859, y: 598, data: BTN.R },
    ]);
    expect(doc.pointerLockElement).toBeNull();
  });
  it('a wheel under the lock goes to the engine point, not to the edge the browser holds the pointer at (no jump back to the edge)', () => {
    const { el, raws } = make(true, false, true);
    const doc = docT as unknown as LockDoc;
    doc.exitPointerLock = (): void => {
      doc.pointerLockElement = null;
    };
    lockable(el, { n: 0 });
    el.dispatchEvent(ptr('pointerdown', { clientX: 100 + 479, clientY: 50 + 299, buttons: 1 }));
    el.dispatchEvent(ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1 })); // the right edge of the view
    doc.pointerLockElement = el;
    el.dispatchEvent(
      ptr('pointermove', { clientX: 100 + 960, clientY: 50 + 299, buttons: 1, movementX: -100, movementY: 0 }),
    );
    const w = Object.assign(new Event('wheel', { cancelable: true }), {
      clientX: 100 + 960,
      clientY: 50 + 299,
      deltaY: 100,
      deltaMode: 0,
    });
    el.dispatchEvent(w);
    expect(raws.slice(3).map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE_REL, x: -200, y: 0, data: 0 },
      { k: 'mouse', kind: IN.WHEEL, x: 1719, y: 598, data: -120 },
    ]);
  });
});

// Decision 0202: each RawInput carries the DOM event's own timeStamp (when the browser made the event) and the instant its listener started, both on the clock performance.timeOrigin + performance.now()
describe('attachDesktopInput: the event timeStamp goes with every input it causes (decision 0202)', () => {
  function makeMeta() {
    const el = new FakeEl();
    const got: { r: RawInput; from: string; meta: InputMeta | undefined }[] = [];
    const h = attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => true,
      onRaw: (r, from, meta) => got.push({ r, from, meta }),
      rect: () => rect,
    });
    return { el, got, h };
  }
  const stamped = <T extends Event>(e: T, ts: number): T => {
    Object.defineProperty(e, 'timeStamp', { value: ts });
    return e;
  };
  it('a pointer event: tEvent is performance.timeOrigin + event.timeStamp, tListener is later (the listener ran after the event was made)', () => {
    const { el, got } = makeMeta();
    const ts = performance.now() - 7;
    el.dispatchEvent(stamped(ptr('pointermove', { clientX: 300, clientY: 200 }), ts));
    expect(got).toHaveLength(1);
    expect(got[0]!.meta!.tEvent).toBe(performance.timeOrigin + ts);
    expect(got[0]!.meta!.tListener - got[0]!.meta!.tEvent).toBeGreaterThanOrEqual(6.9);
    expect(got[0]!.meta!.tListener).toBeLessThanOrEqual(performance.timeOrigin + performance.now());
  });
  it("every RawInput one DOM event causes has that event's stamp (the wheel sends a move and then the wheel)", () => {
    const { el, got } = makeMeta();
    el.dispatchEvent(
      stamped(
        Object.assign(new Event('wheel', { cancelable: true }), {
          clientX: 100,
          clientY: 50,
          deltaY: 100,
          deltaMode: 0,
        }),
        1234.5,
      ),
    );
    expect(got.map((g) => g.r.kind)).toEqual([IN.MOVE, IN.WHEEL]);
    expect(got.map((g) => g.meta!.tEvent)).toEqual([performance.timeOrigin + 1234.5, performance.timeOrigin + 1234.5]);
  });
  it("pointerdown, pointerup, keydown and keyup are stamped; pointerdown's focus() and capture do not move the stamp", () => {
    const { el, got } = makeMeta();
    el.dispatchEvent(stamped(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }), 10));
    el.dispatchEvent(stamped(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 0 }), 20));
    el.dispatchEvent(stamped(key('keydown', 'KeyA'), 30));
    el.dispatchEvent(stamped(key('keyup', 'KeyA'), 40));
    expect(got.every((g) => g.meta !== undefined)).toBe(true);
    expect([...new Set(got.map((g) => `${g.from} ${g.meta!.tEvent - performance.timeOrigin}`))]).toEqual([
      'pointerdown 10',
      'pointerup 20',
      'keydown 30',
      'keyup 40',
    ]);
  });
  it('a release caused by blur is not an input event: no stamp', () => {
    const { el, got } = makeMeta();
    el.dispatchEvent(stamped(key('keydown', 'ShiftLeft'), 5));
    got.length = 0;
    el.dispatchEvent(new Event('blur'));
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((g) => g.from === 'blur' && g.meta === undefined)).toBe(true);
  });
  it('the stamp does not outlive its event: what is released later by another cause has none', () => {
    const { el, got } = makeMeta();
    el.dispatchEvent(stamped(key('keydown', 'ShiftLeft'), 5));
    got.length = 0;
    docT.visibilityState = 'hidden';
    docT.dispatchEvent(new Event('visibilitychange'));
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((g) => g.meta === undefined)).toBe(true);
  });
  it('detach removes the stamping listeners too', () => {
    const { el, got, h } = makeMeta();
    h.detach();
    el.dispatchEvent(stamped(key('keydown', 'KeyA'), 5));
    expect(got).toHaveLength(0);
  });
});

describe('attachDesktopInput: the composition and the text the browser inserts (issue #1947)', () => {
  const comp = (type: string, data?: string): Event & { data?: string } => Object.assign(new Event(type), { data });
  const insert = (data: string, inputType = 'insertText'): Event & { data: string; inputType: string } =>
    Object.assign(new Event('beforeinput', { cancelable: true }), { data, inputType });
  // a text node the browser wrote into the desktop for a composition (the fake's childNodes take it out on remove)
  const textNode = (el: FakeEl): void => {
    const n = {
      nodeType: 3,
      remove: (): void => {
        el.childNodes = el.childNodes.filter((c) => c !== n);
      },
    };
    el.childNodes.push(n);
  };
  it('the main desktop is the editable element (plain text) and gets no shadow root: its canvas stays rendered', () => {
    const el = new ShadowEl();
    const h = attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => true,
      onRaw: () => undefined,
      rect: () => rect,
    });
    expect(el.shadowCalls).toBe(0);
    expect(el.contentEditable).toBe('plaintext-only');
    h.detach();
  });
  it('a composition goes to the engine as text records, replaced at each update, and ends with a commit', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'にほん'));
    el.dispatchEvent(comp('compositionupdate', '日本'));
    el.dispatchEvent(comp('compositionend', '日本'));
    const texts = raws.map(([r]) => r).filter((r): r is Extract<RawInput, { k: 'text' }> => r.k === 'text');
    expect(texts.map((t) => [t.op, t.unit, t.first])).toEqual([
      [1, 0x306b, true],
      [1, 0x307b, false],
      [1, 0x3093, false],
      [1, 0x65e5, true],
      [1, 0x672c, false],
      [2, 0x65e5, true],
      [2, 0x672c, false],
    ]);
  });
  it('a text the browser inserts outside a composition is a commit, and the browser does not insert it', () => {
    const { el, raws } = make();
    const e = insert('ね');
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(raws.map(([r]) => r)).toEqual([{ k: 'text', kind: IN.TEXT, op: 2, unit: 0x306d, first: true }]);
  });
  it("a composition's own beforeinput is left to the browser: nothing is sent for it", () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    const e = insert('に', 'insertCompositionText');
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(raws.filter(([r]) => r.k === 'text')).toEqual([]);
  });
  it('the text the browser wrote for a composition leaves the desktop when the composition ends; the desktop keeps the focus', () => {
    const { el } = make();
    el.dispatchEvent(comp('compositionstart'));
    textNode(el);
    el.dispatchEvent(comp('compositionupdate', 'に'));
    expect(el.childNodes.map((n) => n.nodeType)).toEqual([3]);
    el.dispatchEvent(comp('compositionend', 'に'));
    expect(el.childNodes).toEqual([]);
    expect(el.focused).toBe(0);
  });
  it('a blur while the engine cannot take input takes the composition away with no text record: a disabled engine gets nothing (issue #1947 review)', () => {
    const { el, raws, on } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'に'));
    raws.length = 0;
    on.enabled = false;
    el.dispatchEvent(new Event('blur'));
    expect(raws.filter(([r]) => r.k === 'text')).toEqual([]);
  });
  it('a paste or a drop is stopped: the engine takes text through the keys and the composition only, enabled or not', () => {
    for (const enabled of [true, false]) {
      const { el, raws } = make(enabled);
      for (const type of ['paste', 'drop']) {
        const e = new Event(type, { cancelable: true });
        el.dispatchEvent(e);
        expect(e.defaultPrevented).toBe(true);
      }
      expect(raws).toHaveLength(0);
    }
  });
  it('a text insertion is cancelled and sent nowhere while the engine is disabled (starting, stopped)', () => {
    const { el, raws } = make(false);
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'に'));
    const c = insert('に', 'insertCompositionText');
    el.dispatchEvent(c);
    expect(c.defaultPrevented).toBe(false); // the composition's own text: the browser writes it, the desktop takes it away when it ends
    el.dispatchEvent(comp('compositionend', 'に'));
    const e = insert('ね');
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(raws).toHaveLength(0);
  });
  it('a duplicate insertText after compositionend is cancelled and not sent a second time', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionend', '日本'));
    const dup = insert('日本');
    el.dispatchEvent(dup);
    expect(dup.defaultPrevented).toBe(true);
    const texts = raws.map(([r]) => r).filter((r): r is Extract<RawInput, { k: 'text' }> => r.k === 'text');
    expect(texts.map((t) => [t.op, t.unit])).toEqual([
      [2, 0x65e5],
      [2, 0x672c],
    ]);
  });
  it('a text node the browser wrote outside a composition is taken away at the input event, and kept while a composition is open', () => {
    const { el } = make();
    textNode(el);
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(new Event('input'));
    expect(el.childNodes).toHaveLength(1);
    el.dispatchEvent(comp('compositionend', 'に'));
    textNode(el);
    el.dispatchEvent(new Event('input'));
    expect(el.childNodes).toEqual([]);
  });
  it('a press during an open composition takes the composition away before the press reaches the engine (the caret moves with the press)', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'にほん'));
    raws.length = 0;
    el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    const got = raws.map(([r]) => r);
    const cancel = got.findIndex((r) => r.k === 'text' && r.op === TEXT_OP.CANCEL);
    const down = got.findIndex((r) => r.k === 'mouse' && r.kind === IN.BDOWN);
    expect(cancel).toBeGreaterThanOrEqual(0);
    expect(down).toBeGreaterThan(cancel);
    expect(got.filter((r) => r.k === 'text')).toHaveLength(1);
  });
  it('the take-away of a press is labelled with the press, not with the text (its label reaches the latency samples)', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'にほん'));
    raws.length = 0;
    el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    expect(raws.some(([r]) => r.k === 'text')).toBe(true);
    expect(raws.every(([, from]) => from === 'pointerdown')).toBe(true);
  });
  it('after a press took a composition away, the browser still reports its update and end: none of its text reaches the engine (issue #1947 review)', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'にほん'));
    el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    el.dispatchEvent(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 0 }));
    raws.length = 0;
    el.dispatchEvent(comp('compositionupdate', 'にほんご'));
    el.dispatchEvent(comp('compositionend', '日本語'));
    expect(raws.filter(([r]) => r.k === 'text')).toEqual([]);
    el.dispatchEvent(insert('日本語', 'insertFromComposition'));
    expect(raws.filter(([r]) => r.k === 'text')).toEqual([]);
  });
  it('a cancelled pointer takes an open composition away too, and its later text is not sent', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'にほん'));
    raws.length = 0;
    el.dispatchEvent(ptr('pointercancel', { clientX: 300, clientY: 200, buttons: 0 }));
    const cancels = raws.filter(([r]) => r.k === 'text' && r.op === TEXT_OP.CANCEL);
    expect(cancels).toHaveLength(1);
    el.dispatchEvent(comp('compositionupdate', 'にほんご'));
    el.dispatchEvent(comp('compositionend', '日本語'));
    expect(raws.filter(([r]) => r.k === 'text')).toHaveLength(1);
  });
  it('a hover over the desktop during an open composition keeps it: only a press or a release takes it away', () => {
    const { el, raws } = make();
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'に'));
    raws.length = 0;
    el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, buttons: 0 }));
    expect(raws.filter(([r]) => r.k === 'text')).toEqual([]);
    el.dispatchEvent(comp('compositionend', 'に'));
  });
  it("a key typed on the desktop while it is the editable element is the desktop's: forwarded, and its browser action suppressed", () => {
    const { el, raws } = make();
    const e = key('keydown', 'KeyA');
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(raws.map(([r]) => r)).toEqual([{ k: 'key', kind: IN.KDOWN, vk: 0x41, scan: 0x1e, ext: 0 }]);
  });
});
