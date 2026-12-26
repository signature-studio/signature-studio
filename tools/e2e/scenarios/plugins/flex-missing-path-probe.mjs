// plugins/flex-missing-path-probe (Issue #3480, the follow-up of #2987): a diagnosis, not a check. FLEX is put into the Channel rack from the F8 Plugin picker
// (TPlugListForm) by the two routes of plugins/flex-channel-rack-probe, with real mouse and key events only: (A) "FLEX" is typed one character at a time, the FLEX
// tile is located in the picture (lib/picker-picture.mjs, no text is read) and double-clicked; (B) "FLEX" is typed, then Enter is pressed once the four letters are drawn.
// What is read is the engine's `missing-path:` lines (lift/runtime/ss_vfs.c, ss_vfs_note_missing: the API, the error code and the guest path, as printed; the page keeps a
// stderr line with the prefix "[err] "). The engine log is read with window.__app.engineLogSince from the start of each route to the press, after the press at 3000 ms
// and 30000 ms, and after the list is closed and the added row undone (the insertion can complete there); each read starts where the one before ended. Every such line
// is kept in full in results.missingPaths (route A or B, the read it came from), and the lines the page lost are counted in each route's reads.
// ok is true when no exception was thrown and both routes ran to their end: each pressed and read the log after the press. The tile and a FLEX window are not
// conditions, and the page's uncaught exceptions are counted in results.pageErrors but do not decide ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, waitTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { charKey, ensureChannelRack, fkeyPress, pressNamed, shiftKey, waitFor } from '../../lib/input.mjs';
import { pickerPulseTarget, pickerSearchWidth, pickerTileLayout, pickerUndimmedTarget } from '../../lib/picker-picture.mjs';
import { slowDoubleClick } from '../../lib/plugins.mjs';
import { childRect, PLUGIN_LIST, presented, RACK, rackBack } from '../../lib/windows.mjs';

const WORD = 'FLEX';
const PICKER_MS = 15000;
const KEY_MS = 5000;
const SETTLE_MS = 600;
const PULSE_GAPS_MS = [300, 350];
const READ_AFTER_MS = [3000, 30000];
const UNDO_MS = 4000;
const MISSING = /^(?:\[err\] )?missing-path: (\S+) (\d+) "(.*)"$/;
const ROUTES = [
  { key: 'A', slot: 'routeA', name: '(A) 求めたタイルの二度押し', mode: 'dblclick' },
  { key: 'B', slot: 'routeB', name: '(B) 絞り込み後の Enter', mode: 'enter' },
];
const UNREAD = '確認できない';

const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const rackHeight = async (guest) => (await childRect(guest, RACK))?.h ?? null;
const sleepUntil = (t) => sleep(Math.max(0, t - Date.now()));
const hitText = (h) => (h ? `${h.x},${h.y}` : 'なし');

// The search header and the tile field of the list, as in lib/mixer.mjs (the same TPlugListForm).
const searchOf = (list) => ({ x: list.x + list.w / 2 - 180, y: list.y, w: 360, h: 65 });
const tilesOf = (list) => ({ x: Math.round(list.x + list.w * 0.5), y: Math.round(list.y + list.h * 0.15), w: Math.round(list.w * 0.42), h: Math.round(list.h * 0.7) });

/** the picture of the area once its tile layout holds for SETTLE_MS and differs from `before`; null at the limit */
async function settledTiles(guest, area, before) {
  let last = null, since = 0;
  return waitFor(async () => {
    const pic = await presented(guest, area);
    const layout = pickerTileLayout(pic);
    if (layout !== last) {
      last = layout;
      since = Date.now();
    }
    return layout && layout !== before && Date.now() - since >= SETTLE_MS ? { layout, pic } : null;
  }, PICKER_MS);
}

/** FLEX typed one character at a time: each key, then a wait until the search is drawn wider than before the key; stops at the first key that does not widen it */
async function typeWord(guest, search, width) {
  const widths = [];
  let last = width;
  for (const ch of WORD) {
    const k = charKey(ch);
    if (k.shift) await shiftKey(guest, true);
    await guest.key(k.code, k.key, k.vk, k.shift ? 8 : 0);
    if (k.shift) await shiftKey(guest, false);
    const before = last;
    const next = await waitFor(async () => {
      const v = pickerSearchWidth(await presented(guest, search));
      return v > before ? v : null;
    }, KEY_MS);
    if (next === null) return { widths, ok: false, at: ch };
    last = next;
    widths.push(next);
  }
  return { widths, ok: true, at: null };
}

