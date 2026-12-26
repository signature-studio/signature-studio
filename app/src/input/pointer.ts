// The DOM side of the input (decision 0141): listeners on the desktop element that turn pointer, wheel and key events into RawInput through the InputTracker (src/input/tracker.ts) and hand them to `onRaw`.
// What the listeners do, with the MDN pages they rest on (read 2026-11-01):
//  - pointer events: PointerEvent (pointerdown "for mouse ... fired when the device transitions from no buttons pressed to at least one button pressed", pointermove, pointerup, pointercancel);
//  - pointer capture: Element.setPointerCapture(pointerId) - "Subsequent events for the pointer will be targeted at the capture element until capture is released (via releasePointerCapture() or the pointerup event)",
//    so a drag that leaves the view still ends with a pointerup here;
//  - keys: KeyboardEvent.code, the physical key (src/input/keymap.ts), and KeyboardEvent.key for the virtual key of a letter position of the layout; the browser's own action is suppressed only while the desktop has the focus (keyPolicy);
//  - the desktop is a focusable element (tabindex 0): a pointerdown on it focuses it; losing the focus (blur), a hidden tab or a pointercancel releases every key and button the engine was told about;
//  - decision 0260: the key listeners are on the desktop only, so when the browser moves the focus to another control of the page on its own (observed in headless Chrome, about once in 30 clicks: the "Monitor" button, no script call, no pointer press, no Tab) every key, an Escape that closes a menu included, is dropped until the next click: the focus goes back to the desktop (also when it fell to the page body) unless the user moved it (a pointer press on that control or outside the desktop, or a Tab, in the last second) or the control is a text field.
//  - issue #1947 (IME): a composition starts only in a focused editable element, so the main desktop is one (contenteditable="plaintext-only"). It keeps the focus itself (document.activeElement is
//    #desktop, features/page.tsv), no element is added to the page (L-106), and the composition events and the text the browser inserts are the desktop's. The text goes to the engine as text records
//    (tracker.text: one per UTF-16 code unit); the composition is replaced at each update. While a composition is open
//    the browser writes it into the desktop's DOM (its beforeinput cannot be cancelled): that text is made transparent and removed when the composition ends or the desktop loses the focus.
//    Any other text insertion (beforeinput outside a composition, paste, drop) is cancelled whether or not the engine takes input, so the desktop's DOM never keeps a text node (VISIBLE_CHECK counts one as painting).
//    With a Japanese IME on, the letter keys are the IME's: each arrives as a keydown with keyCode 229, which keyPolicy forwards with KEY_FLAG.IME, so a window that is no text field
//    still gets its letter shortcuts. A dead key (key 'Dead') is forwarded the same way, so the browser composes its accent. The engine withholds such a key only from the window that holds the composition (ss_input.c translate_key: its text comes as text records); any other focus window gets it as a key, and types no letter from it. With the IME off the keys are forwarded as before.
//    The engine gives a composition's text to the focus window of any class (ss_input.c translate_text: each unit as WM_CHAR, a replaced or ended composition taken away with VK_BACK); a focus change takes the composition away where it was typed, and the rest goes to the focus window.
//    A detached window's canvas is editable the same way, so its composition and inserted text come to these listeners too; detached-window.ts sends their records to that window's root (ss_input_host_detached).
//  - Pointer Lock (issue #3484, pointer-lock.ts): a drag of the left mouse button asks for the lock on the desktop, once per press, when the engine holds the mouse capture (`captured`: the osstate's capture flag, os-state.ts) and the press has moved.
//    While it holds, the engine's pointer moves by the relative moves (movementX / movementY, scaled to the screen: pointer-lock.ts), not by the frozen clientX / clientY; a refused request or an ended lock goes back to the absolute position, and shows nothing (L-106).
//    The lock ends when the left button is released (the right button may still be held).
//    The issue names a press on a plugin's knob. The engine tells the page no control of a press (only the cursor the guest chose, os-state.ts), and a class name is no test (L-141), so the mouse capture a drag holds stands for the knob: a captured drag of any control asks. That is a revision of the requirement, for the PM to accept.
import { IN, type RawInput } from './events.ts';
import type { InputMeta } from '../ui/latency.ts';
import { ImeComposer, keyPolicy, keyTyped, type CompositionOp } from './keymap.ts';
import { LockedPointer, type ScreenPoint } from './pointer-lock.ts';
import { clientToScreen, InputTracker, WheelAccumulator, type ViewRect } from './tracker.ts';

