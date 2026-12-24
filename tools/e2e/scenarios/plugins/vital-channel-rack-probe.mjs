// plugins/vital-channel-rack-probe (Issue #3157): a diagnosis, not a check. Vital (an external plugin, loaded through the Fruity Wrapper) is put into the Channel rack by three
// routes, with real mouse and key events only, and the stage of each route is recorded (results and notes):
//   (a) the Channel rack's "+" (under the channels): the new windows, the text drawn after the click (the item names), and whether one of them is Vital;
//   (b) F8, the Plugin picker (TPlugListForm): the text drawn for the list, the Vital tile's drawn point, a slow double-click on that point, and the windows (class
//       and title) 30000 ms after the double-click (at once when no tile is drawn);
//   (c) the Channel rack's own text: a Vital text drawn inside the rack's rectangle after the (b) double-click is double-clicked, and the windows (class and title)
//       30000 ms after it; when no such text is drawn, the notes say that the Channel rack draws no Vital text and the windows are listed at once.
// The names are the text the engine draws (the window-API trace of TextOutW, ExtTextOutW and DrawTextW: the UTF-16 units in hex), not OCR. A drawn text is put in a window
// by its point only (the origin of the window, as for the picker tile), so the Vital text of another window inside the rectangle is a candidate too: every candidate is recorded.
// Also recorded: the engine's lines about insertion, plugin loading and Vital (the last 200), audio.detail(), the engine state and the page's uncaught exceptions. ok is true
// when the three routes run to their end without an exception: a Vital window is not a condition.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { ensureChannelRack } from '../../lib/input.mjs';
import { place } from '../../lib/layout.mjs';
import { slowDoubleClick } from '../../lib/plugins.mjs';
import { KEYS, PLUGIN_LIST, RACK_LAYOUT, rackBack, rackOf } from '../../lib/windows.mjs';

const VITAL = /Vital/i;
const DRAW_IN_PAGE = /window-api: (TextOutW|ExtTextOutW|DrawTextW) /;
const DRAW_LINE = /^(?:\[err\] )?window-api: (TextOutW|ExtTextOutW|DrawTextW) hdc=(\S+) x=(-?\d+) y=(-?\d+) c=(\d+) units=(.*)$/;
const ROUTE_LINE = /plugin|insert|xmod|\.dll|\.fst|\.nfo|\.vst3|enum-dir|LoadLibrary|GetProcAddress|EV_NEW|Vital|Fruity Wrapper/i;
const POPUP_MS = 3000;
const PICKER_MS = 15000;
const POLL_MS = 500;
const CLICK_INSET = 4;
const AFTER_CLICK_MS = 30000;
const LIST_MAX = 60;
const CHILD_MAX = 80;
const TAIL_LINES = 200;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const distinct = (xs) => [...new Set(xs)];

/** one drawn text of a trace line: the API, the point (x, y) of the DC, and the text decoded from its UTF-16 units; null for another line */
function drawOf(line) {
  const m = DRAW_LINE.exec(String(line));
  if (!m) return null;
  const units = m[6].split(' truncated')[0].trim();
  const text = units === '' ? '' : units.split(' ').map((u) => String.fromCharCode(parseInt(u, 16))).join('');
  return { api: m[1], hdc: m[2], x: Number(m[3]), y: Number(m[4]), chars: Number(m[5]), text, truncated: m[6].includes(' truncated') };
}

const engineCount = (guest) => guest.ev('window.__app.engineCount()');

/** the texts the engine drew since the position `from` (the window-API trace must be on), in drawing order */
async function drawsSince(guest, from) {
  const lines = await guest.ev(`window.__app.engineLogSince(${Number(from)}).lines.filter((l) => ${DRAW_IN_PAGE}.test(l))`);
  return lines.map(drawOf).filter(Boolean);
}

