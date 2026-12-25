import { describe, expect, it } from 'vitest';
import { IN, TEXT_OP, type RawInput } from '../../src/input/events.ts';
import {
  ImeComposer,
  KEY_FLAG,
  KEY_UNIT_SHIFT,
  type KeyEventLike,
  keyInfo,
  keyPolicy,
  KEY_TABLE,
  type KeyTyped,
  keyTyped,
  textRecords,
  utf16Units,
} from '../../src/input/keymap.ts';
import { InputTracker } from '../../src/input/tracker.ts';

const ev = (
  code: string,
  o: Partial<{
    key: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    isComposing: boolean;
    keyCode: number;
  }> = {},
) => ({ code, key: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...o });
/** a key with no character and no lock state, whose key value is `key` */
const plain = (key: string): KeyTyped => ({ unit: 0, locks: null, key });

describe('KeyboardEvent.code -> virtual key, scan code, extended flag', () => {
  it('letters: the virtual key is the capital letter, the scan codes are the US set-1 make codes', () => {
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')
      expect(keyInfo(`Key${ch}`, ch.toLowerCase())?.vk).toBe(ch.charCodeAt(0));
    expect(keyInfo('KeyQ', 'q')).toEqual({ vk: 0x51, scan: 0x10, ext: false });
    expect(keyInfo('KeyA', 'a')).toEqual({ vk: 0x41, scan: 0x1e, ext: false });
    expect(keyInfo('KeyZ', 'z')).toEqual({ vk: 0x5a, scan: 0x2c, ext: false });
    expect(keyInfo('KeyM', 'm')).toEqual({ vk: 0x4d, scan: 0x32, ext: false });
  });
  it('digits and function keys', () => {
    expect(keyInfo('Digit1', '1')).toEqual({ vk: 0x31, scan: 0x02, ext: false });
    expect(keyInfo('Digit9', '9')).toEqual({ vk: 0x39, scan: 0x0a, ext: false });
    expect(keyInfo('Digit0', '0')).toEqual({ vk: 0x30, scan: 0x0b, ext: false });
    expect(keyInfo('F1', 'F1')).toEqual({ vk: 0x70, scan: 0x3b, ext: false });
    expect(keyInfo('F10', 'F10')).toEqual({ vk: 0x79, scan: 0x44, ext: false });
    expect(keyInfo('F11', 'F11')).toEqual({ vk: 0x7a, scan: 0x57, ext: false });
    expect(keyInfo('F12', 'F12')).toEqual({ vk: 0x7b, scan: 0x58, ext: false });
  });
  it('Escape, Enter, Space (the keys of the G3 measurement: decision 0136 sent Space 0x20 / 0x390001 and Enter 0xd / 0x1c0001)', () => {
    expect(keyInfo('Escape', 'Escape')).toEqual({ vk: 0x1b, scan: 0x01, ext: false });
    expect(keyInfo('Enter', 'Enter')).toEqual({ vk: 0x0d, scan: 0x1c, ext: false });
    expect(keyInfo('Space', ' ')).toEqual({ vk: 0x20, scan: 0x39, ext: false });
  });
  it('modifiers are sent as the left / right virtual keys; the right Ctrl and Alt are extended', () => {
    expect(keyInfo('ShiftLeft', 'Shift')).toEqual({ vk: 0xa0, scan: 0x2a, ext: false });
    expect(keyInfo('ShiftRight', 'Shift')).toEqual({ vk: 0xa1, scan: 0x36, ext: false });
    expect(keyInfo('ControlLeft', 'Control')).toEqual({ vk: 0xa2, scan: 0x1d, ext: false });
    expect(keyInfo('ControlRight', 'Control')).toEqual({ vk: 0xa3, scan: 0x1d, ext: true });
    expect(keyInfo('AltLeft', 'Alt')).toEqual({ vk: 0xa4, scan: 0x38, ext: false });
    expect(keyInfo('AltRight', 'Alt')).toEqual({ vk: 0xa5, scan: 0x38, ext: true });
  });
  it('the extended keys of Learn WM_KEYDOWN: Ins, Del, Home, End, PgUp, PgDn, the arrows, keypad / and Enter', () => {
    const ext = [
      'Insert',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'NumpadDivide',
      'NumpadEnter',
      'ControlRight',
      'AltRight',
    ];
    for (const c of ext) expect(keyInfo(c, c)?.ext, c).toBe(true);
    for (const c of ['Enter', 'Numpad0', 'Numpad7', 'NumpadAdd', 'Space', 'ControlLeft'])
      expect(keyInfo(c, c)?.ext, c).toBe(false);
    expect(keyInfo('ArrowLeft', 'ArrowLeft')).toEqual({ vk: 0x25, scan: 0x4b, ext: true });
    expect(keyInfo('NumpadEnter', 'Enter')).toEqual({ vk: 0x0d, scan: 0x1c, ext: true });
  });
  it('punctuation (US layout) and the keypad with NumLock on', () => {
    expect(keyInfo('Semicolon', ';')?.vk).toBe(0xba);
    expect(keyInfo('Equal', '=')?.vk).toBe(0xbb);
    expect(keyInfo('Comma', ',')?.vk).toBe(0xbc);
    expect(keyInfo('Minus', '-')?.vk).toBe(0xbd);
    expect(keyInfo('Period', '.')?.vk).toBe(0xbe);
    expect(keyInfo('Slash', '/')?.vk).toBe(0xbf);
    expect(keyInfo('Backquote', '`')?.vk).toBe(0xc0);
    expect(keyInfo('BracketLeft', '[')?.vk).toBe(0xdb);
    expect(keyInfo('Backslash', '\\')?.vk).toBe(0xdc);
    expect(keyInfo('BracketRight', ']')?.vk).toBe(0xdd);
    expect(keyInfo('Quote', "'")?.vk).toBe(0xde);
    expect(keyInfo('Numpad0', '0')?.vk).toBe(0x60);
    expect(keyInfo('Numpad9', '9')?.vk).toBe(0x69);
    expect(keyInfo('NumpadMultiply', '*')?.vk).toBe(0x6a);
    expect(keyInfo('NumpadDecimal', '.')?.vk).toBe(0x6e);
  });
  it('no two codes share a virtual key and a scan code unless one is the extended / keypad twin', () => {
    const seen = new Map<string, string>();
    for (const [code, k] of Object.entries(KEY_TABLE)) {
      const id = `${k.vk}/${k.scan}/${k.ext}`;
      expect(seen.get(id), `${code} and ${seen.get(id)}`).toBeUndefined();
      seen.set(id, code);
      expect(k.vk).toBeGreaterThan(0);
      expect(k.vk).toBeLessThan(256);
      expect(k.scan).toBeGreaterThan(0);
      expect(k.scan).toBeLessThan(0x80);
    }
  });
  it('an unknown or inherited name has no entry (prototype properties are not keys)', () => {
    expect(keyInfo('Nope', 'a')).toBeNull();
    expect(keyInfo('constructor', 'a')).toBeNull();
    expect(keyInfo('__proto__', 'a')).toBeNull();
  });
  it('the keys of a JIS keyboard: ろ, ¥, 変換, 無変換 and カタカナ/ひらがな', () => {
    expect(keyInfo('IntlRo', 'ろ')).toEqual({ vk: 0xe2, scan: 0x73, ext: false });
    expect(keyInfo('IntlYen', '¥')).toEqual({ vk: 0xe8, scan: 0x7d, ext: false }); // a spare VK: VK_OEM_5 is the US backslash's
    expect(keyInfo('Convert', 'Convert')).toEqual({ vk: 0x1c, scan: 0x79, ext: false });
    expect(keyInfo('NonConvert', 'NonConvert')).toEqual({ vk: 0x1d, scan: 0x7b, ext: false });
    expect(keyInfo('KanaMode', 'KanaMode')).toEqual({ vk: 0x15, scan: 0x70, ext: false });
  });
});

