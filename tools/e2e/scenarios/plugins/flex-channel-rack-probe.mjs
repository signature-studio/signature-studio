// plugins/flex-channel-rack-probe (Issue #2987, the follow-up of #2977): a diagnosis, not a check. FLEX is put into the Channel rack from the F8 Plugin picker
// (TPlugListForm) by two routes, each with its own F8 open and close, with real mouse and key events only:
//   (A) "FLEX" is typed one character at a time (after each, the search's width is measured in pixels); the FLEX tile is located in the picture
//       (lib/picker-picture.mjs, no text is read); the tile is double-clicked;
//   (B) "FLEX" is typed the same way, then Enter is pressed once the four letters are drawn (whether or not the tile was located).
// Each route records: the stage it stopped at (the tile, the press, the insertion or the window); the Channel rack height before the press and after it (3000 ms
// and 30000 ms); the windows new since the press at those times (class, title, place and size, the child windows included); whether the list closed; the engine
// lines about FLEX, TPluginForm, opengl32, wgl and window-api (the count lost and the tail); the nonSilentQuanta growth and the engine state; and the Channel rack
// height after the added row is undone with Ctrl+Z (the undo of rackRemove in lib/windows.mjs).
// ok is true when both routes ran to their end without an exception: each pressed and measured (3000 ms and 30000 ms; completed). A route that stops before the
// press (no Channel rack, no list, a search that is not empty or does not draw, no settled tiles, or no tile located in route A) is not completed, so ok is false,
// and its stage is in results. ok does not say that the insertion or a window happened, and a FLEX window is not a condition.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, waitTable, windowTable } from '../../lib/common.mjs';
import { detail } from '../../lib/audio.mjs';
import { sleep } from '../../lib/flow.mjs';
import { charKey, ensureChannelRack, fkeyPress, pressNamed, shiftKey, waitFor } from '../../lib/input.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { pickerPulseTarget, pickerSearchWidth, pickerTileLayout, pickerUndimmedTarget } from '../../lib/picker-picture.mjs';
import { slowDoubleClick } from '../../lib/plugins.mjs';
import { childRect, PLUGIN_LIST, presented, RACK, rackBack } from '../../lib/windows.mjs';

const WORD = 'FLEX';
const FLEX = /FLEX/i;
const ROUTE_LINE = /FLEX|TPluginForm|opengl32|wgl|window-api/i;
const PICKER_MS = 15000;
const KEY_MS = 5000;
const SETTLE_MS = 600;
const PULSE_GAPS_MS = [300, 350];
const AFTER_MS = [3000, 30000];
const UNDO_MS = 4000;
const TAIL_LINES = 100;
const CHILD_MAX = 80;
const ROUTE_A = '(A) 求めたタイルの二度押し';
const ROUTE_B = '(B) 絞り込み後の Enter';
const UNREAD = '確認できない';

const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const rackHeight = async (guest) => (await childRect(guest, RACK))?.h ?? null;
const sleepUntil = (t) => sleep(Math.max(0, t - Date.now()));
const label = (w) => w.title ?? w.text ?? '';
const isFlexLike = (w) => FLEX.test(label(w)) || w.cls === 'TPluginForm';
const windowText = (w) => `${w.cls} "${label(w)}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : `${w.x},${w.y} ${w.w}x${w.h}`}`;
const hitText = (h) => (h ? `${h.x},${h.y} (box ${h.box.join(',')}, ${h.pixels}px, ${h.components} comps)` : 'なし');
const grew = (rec, w) => rec.rackBefore !== null && w.rack !== null && w.rack > rec.rackBefore;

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

/** the windows at this moment (the lids of the top-level and of the child windows): the baseline of the windows a press opens */
async function snapshot(guest) {
  const t = await windowTable(guest);
  return { top: new Set(t.top.map((w) => w.lid)), children: new Set(t.children.map((c) => c.lid)) };
}

/** the windows now: the top-level ones new since the press (not the list itself), the shown child windows new since the press, and whether the list is still open */
async function windowsSince(guest, since, listLid) {
  const t = await windowTable(guest);
  const top = t.top.filter((w) => !since.top.has(w.lid) && w.lid !== listLid).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, x: w.x, y: w.y, w: w.w, h: w.h }));
  const children = t.children.filter((c) => c.vis && !since.children.has(c.lid)).map((c) => {
    const r = absoluteRect(t, c.lid);
    return { lid: c.lid, parent: c.parent, cls: c.cls, text: c.text, rect: r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null };
  });
  return {
    rack: await rackHeight(guest),
    listOpen: t.top.some((w) => w.lid === listLid),
    top,
    children: children.slice(0, CHILD_MAX),
    childCount: children.length,
    flex: [...top, ...children].filter(isFlexLike).map((w) => ({ cls: w.cls, name: label(w) })),
  };
}