/** the engine's lines since `from` about insertion, plugin loading and Vital: the count, and the last TAIL_LINES of them */
async function routeLines(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${ROUTE_LINE}.test(l)) }; })()`);
  return { lost: r.lost, matched: r.lines.length, tail: r.lines.slice(-TAIL_LINES) };
}

const listOf = (t, base) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null;
const namedVital = (w) => VITAL.test(w.title ?? w.text ?? '') || w.cls === 'TPluginForm';

/** the windows now (top-level, with whether each is new since `base`; the visible child windows); the Vital-like ones are the titles or texts naming Vital and the plugin editors */
async function windowsNow(guest, base) {
  const t = await windowTable(guest);
  const top = t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, isNew: !base.has(w.lid), x: w.x, y: w.y, w: w.w, h: w.h }));
  const shown = t.children.filter((c) => c.vis);
  const children = shown.map((c) => ({ lid: c.lid, parent: c.parent, cls: c.cls, text: c.text }));
  const vitalLike = [...top, ...children].filter(namedVital).map((w) => ({ cls: w.cls, name: w.title ?? w.text }));
  return { top, children: children.slice(0, CHILD_MAX), childrenShown: children.length, vitalLike };
}

/** (a) the Channel rack's "+": one press with the mouse; the drop-down's new windows and the text drawn after the press are recorded, then they are closed */
async function plusRoute(guest, notes, results) {
  if (!(await ensureChannelRack(guest))) {
    notes.push('(a) Channel rack（TStepSeqForm）が出ていないため、「+」は押さない');
    results.plus = { rackShown: false };
    return;
  }
  const rack = await rackOf(guest);
  const at = place(rack, RACK_LAYOUT.plusX, RACK_LAYOUT.plusY);
  const base = await openLids(guest);
  const from = await engineCount(guest);
  await guest.click(at.x, at.y);
  const t0 = Date.now();
  while ((await newWindows(guest, base)).pops.length === 0 && Date.now() - t0 < POPUP_MS) await sleep(200);
  await sleep(1200);
  const after = await newWindows(guest, base);
  const drawn = distinct((await drawsSince(guest, from)).map((d) => d.text).filter((t) => t !== ''));
  const vitalItem = drawn.filter((t) => VITAL.test(t));
  const win = (w) => ({ lid: w.lid, cls: w.cls, title: w.title, x: w.x, y: w.y, w: w.w, h: w.h });
  const pops = after.pops.map(win);
  const others = after.others.map(win);
  const closed = await closeNew(guest, base);
  const rackAfter = await rackBack(guest);
  results.plus = { rackShown: true, rack: { x: rack.x, y: rack.y, w: rack.w, h: rack.h }, at: { x: at.x, y: at.y }, popups: pops, others, drawn: drawn.slice(0, LIST_MAX), readable: drawn.length > 0, vitalItem: drawn.length > 0 ? vitalItem : null, stillOpen: closed.length, rackAfter };
  notes.push(`(a) 「+」を Channel rack 矩形 ${rack.x},${rack.y} ${rack.w}x${rack.h} の (${at.x.toFixed(1)}, ${at.y.toFixed(1)}) guest px で押した`);
  notes.push(`(a) 押した後の新しい窓: ドロップダウン ${pops.length} 件、それ以外 ${others.length} 件${pops.length ? `（${pops.map((w) => `${w.cls} ${w.w}x${w.h} at ${w.x},${w.y}`).join('、')}）` : ''}`);
  notes.push(`(a) 押した後に描かれた文字（描画順、重複を除く、${Math.min(drawn.length, LIST_MAX)} 件）: ${JSON.stringify(drawn.slice(0, LIST_MAX))}`);
  notes.push(`(a) Vital に当たる項目: ${drawn.length === 0 ? '確認できない（描かれた文字が 0 件のため、項目名は読めない）' : vitalItem.length ? `あり（${JSON.stringify(vitalItem)}）` : 'なし（描かれた文字に Vital が無い）'}`);
  notes.push(`(a) 閉じた後: 残った新しい窓 ${closed.length} 件、Channel rack の表示 ${rackAfter}`);
}

/** (b) F8 opens the Plugin picker; the tile of Vital (its drawn point inside the list) is double-clicked; 30000 ms after it the windows are listed. pos.since is set to the engine position
 * just before the double-click: the texts drawn after it are the insertion's, the picker's own texts are before it */
async function f8Route(guest, notes, results, pos) {
  const base = await openLids(guest);
  await guest.focusDesktop();
  const from = await engineCount(guest);
  await guest.key(...KEYS.F8);
  const t0 = Date.now();
  let list = null, tile = null, draws = [];
  for (;;) {
    list = listOf(await windowTable(guest), base);
    draws = (await drawsSince(guest, from)).filter((d) => d.text !== '');
    tile = list ? draws.find((d) => VITAL.test(d.text) && d.x >= 0 && d.y >= 0 && d.x < list.w && d.y < list.h) ?? null : null;
    if (tile || Date.now() - t0 >= PICKER_MS) break;
    await sleep(POLL_MS);
  }
  const elapsedMs = Date.now() - t0;
  const drawn = distinct(draws.map((d) => d.text));
  const listDesc = list ? `${PLUGIN_LIST} ${list.w}x${list.h} at ${list.x},${list.y}` : 'なし';
  notes.push(`(b) F8 を押した後 ${elapsedMs} ms: 一覧 ${listDesc}、描かれた文字 ${drawn.length} 種（先頭 ${Math.min(drawn.length, LIST_MAX)} 件）: ${JSON.stringify(drawn.slice(0, LIST_MAX))}`);
  const clicked = tile !== null;
  let at = null;
  pos.since = await engineCount(guest);
  if (clicked) {
    at = { x: list.x + tile.x + CLICK_INSET, y: list.y + tile.y + CLICK_INSET };
    notes.push(`(b) Vital のタイル: 表示上の名前 "${tile.text}"、描いた点 (${tile.x}, ${tile.y})（${tile.api}、一覧の左上から）、押す位置 (${at.x}, ${at.y}) guest px`);
    await slowDoubleClick(guest, at.x, at.y);
    await sleep(AFTER_CLICK_MS);
  } else {
    notes.push(`(b) Vital の文字が一覧に描かれない（F8 から ${elapsedMs} ms まで）ため、押さない。窓は今の一覧を記録する`);
  }
  const windows = await windowsNow(guest, base);
  notes.push(`(b) ${clicked ? '二度押し後 30000 ms' : '押さない場合の今'}の窓一覧: 上位 ${windows.top.length} 件（新しい ${windows.top.filter((w) => w.isNew).length} 件）、表示中の子窓 ${windows.childrenShown} 件`);
  for (const w of windows.top) notes.push(`   上位: ${w.cls} "${w.title}"${w.isNew ? '（新しい）' : ''} ${w.x},${w.y} ${w.w}x${w.h}`);
  for (const c of windows.children) notes.push(`   子窓: ${c.cls} "${c.text}" 親 lid ${c.parent}`);
  notes.push(`(b) Vital の名の窓・プラグイン編集窓: ${windows.vitalLike.length ? JSON.stringify(windows.vitalLike) : 'なし'}`);
  const closed = await closeNew(guest, base);
  const rackAfter = await rackBack(guest);
  notes.push(`(b) 閉じた後: 残った新しい窓 ${closed.length} 件、Channel rack の表示 ${rackAfter}`);
  results.f8 = {
    list: list ? { x: list.x, y: list.y, w: list.w, h: list.h } : null,
    drawn: drawn.slice(0, LIST_MAX),
    elapsedMs,
    tile: clicked ? { x: tile.x, y: tile.y, api: tile.api, name: tile.text } : null,
    click: at,
    afterMs: clicked ? AFTER_CLICK_MS : 0,
    windows,
    stillOpen: closed.length,
    rackAfter,
  };
}

/** (c) the Channel rack's own text: the texts drawn inside its rectangle since `since` (the position before the (b) double-click). A Vital text there is double-clicked, and 30000 ms after it the windows are listed */
async function rackRoute(guest, notes, results, since) {
  if (!(await ensureChannelRack(guest))) {
    notes.push(`(c) Channel rack（TStepSeqForm）が出ていないため、${UNREAD}（押さない）`);
    results.rack = { rackShown: false };
    return;
  }
  const rack = await rackOf(guest);
  const base = await openLids(guest);
  const inRack = (await drawsSince(guest, since)).filter((d) => d.text !== '' && d.x >= 0 && d.y >= 0 && d.x < rack.w && d.y < rack.h);
  const drawn = distinct(inRack.map((d) => d.text));
  const candidates = inRack.filter((d) => VITAL.test(d.text));
  const tile = candidates[0] ?? null;
  notes.push(`(c) Channel rack 矩形 ${rack.x},${rack.y} ${rack.w}x${rack.h} の中に描かれた文字（(b) の二度押し後、重複を除く、${Math.min(drawn.length, LIST_MAX)} 件）: ${JSON.stringify(drawn.slice(0, LIST_MAX))}`);
  let at = null;
  if (tile) {
    at = { x: rack.x + tile.x + CLICK_INSET, y: rack.y + tile.y + CLICK_INSET };
    notes.push(`(c) Channel rack の Vital の文字: 表示上の名前 "${tile.text}"、描いた点 (${tile.x}, ${tile.y})（${tile.api}、矩形の左上から）、押す位置 (${at.x}, ${at.y}) guest px、候補 ${candidates.length} 件`);
    await slowDoubleClick(guest, at.x, at.y);
    await sleep(AFTER_CLICK_MS);
  } else {
    notes.push(`(c) ${UNREAD}（Channel rack に Vital の文字が描かれない）。押さない。窓は今の一覧を記録する`);
  }
  const windows = await windowsNow(guest, base);
  notes.push(`(c) ${tile ? '二度押し後 30000 ms' : '押さない場合の今'}の窓一覧: 上位 ${windows.top.length} 件（新しい ${windows.top.filter((w) => w.isNew).length} 件）、表示中の子窓 ${windows.childrenShown} 件`);
  for (const w of windows.top) notes.push(`   上位: ${w.cls} "${w.title}"${w.isNew ? '（新しい）' : ''} ${w.x},${w.y} ${w.w}x${w.h}`);
  for (const c of windows.children) notes.push(`   子窓: ${c.cls} "${c.text}" 親 lid ${c.parent}`);
  notes.push(`(c) Vital の名の窓・プラグイン編集窓: ${windows.vitalLike.length ? JSON.stringify(windows.vitalLike) : 'なし'}`);
  const closed = await closeNew(guest, base);
  const rackAfter = await rackBack(guest);
  notes.push(`(c) 閉じた後: 残った新しい窓 ${closed.length} 件、Channel rack の表示 ${rackAfter}`);
  results.rack = {
    rackShown: true,
    rect: { x: rack.x, y: rack.y, w: rack.w, h: rack.h },
    drawn: drawn.slice(0, LIST_MAX),
    candidates: candidates.slice(0, LIST_MAX).map((d) => ({ x: d.x, y: d.y, api: d.api, hdc: d.hdc, name: d.text })),
    click: at,
    afterMs: tile ? AFTER_CLICK_MS : 0,
    windows,
    stillOpen: closed.length,
    rackAfter,
  };
}

export default defineScenario({
  id: 'plugins/vital-channel-rack-probe',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page, log }) {
    const notes = [];
    const results = {};
    const errors = [];
    let pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      const start = await engineCount(guest);
      const pos = { since: start };
      const stages = [
        ['(a)', () => plusRoute(guest, notes, results)],
        ['(b)', () => f8Route(guest, notes, results, pos)],
        ['(c)', () => rackRoute(guest, notes, results, pos.since)],
      ];
      for (const [name, fn] of stages) {
        try {
          await fn();
        } catch (e) {
          errors.push(name);
          notes.push(`${name} の段で例外: ${cut(e?.message ?? e)}`);
        }
      }
      const route = await routeLines(guest, start).catch(() => ({ lost: null, matched: null, tail: null }));
      const audio = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null').catch(() => UNREAD);
      const end = (await guest.state().catch(() => null)) ?? { state: UNREAD };
      notes.push(route.tail
        ? `engine log: Vital・Fruity Wrapper・挿入・プラグイン読込に関係する行 ${route.matched} 行（取りこぼし ${route.lost}）、末尾 ${route.tail.length} 行を results.engineLog.tail に記録`
        : `engine log: 行 ${UNREAD}`);
      notes.push(`audio.detail(): ${cut(JSON.stringify(audio), 400)}`);
      notes.push(`engine の状態: ${end.state}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      results.engineLog = { matched: route.matched, lost: route.lost, tail: route.tail };
      results.audio = audio;
      results.engineState = end.state;
      results.pageErrors = pageErrors;
      results.errors = errors;
      log(`(a), (b) and (c) recorded; errors ${errors.length}, engine ${end.state}, page errors ${pageErrors}`);
      return { ok: errors.length === 0, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