describe('the character a key prints (keyTyped): the engine makes WM_CHAR from it', () => {
  const typed = (o: Partial<Parameters<typeof keyTyped>[0]>) => ({ ...ev('KeyA'), ...o });
  it('a key-down types the one code unit its key prints: a letter, a JIS symbol (Shift+2 is the quotation mark), a space', () => {
    expect(keyTyped(typed({ key: 'a' }), true, false).unit).toBe(0x61);
    expect(keyTyped(typed({ code: 'Digit2', key: '"', shiftKey: true }), true, false).unit).toBe(0x22);
    expect(keyTyped(typed({ code: 'IntlYen', key: '¥' }), true, false).unit).toBe(0xa5);
    expect(keyTyped(typed({ code: 'Space', key: ' ' }), true, false).unit).toBe(0x20);
  });
  it('the keypad types its digit with NumLock on, and nothing with it off (the key is then a name, like End)', () => {
    expect(keyTyped(typed({ code: 'Numpad1', key: '1' }), true, false).unit).toBe(0x31);
    expect(keyTyped(typed({ code: 'Numpad1', key: 'End' }), true, false).unit).toBe(0);
  });
  it('a key that types nothing has unit 0: a name (Enter, ArrowLeft), a dead key, a key-up, an IME key', () => {
    expect(keyTyped(typed({ code: 'Enter', key: 'Enter' }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: 'Dead' }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: 'a' }), false, false).unit).toBe(0);
    expect(keyTyped(typed({ key: 'a', keyCode: 229 }), true, true).unit).toBe(0);
  });
  it('Ctrl, Alt and Meta keys type nothing (the control character comes from the engine), and so do a control character and a surrogate', () => {
    expect(keyTyped(typed({ key: 'c', ctrlKey: true }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: 'q', altKey: true }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: 'w', metaKey: true }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: '\u0001' }), true, false).unit).toBe(0);
    expect(keyTyped(typed({ key: '\ud842' }), true, false).unit).toBe(0);
  });
  it('AltGr types the character of its layout (Windows reports it as Ctrl+Alt with AltGraph on); a Ctrl+Alt chord without AltGraph still types nothing', () => {
    const altGr = { key: '@', ctrlKey: true, altKey: true, getModifierState: (n: string) => n === 'AltGraph' };
    const chord = { key: 'q', ctrlKey: true, altKey: true, getModifierState: () => false };
    expect(keyTyped(typed(altGr), true, false).unit).toBe(0x40);
    expect(keyTyped(typed(chord), true, false).unit).toBe(0);
  });
  it('the lock state of the page (getModifierState) is the lock state of the event; null when the event has none', () => {
    const on = { getModifierState: (n: string) => n === 'CapsLock' };
    expect(keyTyped(typed({ ...on }), true, false).locks).toEqual({ caps: true, num: false });
    expect(keyTyped(typed({}), true, false).locks).toBeNull();
  });
  it("the flag bits of the ext word are the engine's (ss_input.h SS_IN_KEY_*)", () => {
    expect(KEY_FLAG).toEqual({ EXT: 1, IME: 2, CAPS: 4, NUM: 8, LOCKS: 16 });
  });
});

