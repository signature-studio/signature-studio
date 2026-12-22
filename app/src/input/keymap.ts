// KeyboardEvent.code -> the virtual-key code, scan code and extended flag the engine's ss_g3_key(kind, vk, scan, extended) takes (lift/runtime/ss_input.h; decision 0141).
// `code` is the PHYSICAL key (MDN KeyboardEvent.code: "isn't altered by keyboard layout or the state of the modifier keys"), so the table is the US layout of S-us-layout (decision 0136): the
// virtual key and the scan code are the physical key's. The character a key prints is `key` (keyTyped): the page sends it with the key-down, and the engine's TranslateMessage makes WM_CHAR from it;
// a key that sends none gets the character of the US layout from the virtual key and the shift state (ss_input.c vk_to_char), except an IME key (a dead key too), which types no letter, digit or symbol (its text comes as text records);
// Space, Enter, Escape and Backspace keep theirs (ss_input.c ss_input_translate).
// Scan codes are set 1 make codes (the same table as scan_of_vk in ss_input.c, which fills the scan in when the page sends 0). Extended keys (lParam bit 24) are those of Learn WM_KEYDOWN:
// "the right-hand ALT and CTRL keys ...; the INS, DEL, HOME, END, PAGE UP, PAGE DOWN, and arrow keys in the clusters to the left of the numeric keypad; and the divide (/) and ENTER keys in the numeric keypad".
// Left / right modifiers are sent as VK_LSHIFT ... VK_RMENU: the engine keeps GetKeyState of the generic code in step and puts the generic code in the message (ss_input.c translate_key).
import { TEXT_OP, type TextOp } from './events.ts';

export interface KeyInfo {
  vk: number;
  scan: number;
  ext: boolean;
}

const t: Record<string, KeyInfo> = {};
const add = (code: string, vk: number, scan: number, ext = false): void => {
  t[code] = { vk, scan, ext };
};

for (let i = 0; i < 26; i++) add(`Key${String.fromCharCode(0x41 + i)}`, 0x41 + i, 0);
const LETTER_SCAN: Record<string, number> = {
  Q: 0x10,
  W: 0x11,
  E: 0x12,
  R: 0x13,
  T: 0x14,
  Y: 0x15,
  U: 0x16,
  I: 0x17,
  O: 0x18,
  P: 0x19,
  A: 0x1e,
  S: 0x1f,
  D: 0x20,
  F: 0x21,
  G: 0x22,
  H: 0x23,
  J: 0x24,
  K: 0x25,
  L: 0x26,
  Z: 0x2c,
  X: 0x2d,
  C: 0x2e,
  V: 0x2f,
  B: 0x30,
  N: 0x31,
  M: 0x32,
};
for (const [ch, sc] of Object.entries(LETTER_SCAN)) (t[`Key${ch}`] as KeyInfo).scan = sc;
for (let d = 1; d <= 9; d++) add(`Digit${d}`, 0x30 + d, 0x01 + d);
add('Digit0', 0x30, 0x0b);
for (let f = 1; f <= 10; f++) add(`F${f}`, 0x6f + f, 0x3a + f);
add('F11', 0x7a, 0x57);
add('F12', 0x7b, 0x58);
add('Escape', 0x1b, 0x01);
add('Minus', 0xbd, 0x0c);
add('Equal', 0xbb, 0x0d);
add('Backspace', 0x08, 0x0e);
add('Tab', 0x09, 0x0f);
add('BracketLeft', 0xdb, 0x1a);
add('BracketRight', 0xdd, 0x1b);
add('Enter', 0x0d, 0x1c);
add('ControlLeft', 0xa2, 0x1d);
add('Semicolon', 0xba, 0x27);
add('Quote', 0xde, 0x28);
add('Backquote', 0xc0, 0x29);
add('ShiftLeft', 0xa0, 0x2a);
add('Backslash', 0xdc, 0x2b);
add('Comma', 0xbc, 0x33);
add('Period', 0xbe, 0x34);
add('Slash', 0xbf, 0x35);
add('ShiftRight', 0xa1, 0x36);
add('AltLeft', 0xa4, 0x38);
add('Space', 0x20, 0x39);
add('CapsLock', 0x14, 0x3a);
add('NumLock', 0x90, 0x45);
add('ScrollLock', 0x91, 0x46);
add('IntlBackslash', 0xe2, 0x56);
// the keys of a JIS keyboard that a US table has none of (the Japanese 106-key scan codes; the virtual keys of Learn "Virtual-Key Codes": VK_OEM_102, VK_OEM_5, VK_CONVERT, VK_NONCONVERT, VK_KANA)
add('IntlRo', 0xe2, 0x73);
add('IntlYen', 0xdc, 0x7d);
add('Convert', 0x1c, 0x79);
add('NonConvert', 0x1d, 0x7b);
add('KanaMode', 0x15, 0x70);
// the numeric keypad with NumLock on (S-numlock-on)
add('Numpad7', 0x67, 0x47);
add('Numpad8', 0x68, 0x48);
add('Numpad9', 0x69, 0x49);
add('NumpadSubtract', 0x6d, 0x4a);
add('Numpad4', 0x64, 0x4b);
add('Numpad5', 0x65, 0x4c);
add('Numpad6', 0x66, 0x4d);
add('NumpadAdd', 0x6b, 0x4e);
add('Numpad1', 0x61, 0x4f);
add('Numpad2', 0x62, 0x50);
add('Numpad3', 0x63, 0x51);
add('Numpad0', 0x60, 0x52);
add('NumpadDecimal', 0x6e, 0x53);
add('NumpadMultiply', 0x6a, 0x37);
// extended keys
add('NumpadEnter', 0x0d, 0x1c, true);
add('ControlRight', 0xa3, 0x1d, true);
add('NumpadDivide', 0x6f, 0x35, true);
add('AltRight', 0xa5, 0x38, true);
add('PrintScreen', 0x2c, 0x37, true);
add('Home', 0x24, 0x47, true);
add('ArrowUp', 0x26, 0x48, true);
add('PageUp', 0x21, 0x49, true);
add('ArrowLeft', 0x25, 0x4b, true);
add('ArrowRight', 0x27, 0x4d, true);
add('End', 0x23, 0x4f, true);
add('ArrowDown', 0x28, 0x50, true);
add('PageDown', 0x22, 0x51, true);
add('Insert', 0x2d, 0x52, true);
add('Delete', 0x2e, 0x53, true);
add('ContextMenu', 0x5d, 0x5d, true);
add('Pause', 0x13, 0x45);