/** the engine's lines since `from` about the insertion: the count of the matching lines, the lines lost, and the last TAIL_LINES of them */
async function routeLines(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${ROUTE_LINE}.test(l)) }; })()`);
  return { lost: r.lost, matched: r.lines.length, tail: r.lines.slice(-TAIL_LINES) };
}

const nonSilent = async (guest) => (await detail(guest))?.nonSilentQuanta ?? null;

/** the stage the route stopped at after the press: the press (the list stays open and the rack does not grow), the insertion (the list closed, the rack does not grow), or the window */
function afterPressStage(rec) {
  const seen = [rec.at3, rec.at30];
  if (!seen.some((w) => grew(rec, w))) {
    return rec.at30.listOpen
      ? '押下: 押した後 30 秒まで一覧が閉じず、Channel rack も増えない'
      : '挿入: 一覧は閉じたが、Channel rack の高さが増えない';
  }
  if (seen.some((w) => w.flex.length > 0)) return '窓の表示: FLEX の名または TPluginForm のウィンドウが出た';
  if (seen.some((w) => w.top.length + w.childCount > 0)) return '窓の表示: FLEX のウィンドウは無く、別の新しいウィンドウだけが出た';
  return '窓の表示: 挿入の後、新しいウィンドウが 0 件';
}

/** the press (Enter, or the slow double-click on the tile), then the windows 3000 ms and 30000 ms after it, the engine's lines and the audio */
async function pressAndWatch(guest, rec, list) {
  rec.rackBefore = await rackHeight(guest);
  const since = await snapshot(guest);
  const from = await engineCount(guest);
  const audio0 = await nonSilent(guest);
  const pressAt = Date.now();
  if (rec.pressed.kind === 'Enter') await pressNamed(guest, 'Enter');
  else await slowDoubleClick(guest, rec.pressed.x, rec.pressed.y);
  await sleepUntil(pressAt + AFTER_MS[0]);
  rec.at3 = await windowsSince(guest, since, list.lid);
  await sleepUntil(pressAt + AFTER_MS[1]);
  rec.at30 = await windowsSince(guest, since, list.lid);
  rec.engineLog = await routeLines(guest, from);
  const audio1 = await nonSilent(guest);
  rec.audio = { before: audio0, after: audio1, delta: audio0 === null || audio1 === null ? null : audio1 - audio0 };
  rec.engineState = (await guest.state().catch(() => null))?.state ?? UNREAD;
  rec.stage = afterPressStage(rec);
}

/**
 * F8 opens the picker and FLEX is typed. The tile is located in the picture; route A is pressed on it, route B is pressed with Enter once the four letters are
 * drawn. rec.stage is the stage the route stopped at: the last one it reached (a press, the insertion or the window, once it was pressed).
 */
async function pick(guest, rec, base) {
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
    rec.tile = { pulse, undimmed, target: target ? { x: target.x, y: target.y, by: pulse ? 'pulse' : 'undimmed' } : null };
    if (target) {
      rec.locate = `FLEX のタイルを画素で特定した（${pulse ? 'pulse' : 'undimmed'} の点 ${target.x},${target.y}）`;
    } else {
      rec.locate = 'FLEX のタイルを画素で特定できない';
      rec.stage = 'タイルの特定: FLEX のタイルを画素で特定できない';
    }
  }
  if (rec.mode === 'enter') rec.pressed = { kind: 'Enter' };
  else if (target) rec.pressed = { kind: 'double-click', x: target.x, y: target.y };
  if (rec.pressed) await pressAndWatch(guest, rec, list);
}

/** Ctrl+Z takes back the row the press added, when the rack is taller than it was before the press (the undo of rackRemove in lib/windows.mjs) */
async function undoAdded(guest, rec) {
  const now = await rackHeight(guest);
  if (rec.rackBefore === null || now === null || now <= rec.rackBefore) return;
  await guest.focusDesktop();
  await guest.ctrl('KeyZ', 'z', 90);
  await waitFor(async () => ((await rackHeight(guest)) === rec.rackBefore ? true : null), UNDO_MS);
  const rackAfter = await rackHeight(guest);
  rec.undo = { grewTo: now, rackAfter, restored: rackAfter === rec.rackBefore };
  await rackBack(guest);
}

/** one route: F8 opens the picker, FLEX is typed, the tile is located (or Enter is pressed), the press is watched; then the list is closed and the added row undone */
async function route(guest, name, mode, notes) {
  const rec = { name, mode, stage: '', locate: null, rackShown: false, rackBefore: null, widths: [], tile: null, pressed: null, at3: null, at30: null, engineLog: null, audio: null, engineState: null, closedLeft: null, undo: null, completed: false };
  rec.rackShown = Boolean(await ensureChannelRack(guest));
  if (!rec.rackShown) {
    rec.stage = 'Channel rack が出ない（F6 の後も）';
    notes.push(`${name}: ${rec.stage}。F8 は押さず、この経路は最後まで走らない`);
    return rec;
  }
  const base = await openLids(guest);
  try {
    await pick(guest, rec, base);
  } finally {
    rec.closedLeft = (await closeNew(guest, base)).length;
    await rackBack(guest);
    await undoAdded(guest, rec);
  }
  rec.completed = Boolean(rec.at30);
  describeRoute(rec, notes);
  return rec;
}

/** the notes of one route: the stage it stopped at, the widths, the tile, the press, the rack's heights, the windows, the list, the engine lines, the audio and the undo */
function describeRoute(rec, notes) {
  const n = rec.name;
  notes.push(`${n} 止まった段: ${rec.stage}`);
  notes.push(`${n} 検索欄の描画幅（字ごと）: ${rec.widths.length ? rec.widths.join(', ') : '確認できない（入力の前で止まった）'}`);
  notes.push(`${n} タイルの特定: ${rec.locate ?? '確認できない（タイルの特定の前で止まった）'}; pulse ${hitText(rec.tile?.pulse)}、undimmed ${hitText(rec.tile?.undimmed)}`);
  if (!rec.pressed) {
    notes.push(`${n} 押さない（押下と挿入は確認できない。止まった段は上の記述）`);
    return;
  }
  notes.push(rec.pressed.kind === 'Enter'
    ? `${n} 押し方: Enter。経路 B の定義どおり、四字を入力し終えた後に押した（タイルの特定の結果によらない）`
    : `${n} 押し方: 二度押し at ${rec.pressed.x},${rec.pressed.y}（画素で求めたタイルの点）`);
  notes.push(`${n} Channel rack の高さ: 押す前 ${rec.rackBefore ?? UNREAD}、3 秒後 ${rec.at3.rack ?? UNREAD}、30 秒後 ${rec.at30.rack ?? UNREAD}（3 秒後に増えたか ${grew(rec, rec.at3)}、30 秒後に増えたか ${grew(rec, rec.at30)}）`);
  notes.push(`${n} 3 秒後の新しいウィンドウ: 上位 ${rec.at3.top.length} 件 ${rec.at3.top.map(windowText).join(' | ') || 'なし'}; 子ウィンドウ ${rec.at3.childCount} 件 ${rec.at3.children.slice(0, 5).map(windowText).join(' | ') || 'なし'}; FLEX 系 ${JSON.stringify(rec.at3.flex)}`);
  notes.push(`${n} 30 秒後の新しいウィンドウ: 上位 ${rec.at30.top.length} 件 ${rec.at30.top.map(windowText).join(' | ') || 'なし'}; 子ウィンドウ ${rec.at30.childCount} 件 ${rec.at30.children.slice(0, 5).map(windowText).join(' | ') || 'なし'}; FLEX 系 ${JSON.stringify(rec.at30.flex)}`);
  notes.push(`${n} 一覧: 3 秒後に閉じていた ${!rec.at3.listOpen}、30 秒後に閉じていた ${!rec.at30.listOpen}`);
  const last = rec.engineLog.tail.at(-1) ?? UNREAD;
  notes.push(`${n} エンジンのログ（FLEX・TPluginForm・opengl32・wgl・window-api）: ${rec.engineLog.matched} 行（取りこぼし ${rec.engineLog.lost}）、末尾 ${cut(last, 200)}`);
  notes.push(`${n} audio: nonSilentQuanta の増分 ${rec.audio.delta ?? UNREAD}; engine の状態 ${rec.engineState}`);
  notes.push(`${n} 閉じた後: 残った新しいウィンドウ ${rec.closedLeft} 件`);
  notes.push(rec.undo
    ? `${n} 取消し（Ctrl+Z）後の Channel rack の高さ ${rec.undo.rackAfter ?? UNREAD}（戻った ${rec.undo.restored}）`
    : `${n} 取消し: 行が増えていないため送らない`);
}

export default defineScenario({
  id: 'plugins/flex-channel-rack-probe',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page, log }) {
    const notes = [];
    const errors = [];
    const results = { routeA: null, routeB: null };
    let pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      for (const [name, mode, key] of [[ROUTE_A, 'dblclick', 'routeA'], [ROUTE_B, 'enter', 'routeB']]) {
        try {
          results[key] = await route(guest, name, mode, notes);
        } catch (e) {
          errors.push(name);
          notes.push(`${name} の段で例外: ${cut(e?.message ?? e)}`);
        }
      }
      const engineState = (await guest.state().catch(() => null))?.state ?? UNREAD;
      notes.push(`engine の状態: ${engineState}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      results.engineState = engineState;
      results.pageErrors = pageErrors;
      results.errors = errors;
      log(`(A) and (B) recorded; errors ${errors.length}, engine ${engineState}, page errors ${pageErrors}`);
      const ok = errors.length === 0 && Boolean(results.routeA?.completed) && Boolean(results.routeB?.completed);
      return { ok, engineState, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