describe('the characters of a JIS, a DE and an AZERTY keyboard (WEB-12): the page key types, and the virtual key of a letter or a digit is the one its key names', () => {
  type Mods = { shift?: boolean; altGr?: boolean };
  type Row = [code: string, key: string, mods: Mods, typed: string];
  const press = (code: string, key: string, o: Mods = {}): KeyEventLike => ({
    code,
    key,
    ctrlKey: o.altGr === true,
    altKey: o.altGr === true,
    shiftKey: o.shift === true,
    metaKey: false,
    getModifierState: (n: string) => n === 'AltGraph' && o.altGr === true,
  });
  // what the engine gets for a key-down: the virtual key of the physical code, and the character it makes (translate_key keeps the unit, ss_input_translate makes WM_CHAR of it)
  const sent = (e: KeyEventLike): { vk: number | undefined; typed: string } => {
    const got: RawInput[] = [];
    new InputTracker((r) => got.push(r)).keyDown(e.code, false, keyTyped(e, true, false));
    const r = got[0] as Extract<RawInput, { k: 'key' }>;
    return { vk: r.vk, typed: String.fromCharCode((r.ext >>> KEY_UNIT_SHIFT) & 0xffff) };
  };
  const JIS: Row[] = [
    ['Digit2', '2', {}, '2'],
    ['Digit2', '"', { shift: true }, '"'],
    ['Minus', '-', {}, '-'],
    ['Minus', '=', { shift: true }, '='],
    ['Equal', '^', {}, '^'],
    ['Equal', '~', { shift: true }, '~'],
    ['IntlYen', '¥', {}, '¥'],
    ['IntlYen', '|', { shift: true }, '|'],
    ['BracketLeft', '@', {}, '@'],
    ['BracketLeft', '`', { shift: true }, '`'],
    ['BracketRight', '[', {}, '['],
    ['BracketRight', '{', { shift: true }, '{'],
    ['Quote', ':', {}, ':'],
    ['Quote', '*', { shift: true }, '*'],
    ['Backslash', ']', {}, ']'],
    ['Backslash', '}', { shift: true }, '}'],
    ['Semicolon', ';', {}, ';'],
    ['Semicolon', '+', { shift: true }, '+'],
    ['IntlRo', 'ろ', {}, 'ろ'],
    ['IntlRo', '_', { shift: true }, '_'],
    ['Slash', '/', {}, '/'],
    ['Slash', '?', { shift: true }, '?'],
  ];
  const DE: Row[] = [
    ['KeyY', 'z', {}, 'z'],
    ['KeyZ', 'y', {}, 'y'],
    ['Digit2', '"', { shift: true }, '"'],
    ['Digit3', '§', { shift: true }, '§'],
    ['Minus', 'ß', {}, 'ß'],
    ['Minus', '?', { shift: true }, '?'],
    ['BracketLeft', 'ü', {}, 'ü'],
    ['BracketLeft', 'Ü', { shift: true }, 'Ü'],
    ['BracketRight', '+', {}, '+'],
    ['BracketRight', '*', { shift: true }, '*'],
    ['Semicolon', 'ö', {}, 'ö'],
    ['Semicolon', 'Ö', { shift: true }, 'Ö'],
    ['Quote', 'ä', {}, 'ä'],
    ['Quote', 'Ä', { shift: true }, 'Ä'],
    ['Backslash', '#', {}, '#'],
    ['IntlBackslash', '<', {}, '<'],
    ['IntlBackslash', '>', { shift: true }, '>'],
    ['Comma', ',', {}, ','],
    ['Comma', ';', { shift: true }, ';'],
    ['KeyQ', '@', { altGr: true }, '@'],
    ['KeyE', '€', { altGr: true }, '€'],
    ['Digit7', '{', { altGr: true }, '{'],
    ['Digit8', '[', { altGr: true }, '['],
  ];
  const AZERTY: Row[] = [
    ['KeyQ', 'a', {}, 'a'],
    ['KeyQ', 'A', { shift: true }, 'A'],
    ['KeyZ', 'w', {}, 'w'],
    ['Semicolon', 'm', {}, 'm'],
    ['KeyM', ',', {}, ','],
    ['Comma', ';', {}, ';'],
    ['Digit1', '&', {}, '&'],
    ['Digit1', '1', { shift: true }, '1'],
    ['Digit2', 'é', {}, 'é'],
    ['Digit2', '2', { shift: true }, '2'],
    ['Digit3', '"', {}, '"'],
    ['Digit3', '3', { shift: true }, '3'],
  ];
  it('a JIS keyboard: each key types the character its key value says (BracketLeft is @ there, [ on a US keyboard), and keeps its virtual key', () => {
    for (const [code, key, o, want] of JIS)
      expect(sent(press(code, key, o)), `${code} ${key}`).toEqual({ vk: keyInfo(code, key)?.vk, typed: want });
  });
  it('a DE keyboard: the umlauts, ß, § and the AltGr characters (@, €, {, [) are typed, each with the virtual key its key names', () => {
    for (const [code, key, o, want] of DE)
      expect(sent(press(code, key, o)), `${code} ${key}`).toEqual({ vk: keyInfo(code, key)?.vk, typed: want });
  });
  it('an AZERTY keyboard: A, W and M sit at the physical Q, Z and ; positions, and the top row types & é " on its first layer and the digits on the Shift layer', () => {
    for (const [code, key, o, want] of AZERTY)
      expect(sent(press(code, key, o)), `${code} ${key}`).toEqual({ vk: keyInfo(code, key)?.vk, typed: want });
  });
  it('the same physical key types the character of the layout the page reports', () => {
    expect(sent(press('BracketLeft', '[')).typed).toBe('[');
    expect(sent(press('BracketLeft', '@')).typed).toBe('@');
    expect(sent(press('KeyY', 'y')).typed).toBe('y');
    expect(sent(press('KeyY', 'z')).typed).toBe('z');
  });
  it('a letter position names its letter whatever its physical key is: DE Z (the physical Y) is VK_Z, AZERTY A (the physical Q) is VK_A; AZERTY M is on the physical ; and keeps its VK_OEM_1', () => {
    expect(sent(press('KeyY', 'z'))).toEqual({ vk: 0x5a, typed: 'z' });
    expect(sent(press('KeyQ', 'a'))).toEqual({ vk: 0x41, typed: 'a' });
    expect(sent(press('Semicolon', 'm'))).toEqual({ vk: 0xba, typed: 'm' });
  });
  it('Shift and digits: on a US keyboard Shift+1 types ! with VK_1, and on DE Shift+2 types " with VK_2 (the digit keys keep their digit keys)', () => {
    expect(sent(press('Digit1', '!', { shift: true }))).toEqual({ vk: 0x31, typed: '!' });
    expect(sent(press('Digit2', '"', { shift: true }))).toEqual({ vk: 0x32, typed: '"' });
  });
  it('AltGr: the characters of the layout (@ on DE Q, € on DE E) are typed; the letter position names no letter, so it takes its spare virtual key, and nothing else changes', () => {
    expect(sent(press('KeyQ', '@', { altGr: true }))).toEqual({ vk: keyInfo('KeyQ', '@')?.vk, typed: '@' });
    expect(sent(press('KeyE', '€', { altGr: true }))).toEqual({ vk: keyInfo('KeyE', '€')?.vk, typed: '€' });
    expect(keyInfo('KeyQ', '@')?.vk).not.toBe(0x51);
  });
  it('a Ctrl chord keeps the virtual key of the letter it names (Ctrl+Z on DE is VK_Z, Ctrl+A on AZERTY is VK_A) and types nothing: the engine makes the control character', () => {
    const chord = (code: string, key: string): KeyEventLike => ({ ...press(code, key), ctrlKey: true });
    expect(sent(chord('KeyY', 'z'))).toEqual({ vk: 0x5a, typed: '\u0000' });
    expect(sent(chord('KeyQ', 'a'))).toEqual({ vk: 0x41, typed: '\u0000' });
  });
  it('a Russian layout keeps the physical virtual keys: Ctrl+C (the key that types с) is VK_C and Ctrl+Z (the key that types я) is VK_Z, so the shortcuts still match', () => {
    const chord = (code: string, key: string): KeyEventLike => ({ ...press(code, key), ctrlKey: true });
    expect(sent(chord('KeyC', 'с'))).toEqual({ vk: 0x43, typed: '\u0000' });
    expect(sent(chord('KeyZ', 'я'))).toEqual({ vk: 0x5a, typed: '\u0000' });
  });
  it('the character a dead key composes (DE: the accent key, then e, gives é): the dead key types none, the commit of the composition is one WM_CHAR of é', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    const dead = press('Equal', 'Dead');
    const d = keyPolicy(dead);
    t.keyDown('Equal', d.ime === true, keyTyped(dead, true, d.ime === true));
    const c = new ImeComposer();
    c.start();
    for (const op of c.end('é')) t.text(op);
    expect(got).toEqual([
      { k: 'key', kind: IN.KDOWN, vk: 0xbb, scan: 0x0d, ext: KEY_FLAG.IME | KEY_FLAG.LOCKS },
      { k: 'text', kind: IN.TEXT, op: TEXT_OP.COMMIT, unit: 0xe9, first: true },
    ]);
  });
  it('the keys of one layout name distinct virtual keys (no two codes share one, so a release cannot clear another key), and a key keeps its virtual key whatever its shift state', () => {
    const DVORAK: Row[] = [
      ['KeyQ', "'", {}, "'"],
      ['KeyW', ',', {}, ','],
      ['KeyE', '.', {}, '.'],
      ['KeyZ', ';', {}, ';'],
      ['KeyS', 'o', {}, 'o'],
      ['KeyR', 'p', {}, 'p'],
      ['Quote', '-', {}, '-'],
      ['Comma', 'w', {}, 'w'],
      ['Period', 'v', {}, 'v'],
      ['Semicolon', 's', {}, 's'],
      ['Slash', 'z', {}, 'z'],
    ];
    const TURKISH_Q: Row[] = [
      ['KeyI', 'ı', {}, 'ı'],
      ['KeyI', 'I', { shift: true }, 'I'],
      ['Quote', 'i', {}, 'i'],
      ['Quote', 'İ', { shift: true }, 'İ'],
      ['Semicolon', 'ş', {}, 'ş'],
      ['BracketLeft', 'ğ', {}, 'ğ'],
    ];
    for (const [name, rows] of Object.entries({ JIS, DE, AZERTY, DVORAK, TURKISH_Q })) {
      const vkOf = new Map<string, number>();
      for (const [code, key] of rows) {
        const vk = keyInfo(code, key)?.vk as number;
        expect(vkOf.get(code) ?? vk, `${name}: ${code} ${key} has another VK`).toBe(vk);
        vkOf.set(code, vk);
      }
      const owner = new Map<number, string>();
      for (const [code, vk] of vkOf) {
        expect(owner.get(vk), `${name}: ${code} and ${owner.get(vk)} share VK ${vk.toString(16)}`).toBeUndefined();
        owner.set(vk, code);
      }
    }
  });
  it('the spare virtual keys: each letter position has its own, and none is the virtual key of a key of the table', () => {
    const named = new Set(Object.values(KEY_TABLE).map((k) => k.vk));
    const spare = Array.from(
      { length: 26 },
      (_, i) => keyInfo(`Key${String.fromCharCode(0x41 + i)}`, ',')?.vk as number,
    );
    expect(new Set(spare).size).toBe(26);
    for (const vk of spare) expect(named.has(vk), vk.toString(16)).toBe(false);
  });
});