export const KEY_TABLE: Readonly<Record<string, KeyInfo>> = t;

export function keyInfo(code: string): KeyInfo | null {
  return Object.prototype.hasOwnProperty.call(KEY_TABLE, code) ? (KEY_TABLE[code] as KeyInfo) : null;
}

export interface KeyEventLike {
  code: string;
  key?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  getModifierState?: (name: string) => boolean;
}
export interface KeyDecision {
  /** the key goes to the engine */
  forward: boolean;
  /** the browser's own action for it is suppressed (preventDefault) */
  prevent: boolean;
  why: string;
  /** the key was taken by an IME composition (KEY_FLAG.IME): the engine gives it to no window that holds the composition (its text comes as text records) */
  ime?: boolean;
}

/**
 * The `ext` word of a key record (lift/runtime/ss_input.h ss_input_host_key): bit 0 the extended key, bit 1 a key an IME took (issue #1947), bit 2 CapsLock on, bit 3 NumLock on
 * (valid when bit 4 LOCKS is set: the page knows the lock state of the event), bits 8-23 the UTF-16 code unit the key types (KEY_UNIT_SHIFT, keyTyped).
 */
export const KEY_FLAG = { EXT: 1, IME: 2, CAPS: 4, NUM: 8, LOCKS: 16 } as const;
export const KEY_UNIT_SHIFT = 8;

/** what a key event types beyond its key: `unit` the UTF-16 code unit the key prints (0 = none), `locks` the CapsLock and NumLock state (null = not known) */
export interface KeyTyped {
  unit: number;
  locks: { caps: boolean; num: boolean } | null;
}
export const NO_TYPED: KeyTyped = { unit: 0, locks: null };

/**
 * The facts of a key event that the engine's WM_CHAR and lock state need (ss_input.c translate_key, ss_input_translate):
 *  - unit: on a key-down, the character the key prints (KeyboardEvent.key of one code unit: a letter, a digit of the keypad with NumLock on, a symbol of a JIS layout, Space).
 *    A key with Ctrl, Alt or Meta prints none here (the engine makes the control character from its own state) unless AltGr is on, nor does an IME key (its text comes as text records), a control character or a surrogate.
 *    Known limit: a key record carries one UTF-16 code unit, so a character outside the BMP (a `key` of two code units) prints none here and is not typed;
 *  - locks: the CapsLock and NumLock state of the page (getModifierState), so the engine's toggles follow the page's keyboard.
 */