export interface DesktopInputOptions {
  /** false while the engine cannot take input (not started, stopped): the listeners then do nothing and the browser keeps every key */
  enabled(): boolean;
  /** Tab goes to the engine (default: Tab leaves the desktop) */
  sendTab?(): boolean;
  /** `meta` (decision 0202): when the browser made the DOM event (event.timeStamp) and when its listener started, on the clock performance.timeOrigin + performance.now(); absent for a cause that is not an input event (blur, hidden tab) */
  onRaw(r: RawInput, from: string, meta?: InputMeta): void;
  /** the rectangle of the desktop view in client coordinates */
  rect(): ViewRect;
  /** decision 0212: the size of the guest's screen now (default: 1920 x 1080, input/events.ts SCREEN) */
  screen?: () => { width: number; height: number };
  /** issue #3484: the engine holds the mouse capture (a drag of a control). Absent: no Pointer Lock */
  captured?(): boolean;
  /** A detached canvas belongs to a different document and must not restore focus automatically. */
  document?: Document;
}

type AnyListener = (e: never) => void;
// the time origin of the document is a constant: read once (a getter call per input event was a part of the page's cost)
const TIME_ORIGIN = performance.timeOrigin;
// Node.TEXT_NODE (the unit tests run without a DOM)
const TEXT_NODE = 3;

export interface DesktopInput {
  tracker: InputTracker;
  detach(): void;
}