describe('the virtual key of a letter or a digit is the one the layout names (keyInfo(code, key))', () => {
  it('DE: the key at the physical Y position that types z is VK_Z, and the key at the physical Z position that types y is VK_Y; the scan codes stay the physical ones', () => {
    expect(keyInfo('KeyY', 'z')).toEqual({ vk: 0x5a, scan: 0x15, ext: false });
    expect(keyInfo('KeyZ', 'y')).toEqual({ vk: 0x59, scan: 0x2c, ext: false });
  });
  it('AZERTY: the key at the physical Q position that types a is VK_A; the key at the physical ; position that types m keeps the VK of its position (VK_OEM_1)', () => {
    expect(keyInfo('KeyQ', 'a')).toEqual({ vk: 0x41, scan: 0x10, ext: false });
    expect(keyInfo('Semicolon', 'm')).toEqual({ vk: 0xba, scan: 0x27, ext: false });
  });
  it('Dvorak: the key at the physical S position that types o is VK_O; upper case (Shift, CapsLock) names the same virtual key', () => {
    expect(keyInfo('KeyS', 'o')?.vk).toBe(0x4f);
    expect(keyInfo('KeyQ', 'A')?.vk).toBe(0x41);
  });
  it('a digit keeps the virtual key of its position (AZERTY types & on the 1 key, VK_1 with Shift too), and the keypad keeps VK_NUMPAD* whatever it types', () => {
    expect(keyInfo('Digit1', '1')?.vk).toBe(0x31);
    expect(keyInfo('Digit1', '&')?.vk).toBe(0x31);
    expect(keyInfo('Numpad1', '1')?.vk).toBe(0x61);
    expect(keyInfo('Numpad1', 'End')?.vk).toBe(0x61);
  });
  it('a symbol, a dead key on a non-letter position keep the virtual key of the physical key (the OEM keys keep the VK of their position)', () => {
    expect(keyInfo('Digit2', '"')?.vk).toBe(0x32);
    expect(keyInfo('Equal', 'Dead')?.vk).toBe(0xbb);
    expect(keyInfo('Quote', 'ä')?.vk).toBe(0xde);
  });
  it('a non-letter position never names a letter: the Turkish Q key at the Quote position types i and keeps VK_OEM_7, so the key that types ı keeps VK_I', () => {
    expect(keyInfo('Quote', 'i')).toEqual({ vk: 0xde, scan: 0x28, ext: false });
    expect(keyInfo('Quote', 'İ')?.vk).toBe(0xde);
    expect(keyInfo('KeyI', 'ı')?.vk).toBe(0x49);
    expect(keyInfo('KeyI', 'I')?.vk).toBe(0x49);
  });
  it('a letter position whose key is an ASCII digit or symbol takes a spare virtual key, not the letter (AZERTY M types ",", Dvorak Q types "\'")', () => {
    expect(keyInfo('KeyM', ',')?.vk).not.toBe(0x4d);
    expect(keyInfo('KeyQ', "'")?.vk).not.toBe(0x51);
    expect(keyInfo('KeyQ', '1')?.vk).not.toBe(0x51);
    expect(keyInfo('KeyM', ',')?.vk).toBe(keyInfo('KeyM', '?')?.vk); // the same key, whatever its shift state
  });
  it('a letter position whose key is not one ASCII character keeps its physical virtual key: a non-Latin letter (Russian), an IME key (Process), an Option-composed character (macOS)', () => {
    expect(keyInfo('KeyQ', 'й')).toEqual({ vk: 0x51, scan: 0x10, ext: false });
    expect(keyInfo('KeyC', 'с')?.vk).toBe(0x43);
    expect(keyInfo('KeyA', 'Process')).toEqual({ vk: 0x41, scan: 0x1e, ext: false });
    expect(keyInfo('KeyA', 'Unidentified')?.vk).toBe(0x41);
    expect(keyInfo('KeyO', 'ø')?.vk).toBe(0x4f); // Option+O on a US Mac
    expect(keyInfo('KeyA', 'å')?.vk).toBe(0x41); // Option+A on a US Mac
  });
  it('a key the table does not know is null whatever its key value', () => {
    expect(keyInfo('Nope', 'a')).toBeNull();
    expect(keyInfo('constructor', 'a')).toBeNull();
  });
  it('the key goes up with the virtual key it went down with, when the layout names another character on release', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    t.keyDown('KeyY', false, { unit: 0x7a, locks: null, key: 'z' });
    t.keyUp('KeyY', false, { unit: 0x79, locks: null, key: 'y' });
    expect(got).toEqual([
      { k: 'key', kind: IN.KDOWN, vk: 0x5a, scan: 0x15, ext: 0x7a * 256 },
      { k: 'key', kind: IN.KUP, vk: 0x5a, scan: 0x15, ext: 0 },
    ]);
  });
});

