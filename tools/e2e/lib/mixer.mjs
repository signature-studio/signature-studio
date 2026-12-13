// Mixer checks measured at 4k-dpr1, relative to the Mixer or the popup, in guest px.
import fs from 'node:fs';
import path from 'node:path';
import { encodeFlp, EV_NEW_PLUGIN, EV_PLUGIN_NAME, EV_PLUGIN_PARAMS, EV_SLOT, EV_SLOT_IDX, nameData, PLUGIN_KIND_NATIVE } from '../../plugin-run/flp.mjs';
import { diff, playStop, snap, soundOn } from './audio.mjs';
import { openLids, POPUP, waitGone, waitTable, windowTable } from './common.mjs';
import { openDataFile } from './file.mjs';
import { sleep } from './flow.mjs';
import { ensureMixer, findWin, fkeyPress, pressNamed, typeText, waitFor, windowsOf } from './input.mjs';
import { pickerSearchWidth, pickerTileLayout } from './picker-picture.mjs';
import { done, MIXER, mixerInsert, presented, presentedHash } from './windows.mjs';

const EFFECT = 'Fruity Balance';
const TIMEOUT = 5000;

// A one-effect project makes the editor and Delete checks independent of the
// menu's ability to add an effect. Open it through the normal OPFS dialog.
function insertProject() {
  const event = (id, hex) => ({ id, data: Buffer.from(hex, 'hex') });
  const descriptor = Buffer.alloc(52);
  descriptor.writeUInt32LE(1, 0); // Insert 1, slot 0 (the first FX slot).
  descriptor.writeUInt32LE(PLUGIN_KIND_NATIVE, 8);
  descriptor.writeUInt32LE(320, 16);
  descriptor.writeUInt32LE(100, 36); // editor position
  descriptor.writeUInt32LE(100, 40);
  return encodeFlp({
    head: Buffer.from('464c686406000000000001006000464c647400000000', 'hex'),
    tail: Buffer.alloc(0),
    events: [
      { id: 199, data: Buffer.from('24.2.99.4720\0') },
      event(EV_SLOT, '000000000c00000000000000'), // Master
      event(EV_SLOT_IDX, '0000'), event(147, '00000000'),
      event(EV_SLOT, '000000004c00000000000000'), // Insert 1
      { id: EV_PLUGIN_NAME, data: nameData(EFFECT) },
      { id: EV_NEW_PLUGIN, data: descriptor },
      event(EV_PLUGIN_PARAMS, '0000000000010000'), // unity gain, centered pan
      event(EV_SLOT_IDX, '0000'), event(147, '00000000'),
    ],
  });
}

async function frontMixer(guest) {
  // The Playlist can cover a Mixer that is still marked visible in the table.
  // These scenarios use their own page, so F12 can reset the window stack.
  await guest.focusDesktop();
  await fkeyPress(guest, 12);
  const hidden = await waitTable(guest, async (t) => !t.children.some((w) => w.vis && w.cls === MIXER), TIMEOUT);
  if (!hidden) throw new Error('F12 did not hide the Mixer');
  const mixer = await ensureMixer(guest);
  if (!mixer?.rect) throw new Error('F9 did not show the Mixer');
  return mixer.rect;
}

