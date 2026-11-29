// The answer of a dialog (Issue #1550): the second key goes only when the first one's key went to a control inside the dialog. The focus comes from the trace's key-down
// line (fle_win.c fle_win_input_note), and the window's place in the dialog from the window table's children.
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyDownFocus, isInside, okButtonOf } from '../lib/menus.mjs';

test('keyDownFocus reads the focus of the last key down, not a key up, and takes the stderr prefix of a line', () => {
  const down = 'input-state: key down vk=0x1b target lid=177 fg lid=174 thread=0 focus lid=177 active lid=174';
  const up = 'input-state: key up vk=0x1b target lid=177 fg lid=174 thread=0 focus lid=174 active lid=174';
  assert.equal(keyDownFocus([down, up]), 177);
  assert.equal(keyDownFocus([`[err] ${down}`]), 177);
  assert.equal(keyDownFocus([down, 'input-state: key down vk=0x0d target lid=174 fg lid=174 thread=0 focus lid=174 active lid=174']), 174);
});

test('keyDownFocus is null when no key reached the input path (a key with no target, or no key)', () => {
  assert.equal(keyDownFocus([]), null);
  assert.equal(keyDownFocus(['input-state: key up vk=0x1b target lid=0 fg lid=0 thread=0 focus lid=0 active lid=0']), null);
  assert.equal(keyDownFocus(['key event dropped: no target', 'window-api: SetFocus 0x1 lid=3 enabled=1 prev-lid=0 ra=0x1']), null);
});

test('isInside: a child, a grandchild and the window itself are inside; a window of another branch, and a top-level window, are not', () => {
  // the dialog 174 has the input 177 (a child), which has the child 180; the window 200 is another top-level window
  const children = [{ lid: 177, parent: 174 }, { lid: 180, parent: 177 }, { lid: 190, parent: 200 }];
  assert.equal(isInside(children, 177, 174), true);
  assert.equal(isInside(children, 180, 174), true);
  assert.equal(isInside(children, 174, 174), true);
  assert.equal(isInside(children, 190, 174), false);
  assert.equal(isInside(children, 200, 174), false);
  assert.equal(isInside(children, 0, 174), false);
  assert.equal(isInside([], 177, 174), false);
});

test('okButtonOf: the visible child whose text is OK, at any depth; a hidden one, a caption that is not OK, and another dialog\'s OK are not it', () => {
  const child = (lid, parent, vis, text) => ({ lid, parent, x: 0, y: 0, w: 10, h: 10, vis, cls: 'TButton', text });
  const table = { top: [], children: [child(177, 174, true, ''), child(180, 177, true, '&OK'), child(181, 174, false, 'OK'), child(182, 174, true, 'Cancel'), child(190, 200, true, 'OK')] };
  assert.equal(okButtonOf(table, 174).lid, 180);
  assert.equal(okButtonOf({ top: [], children: [child(181, 174, false, 'OK')] }, 174), null);
  assert.equal(okButtonOf({ top: [], children: [child(182, 174, true, 'Cancel')] }, 174), null);
  assert.equal(okButtonOf(table, 300), null);
});