describe('what the desktop does with a key', () => {
  it('forwards a key and suppresses the browser action (Space would scroll, Backspace would navigate)', () => {
    for (const c of ['Space', 'Enter', 'Escape', 'Backspace', 'ArrowDown', 'KeyS', 'F1', 'F3', 'F5'])
      expect(keyPolicy(ev(c)), c).toMatchObject({ forward: true, prevent: true });
    expect(keyPolicy(ev('KeyS', { ctrlKey: true }))).toMatchObject({ forward: true, prevent: true }); // Ctrl+S: no save dialog
    expect(keyPolicy(ev('KeyV'))).toMatchObject({ forward: true, prevent: true });
    expect(keyPolicy(ev('KeyV', { ctrlKey: true }))).toMatchObject({ forward: true, prevent: true }); // Ctrl+V: forwarded, and the browser's paste is cancelled: no paste event (#1482)
    expect(keyPolicy(ev('KeyP', { ctrlKey: true }))).toMatchObject({ forward: true, prevent: true });
  });
  it('sends F5 to the engine and cancels the browser reload (a reload loses the project); Ctrl+F5 / Shift+F5 are the same key', () => {
    expect(keyPolicy(ev('F5'))).toMatchObject({ forward: true, prevent: true });
    expect(keyPolicy(ev('F5', { ctrlKey: true }))).toMatchObject({ forward: true, prevent: true });
    expect(keyPolicy(ev('F5', { shiftKey: true }))).toMatchObject({ forward: true, prevent: true });
  });
  it('leaves Tab and Ctrl+W to the browser: not forwarded, not suppressed', () => {
    expect(keyPolicy(ev('Tab'))).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyW', { ctrlKey: true }), key: 'w' })).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyW', { metaKey: true }), key: 'w' })).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyW'), key: 'w' })).toMatchObject({ forward: true, prevent: true }); // W alone is a key of the engine
  });
  it('Ctrl+W is the key whose virtual key is VK_W: on AZERTY that is the key at the physical Z position (types w), and it leaves the tab to the browser too', () => {
    expect(keyPolicy({ ...ev('KeyZ', { ctrlKey: true }), key: 'w' })).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyW', { ctrlKey: true }), key: 'z' })).toMatchObject({ forward: true, prevent: true });
  });
  it('Ctrl+ц on a Russian layout is the physical W key (VK_W), so it closes the tab as Ctrl+W does; the physical Z key (я) is a key of the engine', () => {
    expect(keyPolicy({ ...ev('KeyW', { ctrlKey: true }), key: 'ц' })).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyZ', { ctrlKey: true }), key: 'я' })).toMatchObject({ forward: true, prevent: true });
  });
  it('Ctrl+W with an IME on (key Process, no character) is the physical W, as before: the browser closes the tab, and the engine gets no key', () => {
    expect(keyPolicy({ ...ev('KeyW', { keyCode: 229, ctrlKey: true }), key: 'Process' })).toMatchObject({
      forward: false,
      prevent: false,
    });
    expect(keyPolicy({ ...ev('KeyZ', { keyCode: 229, ctrlKey: true }), key: 'Process' })).toMatchObject({
      forward: true,
      prevent: false,
      ime: true,
    });
  });
  it('Tab goes to the engine when the user asks for it', () => {
    expect(keyPolicy(ev('Tab'), { sendTab: true })).toMatchObject({ forward: true, prevent: true });
  });
  it('does not forward the Meta keys or a code it does not know; and suppresses nothing for them', () => {
    expect(keyPolicy(ev('MetaLeft'))).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy(ev('MediaPlayPause'))).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy(ev('MediaPlayPause', { keyCode: 229 }))).toMatchObject({ forward: false, prevent: false });
  });
  it('a key an IME took (isComposing or keyCode 229) is forwarded with the IME flag, and its browser action is left to the IME (issue #1947)', () => {
    for (const o of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(keyPolicy(ev('KeyA', o))).toEqual({ forward: true, prevent: false, why: 'ime', ime: true });
      expect(keyPolicy(ev('Space', o))).toMatchObject({ forward: true, prevent: false, ime: true });
    }
    expect(keyPolicy(ev('KeyA'))).toEqual({ forward: true, prevent: true, why: 'forward' });
    expect(keyPolicy(ev('KeyA', { keyCode: 65 }))).toMatchObject({ forward: true, prevent: true, why: 'forward' });
  });
  it('a dead key (key Dead) is an IME key: the browser composes its accent, so its action is left alone and the physical key types no character', () => {
    const dead = { ...ev('Equal'), key: 'Dead' };
    expect(keyPolicy(dead)).toEqual({ forward: true, prevent: false, why: 'dead-key', ime: true });
    expect(keyPolicy({ ...dead, keyCode: 229 })).toMatchObject({ forward: true, prevent: false, ime: true });
    expect(keyTyped(dead, true, true).unit).toBe(0);
    expect(keyPolicy({ ...ev('KeyE'), key: 'e' })).toEqual({ forward: true, prevent: true, why: 'forward' });
  });
  it('an IME key keeps the Tab, Ctrl+W and Meta rules: the browser keeps those keys too', () => {
    expect(keyPolicy(ev('Tab', { keyCode: 229 }))).toMatchObject({ forward: false, prevent: false });
    expect(keyPolicy({ ...ev('KeyW', { keyCode: 229, ctrlKey: true }), key: 'w' })).toMatchObject({
      forward: false,
      prevent: false,
    });
    expect(keyPolicy(ev('MetaLeft', { keyCode: 229 }))).toMatchObject({ forward: false, prevent: false });
  });
});

