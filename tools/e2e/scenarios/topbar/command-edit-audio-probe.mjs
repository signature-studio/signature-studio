// topbar/command-edit-audio-probe (Issue #3247): the drop-down of the top bar's upper-row Command block (the first block wider than 80 px, as topbar/command-menu-probe), and a left click at the centre of each of its 12 bands.
// Before and after each click the record holds (1) the strings that contain edit or audio in any letter case, or 音声 or 編集 (the guest's memory runs, the window table's menu items) and the memory's places of 音声 and 編集, and (2) the windows that opened (class, title, rectangle).
// guestText matches a marker byte for byte (case-sensitive, ASCII and UTF-16LE), so each letter case of edit and audio is a marker of its own (16 + 32).
// The memory's text of 音声 and 編集 is not read: the runs near a place are printable ASCII only (app/src/engine/guest-text.ts runsNear), and the best text of a CJK marker is an ASCII low-byte hit (tried first), not the word. So the memory records a CJK word by its UTF-16LE places (count and offsets) only.
// The menu items are read from the window table instead: each TNewMenu row lists the items of every live menu as UTF-8 (lift/runtime/ss_win.c menu_row_item), and the page decodes that text as windows-1252 (app/src/engine/sig-engine.ts describe); menuItems reads it back as UTF-8, so a CJK item is recorded as text.
// A run near a place is cut at a non-printable byte and at the ±128-byte window's edge, so a changed neighbour can split or extend an old run: a "new" run is a run text near a place that was not near one before, not a new string in memory.
// Nothing is named from the picture (no OCR), and no spelling is assumed to belong to the drop-down. A spelling that is not found is recorded as 見つからなかった, with the list of the spellings checked. A probe: it covers no feature and has no expectFail.
// ok needs the drop-down opened at least once, with a record kept.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, guestText, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-edit-audio-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const BANDS = 12;
const SETTLE_MS = 1200;
const RADIUS = 128;
const NEAR_PLACES = 400;
const WORD = /edit|audio/i;
const CJK = ['音声', '編集'];

/** every letter case of a word (2^n spellings): guestText matches bytes, so each case is a marker of its own */
const spellings = (word) => {
  const out = [];
  for (let m = 0; m < 2 ** word.length; m++) out.push([...word].map((c, i) => ((m >> i) & 1 ? c.toUpperCase() : c)).join(''));
  return out;
};
const SPELLINGS = [...spellings('edit'), ...spellings('audio')];

const CP1252 = new TextDecoder('windows-1252');
/** the byte the page's text of the window table holds for each character (the page decodes the bytes as windows-1252, a one-to-one map) */
const BYTE_OF = new Map(Array.from({ length: 256 }, (_, b) => [CP1252.decode(Uint8Array.of(b)), b]));
/** a menu item's text as the engine wrote it (UTF-8), read back from the page's text */
const utf8Of = (s) => new TextDecoder('utf-8').decode(Uint8Array.from([...s], (c) => BYTE_OF.get(c) ?? 0x3f));
/** the items of the TNewMenu rows of a window table (a row lists the items of every live menu, "|"-separated) */
const menuItems = (t) => new Set(t.children.filter((c) => c.cls === 'TNewMenu').flatMap((c) => c.text.split('|')).map(utf8Of).filter((s) => s.length > 0));
/** a text the probe looks for: edit or audio in any letter case, or 音声 or 編集 */
const hit = (s) => WORD.test(s) || CJK.some((w) => s.includes(w));

const topRect = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h });
/** the windows the table shows (the top-level ones and the visible children) with their class, title (or text) and rectangle (guest px) */
const listed = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? '', rect: topRect(w) })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text ?? '', rect: absoluteRect(t, c.lid) })),
];
/** the windows of `after` that are not in `before` (by lid) */
const fresh = (before, after) => {
  const seen = new Set(before.map((w) => w.lid));
  return after.filter((w) => !seen.has(w.lid));
};
const engineOf = async (guest) => (await guest.state())?.state ?? null;
/** the items of `after` that are not in `before` */
const added = (before, after) => {
  const seen = new Set(before);
  return after.filter((x) => !seen.has(x));
};

/** the drop-down that a press opened since the baseline: the newest popup that is new, with its lid and rectangle (read from the window table); null when none opened */
async function dropOpened(guest, base) {
  const { pops } = await newWindows(guest, base);
  if (pops.length === 0) return null;
  const pop = pops.at(-1);
  const w = (await windowTable(guest)).top.find((x) => x.lid === pop.lid);
  return w ? { lid: w.lid, rect: topRect(w), popups: pops.length } : null;
}

