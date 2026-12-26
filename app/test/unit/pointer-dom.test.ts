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
  // the key value of the US layout for a letter or a digit, the code's name for the others
  const usKey = /^Key[A-Z]$/.test(code) ? code[3]!.toLowerCase() : /^Digit[0-9]$/.test(code) ? code[5] : code;
  Object.assign(e, {
    code,
    key: usKey,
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
      cw = key('keydown', 'KeyW', { ctrlKey: true, key: 'w' });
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
  it('the key-up of a key the engine holds goes through when Ctrl came down meanwhile: on AZERTY the Z key (types w) is down, Ctrl goes down, and the release of Z sends VK_W up', () => {
    const { el, raws } = make();
    el.dispatchEvent(key('keydown', 'KeyZ', { key: 'w' }));
    el.dispatchEvent(key('keydown', 'ControlLeft', { key: 'Control', ctrlKey: true }));
    const up = key('keyup', 'KeyZ', { key: 'w', ctrlKey: true });
    el.dispatchEvent(up);
    expect(raws.map(([r]) => (r.k === 'key' ? [r.kind, r.vk] : r.k))).toEqual([
      [IN.KDOWN, 0x57],
      [IN.KDOWN, 0xa2],
      [IN.KUP, 0x57],
    ]);
    expect(up.defaultPrevented).toBe(false);
  });
  it('a Ctrl+W on AZERTY (the Z key) that the engine does not hold is left to the browser, down and up', () => {
    const { el, raws } = make();
    const down = key('keydown', 'KeyZ', { key: 'w', ctrlKey: true });
    const up = key('keyup', 'KeyZ', { key: 'w', ctrlKey: true });
    el.dispatchEvent(down);
    el.dispatchEvent(up);
    expect([down.defaultPrevented, up.defaultPrevented, raws]).toEqual([false, false, []]);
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
    expect(raws.map(([r]) => r)).toEqual([{ k: 'key', kind: IN.KDOWN, vk: 0x41, scan: 0x1e, ext: 0x61 * 256 }]); // the unit 'a' the key types
  });
});