export function keyTyped(e: KeyEventLike, down: boolean, ime: boolean): KeyTyped {
  const code = e.key?.length === 1 ? e.key.charCodeAt(0) : 0;
  const printable = code >= 0x20 && code !== 0x7f && (code < 0xd800 || code > 0xdfff);
  // AltGr types the character of its layout; Windows reports it as Ctrl+Alt, so with AltGraph on the Ctrl, Alt and Meta state is not a chord
  const altGraph = typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
  const chord = (e.ctrlKey || e.altKey || e.metaKey) && !altGraph;
  const unit = down && !ime && !chord && printable ? code : 0;
  const locks =
    typeof e.getModifierState === 'function'
      ? { caps: e.getModifierState('CapsLock'), num: e.getModifierState('NumLock') }
      : null;
  return { unit, locks };
}

/**
 * What the desktop does with a key while it has the focus.
 *  - not forwarded and not suppressed (the browser keeps them): Tab (unless `sendTab`), Ctrl+W (and Cmd+W). Tab is how the keyboard leaves the desktop; Ctrl+W closes the tab (a page cannot stop it anyway).
 *  - F5 is the engine's (FL: show / hide the Playlist; Learn WM_KEYDOWN: a key message goes to the window with the focus): it is forwarded and the browser's reload is suppressed, like every other key of the table. Neither Chromium's reserved list (kReservedCommandIds) nor Firefox's `reserved="true"` keys contain F5, so a page may cancel it.
 *  - not forwarded: the Meta keys (the OS takes them), a code the table does not know.
 *  - a key an IME took (keyCode 229 / isComposing; its `code` is still the physical key) is forwarded with KEY_FLAG.IME and its browser action left alone (the IME owns it). A Japanese IME turns the letters of
 *    the desktop into such keys, so the engine must still get them: the engine withholds such a key from the window that holds the composition (its text comes as text records, ss_input.c translate_key);
 *    every other window gets it as a key, and no letter, digit or symbol of it is typed (ss_input.c ss_input_translate).
 *    Enter, Space, Escape and the arrows that confirm or cancel a composition carry keyCode 229 too: while no composition is open they reach the focus window as keys, so its default button or its Enter action can run,
 *    and Space, Enter, Escape and Backspace keep their characters there.
 *    This is a deliberate trade-off: a key that confirms a composition the engine has not seen yet (the first key of a composition comes before compositionstart) is a key in the focus window.
 *  - a dead key (key 'Dead', the accent key of a DE or FR layout) is an IME key too: the browser composes its accent (compositionstart, or insertText), so its action is left alone.
 *    Its code is the physical key, whose US character the engine would otherwise type (ss_input.c vk_to_char), e.g. '=' for the DE accent key.
 *  - every other key is forwarded and its browser action suppressed (space and arrows scroll, Backspace, Ctrl+S, Ctrl+P, Ctrl+V, F1, ...), only while the desktop has the focus (the caller attaches this to the desktop element).
 *    Ctrl+V is one of them (Issue #1482): no paste event comes, the engine's GetClipboardData reads the clipboard through the Clipboard API (app/src/engine/clipboard.ts).
 */
export function keyPolicy(e: KeyEventLike, opts: { sendTab?: boolean } = {}): KeyDecision {
  const ime = e.isComposing === true || e.keyCode === 229;
  if (e.code === 'Tab' && !opts.sendTab) return { forward: false, prevent: false, why: 'tab-leaves-the-desktop' };
  if (e.code === 'KeyW' && (e.ctrlKey || e.metaKey)) return { forward: false, prevent: false, why: 'close-tab' };
  if (e.code === 'MetaLeft' || e.code === 'MetaRight') return { forward: false, prevent: false, why: 'meta' };
  if (!keyInfo(e.code)) return { forward: false, prevent: false, why: 'unknown-code' };
  if (e.key === 'Dead') return { forward: true, prevent: false, why: 'dead-key', ime: true };
  if (ime) return { forward: true, prevent: false, why: 'ime', ime: true };
  return { forward: true, prevent: true, why: 'forward' };
}

/**
 * The text the page sends for an IME composition and for text that is typed without a key of the table (issue #1947). The strings are JavaScript strings, which are
 * UTF-16: utf16Units() gives the code units the engine takes, a surrogate pair stays two units.
 *  - compose: the composition string now (it replaces the one shown before; '' clears it);
 *  - commit: text that stays (the result of a composition, or inserted text);
 *  - cancel: the composition is dropped, nothing stays.
 */
export type CompositionOp = { k: 'compose'; text: string } | { k: 'commit'; text: string } | { k: 'cancel' };

/** the code units (UTF-16) of a string, in order: the form the engine's input takes; a character outside the BMP is two units */
export function utf16Units(text: string): number[] {
  return Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
}

