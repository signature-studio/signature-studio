// plugins/khs-filter-route-probe (Issue #3151, the diagnosis of #3126): a diagnosis, not a check. kHs Filter is looked for in the two lists that put a plugin into a Mixer
// insert, with real mouse and key events only, and the stage each route stops at is recorded (results and notes):
//   (a) Mixer Insert 1 > Slot 1 > More plugins... (the chooser, TPluginListForm, "Select effect plugin");
//   (b) F8, the Plugin picker (TPlugListForm).
// Each list is recorded the same way: the text drawn from the action that opens it until the search word is typed, the text drawn after it, whether the name kHs Filter is drawn, and, only when its
// drawn point lies inside the list's area (for (b), the picker's tile area), a slow double-click on that point and the windows (class and title) 30000 ms later; otherwise the windows are recorded at once.
// The word is typed into (a) with typeText, and into (b) one character at a time, each key's records and its glyph in the search header awaited (as lib/mixer.mjs does for TPlugListForm),
// so a character that does not show is recorded as the stage the typing stops at, not as a name that is not drawn.
// Also recorded: (c) the Plugin database's Installed\Effects\VST3 listing in the page's log (installedListings and installedOrder, read only); (d) the engine's lines about
// insertion and plugin loading (the last 200), audio.detail(), the engine state and the page's uncaught exceptions. The names are the text the engine draws (the window-API
// trace of TextOutW, ExtTextOutW and DrawTextW), not OCR. ok is true when (a) and (b) run to their end without an exception: a kHs Filter window is not a condition.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, pixelHashRegion, waitTable, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { charKey, ensureMixer, markSeq, typeText, waitFor } from '../../lib/input.mjs';
import { classifyKeyDelivery } from '../../lib/mixer.mjs';
import { pickerSearchWidth } from '../../lib/picker-picture.mjs';
import { databaseLines, installedListings, installedOrder, openSlotPicker, slowDoubleClick } from '../../lib/plugins.mjs';
import { KEYS, PLUGIN_LIST, presented } from '../../lib/windows.mjs';

const WORD = 'khs';
const KHS = /khs\s*filter/i;
const CHOOSER = 'Select effect plugin';
const CHOOSER_CLASS = 'TPluginListForm';
const MORE_PLUGINS = { dx: 58, dy: 10 };
const CHOOSER_SEARCH = { dx: 231, dy: 29 };
const VST3_EFFECTS = /installed[\\/]effects[\\/]vst3/i;
const DRAW_IN_PAGE = /window-api: (TextOutW|ExtTextOutW|DrawTextW) /;
const API_NAME = /window-api: (\S+)/;
const DRAW_LINE = /^(?:\[err\] )?window-api: (TextOutW|ExtTextOutW|DrawTextW) hdc=(\S+) x=(-?\d+) y=(-?\d+) c=(\d+) units=(.*)$/;
const ROUTE_LINE = /plugin|insert|xmod|\.dll|\.fst|\.nfo|\.vst3|enum-dir|LoadLibrary|GetProcAddress|EV_NEW|khs|heartcore/i;
const CHOOSER_MS = 30000;
const PICKER_MS = 30000;
const GLYPH_MS = 15000;
const LOST_MS = 2500;
const KEY_SETTLE_MS = 4000;
const SETTLE_MS = 1200;
const SEARCH_MS = 5000;
const SETTLE_AFTER_MS = 1000;
const POLL_MS = 500;
const CLICK_INSET = 4;
const AFTER_CLICK_MS = 30000;
const LIST_MAX = 150;
const CHILD_MAX = 80;
const TAIL_LINES = 200;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const distinct = (xs) => [...new Set(xs)];
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const listRect = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h });
const windowText = (w) => `${w.cls} "${w.title}" ${w.x},${w.y} ${w.w}x${w.h}`;
const newRecord = () => ({ stage: '', listMs: null, listShown: false, list: null, drawnBefore: [], khsBefore: false, drawnAfter: [], drawnDcs: [], khsDrawn: [], paintChanged: null, keys: [], headerOpen: null, typedStop: null, tile: null, click: null, afterMs: 0, windows: null, stillOpen: null });