// Pointer Lock for a drag of the left mouse button (issue #3484): the lock is the browser's; the test grants, refuses and ends it as the browser does (a change of the document's pointerLockElement, then pointerlockchange)
describe('attachDesktopInput: Pointer Lock for a drag of the left mouse button (issue #3484)', () => {
  // exit 'later': the browser ends a lock it is asked to give back only when the test calls end() (its change event is not synchronous); captured: whether the engine holds the mouse capture
  function lockRig(refuse?: 'reject' | 'throw', exit: 'now' | 'later' = 'now', captured = true) {
    const el = new FakeEl();
    const asks: number[] = [];
    let exits = 0;
    let enabled = true;
    let held = captured;
    Object.assign(el, {
      requestPointerLock(): Promise<void> {
        asks.push(1);
        if (refuse === 'throw') throw new Error('the element cannot take the lock');
        return refuse === 'reject' ? Promise.reject(new Error('refused')) : Promise.resolve();
      },
    });
    const doc = docT as unknown as { pointerLockElement: unknown; exitPointerLock(): void };
    doc.pointerLockElement = null;
    doc.exitPointerLock = (): void => {
      exits++;
      if (exit === 'now' && doc.pointerLockElement) end();
    };
    const raws: [RawInput, string][] = [];
    const h = attachDesktopInput(el as unknown as HTMLElement, {
      enabled: () => enabled,
      onRaw: (r, from) => raws.push([r, from]),
      rect: () => rect,
      captured: () => held,
    });
    function change(): void {
      docT.dispatchEvent(new Event('pointerlockchange'));
    }
    function grant(): void {
      doc.pointerLockElement = el;
      change();
    }
    function end(): void {
      doc.pointerLockElement = null;
      change();
    }
    return {
      el,
      h,
      asks,
      raws,
      grant,
      end,
      exits: (): number => exits,
      setEnabled: (v: boolean): void => {
        enabled = v;
      },
      setCaptured: (v: boolean): void => {
        held = v;
      },
    };
  }
  type Rig = ReturnType<typeof lockRig>;
  // a left press that drags: the press, a move of it (the lock is asked for at this move), then the browser's grant; the lock begins at the press's point, screen (400, 300)
  function dragGrant(r: Rig): void {
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, buttons: 1 }));
    r.grant();
    r.raws.length = 0;
  }

  it('asks for the lock only for a drag: a move of a left press of the mouse while the engine holds the mouse capture', () => {
    const r = lockRig(undefined, 'now', false);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200 })); // on load and by a hover: no lock
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 310, clientY: 200, buttons: 1 })); // a drag the engine does not capture
    expect(r.asks).toHaveLength(0);
    r.el.dispatchEvent(ptr('pointerup', { clientX: 310, clientY: 200 }));
    r.setCaptured(true);
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 })); // a press that does not move yet
    expect(r.asks).toHaveLength(0);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 310, clientY: 200, buttons: 1 })); // the drag
    expect(r.asks).toHaveLength(1);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 320, clientY: 200, buttons: 1 })); // one request for the press
    expect(r.asks).toHaveLength(1);
    r.el.dispatchEvent(ptr('pointerup', { clientX: 320, clientY: 200 }));
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1, pointerType: 'touch' }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 310, clientY: 200, buttons: 1, pointerType: 'touch' }));
    r.el.dispatchEvent(ptr('pointerup', { clientX: 310, clientY: 200 }));
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 2 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 310, clientY: 200, buttons: 2 }));
    r.el.dispatchEvent(ptr('pointerup', { clientX: 310, clientY: 200 }));
    expect(r.asks).toHaveLength(1); // a touch and a right press do not ask
  });

  it('the engine may report its capture after the press has moved: the next move of the drag asks', () => {
    const r = lockRig(undefined, 'now', false);
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 310, clientY: 200, buttons: 1 }));
    expect(r.asks).toHaveLength(0);
    r.setCaptured(true);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 320, clientY: 200, buttons: 1 }));
    expect(r.asks).toHaveLength(1);
  });

  it('while the lock holds, the engine moves by the relative moves: the frozen clientX / clientY are not used', () => {
    const r = lockRig();
    dragGrant(r); // screen (400, 300)
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, movementX: 10, movementY: 5, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, movementX: -4, movementY: 0, buttons: 1 }));
    expect(r.raws.map(([x, from]) => [x, from])).toEqual([
      [{ k: 'mouse', kind: IN.MOVE, x: 420, y: 310, data: 0 }, 'pointermove'],
      [{ k: 'mouse', kind: IN.MOVE, x: 412, y: 310, data: 0 }, 'pointermove'],
    ]);
    expect(r.asks).toHaveLength(1);
  });

  it('the relative moves add up on the virtual screen: a move past an edge stops at it, and comes back from it', () => {
    const r = lockRig();
    dragGrant(r);
    const move = (movementX: number, movementY: number): void => {
      r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, movementX, movementY, buttons: 1 }));
    };
    move(750, 0); // 1500 screen px on a view of half the screen
    move(50, 450);
    move(-2500, -2500);
    move(2, 0);
    expect(r.raws.map(([x]) => (x.k === 'mouse' ? [x.x, x.y] : null))).toEqual([
      [1900, 300],
      [1919, 1079],
      [0, 0],
      [4, 0],
    ]);
  });

  it('the lock ends with the press: the engine pointer goes back to where the lock began, and the absolute position goes on', () => {
    const r = lockRig();
    dragGrant(r);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, movementX: 50, movementY: 20, buttons: 1 })); // (500, 340)
    r.raws.length = 0;
    r.el.dispatchEvent(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 0 }));
    expect(r.exits()).toBe(1);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, movementX: 999, movementY: 999 }));
    expect(r.raws.map(([x, from]) => [x, from])).toEqual([
      [{ k: 'mouse', kind: IN.BUP, x: 500, y: 340, data: BTN.L }, 'pointerup'],
      [{ k: 'mouse', kind: IN.MOVE, x: 400, y: 300, data: 0 }, 'pointerlock'],
      [{ k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 }, 'pointermove'],
    ]);
  });

  it('a lock the browser ends while the button is held (Esc): the engine pointer goes back, the button stays down, the absolute position goes on, and the press asks no more', () => {
    const r = lockRig();
    dragGrant(r);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, movementX: 50, movementY: 20, buttons: 1 }));
    r.raws.length = 0;
    r.end();
    expect(r.raws.map(([x, from]) => [x, from])).toEqual([
      [{ k: 'mouse', kind: IN.MOVE, x: 400, y: 300, data: 0 }, 'pointerlock'],
    ]);
    expect(r.exits()).toBe(0);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointerup', { clientX: 340, clientY: 185, buttons: 0 }));
    expect(r.raws.slice(1).map(([x]) => x)).toEqual([
      { k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 },
      { k: 'mouse', kind: IN.BUP, x: 480, y: 270, data: BTN.L },
    ]);
    expect(r.asks).toHaveLength(1);
  });

  it('a lock granted after the press has ended is given back at once: no lock is kept with no button down', () => {
    const r = lockRig();
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, buttons: 1 })); // asks
    r.el.dispatchEvent(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 0 }));
    r.raws.length = 0;
    r.grant();
    expect(r.exits()).toBe(1);
    expect(r.raws).toEqual([]);
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185 }));
    expect(r.raws.map(([x]) => x)).toEqual([{ k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 }]);
  });

  it.each(['reject', 'throw'] as const)(
    'a lock the browser refuses (%s) is no error: nothing is shown, the absolute position goes on, and the press asks once',
    async (refuse) => {
      const r = lockRig(refuse);
      expect(() => r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 1 }))).not.toThrow();
      expect(() => r.el.dispatchEvent(ptr('pointermove', { clientX: 300, clientY: 200, buttons: 1 }))).not.toThrow();
      await new Promise((res) => setTimeout(res, 0));
      expect(r.asks).toHaveLength(1);
      r.raws.length = 0;
      r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, movementX: 30, movementY: 30, buttons: 1 }));
      expect(r.raws.map(([x]) => x)).toEqual([{ k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 }]);
      expect(r.asks).toHaveLength(1);
      expect(r.exits()).toBe(0);
    },
  );

  it.each(['pointerup', 'pointercancel'] as const)(
    'a press that ends (%s) while the engine cannot take input (stopped, an error) still gives the cursor back',
    (end) => {
      const r = lockRig(undefined, 'later');
      dragGrant(r);
      r.setEnabled(false);
      r.el.dispatchEvent(ptr(end, { clientX: 300, clientY: 200, buttons: 0 }));
      expect(r.exits()).toBe(1);
      r.end();
      expect(r.raws).toEqual([]);
      r.setEnabled(true);
      r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, buttons: 0 }));
      expect(r.raws.map(([x]) => x)).toContainEqual({ k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 });
    },
  );

  it('a drag that comes while the lock is being given back asks for the lock again once it has ended', () => {
    const r = lockRig(undefined, 'later');
    dragGrant(r); // screen (400, 300)
    r.el.dispatchEvent(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 0 }));
    expect(r.exits()).toBe(1);
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 340, clientY: 185, buttons: 1 }));
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, buttons: 1 })); // waits for the end of the lock
    expect(r.asks).toHaveLength(1);
    r.end();
    expect(r.asks).toHaveLength(2);
    r.grant();
    r.raws.length = 0;
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, movementX: 7, movementY: 3, buttons: 1 }));
    expect(r.raws.map(([x]) => x)).toEqual([{ k: 'mouse', kind: IN.MOVE, x: 414, y: 306, data: 0 }]);
  });

  it('the lock belongs to the left button: releasing it while the right is still held ends the lock, and the right button goes on at the absolute position', () => {
    const r = lockRig();
    dragGrant(r); // screen (400, 300)
    r.el.dispatchEvent(ptr('pointerdown', { clientX: 300, clientY: 200, buttons: 3 }));
    r.el.dispatchEvent(ptr('pointerup', { clientX: 300, clientY: 200, buttons: 2 }));
    expect(r.raws.map(([x]) => x)).toEqual([
      { k: 'mouse', kind: IN.BDOWN, x: 400, y: 300, data: BTN.R },
      { k: 'mouse', kind: IN.BUP, x: 400, y: 300, data: BTN.L },
    ]);
    expect(r.exits()).toBe(1);
    r.raws.length = 0;
    r.el.dispatchEvent(ptr('pointermove', { clientX: 340, clientY: 185, movementX: 30, movementY: 30, buttons: 2 }));
    expect(r.raws.map(([x]) => x)).toEqual([{ k: 'mouse', kind: IN.MOVE, x: 480, y: 270, data: 0 }]);
  });

  it('detach gives a held lock back, and no later change of the lock is followed', () => {
    const r = lockRig();
    dragGrant(r);
    r.raws.length = 0;
    r.h.detach();
    expect(r.exits()).toBe(1);
    expect(r.raws).toEqual([]);
  });
});
