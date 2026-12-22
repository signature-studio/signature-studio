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
function make(enabled = true, sendTab = false) {
  const el = new FakeEl();
  const raws: [RawInput, string][] = [];
  const on = { enabled, sendTab };
  const h = attachDesktopInput(el as unknown as HTMLElement, {
    enabled: () => on.enabled,
    sendTab: () => on.sendTab,
    onRaw: (r, from) => raws.push([r, from]),
    rect: () => rect,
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
  it('a diagonal wheel is two notches: the vertical one as WHEEL, the horizontal one as HWHEEL (+120 to the right), at the pointer', () => {
    const { el, raws } = make();
    const w = Object.assign(new Event('wheel', { cancelable: true }), {
      clientX: 100,
      clientY: 50,
      deltaX: 100,
      deltaY: 100,
      deltaMode: 0,
    });
    el.dispatchEvent(w);
    expect(w.defaultPrevented).toBe(true);
    expect(raws.map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 0, y: 0, data: 0 },
      { k: 'mouse', kind: IN.WHEEL, x: 0, y: 0, data: -120 },
      { k: 'mouse', kind: IN.HWHEEL, x: 0, y: 0, data: 120 },
    ]);
  });
  it('fractional horizontal and vertical steps accumulate independently', () => {
    const { el, raws } = make();
    const wheel = (deltaX: number, deltaY: number): void => {
      el.dispatchEvent(
        Object.assign(new Event('wheel', { cancelable: true }), {
          clientX: 300,
          clientY: 200,
          deltaX,
          deltaY,
          deltaMode: 0,
        }),
      );
    };
    wheel(-60, 0);
    wheel(0, 60);
    expect(raws).toEqual([]);
    wheel(-40, 0);
    wheel(0, 40);
    expect(raws.map(([r]) => r)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 400, y: 300, data: 0 },
      { k: 'mouse', kind: IN.HWHEEL, x: 400, y: 300, data: -120 },
      { k: 'mouse', kind: IN.WHEEL, x: 400, y: 300, data: -120 },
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
  it('a detached window canvas is editable too: its composition goes out once, as text records of its own', () => {
    const el = new FakeEl();
    const raws: RawInput[] = [];
    const docD = Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      defaultView: Object.assign(new EventTarget(), { performance: { timeOrigin: 0, now: () => 0 } }),
    });
    const h = attachDesktopInput(el as unknown as HTMLElement, {
      document: docD as unknown as Document,
      enabled: () => true,
      onRaw: (r) => raws.push(r),
      rect: () => rect,
    });
    expect(el.contentEditable).toBe('plaintext-only');
    el.dispatchEvent(comp('compositionstart'));
    el.dispatchEvent(comp('compositionupdate', 'に'));
    el.dispatchEvent(comp('compositionend', 'に'));
    el.dispatchEvent(insert('に'));
    expect(raws.map((r) => r)).toEqual([
      { k: 'text', kind: IN.TEXT, op: 1, unit: 0x306b, first: true },
      { k: 'text', kind: IN.TEXT, op: 2, unit: 0x306b, first: true },
    ]);
    h.detach();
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

// Issue #2252: a knob drag under Pointer Lock. The guest hides its cursor and holds a capture: the lock is asked for on the press, its motion is relative (MOVE_REL) and the lock is given back at the release
describe('attachDesktopInput: Pointer Lock for a knob drag and OS file drops (issue #2252)', () => {
  const lockable = (o: { hidden?: boolean; capture?: boolean; refuse?: boolean; enabled?: boolean } = {}) => {
    const doc = docT as unknown as { pointerLockElement: unknown; exits: number; exitPointerLock(): void };
    const el = Object.assign(new FakeEl(), {
      asks: 0,
      requestPointerLock(): void {
        this.asks++;
        if (o.refuse) throw new Error('refused');
        doc.pointerLockElement = el;
      },
    });
    doc.exits = 0;
    doc.pointerLockElement = null;
    doc.exitPointerLock = (): void => {
      doc.exits++;
      doc.pointerLockElement = null;
    };
    const raws: RawInput[] = [];
    const drops: { point: { x: number; y: number }; files: unknown[] }[] = [];
    const on = { enabled: o.enabled ?? true };
    const input = attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => on.enabled,
      onRaw: (r) => raws.push(r),
      rect: () => rect,
      guestCursorHidden: () => o.hidden ?? true,
      guestHasCapture: () => o.capture ?? true,
      onFileDrop: (point, files) => drops.push({ point, files }),
    });
    return { el, raws, drops, doc, input };
  };
  const at = (x: number, y: number, buttons: number, o: Record<string, unknown> = {}) =>
    ptr('pointermove', { clientX: rect.left + x, clientY: rect.top + y, buttons, pointerType: 'mouse', ...o });
  const press = (x: number, y: number): Event & Record<string, unknown> =>
    ptr('pointerdown', { clientX: rect.left + x, clientY: rect.top + y, buttons: 1, pointerType: 'mouse' });
  const release = (x: number, y: number): Event & Record<string, unknown> =>
    ptr('pointerup', { clientX: rect.left + x, clientY: rect.top + y, buttons: 0, pointerType: 'mouse' });

  it('a press under a hidden cursor and a capture asks for the lock; the motion under it goes as relative moves; the release gives the lock back', () => {
    const { el, raws, doc } = lockable();
    el.dispatchEvent(press(480, 270));
    expect(el.asks).toBe(1);
    expect(doc.pointerLockElement).toBe(el);
    el.dispatchEvent(at(480, 270, 1, { movementX: 30, movementY: -10 }));
    // 30 x 10 CSS px of a 960 x 540 view are 60 x 20 units of the 1920 x 1080 guest screen
    expect(raws.filter((r) => r.k === 'mouse' && r.kind === IN.MOVE_REL)).toEqual([
      { k: 'mouse', kind: IN.MOVE_REL, x: 60, y: -20, data: 0 },
    ]);
    el.dispatchEvent(release(480, 270));
    expect(doc.exits).toBe(1);
    expect(doc.pointerLockElement).toBe(null);
    expect(el.asks).toBe(1); // asked once per press
  });

  it('the lock is not asked for while the guest shows its cursor, and the motion stays absolute', () => {
    const { el, raws, doc } = lockable({ hidden: false });
    el.dispatchEvent(press(480, 270));
    el.dispatchEvent(at(500, 280, 1, { movementX: 30, movementY: -10 }));
    expect(el.asks).toBe(0);
    expect(doc.pointerLockElement).toBe(null);
    expect(raws.some((r) => r.k === 'mouse' && r.kind === IN.MOVE_REL)).toBe(false);
    expect(raws.some((r) => r.k === 'mouse' && r.kind === IN.MOVE)).toBe(true);
  });

  it('a refused lock is not an error: the press goes on with the absolute path', () => {
    const { el, raws, doc } = lockable({ refuse: true });
    expect(() => el.dispatchEvent(press(480, 270))).not.toThrow();
    expect(el.asks).toBe(1);
    expect(doc.pointerLockElement).toBe(null);
    el.dispatchEvent(at(500, 280, 1, { movementX: 30, movementY: -10 }));
    expect(raws.some((r) => r.k === 'mouse' && r.kind === IN.MOVE_REL)).toBe(false);
    // the absolute point: 500 x 280 CSS px into the view of 960 x 540 is (1000, 560) of the guest screen
    expect(raws.some((r) => r.k === 'mouse' && r.kind === IN.MOVE && r.x === 1000 && r.y === 560)).toBe(true);
  });

  it('the browser may release the lock itself (Escape) during a press: the motion stays relative until the last button is up, and no second exit is asked', () => {
    const { el, raws, doc } = lockable();
    el.dispatchEvent(press(480, 270));
    el.dispatchEvent(at(480, 270, 1, { movementX: 5, movementY: 0 }));
    doc.pointerLockElement = null;
    el.dispatchEvent(at(480, 270, 1, { movementX: 5, movementY: 0 }));
    expect(raws.filter((r) => r.k === 'mouse' && r.kind === IN.MOVE_REL)).toEqual([
      { k: 'mouse', kind: IN.MOVE_REL, x: 10, y: 0, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: 10, y: 0, data: 0 },
    ]);
    el.dispatchEvent(release(480, 270));
    expect(doc.exits).toBe(0);
  });

  it.each(['hidden', 'capture'] as const)(
    'ending guest %s during a press restores absolute coordinates without waiting for a move',
    (state) => {
      const guest = { hidden: true, capture: true };
      const { el, raws, doc, input } = lockable(guest);
      el.dispatchEvent(press(480, 270));
      el.dispatchEvent(at(480, 270, 1, { movementX: 5, movementY: 0 }));
      guest[state] = false;
      input.guestPointerChanged();
      expect(doc.exits).toBe(1);
      el.dispatchEvent(release(500, 280));
      expect(raws.at(-1)).toEqual({ k: 'mouse', kind: IN.BUP, x: 1000, y: 560, data: 0 });
    },
  );

  it('a lock that is not held is not given back: a release without a press asks nothing', () => {
    const { el, doc } = lockable();
    el.dispatchEvent(release(480, 270));
    expect(doc.exits).toBe(0);
    expect(el.asks).toBe(0);
  });

  it('an OS file dragged over the desktop is accepted (the drop effect is copy); the drop gives the files and the guest point', () => {
    const { el, drops } = lockable();
    const over = new Event('dragover', { cancelable: true }) as Event & Record<string, unknown>;
    Object.assign(over, { dataTransfer: { types: ['Files'], files: [], dropEffect: 'none' } });
    el.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect((over.dataTransfer as { dropEffect: string }).dropEffect).toBe('copy');

    const files = [{ name: 'a.wav' }, { name: 'xy.flp' }];
    const drop = new Event('drop', { cancelable: true }) as Event & Record<string, unknown>;
    Object.assign(drop, { clientX: rect.left + 10, clientY: rect.top + 20, dataTransfer: { types: ['Files'], files } });
    el.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true); // the desktop's DOM takes none of it
    expect(drops).toEqual([{ point: { x: 20, y: 40 }, files }]);
  });

  it('a drop outside the view, or while the engine takes no input, gives nothing; a drag without files is not taken', () => {
    const { el, drops } = lockable({ enabled: false });
    const drop = new Event('drop', { cancelable: true }) as Event & Record<string, unknown>;
    Object.assign(drop, {
      clientX: rect.left + 10,
      clientY: rect.top + 20,
      dataTransfer: { types: ['Files'], files: [{}] },
    });
    el.dispatchEvent(drop);
    expect(drops).toEqual([]);
    const outside = lockable();
    const out = new Event('drop', { cancelable: true }) as Event & Record<string, unknown>;
    Object.assign(out, { clientX: 5, clientY: 5, dataTransfer: { types: ['Files'], files: [{}] } });
    outside.el.dispatchEvent(out);
    expect(outside.drops).toEqual([]);
    const text = new Event('dragover', { cancelable: true }) as Event & Record<string, unknown>;
    Object.assign(text, { dataTransfer: { types: ['text/plain'], files: [], dropEffect: 'none' } });
    outside.el.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
  });
});
