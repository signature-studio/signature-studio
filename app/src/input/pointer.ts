// The DOM side of the input (decision 0141): listeners on the desktop element that turn pointer, wheel and key events into RawInput through the InputTracker (src/input/tracker.ts) and hand them to `onRaw`.
// What the listeners do, with the MDN pages they rest on (read 2026-11-01):
//  - pointer events: PointerEvent (pointerdown "for mouse ... fired when the device transitions from no buttons pressed to at least one button pressed", pointermove, pointerup, pointercancel);
//  - pointer capture: Element.setPointerCapture(pointerId) - "Subsequent events for the pointer will be targeted at the capture element until capture is released (via releasePointerCapture() or the pointerup event)",
//    so a drag that leaves the view still ends with a pointerup here;
//  - keys: KeyboardEvent.code, the physical key (src/input/keymap.ts); the browser's own action is suppressed only while the desktop has the focus (keyPolicy);
//  - the desktop is a focusable element (tabindex 0): a pointerdown on it focuses it; losing the focus (blur), a hidden tab or a pointercancel releases every key and button the engine was told about;
//  - decision 0260: the key listeners are on the desktop only, so when the browser moves the focus to another control of the page on its own (observed in headless Chrome, about once in 30 clicks: the "Monitor" button, no script call, no pointer press, no Tab) every key, an Escape that closes a menu included, is dropped until the next click: the focus goes back to the desktop (also when it fell to the page body) unless the user moved it (a pointer press on that control or outside the desktop, or a Tab, in the last second) or the control is a text field.
//  - issue #1947 (IME): a composition starts only in a focused editable element, so the main desktop is one (contenteditable="plaintext-only"). It keeps the focus itself (document.activeElement is
//    #desktop, features/page.tsv), no element is added to the page (L-106), and the composition events and the text the browser inserts are the desktop's. The text goes to the engine as text records
//    (tracker.text: one per UTF-16 code unit); the composition is replaced at each update. While a composition is open
//    the browser writes it into the desktop's DOM (its beforeinput cannot be cancelled): that text is made transparent and removed when the composition ends or the desktop loses the focus.
//    Any other text insertion (beforeinput outside a composition, paste, drop) is cancelled whether or not the engine takes input, so the desktop's DOM never keeps a text node (VISIBLE_CHECK counts one as painting).
//    With a Japanese IME on, the letter keys are the IME's: each arrives as a keydown with keyCode 229, which keyPolicy forwards with KEY_FLAG.IME, so a window that is no text field
//    still gets its letter shortcuts. The engine withholds such a key only from the window that holds the composition (ss_input.c translate_key: its text comes as text records); any other focus window gets it as a key, and types no letter from it. With the IME off the keys are forwarded as before.
//    The engine gives a composition's text to the focus window of any class (ss_input.c translate_text: each unit as WM_CHAR, a replaced or ended composition taken away with VK_BACK); a focus change leaves the old composition where it was typed.
//    A detached window's canvas is editable the same way, so its composition and inserted text come to these listeners too; detached-window.ts sends their records to that window's root (ss_input_host_detached).
import { IN, SCREEN, type RawInput } from './events.ts';
import type { InputMeta } from '../ui/latency.ts';
import { ImeComposer, keyPolicy, keyTyped, type CompositionOp } from './keymap.ts';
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
  /** A detached canvas belongs to a different document and must not restore focus automatically. */
  document?: Document;
  /** Issue #2252: true while the guest hides its cursor (its last osstate); a drag at the edge is carried on under Pointer Lock only then (the desktop's knob drag). Absent: no lock */
  guestCursorHidden?(): boolean;
  guestHasCapture?(): boolean;
  /** Issue #2252: OS files dropped on the desktop at a point of the desktop view (screen coordinates) */
  onFileDrop?(point: { x: number; y: number }, files: File[]): void;
}