async function fixtureMixer(ctx) {
  const { guest, repo } = ctx;
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-e2e-mixer-'));
  const file = path.join(dir, 'mixer-insert.flp');
  try {
    fs.writeFileSync(file, insertProject());
    const opened = await openDataFile(ctx, file, 20000);
    if (!opened.opened || opened.problemsAnswers !== 0) throw new Error(`Mixer fixture did not open cleanly: ${JSON.stringify(opened)}`);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
  const mx = await frontMixer(guest);
  await mixerInsert(guest, 0);
  const selected = await waitTable(guest, async (t) => t.children.some((w) => w.vis && w.cls === MIXER && w.text === 'Mixer - Insert 1'), TIMEOUT);
  if (!selected) throw new Error('Mixer did not select Insert 1');
  return mx;
}

// The FX panel is right-aligned. Slot 1/2 have centers at y=70/90;
// the triangle opens the menu and the label opens the effect editor.
const slotY = (mx, slot) => mx.y + (slot === 1 ? 70 : 90);
const slotX = (mx, inset) => mx.x + mx.w - inset;
const editorIn = (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && w.label.startsWith(EFFECT) && w.label.includes('(Insert 1)'));
const waitEditor = (guest) => waitTable(guest, async (t) => editorIn(t), TIMEOUT);

async function escapeEditor(guest, editor) {
  await guest.focusDesktop();
  await guest.escape();
  return Boolean(await waitTable(guest, async (t) => !findWin(t, (w) => w.lid === editor.lid && w.vis), TIMEOUT));
}

export async function mixerInsertEditor(ctx, close) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const existing = editorIn(await windowTable(guest));
  if (existing) return done(false, { existing }, ['The fixture editor was already visible before clicking Slot 1']);
  const x = slotX(mx, 185), y = slotY(mx, 1);
  // Escape uses a single click to establish its own precondition. A double-click
  // regression must not suppress the independent close assertion.
  if (close) await guest.click(x, y);
  else await guest.dblclick(x, y);
  const editor = await waitEditor(guest);
  if (!editor) return done(false, { x, y }, [`Insert 1 Slot 1 ${close ? 'click' : 'double-click'} did not leave the ${EFFECT} editor visible`]);
  if (!close) {
    // A flash after the first click is not an open window after the double-click.
    await sleep(500);
    const visible = editorIn(await windowTable(guest))?.lid === editor.lid;
    return done(visible, { editor, visible }, [`Slot 1 double-click left ${editor.label} visible ${visible}`]);
  }
  const closed = await escapeEditor(guest, editor);
  return done(closed, { editor, closed }, [`Escape ${closed ? 'closed' : 'did not close'} ${editor.label}`]);
}

async function slotMenu(guest, mx, slot) {
  const base = await openLids(guest);
  await guest.click(slotX(mx, 218), slotY(mx, slot));
  return waitTable(guest, async (t) => t.top.find((w) => w.cls === POPUP && !base.has(w.lid)), TIMEOUT);
}

async function slotLabelHash(guest, mx, slot) {
  // Exclude the arrow, enable LED and mix knob. The pointer must not hover the row.
  await guest.move(await guest.pointAt(slotX(mx, 290), mx.y + 15));
  await sleep(300);
  return presentedHash(guest, { x: slotX(mx, 206), y: slotY(mx, slot) - 6, w: 110, h: 12 });
}

// Slot 2's menu > More plugins... > Select effect plugin > Fruity Balance (double-click). Found by name so adding or recategorizing other effects cannot shift the target.
async function chooseEffect(guest, mx) {
  const picker = await slotMenu(guest, mx, 2);
  if (!picker) return { ok: false, reason: 'Slot 2 did not show the effect menu' };
  await guest.click(picker.x + 58, picker.y + 10); // More plugins...
  const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPluginListForm' && w.title === 'Select effect plugin'), TIMEOUT);
  if (!chooser) return { ok: false, reason: 'The slot menu did not open the effect chooser' };
  await guest.click(chooser.x + 231, chooser.y + chooser.h - 29);
  await typeText(guest, 'fruity balance');
  await guest.dblclick(chooser.x + 80, chooser.y + 65);
  if (!await waitGone(guest, [chooser.lid, picker.lid], TIMEOUT)) return { ok: false, reason: 'The effect chooser did not accept the selection' };
  return { ok: true };
}

