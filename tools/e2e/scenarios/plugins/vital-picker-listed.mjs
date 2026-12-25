// plugins/vital-picker-listed (Issue #3173): Vital is put into the Channel rack from the F8 Plugin picker (TPlugListForm) with real mouse and key events only, and its
// plugin window must open. Two routes, each with its own F8 open and close:
//   (A) "Vital" is typed one character at a time (after each, the search's width is measured in pixels), then Enter is pressed once the word is drawn;
//   (B) when (A) added no row and opened no window: "Vital" is typed the same way, the Vital tile is located in the picture (lib/picker-picture.mjs, no text is
//       read, no Win32 text drawing is watched), and the tile is double-clicked.
// A Vital window is a new top-level or shown child window whose title or text names Vital (the Fruity Wrapper's window, TWrapperPluginForm, or a plugin editor).
// ok is true when a route opens a Vital window, the engine stays engine-idle and the page raises no uncaught exception. On failure the notes keep the new windows,
// the Installed listings (enum-dir-entries) and the Vital load lines (vfs-open, LoadLibrary, realmod, stop) of the page's engine log.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, waitTable, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { charKey, ensureChannelRack, fkeyPress, pressNamed, shiftKey, waitFor } from '../../lib/input.mjs';
import { pickerPulseTarget, pickerSearchWidth, pickerTileLayout, pickerUndimmedTarget } from '../../lib/picker-picture.mjs';
import { databaseLines, installedListings, slowDoubleClick } from '../../lib/plugins.mjs';
import { childRect, PLUGIN_LIST, presented, RACK, rackBack } from '../../lib/windows.mjs';

const WORD = 'Vital';
const VITAL = /Vital/i;
const PICKER_MS = 15000;
const KEY_MS = 5000;
const SETTLE_MS = 600;
const PULSE_GAPS_MS = [300, 350];
const AFTER_MS = 30000;
const POLL_MS = 500;
const ROUTE_LINE = /vital|\.vst3|enum-dir|LoadLibrary|realmod|stop/i;
const TAIL_LINES = 60;
const NOTE_LINES = 20;
const LIST_MAX = 60;
const UNREAD = '確認できない';
const ROUTE_A = '(A) Enter';
const ROUTE_B = '(B) 求めたタイルの二度押し';

const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const label = (w) => w.title ?? w.text ?? '';
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const rackHeight = async (guest) => (await childRect(guest, RACK))?.h ?? null;
const searchOf = (list) => ({ x: list.x + list.w / 2 - 180, y: list.y, w: 360, h: 65 });
const tilesOf = (list) => ({ x: Math.round(list.x + list.w * 0.5), y: Math.round(list.y + list.h * 0.15), w: Math.round(list.w * 0.42), h: Math.round(list.h * 0.7) });
const windowText = (w) => `${w.cls} "${label(w)}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : `${w.x},${w.y} ${w.w}x${w.h}`}`;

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

/** WORD typed one character at a time: each key, then a wait until the search is drawn wider than before the key; stops at the first key that does not widen it */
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

/** the lids of the windows now (top-level and child), the baseline of the windows a press opens */
async function snapshot(guest) {
  const t = await windowTable(guest);
  return { top: new Set(t.top.map((w) => w.lid)), children: new Set(t.children.map((c) => c.lid)) };
}

/** the windows new since the baseline (the list excluded): the top-level ones, the shown child windows, and the ones naming Vital among them */
async function windowsSince(guest, since, listLid) {
  const t = await windowTable(guest);
  const top = t.top.filter((w) => !since.top.has(w.lid) && w.lid !== listLid).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, x: w.x, y: w.y, w: w.w, h: w.h }));
  const children = t.children.filter((c) => c.vis && !since.children.has(c.lid)).map((c) => {
    const r = absoluteRect(t, c.lid);
    return { lid: c.lid, parent: c.parent, cls: c.cls, text: c.text, rect: r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null };
  });
  const vital = [...top, ...children].filter((w) => VITAL.test(label(w)));
  return { top, children, vital, listOpen: t.top.some((w) => w.lid === listLid) };
}