describe('the key records of an IME key (issue #1947): the IME flag is bit 1 of ext, released with the key', () => {
  const keys = (rs: RawInput[]) => rs.filter((r): r is Extract<RawInput, { k: 'key' }> => r.k === 'key');
  it('a letter the IME took goes down with ext 2, and goes up with ext 2 too (a text field is given neither)', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    t.keyDown('KeyA', true, plain('a'));
    t.keyUp('KeyA', true, plain('a'));
    expect(keys(got).map((r) => [r.kind, r.vk, r.ext])).toEqual([
      [IN.KDOWN, 0x41, 2],
      [IN.KUP, 0x41, 2],
    ]);
  });
  it('a key without the IME keeps ext 0, and the extended key keeps ext 1 with or without the IME flag', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    t.keyDown('KeyA', false, plain('a'));
    t.keyDown('ArrowLeft', true, plain('ArrowLeft'));
    t.keyUp('ArrowLeft', true, plain('ArrowLeft'));
    expect(keys(got).map((r) => r.ext)).toEqual([0, 3, 3]);
  });
  it('a release of the desktop (blur) sends the IME key up with the same flag it went down with', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    t.keyDown('KeyB', true, plain('b'));
    t.releaseAll();
    expect(keys(got).map((r) => [r.kind, r.vk, r.ext])).toEqual([
      [IN.KDOWN, 0x42, 2],
      [IN.KUP, 0x42, 2],
    ]);
  });
  it('a key goes up with the flag it went down with, whatever the flag of its keyup event says', () => {
    const got: RawInput[] = [];
    const t = new InputTracker((r) => got.push(r));
    t.keyDown('KeyA', false, plain('a'));
    t.keyUp('KeyA', true, plain('a'));
    t.keyDown('KeyB', true, plain('b'));
    t.keyUp('KeyB', false, plain('b'));
    expect(keys(got).map((r) => [r.kind, r.vk, r.ext])).toEqual([
      [IN.KDOWN, 0x41, 0],
      [IN.KUP, 0x41, 0],
      [IN.KDOWN, 0x42, 2],
      [IN.KUP, 0x42, 2],
    ]);
  });
});