export async function mixerFxSlot(ctx) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const empty = await slotLabelHash(guest, mx, 2);
  const chosen = await chooseEffect(guest, mx);
  if (!chosen.ok) return done(false, {}, [chosen.reason]);
  const editor = await waitEditor(guest);
  if (editor && !await escapeEditor(guest, editor)) return done(false, { editor }, ['The editor obscured the desk after the effect was added']);
  const added = Boolean(editor && empty !== await slotLabelHash(guest, mx, 2));

  // Check Delete independently on the fixture's populated slot even if Add failed.
  const filled = await slotLabelHash(guest, mx, 1);
  const mark = (await guest.ev('window.__app.engineLog().length')) ?? 0;
  const menu = await slotMenu(guest, mx, 1);
  if (!menu) return done(false, { added }, ['Slot 1 did not show the effect menu']);
  await guest.click(menu.x + 46, menu.y + 32); // Delete...
  const confirm = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TMsgForm' && w.title === 'Confirm'), TIMEOUT);
  if (!confirm) return done(false, { added }, ['Delete did not show the confirmation dialog']);
  await guest.click(confirm.x + 234, confirm.y + 193);
  const closed = await waitGone(guest, [confirm.lid, menu.lid], TIMEOUT);
  const removed = Boolean(closed && await waitFor(async () => filled !== await slotLabelHash(guest, mx, 1), TIMEOUT));
  const diag = removed ? [] : await guest.ev(`window.__app.engineLog().slice(${mark}).filter(l => l.includes('(delete) effect.fst')).slice(-2)`);
  return done(added && removed, { added, removed }, [...diag,
    `Slot 2: ${EFFECT} opened and label changed ${added}; Slot 1: label changed after Delete ${removed}`]);
}

// Issue #1847: an effect chosen for an empty Mixer FX slot is inserted by both routes. (a) Insert 1 > Slot 2 > More plugins... > Select effect plugin.
// (b) Insert 2 selected, then the plugin list (F8, TPlugListForm): search by name and accept the highlighted effect with Enter.
const editorOf = (insert) => (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && w.label.startsWith(EFFECT) && w.label.includes(`(Insert ${insert})`));
const waitEditorOf = (guest, insert) => waitTable(guest, async (t) => editorOf(insert)(t), TIMEOUT);

async function chooserRoute(guest, mx) {
  const empty = await slotLabelHash(guest, mx, 2);
  const chosen = await chooseEffect(guest, mx);
  if (!chosen.ok) return { ok: false, notes: [`(a) ${chosen.reason}`] };
  const editor = await waitEditorOf(guest, 1);
  const closed = editor ? await escapeEditor(guest, editor) : false;
  const changed = Boolean(editor) && empty !== await slotLabelHash(guest, mx, 2);
  return { ok: changed && closed, notes: [`(a) Insert 1 Slot 2 > More plugins... > Select effect plugin: editor opened ${Boolean(editor)}, closed ${closed}, label changed ${changed}`] };
}

const PICKER_MS = 15000;

async function waitPickerTiles(guest, area, before) {
  let last = null, stillSince = 0;
  return waitFor(async () => {
    const layout = pickerTileLayout(await presented(guest, area));
    if (layout !== last) {
      last = layout;
      stillSince = Date.now();
    }
    return layout && layout !== before && Date.now() - stillSince >= 600 ? layout : null;
  }, PICKER_MS);
}