/** the chooser's area is the whole chooser (a small window of rows); the picker's is its tile area (lib/mixer.mjs: the right half, the middle 70 % of the height), relative to the list's top-left */
const chooserArea = (list) => ({ x: 0, y: 0, w: list.w, h: list.h });
const pickerTileArea = (list) => ({ x: Math.round(list.w * 0.5), y: Math.round(list.h * 0.15), w: Math.round(list.w * 0.42), h: Math.round(list.h * 0.7) });

/** one drawn text of a trace line: the API, the DC, the point (x, y) of the DC and the text decoded from its UTF-16 units; null for another line */
function drawOf(line) {
  const m = DRAW_LINE.exec(String(line));
  if (!m) return null;
  const units = m[6].split(' truncated')[0].trim();
  const text = units === '' ? '' : units.split(' ').map((u) => String.fromCharCode(parseInt(u, 16))).join('');
  return { api: m[1], hdc: m[2], x: Number(m[3]), y: Number(m[4]), text, truncated: m[6].includes(' truncated') };
}

/** the texts the engine drew since the position `from` (the window-API trace must be on), in drawing order, without the empty ones */
async function textsSince(guest, from) {
  const lines = await guest.ev(`window.__app.engineLogSince(${Number(from)}).lines.filter((l) => ${DRAW_IN_PAGE}.test(l))`);
  return lines.map(drawOf).filter((d) => d !== null && d.text !== '');
}