/** the engine's lines since `from` about Vital, the Vital modules, the listings, the loads and the stops: the count, the lines lost, and the last TAIL_LINES */
async function routeLines(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${ROUTE_LINE}.test(l)) }; })()`);
  return { lost: r.lost, matched: r.lines.length, tail: r.lines.slice(-TAIL_LINES) };
}

/** the picker is open: WORD is typed, then the press (Enter, or the slow double-click on the tile located in the picture); the windows are watched up to AFTER_MS */
async function pick(guest, rec, base) {
  await guest.focusDesktop();
  await fkeyPress(guest, 8);
  const list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null, PICKER_MS);
  if (!list) {
    rec.stage = '一覧: F8 で一覧が出ない';
    return;
  }
  rec.listLid = list.lid;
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
  if (rec.mode === 'enter') {
    rec.pressed = { kind: 'Enter' };
  } else if (!match) {
    rec.locate = '絞り込み後のタイルが落ち着かないため、画素で特定していない';
    rec.stage = 'タイルの特定: 絞り込み後のタイルが落ち着かない';
    return;
  } else {
    const frames = [match.pic];
    for (const ms of PULSE_GAPS_MS) {
      await sleep(ms);
      frames.push(await presented(guest, area));
    }
    const pulse = pickerPulseTarget(area, frames);
    const undimmed = pickerUndimmedTarget(area, initial.pic, match.pic);
    const target = pulse ?? undimmed;
    rec.locate = target ? `Vital のタイルを画素で特定（${pulse ? 'pulse' : 'undimmed'} の点 ${target.x},${target.y}）` : 'Vital のタイルを画素で特定できない';
    if (!target) {
      rec.stage = 'タイルの特定: Vital のタイルを画素で特定できない';
      return;
    }
    rec.pressed = { kind: 'double-click', x: target.x, y: target.y };
  }
  const since = await snapshot(guest);
  rec.pressAt = Date.now();
  if (rec.pressed.kind === 'Enter') await pressNamed(guest, 'Enter');
  else await slowDoubleClick(guest, rec.pressed.x, rec.pressed.y);
  const found = await waitFor(async () => ((await windowsSince(guest, since, list.lid)).vital.length ? true : null), AFTER_MS);
  rec.opened = await windowsSince(guest, since, list.lid);
  rec.waitedMs = Date.now() - rec.pressAt;
  rec.stage = found ? '窓の表示: Vital の名の窓が開いた' : '窓の表示: 押した後 30 秒まで Vital の名の窓が開かない';
}

/** one route: F8 opens the picker, WORD is typed, the press is made and watched; then the picker and the new windows are closed */
async function route(guest, name, mode, notes) {
  const rec = { name, mode, stage: '', widths: [], locate: null, pressed: null, listLid: null, pressAt: null, waitedMs: null, opened: null, rackBefore: null, rackAfter: null, closedLeft: 0, engineLog: null, from: null };
  if (!(await ensureChannelRack(guest))) {
    rec.stage = 'Channel rack が出ない';
    notes.push(`${name}: ${rec.stage}。F8 は押さず、この経路は走らない`);
    return rec;
  }
  rec.rackBefore = await rackHeight(guest);
  const base = await openLids(guest);
  rec.from = await engineCount(guest);
  try {
    await pick(guest, rec, base);
  } finally {
    rec.closedLeft = (await closeNew(guest, base)).length;
    await rackBack(guest);
  }
  rec.rackAfter = await rackHeight(guest);
  rec.engineLog = await routeLines(guest, rec.from);
  describe(rec, notes);
  return rec;
}

/** the notes of one route: the stage, the widths, the locate result, the press, the Channel rack's height, the windows, and the engine lines (the tail: the last NOTE_LINES) */
function describe(rec, notes) {
  const n = rec.name;
  notes.push(`${n} 止まった段: ${rec.stage || '押した後の段まで進んだ'}`);
  notes.push(`${n} 検索欄の描画幅（字ごと）: ${rec.widths.length ? rec.widths.join(', ') : '確認できない（入力の前で止まった）'}`);
  if (rec.locate) notes.push(`${n} タイルの特定: ${rec.locate}`);
  if (rec.pressed) notes.push(`${n} 押し方: ${rec.pressed.kind === 'Enter' ? 'Enter（四字を入力し終えた後）' : `二度押し at ${rec.pressed.x},${rec.pressed.y}`}`);
  if (rec.opened) {
    const grew = rec.rackBefore !== null && rec.rackAfter !== null && rec.rackAfter > rec.rackBefore;
    notes.push(`${n} Channel rack の高さ: 押す前 ${rec.rackBefore ?? UNREAD}、閉じた後 ${rec.rackAfter ?? UNREAD}（増えたか ${grew}）`);
    notes.push(`${n} 押した後 ${rec.waitedMs} ms の新しい窓: 上位 ${rec.opened.top.length} 件 ${rec.opened.top.map(windowText).join(' | ') || 'なし'}; 子窓 ${rec.opened.children.length} 件 ${rec.opened.children.slice(0, 5).map(windowText).join(' | ') || 'なし'}`);
    notes.push(`${n} Vital の名の窓: ${rec.opened.vital.length ? rec.opened.vital.map(windowText).join(' | ') : 'なし'}; 一覧は開いたまま ${rec.opened.listOpen}`);
  }
  notes.push(`${n} 閉じた後: 残った新しい窓 ${rec.closedLeft} 件`);
  notes.push(`${n} エンジンのログ（Vital・.vst3・enum-dir・LoadLibrary・realmod・stop）: ${rec.engineLog.matched} 行（取りこぼし ${rec.engineLog.lost}）、末尾 ${Math.min(rec.engineLog.tail.length, NOTE_LINES)} 行:`);
  for (const line of rec.engineLog.tail.slice(-NOTE_LINES)) notes.push(`   ${cut(line, 200)}`);
  notes.push(`${n} 段: ${rec.stage || '押した後の段まで進んだ'}`);
}

/** the Installed listings of the page's log (enum-dir-entries): the Generators and VST3 ones are noted, with their count and their names */
function noteListings(guest, notes, results) {
  return databaseLines(guest).then((lines) => {
    const listings = installedListings(lines);
    results.listings = listings.map((l) => ({ path: l.path, count: l.count, names: l.entries.length }));
    if (listings.length === 0) {
      notes.push('Installed の列挙（enum-dir-entries）: この page のログに無い（Plugin database を開いた列挙が無い）');
      return;
    }
    for (const l of listings.filter((x) => /[\\/]installed[\\/](generators|effects)/i.test(x.path))) {
      const vital = l.entries.filter((e) => VITAL.test(e));
      notes.push(`Installed の列挙 ${l.path}: ${l.count} 件、Vital を含む名 ${vital.length ? JSON.stringify(vital) : 'なし'}、名 ${JSON.stringify(l.entries.slice(0, LIST_MAX))}`);
    }
  }).catch((e) => notes.push(`Installed の列挙を読めない: ${cut(e?.message ?? e)}`));
}

export default defineScenario({
  id: 'plugins/vital-picker-listed',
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
      const routes = [];
      for (const [name, mode] of [[ROUTE_A, 'enter'], [ROUTE_B, 'dblclick']]) {
        const prev = routes.at(-1);
        if (prev && (prev.opened?.vital.length || (prev.rackBefore !== null && prev.rackAfter > prev.rackBefore))) {
          notes.push(`${name}: 前の経路で Vital が挿入された（窓か Channel rack の増加）ため、この経路は押さない`);
          continue;
        }
        try {
          routes.push(await route(guest, name, mode, notes));
        } catch (e) {
          errors.push(name);
          notes.push(`${name} の段で例外: ${cut(e?.message ?? e)}`);
        }
      }
      results.routes = routes.map((r) => ({ name: r.name, mode: r.mode, stage: r.stage, locate: r.locate, pressed: r.pressed?.kind ?? null, rackBefore: r.rackBefore, rackAfter: r.rackAfter, vital: r.opened?.vital.length ?? 0, windows: r.opened ? { top: r.opened.top, children: r.opened.children.slice(0, 80) } : null, closedLeft: r.closedLeft, engineLog: { matched: r.engineLog?.matched ?? null, lost: r.engineLog?.lost ?? null, tail: r.engineLog?.tail ?? [] } }));
      await noteListings(guest, notes, results);
      const opened = routes.some((r) => (r.opened?.vital.length ?? 0) > 0);
      const audio = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null').catch(() => UNREAD);
      const end = (await guest.state().catch(() => null)) ?? { state: UNREAD };
      notes.push(`Vital の窓が開いた経路: ${opened ? 'あり' : 'なし'}`);
      notes.push(`audio.detail(): ${cut(JSON.stringify(audio), 400)}`);
      notes.push(`engine の状態: ${end.state}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      results.opened = opened;
      results.audio = audio;
      results.engineState = end.state;
      results.pageErrors = pageErrors;
      results.errors = errors;
      const ok = opened && errors.length === 0 && pageErrors === 0 && end.state === 'engine-idle';
      notes.push(`ok ${ok}: Vital の窓が開き、例外と engine の停止が無いこと`);
      log(`routes ${routes.length}; Vital window ${opened}; errors ${errors.length}, engine ${end.state}, page errors ${pageErrors}`);
      return { ok, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