/** the engine's log at this moment: its position (the count of lines printed), the lines the page lost since `from`, and the `missing-path:` lines since `from`, in full (the page keeps a stderr line as `[err] ` plus the line) */
const readMissing = (guest, from) => guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { pos: window.__app.engineCount(), lost: r.lost, total: r.lines.length, lines: r.lines.filter((l) => /^(\\[err\\] )?missing-path:/.test(l)) }; })()`);

/** one `missing-path:` line as kept: its route, the read it came from, the line in full, and the API, the code and the guest path as printed between the quotes */
function entry(route, at, line) {
  const m = MISSING.exec(line);
  return { route, at, line, api: m?.[1] ?? null, code: m ? Number(m[2]) : null, path: m?.[3] ?? null };
}

/** the read of the engine's log: its position, the loss, the line counts, and the `missing-path:` lines appended to `missing` */
function record(rec, missing, at, r) {
  rec.pos = r.pos;
  rec.reads.push({ at, pos: r.pos, lost: r.lost, total: r.total, missing: r.lines.length });
  missing.push(...r.lines.map((line) => entry(rec.key, at, line)));
}

/** the press (Enter, or the slow double-click on the tile), the engine's log read before it and 3000 ms and 30000 ms after it, and the Channel rack's height */
async function pressAndRead(guest, rec, missing) {
  rec.rackBefore = await rackHeight(guest);
  let r = await readMissing(guest, rec.from);
  record(rec, missing, '押下の前', r);
  const pressAt = Date.now();
  if (rec.pressed.kind === 'Enter') await pressNamed(guest, 'Enter');
  else await slowDoubleClick(guest, rec.pressed.x, rec.pressed.y);
  for (const [at, ms] of [['押下の後 3000 ms', READ_AFTER_MS[0]], ['押下の後 30000 ms', READ_AFTER_MS[1]]]) {
    await sleepUntil(pressAt + ms);
    r = await readMissing(guest, r.pos);
    record(rec, missing, at, r);
  }
  rec.rack30 = await rackHeight(guest);
  rec.stage = '押下: 押した後 30 秒まで engine のログを読んだ';
  rec.completed = true;
}

/**
 * F8 opens the picker and FLEX is typed. The tile is located in the picture; route A is pressed on it, route B is pressed with Enter once the four letters are
 * drawn. rec.stage is the stage the route stopped at: the last one it reached (a press, once it was pressed).
 */
async function pick(guest, rec, base, missing) {
  await guest.focusDesktop();
  await fkeyPress(guest, 8);
  const list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null, PICKER_MS);
  if (!list) {
    rec.stage = '一覧: F8 で一覧が出ない';
    return;
  }
  const search = searchOf(list);
  const area = tilesOf(list);
  const width0 = pickerSearchWidth(await presented(guest, search));
  if (width0 !== 0) {
    rec.stage = `一覧: 開いた時点で検索欄が空でない（描画幅 ${width0}）`;
    return;
  }
  const initial = await settledTiles(guest, area, null);
  if (!initial) {
    rec.stage = '一覧: 絞り込み前のタイルが落ち着かない';
    return;
  }
  const typed = await typeWord(guest, search, width0);
  rec.widths = typed.widths;
  if (!typed.ok) {
    rec.stage = `入力: 検索欄に ${typed.at} が描かれない（描画幅 ${typed.widths.join(',') || '0'}）`;
    return;
  }
  const match = await settledTiles(guest, area, initial.layout);
  let target = null;
  if (!match) {
    rec.locate = '絞り込み後のタイルが落ち着かないため、画素で特定していない';
    rec.stage = 'タイルの特定: 絞り込み後のタイルが落ち着かない';
  } else {
    const frames = [match.pic];
    for (const ms of PULSE_GAPS_MS) {
      await sleep(ms);
      frames.push(await presented(guest, area));
    }
    const pulse = pickerPulseTarget(area, frames);
    const undimmed = pickerUndimmedTarget(area, initial.pic, match.pic);
    target = pulse ?? undimmed;
    if (target) {
      rec.locate = `FLEX のタイルを画素で特定した（${pulse ? 'pulse' : 'undimmed'} の点 ${hitText(target)}）`;
    } else {
      rec.locate = 'FLEX のタイルを画素で特定できない';
      rec.stage = 'タイルの特定: FLEX のタイルを画素で特定できない';
    }
  }
  if (rec.mode === 'enter') rec.pressed = { kind: 'Enter' };
  else if (target) rec.pressed = { kind: 'double-click', x: target.x, y: target.y };
  if (rec.pressed) await pressAndRead(guest, rec, missing);
}

/** Ctrl+Z takes back the row the press added, when the rack is taller than it was before the press (the undo of rackRemove in lib/windows.mjs) */
async function undoAdded(guest, rec) {
  const now = await rackHeight(guest);
  rec.rackClosed = now;
  if (rec.rackBefore === null || now === null || now <= rec.rackBefore) return;
  await guest.focusDesktop();
  await guest.ctrl('KeyZ', 'z', 90);
  await waitFor(async () => ((await rackHeight(guest)) === rec.rackBefore ? true : null), UNDO_MS);
  const rackAfter = await rackHeight(guest);
  rec.undo = { grewTo: now, rackAfter, restored: rackAfter === rec.rackBefore };
  await rackBack(guest);
}

/** one route: F8 opens the picker, FLEX is typed, the tile is located (or Enter is pressed), the log is read around the press; then the list is closed and the added row undone */
async function route(guest, results, def, missing, notes) {
  const rec = { key: def.key, name: def.name, mode: def.mode, from: await engineCount(guest), stage: '', locate: null, widths: [], rackBefore: null, rack30: null, rackClosed: null, pressed: null, pos: null, reads: [], undo: null, completed: false };
  results[def.slot] = rec;
  if (!(await ensureChannelRack(guest))) {
    rec.stage = 'Channel rack が出ない（F6 の後も）';
    notes.push(`${def.name}: ${rec.stage}。F8 は押さず、この経路は最後まで走らない`);
    return rec;
  }
  const base = await openLids(guest);
  try {
    await pick(guest, rec, base, missing);
    if (!rec.pressed) record(rec, missing, '押さない（押す前で止まった後）', await readMissing(guest, rec.from));
  } finally {
    await closeNew(guest, base);
    await rackBack(guest);
    await undoAdded(guest, rec);
    record(rec, missing, '後片付けと取消しの後（一覧を閉じ、追加された行を取り消した後）', await readMissing(guest, rec.pos ?? rec.from));
  }
  describeRoute(rec, notes);
  return rec;
}

/** the notes of one route: the stage it stopped at, the widths, the tile, the press, the rack's heights, each read of the engine's log, and the undo */
function describeRoute(rec, notes) {
  const n = rec.name;
  notes.push(`${n} 止まった段: ${rec.stage || '確認できない'}`);
  notes.push(`${n} 検索欄の描画幅（字ごと）: ${rec.widths.length ? rec.widths.join(', ') : '確認できない（入力の前で止まった）'}`);
  notes.push(`${n} タイルの特定: ${rec.locate ?? '確認できない（タイルの特定の前で止まった）'}`);
  notes.push(rec.pressed
    ? `${n} 押し方: ${rec.pressed.kind === 'Enter' ? 'Enter' : `二度押し at ${rec.pressed.x},${rec.pressed.y}（画素で求めたタイルの点）`}`
    : `${n} 押さない（押下の前後の読みは無い。止まった段は上の記述）`);
  notes.push(`${n} Channel rack の高さ: 押す前 ${rec.rackBefore ?? UNREAD}、30 秒後 ${rec.rack30 ?? UNREAD}、後片付けの後 ${rec.rackClosed ?? UNREAD}`);
  for (const r of rec.reads) notes.push(`${n} engine のログ（${r.at}）: 位置 ${r.pos}、missing-path ${r.missing} 行、取りこぼし ${r.lost}（読んだ行 ${r.total}）`);
  notes.push(rec.undo
    ? `${n} 取消し（Ctrl+Z）後の Channel rack の高さ ${rec.undo.rackAfter ?? UNREAD}（戻った ${rec.undo.restored}）`
    : `${n} 取消し: 行が増えていないため送らない`);
}

export default defineScenario({
  id: 'plugins/flex-missing-path-probe',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page, log }) {
    const notes = [];
    const errors = [];
    const missing = [];
    const results = { routeA: null, routeB: null, missingPaths: missing, engineState: null, pageErrors: 0, errors };
    let pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    try {
      for (const def of ROUTES) {
        try {
          await route(guest, results, def, missing, notes);
        } catch (e) {
          errors.push(def.name);
          notes.push(`${def.name} の段で例外: ${cut(e?.message ?? e)}`);
        }
      }
      const engineState = (await guest.state().catch(() => null))?.state ?? UNREAD;
      const count = (key) => missing.filter((m) => m.route === key).length;
      notes.push(`engine の状態: ${engineState}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      notes.push(`missing-path の行: 全 ${missing.length} 行（A ${count('A')} 行、B ${count('B')} 行）`);
      results.engineState = engineState;
      results.pageErrors = pageErrors;
      log(`(A) and (B) read; missing-path ${missing.length} (A ${count('A')}, B ${count('B')}); errors ${errors.length}, engine ${engineState}, page errors ${pageErrors}`);
      const ok = errors.length === 0 && Boolean(results.routeA?.completed) && Boolean(results.routeB?.completed);
      return { ok, engineState, notes, results };
    } finally {
      page.off('pageerror', onPageError);
    }
  },
});