/** the engine's lines since `from` about insertion and plugin loading: the count, the lines lost, and the last TAIL_LINES of them */
async function routeLines(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${ROUTE_LINE}.test(l)) }; })()`);
  return { lost: r.lost, matched: r.lines.length, tail: r.lines.slice(-TAIL_LINES) };
}

/** the windows now: the top-level ones new since `base`, the visible child windows new since `kids`, and the names that are kHs Filter's or a plugin editor's */
async function windowsNow(guest, base, kids) {
  const t = await windowTable(guest);
  const top = t.top.filter((w) => !base.has(w.lid)).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, x: w.x, y: w.y, w: w.w, h: w.h }));
  const children = t.children.filter((c) => c.vis && !kids.has(c.lid)).map((c) => ({ lid: c.lid, parent: c.parent, cls: c.cls, text: c.text }));
  const named = [...top, ...children].filter((w) => KHS.test(w.title ?? w.text ?? '') || w.cls === 'TPluginForm').map((w) => ({ cls: w.cls, name: w.title ?? w.text }));
  return { top, children: children.slice(0, CHILD_MAX), childCount: children.length, named };
}

const childLids = async (guest) => new Set((await windowTable(guest)).children.map((c) => c.lid));

/** the drawn texts since `from` once the name kHs Filter is drawn (and SETTLE_AFTER_MS later), or after SEARCH_MS without it */
async function afterSearch(guest, from) {
  const t0 = Date.now();
  for (;;) {
    const draws = await textsSince(guest, from);
    if (draws.some((d) => KHS.test(d.text))) {
      await sleep(SETTLE_AFTER_MS);
      return textsSince(guest, from);
    }
    if (Date.now() - t0 >= SEARCH_MS) return draws;
    await sleep(POLL_MS);
  }
}

/** the first drawn point of the name kHs Filter inside `area`, or null. BeginPaint hands the screen DC (decision 0123), so the DC does not tell the list from the windows under it: the area does */
const tileOf = (draws, area) => draws.find((d) => KHS.test(d.text) && d.x >= area.x && d.y >= area.y && d.x < area.x + area.w && d.y < area.y + area.h) ?? null;

/** the texts drawn from the action that opens the list (after `fromList`) until the search word is typed: read once the list is shown and settled */
async function readBefore(guest, rec, fromList) {
  await sleep(SETTLE_MS);
  const texts = distinct((await textsSince(guest, fromList)).map((d) => d.text));
  rec.khsBefore = texts.some((t) => KHS.test(t));
  rec.drawnBefore = texts.slice(0, LIST_MAX);
}

/** the input records the page keeps after `mark`, polled every 2 ms until one is processed and none is pending, or the limit: the counts (lib/mixer.mjs's pickerTypeChar waits the same way) */
function keyRecords(page, mark, ms) {
  return page.evaluate(({ m, limit }) => new Promise((resolve) => {
    const t0 = performance.now();
    const snap = () => {
      const rs = (window.__app?.latency?.records ?? []).filter((r) => r.seq > m);
      const pending = rs.filter((r) => r.tIdle === null && r.dropped === null).length;
      const dropped = rs.filter((r) => r.dropped !== null).length;
      return { ok: rs.length >= 1 && pending === 0, count: rs.length, pending, dropped };
    };
    const check = () => {
      const s = snap();
      if (s.ok || performance.now() - t0 >= limit) return resolve(s);
      setTimeout(check, 2);
    };
    check();
  }), { m: mark, limit: ms });
}

/** one search character, as lib/mixer.mjs types it: the key down is sent and its records awaited before the key up; a key down with no record (the focus left the desktop) sends no key up */
async function typeGatedChar(guest, ch) {
  const k = charKey(ch);
  const downMark = await markSeq(guest.page);
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: k.code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: 0 });
  const down = await keyRecords(guest.page, downMark, KEY_SETTLE_MS);
  if (down.count === 0) return classifyKeyDelivery(down, { ok: false, count: 0, pending: 0, dropped: 0, skipped: true });
  const upMark = await markSeq(guest.page);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: k.code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: 0 });
  const up = await keyRecords(guest.page, upMark, KEY_SETTLE_MS);
  return classifyKeyDelivery(down, up);
}

/** the word typed into the F8 list one character at a time: each character's key records, then its glyph in the search header (the header's amber width grows), are awaited before the next; the first character that does not show ends the typing (no retry: the stage is the record) */
async function typeWordGated(guest, rec, list) {
  const search = { x: list.x + list.w / 2 - 180, y: list.y, w: 360, h: 65 };
  let width;
  try {
    width = pickerSearchWidth(await presented(guest, search));
  } catch (e) {
    rec.stage = `入力: 検索欄を読めない（${cut(e?.message ?? e)}）。文字は送らない`;
    return false;
  }
  rec.headerOpen = width;
  for (let n = 0; n < WORD.length; n++) {
    const ch = WORD[n];
    let last = width;
    const delivery = await typeGatedChar(guest, ch);
    const next = delivery.focusLost ? null : await waitFor(async () => {
      last = pickerSearchWidth(await presented(guest, search));
      return last > width ? last : null;
    }, delivery.ok ? GLYPH_MS : LOST_MS);
    rec.keys.push({ ch, delivery: delivery.diag, width: next ?? last });
    if (!next) {
      rec.typedStop = n + 1;
      rec.stage = `入力: "${WORD}" の ${n + 1} 文字目 "${ch}" の後、検索欄の幅が増えない（キー ${delivery.diag}、欄の幅 ${width}→${last}、検索欄は画素で読んだ）。以降の文字は送らず、押さない`;
      return false;
    }
    width = next;
  }
  return true;
}

/** the word is typed (by `typeWord`) and the texts drawn after it are recorded; the name's drawn point inside `area` is double-clicked, and the windows are recorded 30000 ms later; without such a point the windows are recorded at once */
async function typeAndWatch(guest, rec, list, area, base, kids, typeWord) {
  const paintBefore = await pixelHashRegion(guest, list);
  const from = await engineCount(guest);
  const typed = await typeWord();
  const draws = typed ? await afterSearch(guest, from) : await textsSince(guest, from);
  rec.paintChanged = (await pixelHashRegion(guest, list)) !== paintBefore;
  const texts = distinct(draws.map((d) => d.text));
  rec.drawnAfter = texts.slice(0, LIST_MAX);
  rec.khsDrawn = texts.filter((t) => KHS.test(t));
  rec.drawnDcs = distinct(draws.map((d) => d.hdc));
  if (!typed) {
    rec.windows = await windowsNow(guest, base, kids);
    return;
  }
  const tile = tileOf(draws, area);
  if (tile) {
    rec.tile = { x: tile.x, y: tile.y, api: tile.api, hdc: tile.hdc, name: tile.text };
    rec.click = { x: list.x + tile.x + CLICK_INSET, y: list.y + tile.y + CLICK_INSET };
    rec.stage = '押下: 二度押し後 30000 ms の窓を記録';
    await slowDoubleClick(guest, rec.click.x, rec.click.y);
    await sleep(AFTER_CLICK_MS);
    rec.afterMs = AFTER_CLICK_MS;
  } else if (rec.khsDrawn.length) {
    rec.stage = '描画: kHs Filter の名は描かれるが、領域の内側に描かれた点が無い（押さない）';
  } else if (draws.length === 0) {
    rec.stage = `描画: "${WORD}" の入力後に文字描画（TextOutW・ExtTextOutW・DrawTextW）が 0 件のため、kHs Filter の名は読めない（描かれないのか、この経路に乗らないのか分けられない。押さない）`;
  } else {
    rec.stage = `描画: "${WORD}" の入力後に kHs Filter の名が描かれない（押さない）`;
  }
  rec.windows = await windowsNow(guest, base, kids);
}

/** (a) Insert 1 > Slot 1 > More plugins... opens the chooser; the search is clicked and the word typed */
async function chooserPath(guest, rec, base, kids) {
  const picker = await openSlotPicker(guest);
  if (picker.error || !picker.pop) {
    rec.stage = `picker: Insert 1 の Slot 1 の picker が出ない（${picker.error ?? '不明'}）`;
    return;
  }
  const fromList = await engineCount(guest);
  await guest.click(picker.pop.x + MORE_PLUGINS.dx, picker.pop.y + MORE_PLUGINS.dy);
  const t0 = Date.now();
  const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === CHOOSER_CLASS && !base.has(w.lid) && w.title === CHOOSER) ?? null, CHOOSER_MS);
  rec.listMs = Date.now() - t0;
  if (!chooser) {
    rec.stage = `一覧: 「More plugins...」の後、${CHOOSER_MS} ms まで chooser（${CHOOSER_CLASS}「${CHOOSER}」）が出ない`;
    rec.windows = await windowsNow(guest, base, kids);
    return;
  }
  rec.listShown = true;
  rec.list = listRect(chooser);
  await readBefore(guest, rec, fromList);
  await guest.click(chooser.x + CHOOSER_SEARCH.dx, chooser.y + chooser.h - CHOOSER_SEARCH.dy);
  await sleep(400);
  await typeAndWatch(guest, rec, chooser, chooserArea(chooser), base, kids, async () => {
    await typeText(guest, WORD);
    return true;
  });
}

/** (b) F8 opens the Plugin picker (TPlugListForm); its search has the keyboard focus, so the word is typed at once */
async function f8Path(guest, rec, base, kids) {
  await guest.focusDesktop();
  const fromList = await engineCount(guest);
  await guest.key(...KEYS.F8);
  const t0 = Date.now();
  const list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null, PICKER_MS);
  rec.listMs = Date.now() - t0;
  if (!list) {
    rec.stage = `一覧: F8 で ${PICKER_MS} ms まで一覧（TPlugListForm）が出ない`;
    return;
  }
  rec.listShown = true;
  rec.list = listRect(list);
  await readBefore(guest, rec, fromList);
  await typeAndWatch(guest, rec, list, pickerTileArea(list), base, kids, () => typeWordGated(guest, rec, list));
}

/** one route: its list, then the windows that are new are closed (the record is kept when the route throws) */
async function runRoute(guest, notes, results, { key, name, path, ensure = false }) {
  const rec = newRecord();
  results[key] = rec;
  if (ensure) await ensureMixer(guest);
  const base = await openLids(guest);
  const kids = await childLids(guest);
  try {
    await path(guest, rec, base, kids);
  } finally {
    rec.stillOpen = (await closeNew(guest, base)).length;
  }
  describeRoute(name, rec, notes);
}

function describeRoute(name, rec, notes) {
  notes.push(`${name} 止まった段: ${rec.stage || UNREAD}`);
  if (rec.listMs !== null) notes.push(`${name} 一覧が出るまで ${rec.listMs} ms（窓の表の読み取りを含む）`);
  if (rec.listShown) {
    notes.push(`${name} 一覧を開く操作の後から入力の前までに描かれた文字（重複を除く、先頭 ${LIST_MAX} 件まで）: ${JSON.stringify(rec.drawnBefore)}; kHs Filter の名 ${rec.khsBefore ? '描かれる' : '描かれない'}`);
    if (rec.keys.length) notes.push(`${name} "${WORD}" の文字ごとの配送と検索欄の幅（開いた時の幅 ${rec.headerOpen}）: ${rec.keys.map((k) => `${k.ch}: キー ${k.delivery}、欄の幅 ${k.width}`).join(' ; ')}`);
    notes.push(`${name} "${WORD}" を入力した後に描かれた文字（重複を除く、先頭 ${LIST_MAX} 件まで）: ${JSON.stringify(rec.drawnAfter)}`);
    notes.push(`${name} 入力の後の描画に使われた DC: ${rec.drawnDcs.length} 種（画面 DC のため、DC では一覧と下の窓を区別できない）`);
    notes.push(`${name} 入力の前後で一覧の画素が変わったか: ${rec.paintChanged ? '変わった' : '変わらない'}`);
    notes.push(`${name} kHs Filter の名の描画: ${rec.khsDrawn.length ? JSON.stringify(rec.khsDrawn) : 'なし'}; 領域の内側の点: ${rec.tile ? `${rec.tile.x},${rec.tile.y}（${rec.tile.api}、一覧の左上から、DC ${rec.tile.hdc}）` : 'なし'}`);
    notes.push(rec.click ? `${name} 二度押し: (${rec.click.x}, ${rec.click.y}) guest px` : `${name} 押さない`);
    notes.push(`${name} ${rec.afterMs ? '二度押し後 30000 ms' : '押さない場合の今'}の窓: 新しい上位 ${rec.windows.top.length} 件（${rec.windows.top.map(windowText).join('、') || 'なし'}）; 新しい子窓 ${rec.windows.childCount} 件; kHs・TPluginForm の名 ${rec.windows.named.length ? JSON.stringify(rec.windows.named) : 'なし'}`);
  } else if (rec.windows) {
    notes.push(`${name} 一覧が出ない時点の新しい窓: 上位 ${rec.windows.top.length} 件（${rec.windows.top.map(windowText).join('、') || 'なし'}）; 新しい子窓 ${rec.windows.childCount} 件`);
  }
  notes.push(`${name} 閉じた後: 残った新しい窓 ${rec.stillOpen} 件`);
}

/** (c) the Installed\Effects\VST3 listing in the page's log: the names and kHs Filter's place in installedOrder. Read only: the scenario does not open the Plugin database */
async function databaseRoute(guest, notes, results) {
  const lines = await databaseLines(guest);
  const listings = installedListings(lines);
  const vst3 = listings.filter((l) => VST3_EFFECTS.test(l.path)).map((l) => ({
    path: l.path,
    count: l.count,
    entries: l.entries.slice(0, LIST_MAX),
    khs: l.entries.filter((e) => KHS.test(e)).map((name) => ({ name, index: (installedOrder(lines, name, { kind: 'external' }) ?? []).indexOf(name) })),
  }));
  results.c = { listings: listings.length, vst3 };
  if (vst3.length === 0) {
    notes.push(`(c) Installed\\Effects\\VST3 の listing（enum-dir と enum-dir-entries の対）: 確認できない（この page のログに無い。listing は Plugin database を開いたときに書かれ、この scenario は開かない。Installed の listing は ${listings.length} 件）`);
    return;
  }
  for (const l of vst3) {
    notes.push(`(c) ${l.path}: 件数 ${l.count}、名 ${JSON.stringify(l.entries)}`);
    notes.push(`(c) kHs Filter の名: ${l.khs.length ? l.khs.map((k) => `${JSON.stringify(k.name)}（installedOrder の位置 ${k.index}）`).join('、') : 'なし'}`);
  }
}

export default defineScenario({
  id: 'plugins/khs-filter-route-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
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
      const routes = [
        ['(a)', (g, n, r) => runRoute(g, n, r, { key: 'a', name: '(a)', path: chooserPath, ensure: true })],
        ['(b)', (g, n, r) => runRoute(g, n, r, { key: 'b', name: '(b)', path: f8Path })],
      ];
      for (const [name, run] of routes) {
        try {
          await run(guest, notes, results);
        } catch (e) {
          errors.push(name);
          notes.push(`${name} の段で例外: ${cut(e?.message ?? e)}`);
        }
      }
      try {
        await databaseRoute(guest, notes, results);
      } catch (e) {
        notes.push(`(c) の段で例外: ${cut(e?.message ?? e)}`);
      }
      const engine = await routeLines(guest, start).catch(() => ({ lost: null, matched: null, tail: null }));
      const audio = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null').catch(() => UNREAD);
      const end = (await guest.state().catch(() => null)) ?? { state: UNREAD };
      notes.push(engine.tail
        ? `engine log: 挿入・プラグイン読込に関係する行 ${engine.matched} 行（取りこぼし ${engine.lost}）、末尾 ${engine.tail.length} 行を results.d.engineLog.tail に記録`
        : `engine log: 行 ${UNREAD}`);
      notes.push(`audio.detail(): ${cut(JSON.stringify(audio), 400)}`);
      notes.push(`engine の状態: ${end.state}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      const drawn = await textsSince(guest, start).catch(() => null);
      const drawnTexts = drawn ? distinct(drawn.map((d) => d.text)) : null;
      notes.push(drawn ? `window-api の文字描画（シナリオ全体、空でない文字）: ${drawn.length} 件、重複を除いて ${drawnTexts.length} 種` : `window-api の文字描画: ${UNREAD}`);
      const apis = await guest.ev(`(() => { const c = {}; for (const l of window.__app.engineLogSince(${Number(start)}).lines) { const m = ${API_NAME}.exec(l); if (m) c[m[1]] = (c[m[1]] ?? 0) + 1; } return c; })()`).catch(() => null);
      const apiTop = apis ? Object.entries(apis).sort((a, b) => b[1] - a[1]).slice(0, 12) : null;
      notes.push(`window-api の行（シナリオ全体、API ごとの件数の多い順 12 件まで。トレースが動いているかの確認）: ${apiTop ? JSON.stringify(apiTop) : UNREAD}`);
      results.d = { engineLog: { matched: engine.matched, lost: engine.lost, tail: engine.tail }, textDraws: drawn ? { count: drawn.length, distinct: drawnTexts.slice(0, 40) } : null, windowApi: apis, audio, engineState: end.state, pageErrors };
      results.errors = errors;
      log(`(a) to (d) recorded; errors ${errors.length}, engine ${end.state}, page errors ${pageErrors}`);
      return { ok: errors.length === 0, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