describe('IME composition: the text the page sends (issue #1947)', () => {
  it('a composition is shown as its string now and ends with one commit; the browser beforeinput of the composition is not sent again', () => {
    const c = new ImeComposer();
    const ops = [
      ...c.start(),
      ...c.insert('に', 'insertCompositionText'),
      ...c.update('に'),
      ...c.insert('にほ', 'insertCompositionText'),
      ...c.update('にほ'),
      ...c.insert('日本', 'insertFromComposition'),
      ...c.end('日本'),
    ];
    expect(ops).toEqual([
      { k: 'compose', text: 'に' },
      { k: 'compose', text: 'にほ' },
      { k: 'commit', text: '日本' },
    ]);
  });
  it('a repeated update with the same string is not sent twice', () => {
    const c = new ImeComposer();
    c.start();
    expect(c.update('か')).toEqual([{ k: 'compose', text: 'か' }]);
    expect(c.update('か')).toEqual([]);
    expect(c.update('かん')).toEqual([{ k: 'compose', text: 'かん' }]);
  });
  it('a composition that ends empty is cancelled: nothing stays', () => {
    const c = new ImeComposer();
    const ops = [...c.start(), ...c.update('にほん'), ...c.update(''), ...c.end('')];
    expect(ops).toEqual([{ k: 'compose', text: 'にほん' }, { k: 'cancel' }]);
    expect(c.end('')).toEqual([]);
  });
  it('a commit is not sent again when the browser reports the same text as an insertText after compositionend', () => {
    const c = new ImeComposer();
    c.start();
    expect(c.end('日本')).toEqual([{ k: 'commit', text: '日本' }]);
    expect(c.insert('日本', 'insertText')).toEqual([]);
    expect(c.insert('日本', 'insertText')).toEqual([{ k: 'commit', text: '日本' }]);
  });
  it('text typed without a composition is a commit (the insertText of a browser that makes no key event of it)', () => {
    const c = new ImeComposer();
    expect(c.insert('あ', 'insertText')).toEqual([{ k: 'commit', text: 'あ' }]);
    expect(c.insert('', 'insertText')).toEqual([]);
    expect(c.insert('x', 'deleteContentBackward')).toEqual([]);
  });
  it('an IME commit the browser labels insertCompositionText or insertFromComposition, outside a composition, is a commit too', () => {
    const c = new ImeComposer();
    expect(c.insert('日本', 'insertCompositionText')).toEqual([{ k: 'commit', text: '日本' }]);
    expect(c.insert('日本', 'insertFromComposition')).toEqual([{ k: 'commit', text: '日本' }]);
  });
  it('an insertText while a composition is open is the composition: nothing is sent for it', () => {
    const c = new ImeComposer();
    c.start();
    c.update('あ');
    expect(c.insert('あ', 'insertText')).toEqual([]);
  });
  it('a forwarded key drops the guard of the last composition, so a later insertText of the same string is sent', () => {
    const c = new ImeComposer();
    c.start();
    c.end('日本');
    c.noteKey();
    expect(c.insert('日本', 'insertText')).toEqual([{ k: 'commit', text: '日本' }]);
  });
  it('a surrogate pair stays one string and two UTF-16 code units; a composition may hold one', () => {
    const c = new ImeComposer();
    c.start();
    const ops = c.end('𠮷');
    expect(ops).toEqual([{ k: 'commit', text: '𠮷' }]);
    expect(utf16Units('𠮷')).toEqual([0xd842, 0xdfb7]);
    expect(utf16Units('日本')).toEqual([0x65e5, 0x672c]);
    expect(utf16Units('')).toEqual([]);
  });
});