export function attachDesktopInput(el: HTMLElement, opts: DesktopInputOptions): DesktopInput {
  const doc = opts.document ?? document;
  const win = opts.document?.defaultView ?? window;
  const origin = opts.document ? win.performance.timeOrigin : TIME_ORIGIN;
  let from = 'init';
  let meta: InputMeta | undefined;
  const tracker = new InputTracker((r) => opts.onRaw(r, from, meta));
  const wheelY = new WheelAccumulator();
  const wheelX = new WheelAccumulator();
  const composer = new ImeComposer();
  // the editable element (see the header): the main desktop, or a detached guest window's canvas. Plain text only, nothing of it shown while a composition is open (the engine's box shows it). No shadow root: the engine's
  // canvas is a light-DOM child of the desktop, and a shadow root without a slot does not render it
  el.contentEditable = 'plaintext-only';
  el.spellcheck = false;
  el.style.caretColor = 'transparent';
  el.style.color = 'transparent';
  const at = (e: { clientX: number; clientY: number }): { x: number; y: number } =>
    clientToScreen(e.clientX, e.clientY, opts.rect(), opts.screen?.());
  // the last absolute position: where the lock begins, and where the browser puts the cursor back when it ends
  let lastAbs: ScreenPoint = { x: 0, y: 0 };
  const absolute = (e: { clientX: number; clientY: number }): ScreenPoint => (lastAbs = at(e));
  let lock: LockedPointer | null = null;
  // leaving: the lock was asked to end and the browser has not ended it yet; askAgain: a request came meanwhile, so it is made again once the lock has ended
  let leaving = false;
  let askAgain = false;
  // the left press of the mouse that may ask for the lock: held (mousePress), moved (dragged), and asked for already (asked: one request per press)
  let mousePress = false;
  let dragged = false;
  let asked = false;
  const cur = (name: string): void => {
    from = name;
  };
  // issue #1947: the composer follows the composition events whether or not the engine takes input; the text it returns is sent only while enabled. A take-away caused by a pointer carries that pointer's name
  const sendText = (ops: CompositionOp[], name = 'text'): void => {
    if (!opts.enabled() || ops.length === 0) return;
    cur(name);
    for (const op of ops) tracker.text(op);
  };

  const onPointer =
    (name: string) =>
    (e: PointerEvent): void => {
      if (!opts.enabled()) return;
      if (e.pointerType !== 'mouse' && !e.isPrimary) return;
      cur(name);
      const p = lock ? lock.move(e.movementX, e.movementY, opts.rect()) : absolute(e);
      // a press, a release or a cancelled pointer takes an open composition away before the engine sees it: the take-away is a Backspace at the caret, and the press moves the caret (issue #1947)
      if (name === 'pointercancel') {
        sendText(composer.reset(), name);
        tracker.pointerCancel();
        leaveLock();
        return;
      }
      if ((e.buttons & 7) !== tracker.buttonsDown) sendText(composer.reset(), name);
      // touch and pen report a contact as `buttons` 1 (Pointer Events), so they act as the left button
      tracker.pointer({ x: p.x, y: p.y, buttons: e.buttons });
      if ((tracker.buttonsDown & 1) === 0) leaveLock();
    };
  // Pointer Lock (pointer-lock.ts): a drag of the left mouse button asks for the lock once per press, while the engine holds the mouse capture; a refused request is no error (no message, the absolute position goes on)
  const askLock = (): void => {
    if (!mousePress || !dragged || (tracker.buttonsDown & 1) === 0 || opts.captured?.() !== true) return;
    if (leaving) {
      askAgain = true;
      return;
    }
    if (asked || doc.pointerLockElement === el) return;
    asked = true;
    try {
      el.requestPointerLock().catch(() => undefined);
    } catch {
      /* the element cannot take the lock now: the absolute position goes on */
    }
  };
  const leaveLock = (): void => {
    if (doc.pointerLockElement !== el) return;
    leaving = true;
    doc.exitPointerLock();
  };
  const onLockChange = (): void => {
    if (doc.pointerLockElement === el) {
      // the press may have ended before the browser granted the lock: then the lock is given back at once
      if ((tracker.buttonsDown & 1) === 0) leaveLock();
      else if (!lock) lock = new LockedPointer(lastAbs, opts.screen?.());
      return;
    }
    leaving = false;
    const again = askAgain;
    askAgain = false;
    if (lock) {
      const back = lock.release();
      lock = null;
      lastAbs = back;
      if (opts.enabled()) {
        cur('pointerlock');
        tracker.pointer({ x: back.x, y: back.y, buttons: tracker.buttonsDown });
      }
    }
    if (again && opts.enabled()) askLock();
  };
  const onDown = (e: PointerEvent): void => {
    if (!opts.enabled()) return;
    e.preventDefault();
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* a synthetic pointer has no capture */
    }
    el.focus({ preventScroll: true });
    mousePress = e.pointerType === 'mouse' && (e.buttons & 1) !== 0;
    dragged = false;
    asked = false;
    onPointer('pointerdown')(e);
  };
  // the first move of a held left press makes it a drag, and a drag asks for the lock (a press that does not move needs none)
  const onMove = (e: PointerEvent): void => {
    if (!opts.enabled()) return;
    onPointer('pointermove')(e);
    if (!mousePress || (tracker.buttonsDown & 1) === 0) return;
    dragged = true;
    askLock();
  };
  // the lock ends with the left press even while the engine cannot take input (stopped, an error): the cursor must not stay locked
  const onUp = (e: PointerEvent): void => {
    if (!opts.enabled()) {
      if ((e.buttons & 1) === 0) leaveLock();
      return;
    }
    e.preventDefault();
    onPointer('pointerup')(e);
  };
  const onCancel = (e: PointerEvent): void => {
    if (!opts.enabled()) {
      leaveLock();
      return;
    }
    onPointer('pointercancel')(e);
  };
  const onWheel = (e: WheelEvent): void => {
    if (!opts.enabled()) return;
    e.preventDefault();
    cur('wheel');
    const p = lock ? lock.position : absolute(e);
    const now = performance.now();
    const dy = wheelY.add(e.deltaY, e.deltaMode, now);
    const dx = wheelX.add(e.deltaX, e.deltaMode, now, 1);
    if (dy !== 0) tracker.wheel(p.x, p.y, dy);
    if (dx !== 0) tracker.wheel(p.x, p.y, dx, IN.HWHEEL);
  };
  const onKey =
    (down: boolean) =>
    (e: KeyboardEvent): void => {
      if (!opts.enabled()) return;
      if (down && !e.isComposing && e.keyCode !== 229) composer.noteKey();
      // the key-up of a key the engine holds always goes through: a chord pressed while the key is down (Ctrl+W on AZERTY's Z, which types w) must not leave it down in the engine
      const held = !down && tracker.keysDown.includes(e.code);
      const d = keyPolicy(e, { sendTab: opts.sendTab?.() ?? false });
      if (d.prevent) e.preventDefault();
      if (!d.forward && !held) return;
      cur(down ? 'keydown' : 'keyup');
      const typed = keyTyped(e, down, d.ime === true);
      if (down) tracker.keyDown(e.code, d.ime === true, typed);
      else tracker.keyUp(e.code, d.ime === true, typed);
    };
  // the text the browser wrote into the desktop for a composition is the engine's now (taken away there): the page keeps none of it
  const dropComposed = (): void => {
    const kids = el.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) {
      const n = kids[i];
      if (n?.nodeType === TEXT_NODE) n.remove();
    }
  };
  const release = (): void => {
    sendText(composer.reset());
    cur('blur');
    dropComposed();
    tracker.releaseAll();
  };
  let userMovedAt = -Infinity;
  let pressed: Node | null = null;
  const notePress = (e: Event): void => {
    pressed = e.target as Node | null;
    userMovedAt = performance.now();
  };
  const noteTab = (e: KeyboardEvent): void => {
    if (e.code === 'Tab') {
      pressed = null;
      userMovedAt = performance.now();
    }
  };
  // only an element that is editable itself: a descendant of the desktop (a WebView2 face's iframe) inherits the desktop's contenteditable, and is no text field
  const isTextEntry = (a: Element | null): boolean => {
    const h = a as HTMLElement | null;
    const ce = h?.contentEditable;
    return (
      h?.tagName === 'INPUT' ||
      h?.tagName === 'TEXTAREA' ||
      h?.tagName === 'SELECT' ||
      ce === 'true' ||
      ce === 'plaintext-only'
    );
  };
  const onDesktopFocusOut = (e: FocusEvent): void => {
    const to = e.relatedTarget as Element | null;
    if (to && isTextEntry(to)) return;
    const recent = performance.now() - userMovedAt < 1000;
    const byUser =
      recent &&
      (pressed === null ||
        (to ? pressed === to || to.contains(pressed) || (pressed.contains?.(to) ?? false) : !el.contains(pressed)));
    if (byUser) return;
    setTimeout(() => {
      const a = doc.activeElement;
      if (opts.enabled() && a !== el && (to ? a === to : a === null || a === doc.body))
        el.focus({ preventScroll: true });
    }, 0);
  };
  const onVisibility = (): void => {
    if (doc.visibilityState === 'hidden') release();
  };
  const stop = (e: Event): void => {
    if (opts.enabled()) e.preventDefault();
  };
  const onCompositionStart = (): void => {
    composer.start();
  };
  const onCompositionUpdate = (e: CompositionEvent): void => {
    sendText(composer.update(e.data ?? ''));
  };
  const onCompositionEnd = (e: CompositionEvent): void => {
    sendText(composer.end(e.data ?? ''));
    dropComposed();
  };
  // the desktop's DOM takes no text: an insertion that is not a composition is cancelled, enabled or not. A composition's own text cannot be cancelled (the browser writes it), it is taken away when the composition ends
  const onBeforeInput = (e: InputEvent): void => {
    if (!composer.isComposing) e.preventDefault();
    sendText(composer.insert(e.data ?? '', e.inputType));
  };
  // a text node the browser wrote outside a composition (a non-cancelable insertion, after the composition ended) is taken away; while a composition is open its text stays for the browser
  const onInput = (): void => {
    if (!composer.isComposing) dropComposed();
  };

  // the DOM events that carry a user's input: their own timeStamp and the instant their listener starts go with every RawInput they cause
  const stamped = new Set(['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel', 'keydown', 'keyup']);
  // a paste or a drop would put text into the desktop's DOM (it is editable): the engine takes text through the keys and the composition only, enabled or not
  const cancel = (e: Event): void => {
    e.preventDefault();
  };
  const withMeta = (type: string, fn: AnyListener): AnyListener =>
    stamped.has(type)
      ? (((e: Event): void => {
          meta = { tEvent: origin + e.timeStamp, tListener: TIME_ORIGIN + performance.now() };
          try {
            (fn as (e: Event) => void)(e);
          } finally {
            meta = undefined;
          }
        }) as unknown as AnyListener)
      : fn;
  const el_: [EventTarget, string, AnyListener, AddEventListenerOptions?][] = [
    [el, 'pointerdown', onDown as unknown as AnyListener],
    [el, 'pointermove', onMove as unknown as AnyListener],
    [el, 'pointerup', onUp as unknown as AnyListener],
    [el, 'pointercancel', onCancel as unknown as AnyListener],
    [el, 'wheel', onWheel as unknown as AnyListener, { passive: false }],
    [el, 'auxclick', stop as unknown as AnyListener],
    [el, 'dragstart', stop as unknown as AnyListener],
    [el, 'selectstart', stop as unknown as AnyListener],
    [el, 'keydown', onKey(true) as unknown as AnyListener],
    [el, 'keyup', onKey(false) as unknown as AnyListener],
    [el, 'blur', release as unknown as AnyListener],
    [el, 'compositionstart', onCompositionStart as unknown as AnyListener],
    [el, 'compositionupdate', onCompositionUpdate as unknown as AnyListener],
    [el, 'compositionend', onCompositionEnd as unknown as AnyListener],
    [el, 'beforeinput', onBeforeInput as unknown as AnyListener],
    [el, 'input', onInput as unknown as AnyListener],
    [el, 'paste', cancel as unknown as AnyListener],
    [el, 'drop', cancel as unknown as AnyListener],
  ];
  const added = el_.map(
    ([target, t, f, o]): [EventTarget, string, AnyListener, AddEventListenerOptions | undefined] => [
      target,
      t,
      withMeta(t, f),
      o,
    ],
  );
  for (const [target, t, f, o] of added) target.addEventListener(t, f as EventListener, o);
  win.addEventListener('blur', release);
  if (!opts.document) {
    el.addEventListener('focusout', onDesktopFocusOut);
    doc.addEventListener('pointerdown', notePress, true);
    doc.addEventListener('keydown', noteTab, true);
  }
  doc.addEventListener('visibilitychange', onVisibility);
  doc.addEventListener('pointerlockchange', onLockChange);
  return {
    tracker,
    detach() {
      for (const [target, t, f, o] of added) target.removeEventListener(t, f as EventListener, o);
      win.removeEventListener('blur', release);
      el.removeEventListener('focusout', onDesktopFocusOut);
      doc.removeEventListener('pointerdown', notePress, true);
      doc.removeEventListener('keydown', noteTab, true);
      doc.removeEventListener('visibilitychange', onVisibility);
      doc.removeEventListener('pointerlockchange', onLockChange);
      // the lock is given back with the listener: no later change of it is followed
      lock = null;
      leaveLock();
    },
  };
}