/** whether the places of one of the encodings reached NEAR_PLACES (the list of the marker is then cut) */
const reached = (near, encs) => encs.some((enc) => near.filter((n) => n.enc === enc).length >= NEAR_PLACES);

/** the guest's memory now: the runs near a place that contain edit or audio in any case (as a set of texts), and the UTF-16LE places of each CJK word (their offsets). `capped` names the markers whose places reached NEAR_PLACES, so their list is not complete */
async function memoryText(guest) {
  const runs = new Set();
  const capped = [];
  for (const s of SPELLINGS) {
    const t = await guestText(guest, [s], RADIUS);
    if (reached(t.near, ['ascii', 'utf16le'])) capped.push(s);
    for (const n of t.near) for (const r of n.runs) if (WORD.test(r)) runs.add(r);
  }
  const cjk = {};
  for (const w of CJK) {
    const t = await guestText(guest, [w], RADIUS);
    // the ASCII places of a CJK word are low-byte coincidences: only its UTF-16LE places are kept and counted for the cap
    if (reached(t.near, ['utf16le'])) capped.push(w);
    cjk[w] = t.near.filter((n) => n.enc === 'utf16le').map((n) => n.offset);
  }
  return { runs, cjk, capped };
}

const closedText = (left) => (left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`);

const line = (r) => {
  const opened = r.opened.map((w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rect'}`);
  const popups = r.dropPopups > 1 ? `, ${r.dropPopups} popups new (the newest is used)` : '';
  const strings = r.strings.added.length > 0 ? r.strings.added.map((s) => JSON.stringify(s)).join('; ') : '見つからなかった';
  const cjk = CJK.map((w) => `${w} UTF-16LE places ${r.cjk[w].before} -> ${r.cjk[w].after} (new ${r.cjk[w].added.length}; text not read)`).join(', ');
  const menu = (list) => list.map((s) => JSON.stringify(s)).join('; ') || '見つからなかった';
  const capped = r.capped.length > 0 ? `; capped ${r.capped.join(', ')}` : '';
  return `point ${r.point}/${BANDS} at ${r.centre.x},${r.centre.y} (drop-down lid ${r.dropLid} at ${r.dropRect.x},${r.dropRect.y} ${r.dropRect.w}x${r.dropRect.h}${popups}): new windows ${opened.join('; ') || 'none'}; edit/audio runs ${r.strings.before} -> ${r.strings.after} (new ${r.strings.added.length}): ${strings}; ${cjk}; menu items before ${menu(r.menu.before)}; menu items new ${menu(r.menu.added)}; drop-down still shown ${r.dropStill}; engine ${r.engine}; closed ${r.closed}${capped}`;
};

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const first = await picture(guest);
    const row = rowBlocks(first, UPPER_ROW);
    const index = row.blocks.findIndex((b) => b.x1 - b.x0 > WIDE);
    const block = index < 0 ? null : row.blocks[index];
    const bg = row.background === null ? 'undetermined' : `#${row.background.toString(16).padStart(6, '0')}`;
    const notes = [
      `picture ${first.w}x${first.h}; upper row y 0-41, background ${bg}; blocks ${row.blocks.length}`,
      `spellings searched (guestText matches bytes, case-sensitive; ASCII and UTF-16LE): edit and audio in every letter case, ${SPELLINGS.length} in all (${SPELLINGS.join(', ')}); ${CJK.join(' and ')} (memory: UTF-16LE places only); menu items of the window table: edit, audio, ${CJK.join(' and ')} (text, read back from UTF-8)`,
      `not searched: the other encodings of the memory (UTF-8, Shift_JIS); the text of ${CJK.join(' and ')} is not read from the memory (a run is printable ASCII only), so each is counted by its UTF-16LE places`,
      `"new" means a run text near a place that was not near one before (runs are cut at a non-printable byte or the window edge, so a changed neighbour can make an old word look new); it is not a new string in memory`,
    ];
    const results = [];
    if (block === null) {
      notes.push(`ok false: no block wider than ${WIDE} px in the upper row, so no drop-down is opened`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const c = { x: Math.floor((block.x0 + block.x1) / 2), y: Math.floor((block.y0 + block.y1) / 2) };
    notes.push(`block #${index + 1} (x ${block.x0}-${block.x1 - 1}, width ${block.x1 - block.x0}): centre ${c.x},${c.y}`);

    let stoppedAt = null;
    for (let i = 0; i < BANDS; i++) {
      const base = await openLids(guest);
      await rest(guest);
      await guest.click(c.x, c.y);
      await sleep(SETTLE_MS);
      const drop = await dropOpened(guest, base);
      if (drop === null) {
        const st = await guest.state();
        const left = isEngineStopped(st) ? null : await closeNew(guest, base);
        results.push({ probe: ID, point: i + 1, drop: false, centre: c, engine: st?.state ?? null, closed: closedText(left) });
        break;
      }
      const at = { x: drop.rect.x + Math.floor(drop.rect.w / 2), y: drop.rect.y + Math.floor(((i + 0.5) * drop.rect.h) / BANDS) };
      const tableBefore = await windowTable(guest);
      const shownBefore = listed(tableBefore);
      const menuBefore = menuItems(tableBefore);
      const before = await memoryText(guest);
      await guest.click(at.x, at.y);
      await sleep(SETTLE_MS);
      const afterTable = await windowTable(guest);
      const tableAfter = listed(afterTable);
      const menuAfter = menuItems(afterTable);
      const after = await memoryText(guest);
      const st = await guest.state();
      const stopped = isEngineStopped(st);
      const left = stopped ? null : await closeNew(guest, base);
      results.push({
        probe: ID, point: i + 1, drop: true, dropLid: drop.lid, dropRect: drop.rect, dropPopups: drop.popups, centre: at,
        opened: fresh(shownBefore, tableAfter), dropStill: tableAfter.some((w) => w.lid === drop.lid),
        strings: { before: before.runs.size, after: after.runs.size, added: [...after.runs].filter((r) => !before.runs.has(r)) },
        cjk: Object.fromEntries(CJK.map((w) => [w, { before: before.cjk[w].length, after: after.cjk[w].length, added: added(before.cjk[w], after.cjk[w]) }])),
        capped: [...new Set([...before.capped, ...after.capped])],
        menu: { before: [...menuBefore].filter(hit), added: [...menuAfter].filter((x) => !menuBefore.has(x) && hit(x)) },
        engine: st?.state ?? null, closed: closedText(left),
      });
      if (stopped) {
        stoppedAt = i + 1;
        break;
      }
    }

    const engineState = await engineOf(guest);
    const pressed = results.filter((r) => r.drop);
    const reopen = results.find((r) => !r.drop) ?? null;
    for (const r of results) notes.push(r.drop ? line(r) : `point ${r.point}: the drop-down did not open again from the block (engine ${r.engine}); closed ${r.closed}; the points from here on are not pressed`);
    const strings = [...new Set(pressed.flatMap((r) => r.strings.added))];
    notes.push(strings.length > 0
      ? `edit or audio (any letter case), new run text near a place in the presses: ${strings.map((s) => JSON.stringify(s)).join('; ')}`
      : 'edit or audio (any letter case), new run text near a place in the presses: 見つからなかった');
    const menuPresent = [...new Set(pressed.flatMap((r) => r.menu.before))];
    notes.push(`edit, audio, 音声 or 編集 in the menu items (window table), present before a press: ${menuPresent.length > 0 ? menuPresent.map((s) => JSON.stringify(s)).join('; ') : '見つからなかった'}`);
    const menuNew = [...new Set(pressed.flatMap((r) => r.menu.added))];
    notes.push(`edit, audio, 音声 or 編集 in the menu items (window table), new in the presses: ${menuNew.length > 0 ? menuNew.map((s) => JSON.stringify(s)).join('; ') : '見つからなかった'}`);
    for (const w of CJK) {
      const total = pressed.reduce((n, r) => n + r.cjk[w].added.length, 0);
      const points = pressed.filter((r) => r.cjk[w].added.length > 0).length;
      notes.push(`${w}, new UTF-16LE places in the presses: ${total} (in ${points} points); the text is not read, so this is a count of places only`);
    }
    const capped = [...new Set(pressed.flatMap((r) => r.capped))];
    if (capped.length > 0) notes.push(`places capped at ${NEAR_PLACES} per encoding for ${capped.join(', ')}: their lists are not complete`);
    if (stoppedAt !== null) notes.push(`the engine is ${engineState} after point ${stoppedAt}: the ${BANDS - stoppedAt} points after it are not pressed`);
    else if (reopen !== null) notes.push(`pressed ${pressed.length} of ${BANDS} points before the drop-down did not open again`);
    else notes.push(`pressed ${pressed.length} of ${BANDS} points, one left click each; new windows in ${pressed.filter((r) => r.opened.length > 0).length} points`);
    notes.push(pressed.length > 0
      ? `ok: the drop-down opened and ${pressed.length} point(s) are recorded`
      : `ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${engineState}), so no point is pressed`);
    return { ok: pressed.length > 0, engineState, notes, results };
  },
});