/**
 * The text records of one operation (events.ts TextRaw, without its kind): one per UTF-16 code unit, `first` on the first one, which makes the engine take the
 * composition shown before away. A composition that becomes '' is a cancel (one record with no unit).
 */
export function textRecords(op: CompositionOp): { op: TextOp; unit: number; first: boolean }[] {
  if (op.k === 'cancel') return [{ op: TEXT_OP.CANCEL, unit: 0, first: true }];
  const units = utf16Units(op.text);
  if (units.length === 0) return op.k === 'compose' ? [{ op: TEXT_OP.CANCEL, unit: 0, first: true }] : [];
  const kind = op.k === 'compose' ? TEXT_OP.COMPOSE : TEXT_OP.COMMIT;
  return units.map((unit, i) => ({ op: kind, unit, first: i === 0 }));
}

/** the InputEvent inputTypes that carry inserted text (ImeComposer.insert) */
const COMMIT_INPUT_TYPES = new Set(['insertText', 'insertCompositionText', 'insertFromComposition']);

/**
 * Turns the DOM composition and beforeinput facts into CompositionOps without a duplicate (issue #1947). The composition events are the authority for a composition: the
 * beforeinput of a composition (insertCompositionText, insertFromComposition) is not used, and neither is an insertText while a composition is open. A text
 * committed with compositionend is not sent a second time when the browser then reports it as an insertText of the same string. A key the policy forwarded
 * (noteKey) starts a new fact: the browser's text for it is the engine's (its TranslateMessage makes the WM_CHAR), so the pending duplicate guard is dropped.
 * The state depends on the browser's compositionend: a composition that the browser never ends keeps `composing` set, so insert() takes no commit until the next compositionend.
 * Browsers end a composition on blur, and pointer.ts (release) takes it away on the engine's side at the same time.
 */
export class ImeComposer {
  private composing = false;
  private shown = '';
  private endedWith: string | null = null;
  /** reset() took the open composition away: the browser keeps the composition open, so its text is not sent until its compositionend */
  private discarded = false;

  /** a composition is open: compositionstart (or an update) was seen and no compositionend has come yet */
  get isComposing(): boolean {
    return this.composing;
  }

  /** compositionstart */
  start(): CompositionOp[] {
    this.composing = true;
    this.shown = '';
    this.endedWith = null;
    this.discarded = false;
    return [];
  }

  /** compositionupdate: `data` is the whole composition string now; an empty one takes the composition away (one cancel, the same record compositionend('') would make) */
  update(data: string): CompositionOp[] {
    this.composing = true;
    if (this.discarded || data === this.shown) return [];
    this.shown = data;
    return [data === '' ? { k: 'cancel' } : { k: 'compose', text: data }];
  }

  /** compositionend: `data` is the text the composition ends with ('' = cancelled); a discarded composition ends with nothing sent, and so does a cancel that update('') already sent */
  end(data: string): CompositionOp[] {
    const shownBefore = this.shown;
    const wasDiscarded = this.discarded;
    this.composing = false;
    this.discarded = false;
    this.shown = '';
    if (wasDiscarded) {
      // the browser may still report the discarded text as an insertion after this compositionend: the duplicate guard drops that one report
      this.endedWith = data;
      return [];
    }
    if (data === '') {
      this.endedWith = null;
      return shownBefore !== '' ? [{ k: 'cancel' }] : [];
    }
    this.endedWith = data;
    return [{ k: 'commit', text: data }];
  }

  /**
   * beforeinput (`inputType` is the InputEvent's): an insertion outside a composition is a commit. A commit the browser makes without composition events (an IME's text
   * through Input.insertText) may be labelled insertCompositionText or insertFromComposition, so those count too; a composition's own beforeinput while one is open is left to its events
   */
  insert(data: string, inputType: string): CompositionOp[] {
    if (!COMMIT_INPUT_TYPES.has(inputType) || this.composing || data === '') return [];
    if (this.endedWith !== null) {
      const dup = this.endedWith === data;
      this.endedWith = null;
      if (dup) return [];
    }
    return [{ k: 'commit', text: data }];
  }

  /** a keydown the page handles as a key (forwarded or not): the duplicate guard of the last composition is no longer valid */
  noteKey(): void {
    this.endedWith = null;
  }

  /**
   * A press, a release, a pointercancel or the loss of the focus takes an open composition away: it is cancelled in the engine, and the browser's text for it is not
   * sent again (the browser still has the composition open until its compositionend, so `composing` stays set)
   */
  reset(): CompositionOp[] {
    const take = this.composing && !this.discarded;
    this.discarded = this.composing;
    this.shown = '';
    this.endedWith = null;
    return take ? [{ k: 'cancel' }] : [];
  }
}