type AnyListener = (e: never) => void;
// the time origin of the document is a constant: read once (a getter call per input event was a part of the page's cost)
const TIME_ORIGIN = performance.timeOrigin;
// Node.TEXT_NODE (the unit tests run without a DOM)
const TEXT_NODE = 3;

export interface DesktopInput {
  tracker: InputTracker;
  /** Issue #2252: the guest's cursor or capture state changed (osstate): the lock is asked for or given back */
  guestPointerChanged(): void;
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
  const at = (e: { clientX: number; clientY: number }): { x: number; y: number; inside: boolean } =>
    clientToScreen(e.clientX, e.clientY, opts.rect(), opts.screen?.());
  const cur = (name: string): void => {
    from = name;
  };
  // Issue #2252: a drag that reaches the edge of the desktop view goes on under Pointer Lock, but only while the guest hides its cursor (a knob drag: the engine's osstate). The browser's pointer is then
  // hidden and its motion (movementX / movementY) is no longer held at the edge, so the engine gets it as a relative motion. The lock is left when the last button is up, when the guest shows its cursor
  // again, or on pointercancel and blur. The lock is asked for on the desktop only; a refused or unsupported lock leaves the absolute path as it was
  const locked = (): boolean => !opts.document && doc.pointerLockElement === el;
  const hidden = (): boolean => opts.guestCursorHidden?.() === true;
  const wantsLock = (): boolean => !opts.document && hidden() && opts.guestHasCapture?.() === true;
  // asked once per press: a request that is pending or refused is not repeated on every move (the press's release starts a new one)
  let lockAsked = false;
  let mousePress = false;
  let detached = false;
  // the press was under the lock: if the browser releases it (Escape), motion stays relative until the guest ends the drag or the last button goes up
  let held = false;
  const carried = (): boolean => locked() || held;
  const requestLock = (): void => {
    if (lockAsked || detached || !wantsLock() || !mousePress || !tracker.buttonsDown || !opts.enabled()) return;
    if (typeof el.requestPointerLock !== 'function') return;
    lockAsked = true;
    try {
      const asked = el.requestPointerLock() as unknown;
      if (asked instanceof Promise)
        void asked.then(
          () => {
            if (locked() && (detached || !mousePress || !wantsLock() || !opts.enabled())) doc.exitPointerLock();
          },
          () => undefined,
        );
    } catch {
      /* refused: the absolute path goes on */
    }
  };
  // the part of a pixel that a relative motion is short of, kept for the next one (a slow drag on a small view would otherwise lose it)
  let fracX = 0;
  let fracY = 0;
  const resetRelativeMotion = (): void => {
    held = false;
    fracX = 0;
    fracY = 0;
  };
  const exitLock = (): void => {
    lockAsked = false;
    resetRelativeMotion();
    if (locked()) doc.exitPointerLock();
  };
  const guestPointerChanged = (): void => {
    if (wantsLock() && opts.enabled()) requestLock();
    else {
      // Unlike Escape, the guest ending the drag invalidates the anchor as soon as the browser unlocks.
      resetRelativeMotion();
      if (locked()) doc.exitPointerLock();
    }
  };
  const relativeMove = (e: PointerEvent): void => {
    const r = opts.rect();
    if (!(r.width > 0) || !(r.height > 0)) return;
    const s = opts.screen?.() ?? SCREEN;
    const dx = (e.movementX * s.width) / r.width + fracX;
    const dy = (e.movementY * s.height) / r.height + fracY;
    const ix = Math.round(dx);
    const iy = Math.round(dy);
    fracX = dx - ix;
    fracY = dy - iy;
    tracker.relative(ix, iy);
  };
  // A late grant is returned. After Escape, stay unlocked until the next press.
  const onLockChange = (): void => {
    if (locked() && (!mousePress || !tracker.buttonsDown || !wantsLock() || !opts.enabled())) doc.exitPointerLock();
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
      // a disabled engine takes no input, but a lock the press holds is given back (the press may end while the engine is stopped)
      if (!opts.enabled()) {
        exitLock();
        return;
      }
      if (e.pointerType !== 'mouse' && !e.isPrimary) return;
      cur(name);
      // the lock is a mouse's: a touch or a pen (WIN-15, out of scope) keeps the absolute path
      const mouse = e.pointerType === 'mouse';
      if (name === 'pointermove' && carried()) {
        if (mouse && (e.buttons & 7) !== 0 && wantsLock()) {
          held = true;
          relativeMove(e);
        } else exitLock();
      }
      // under the lock the event's own position is stale (the browser holds it at the edge): the engine's point is the one a button event carries
      const p = carried() ? tracker.point : at(e);
      // a press, a release or a cancelled pointer takes an open composition away before the engine sees it: the take-away is a Backspace at the caret, and the press moves the caret (issue #1947)
      if (name === 'pointercancel') {
        sendText(composer.reset(), name);
        tracker.pointerCancel();
        mousePress = false;
        exitLock();
        return;
      }
      if ((e.buttons & 7) !== tracker.buttonsDown) sendText(composer.reset(), name);
      // touch and pen report a contact as `buttons` 1 (Pointer Events), so they act as the left button
      tracker.pointer({ x: p.x, y: p.y, buttons: e.buttons });
      if (tracker.buttonsDown === 0 && mousePress) {
        mousePress = false;
        exitLock();
      }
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
    mousePress = e.pointerType === 'mouse';
    onPointer('pointerdown')(e);
    requestLock();
  };
  const onUp = (e: PointerEvent): void => {
    if (!opts.enabled()) {
      exitLock();
      return;
    }
    e.preventDefault();
    onPointer('pointerup')(e);
  };
  const onWheel = (e: WheelEvent): void => {
    if (!opts.enabled()) return;
    e.preventDefault();
    cur('wheel');
    // under the lock (or a press held under it) the event's position is the one the browser holds at the edge: the engine's point is the one the wheel goes to
    const p = carried() ? tracker.point : at(e);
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
      const d = keyPolicy(e, { sendTab: opts.sendTab?.() ?? false });
      if (d.prevent) e.preventDefault();
      if (!d.forward) return;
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
    mousePress = false;
    exitLock();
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
  // Issue #2252: an OS file dragged onto the desktop is accepted (dragover cancelled) and handed over with its guest point; the desktop's DOM takes none of it (drop is cancelled either way)
  const dragover = (e: DragEvent): void => {
    if (!opts.onFileDrop || !opts.enabled() || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const drop = (e: DragEvent): void => {
    e.preventDefault();
    if (!opts.onFileDrop || !opts.enabled() || !e.dataTransfer?.files.length) return;
    const { x, y, inside } = at(e);
    if (inside) opts.onFileDrop({ x, y }, Array.from(e.dataTransfer.files));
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
    [el, 'pointermove', onPointer('pointermove') as unknown as AnyListener],
    [el, 'pointerup', onUp as unknown as AnyListener],
    [el, 'pointercancel', onPointer('pointercancel') as unknown as AnyListener],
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
    [el, 'dragover', dragover as unknown as AnyListener],
    [el, 'drop', drop as unknown as AnyListener],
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
    doc.addEventListener('pointerlockchange', onLockChange);
  }
  doc.addEventListener('visibilitychange', onVisibility);
  return {
    tracker,
    guestPointerChanged,
    detach() {
      detached = true;
      mousePress = false;
      exitLock();
      for (const [target, t, f, o] of added) target.removeEventListener(t, f as EventListener, o);
      win.removeEventListener('blur', release);
      el.removeEventListener('focusout', onDesktopFocusOut);
      doc.removeEventListener('pointerdown', notePress, true);
      doc.removeEventListener('keydown', noteTab, true);
      doc.removeEventListener('pointerlockchange', onLockChange);
      doc.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