async function listRoute(guest, mx) {
  await mixerInsert(guest, 1); // Insert 2 is the selected insert, so the FX panel shows its slots
  const mixerCaption = (t) => t.children.find((w) => w.vis && w.cls === MIXER)?.text;
  const insert2 = await waitTable(guest, async (t) => mixerCaption(t) === 'Mixer - Insert 2', TIMEOUT);
  let list = null, drawn = 'not sampled', filtered = 'not sampled', typed = '';
  const finish = async (ok, note, table = null) => {
    const t = table ?? await windowTable(guest);
    const editors = windowsOf(t).filter((w) => w.cls === 'TPluginForm');
    return { ok, notes: [
      `(b) ${note}`,
      `(b) picker: caption ${mixerCaption(t) ?? 'none'}; list ${list ? `${list.w}x${list.h} at ${list.x},${list.y}` : 'none'}; tiles ${drawn}; query ${JSON.stringify(typed)}; filtered tiles ${filtered}`,
      `(b) TPluginForm list: ${editors.map((w) => `${w.label} (lid ${w.lid}, visible ${w.vis})`).join(' | ') || 'none'}`,
    ] };
  };
  if (!insert2) return finish(false, 'the Mixer did not select Insert 2');
  const empty = await slotLabelHash(guest, mx, 1);
  const base = await openLids(guest);
  await guest.focusDesktop();
  await fkeyPress(guest, 8);
  list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPlugListForm' && !base.has(w.lid)), PICKER_MS);
  if (!list) return finish(false, 'F8 did not open the plugin list');
  // Sample the effects half of the tile band, not any particular tile's position.
  const tiles = { x: list.x + list.w / 2, y: list.y + list.h * 0.40, w: list.w / 2, h: list.h * 0.20 };
  const initial = await waitPickerTiles(guest, tiles);
  drawn = initial ? 'settled' : `not settled within ${PICKER_MS} ms`;
  if (!initial) return finish(false, 'the plugin list did not draw stable tiles');

  const search = { x: list.x + list.w / 2 - 180, y: list.y, w: 360, h: 65 };
  let width = pickerSearchWidth(await presented(guest, search));
  if (width !== 0) return finish(false, 'the picker search was not empty on open');
  // Picker search matches substrings. Use the distinctive word in the name,
  // since a trailing space has no glyph to acknowledge before the next key.
  for (const ch of EFFECT.split(' ').at(-1).toLowerCase()) {
    await typeText(guest, ch);
    // A CDP reply only acknowledges browser input. Wait for the lifted
    // picker to draw each character before sending the next key.
    const next = await waitFor(async () => {
      const current = pickerSearchWidth(await presented(guest, search));
      return current > width ? current : null;
    }, PICKER_MS);
    if (!next) return finish(false, `the picker did not draw search character ${JSON.stringify(ch)} (prior width ${width})`);
    typed += ch;
    width = next;
  }
  const match = await waitPickerTiles(guest, tiles, initial);
  filtered = match ? 'settled and changed' : `not settled on a changed frame within ${PICKER_MS} ms`;
  if (!match) return finish(false, 'the filtered tiles did not settle');

  await pressNamed(guest, 'Enter');
  const closed = await waitGone(guest, [list.lid], PICKER_MS);
  const editor = await waitEditorOf(guest, 2);
  const afterPick = await windowTable(guest);
  const escaped = editor ? await escapeEditor(guest, editor) : false;
  const changed = Boolean(editor) && empty !== await slotLabelHash(guest, mx, 1);
  return finish(closed && changed && escaped,
    `Insert 2 Slot 1 > F8 plugin list > Fruity Balance: list closed ${closed}, editor opened ${Boolean(editor)}, closed ${escaped}, label changed ${changed}`, afterPick);
}

export async function mixerFxInsert(ctx) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const a = await chooserRoute(guest, mx);
  const b = await listRoute(guest, mx);
  return done(a.ok && b.ok, { chooser: a.ok, list: b.ok }, [...a.notes, ...b.notes]);
}

export async function mixerMeter({ guest }) {
  const mx = await frontMixer(guest);
  // Sample only the luminous stereo bars of Master, not the fader or insert LEDs.
  const area = { x: mx.x + 77, y: mx.y + 52, w: 12, h: 97 };
  let nonSilent = 0, changed = false, stopped = false;
  try {
    if ((await soundOn(guest)).sound) {
      let before = await snap(guest), previous;
      for (let i = 0; i < 20; i++) {
        const now = await snap(guest);
        const d = diff(before, now);
        before = now;
        if (d.device > 0 && d.nonSilent > 0) {
          nonSilent += d.nonSilent;
          const current = await presentedHash(guest, area);
          if (previous !== undefined && previous !== current) { changed = true; break; }
          previous = current;
        }
        await sleep(150);
      }
    }
  } finally {
    stopped = await playStop(guest);
  }
  return done(changed && nonSilent > 0 && stopped, { area, changed, nonSilentQuanta: nonSilent, stopped },
    [`Master meter changed during playback ${changed}; nonSilentQuanta +${nonSilent}; transport stopped ${stopped}`]);
}