describe('the text records the engine takes (issue #1947)', () => {
  it('a composition is one record per UTF-16 unit, the first one taking the composition shown before away', () => {
    expect(textRecords({ k: 'compose', text: '日本' })).toEqual([
      { op: TEXT_OP.COMPOSE, unit: 0x65e5, first: true },
      { op: TEXT_OP.COMPOSE, unit: 0x672c, first: false },
    ]);
  });
  it('a surrogate pair is two records of the same operation; a commit is a commit record', () => {
    expect(textRecords({ k: 'commit', text: '𠮷' })).toEqual([
      { op: TEXT_OP.COMMIT, unit: 0xd842, first: true },
      { op: TEXT_OP.COMMIT, unit: 0xdfb7, first: false },
    ]);
  });
  it('a composition that becomes empty and a cancel are one cancel record with no unit; an empty commit is nothing', () => {
    expect(textRecords({ k: 'compose', text: '' })).toEqual([{ op: TEXT_OP.CANCEL, unit: 0, first: true }]);
    expect(textRecords({ k: 'cancel' })).toEqual([{ op: TEXT_OP.CANCEL, unit: 0, first: true }]);
    expect(textRecords({ k: 'commit', text: '' })).toEqual([]);
  });
  it('the tracker sends a composition as text records of the RawInput vocabulary, in order', () => {
    const sent: RawInput[] = [];
    new InputTracker((r) => sent.push(r)).text({ k: 'compose', text: 'ね' });
    expect(sent).toEqual([{ k: 'text', kind: IN.TEXT, op: TEXT_OP.COMPOSE, unit: 0x306d, first: true }]);
  });
  it('an IME sequence (compose, convert, commit) through the composer is the records of each step', () => {
    const c = new ImeComposer();
    c.start();
    const steps = [...c.update('に'), ...c.update('にほ'), ...c.end('日本')].flatMap(textRecords);
    expect(steps.map((s) => [s.op, s.unit, s.first])).toEqual([
      [TEXT_OP.COMPOSE, 0x306b, true],
      [TEXT_OP.COMPOSE, 0x306b, true],
      [TEXT_OP.COMPOSE, 0x307b, false],
      [TEXT_OP.COMMIT, 0x65e5, true],
      [TEXT_OP.COMMIT, 0x672c, false],
    ]);
  });
  it('a reset during a composition cancels it; a reset outside one sends nothing', () => {
    const c = new ImeComposer();
    c.start();
    c.update('か');
    expect(c.reset()).toEqual([{ k: 'cancel' }]);
    expect(c.reset()).toEqual([]);
    expect(c.insert('か', 'insertText')).toEqual([]);
    expect(c.end('')).toEqual([]);
    expect(c.insert('か', 'insertText')).toEqual([{ k: 'commit', text: 'か' }]);
  });
  it('a reset takes the composition away for good: the browser still has it open, so its later update and end send no text (issue #1947 review)', () => {
    const c = new ImeComposer();
    c.start();
    c.update('にほん');
    expect(c.reset()).toEqual([{ k: 'cancel' }]);
    expect(c.isComposing).toBe(true);
    expect(c.update('にほん')).toEqual([]);
    expect(c.update('にほんご')).toEqual([]);
    expect(c.end('日本語')).toEqual([]);
    expect(c.isComposing).toBe(false);
    expect(c.insert('日本語', 'insertFromComposition')).toEqual([]);
    expect(c.insert('日本語', 'insertText')).toEqual([{ k: 'commit', text: '日本語' }]);
  });
  it('the compositionend of a discarded composition sends nothing; text inserted after it is a commit', () => {
    const c = new ImeComposer();
    c.start();
    c.update('か');
    c.reset();
    expect(c.end('')).toEqual([]);
    expect(c.insert('か', 'insertText')).toEqual([{ k: 'commit', text: 'か' }]);
  });
  it('a composition started after a discarded one is sent normally', () => {
    const c = new ImeComposer();
    c.start();
    c.update('か');
    c.reset();
    c.end('か');
    c.start();
    expect(c.update('き')).toEqual([{ k: 'compose', text: 'き' }]);
    expect(c.end('木')).toEqual([{ k: 'commit', text: '木' }]);
  });
});
