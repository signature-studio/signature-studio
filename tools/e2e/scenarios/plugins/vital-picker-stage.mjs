// plugins/vital-picker-stage (Issue #3265): a diagnosis, not a check. The Plugin picker (TPlugListForm) is opened by F8 with a real key event, the word Vital is typed into its
// search with real key events, and the stage the picker reaches is recorded (results and notes):
//   (1) the list (TPlugListForm) and the texts drawn from F8 until the word (TextOutW, ExtTextOutW and DrawTextW: the UTF-16 units in hex, not OCR);
//   (2) the Plugin database listings in the page's log (the Installed folder: the listings, their names, and whether a name is Vital);
//   (3) the file reads under Plugin database (vfs-open and vfs-read) until the word and after it, and the reads of a Vital file;
//   (4) the search header's width (pixels) before and after the word, and the texts drawn after it, Vital texts included;
//   (5) the picker trace (picker-trace: trace_picker_label and trace_picker_tile_blit, the read-only taps of lift/runtime/ss_hle.c): the count of each until the word and
//       after it, and the first and last lines of each after it. The label's text argument is not identified, so a label line carries the registers only.
// The stage is the first of these that holds, in the log's terms: the list is not shown; the search header does not change; a Vital text is drawn; a Vital file is read;
// the picker trace has lines after the word; none of them. ok is true when the run goes to its end without an exception: the list, the Vital hit and the trace counts
// are not conditions of ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, waitTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { typeText } from '../../lib/input.mjs';
import { pickerSearchWidth } from '../../lib/picker-picture.mjs';
import { databaseLines, installedListings } from '../../lib/plugins.mjs';
import { KEYS, PLUGIN_LIST, presented, rackBack } from '../../lib/windows.mjs';

const WORD = 'Vital';
const VITAL = /vital/i;
const DB_PATH = /plugin database/i;
const DRAW_LINE = /^(?:\[err\] )?window-api: (TextOutW|ExtTextOutW|DrawTextW) hdc=(\S+) x=(-?\d+) y=(-?\d+) c=(\d+) units=(.*)$/;
const READ_LINE = /^(?:\[err\] )?vfs-(open|read): "([^"]*)"/;
const LABEL_LINE = /^(?:\[err\] )?picker-trace: trace_picker_label /;
const BLIT_LINE = /^(?:\[err\] )?picker-trace: trace_picker_tile_blit /;
const WANTED = /window-api: (?:TextOutW|ExtTextOutW|DrawTextW) |^(?:\[err\] )?vfs-(?:open|read): "|^(?:\[err\] )?picker-trace: trace_picker_(?:label|tile_blit) /;
const PICKER_MS = 15000;
const SEARCH_MS = 8000;
const POLL_MS = 500;
const SETTLE_MS = 1000;
const SEARCH_BOX = { dx: 180, w: 360, h: 65 };
const EXCERPT = 5;
const LIST_MAX = 60;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const distinct = (xs) => [...new Set(xs)];
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const listOf = (t, base) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null;
/** the decoded path of a file read (the engine escapes the path's units as \uXXXX) */
const decodeUnits = (s) => s.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

/** one drawn text of a trace line: its API and the text decoded from its UTF-16 units; null for another line */
function drawOf(line) {
  const m = DRAW_LINE.exec(String(line));
  if (!m) return null;
  const units = m[6].split(' truncated')[0].trim();
  const text = units === '' ? '' : units.split(' ').map((u) => String.fromCharCode(parseInt(u, 16))).join('');
  return { api: m[1], text };
}

/** the engine's lines since `from` that this scenario reads (the window-API trace and the picker trace must be on), in four parts; the empty texts are left out */
async function since(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${WANTED}.test(l)) }; })()`);
  const span = { lost: r.lost, draws: [], reads: [], label: [], blit: [] };
  for (const l of r.lines) {
    const d = drawOf(l);
    if (d) {
      if (d.text !== '') span.draws.push(d);
    } else if (LABEL_LINE.test(l)) span.label.push(l);
    else if (BLIT_LINE.test(l)) span.blit.push(l);
    else {
      const m = READ_LINE.exec(l);
      if (m) span.reads.push({ kind: m[1], path: decodeUnits(m[2]) });
    }
  }
  return span;
}

/** the counts of a span: the draws, the reads under Plugin database, the reads of a Vital file, the Vital texts drawn, and the trace lines */
function summary(span) {
  const db = span.reads.filter((r) => DB_PATH.test(r.path));
  const vitalDraws = span.draws.filter((d) => VITAL.test(d.text)).map((d) => d.text);
  return {
    lost: span.lost,
    draws: span.draws.length,
    drawn: distinct(span.draws.map((d) => d.text)),
    db: db.length,
    vitalReads: db.filter((r) => VITAL.test(r.path)).length,
    vitalDraws: distinct(vitalDraws),
    vitalDrawCount: vitalDraws.length,
    label: span.label.length,
    blit: span.blit.length,
  };
}

/** the stage the log shows: the first of the conditions that holds */
function stageOf({ listed, headerBefore, headerAfter, after }) {
  if (!listed) return `一覧: F8 で ${PICKER_MS} ms まで一覧（TPlugListForm）が出ない`;
  if (!after) return `${UNREAD}（入力の段を終えていない）`;
  if (headerBefore === headerAfter) return `入力: "${WORD}" の入力の前後で検索欄の幅が変わらない（${headerBefore} px）`;
  if (after.vitalDrawCount > 0) return `描画: "${WORD}" の入力の後に Vital の文字が window-API の文字描画に出た（${after.vitalDrawCount} 件）`;
  if (after.vitalReads > 0) return `読み: "${WORD}" の入力の後に Vital のファイルを Plugin database から読んだが、Vital の文字は window-API の文字描画に出ない`;
  if (after.label > 0 || after.blit > 0) return `描画トレース: "${WORD}" の入力の後に trace_picker_label ${after.label} 件、trace_picker_tile_blit ${after.blit} 件があるが、Vital の文字は window-API の文字描画に出ない`;
  return `入力の後に Vital の読み・文字・描画トレースが無い（trace_picker_label と trace_picker_tile_blit は 0 件）`;
}

/** (1) to (5): F8 opens the picker and the word is typed into its search. `rec` keeps what is read, so a step that throws leaves the record of the steps before it */
async function pickerRoute(guest, notes, results, base, rec) {
  await guest.focusDesktop();
  const from = await engineCount(guest);
  await guest.key(...KEYS.F8);
  const t0 = Date.now();
  const list = await waitTable(guest, async (t) => listOf(t, base) ?? null, PICKER_MS);
  rec.list = list ? { x: list.x, y: list.y, w: list.w, h: list.h } : null;
  notes.push(`(1) F8 を押した後 ${Date.now() - t0} ms: 一覧（TPlugListForm）${list ? `あり（${list.w}x${list.h} at ${list.x},${list.y}）` : `なし（${PICKER_MS} ms まで）`}`);
  if (!list) return;
  await sleep(SETTLE_MS);
  const before = await since(guest, from);
  results.before = summary(before);
  const search = { x: list.x + Math.round(list.w / 2) - SEARCH_BOX.dx, y: list.y, w: SEARCH_BOX.w, h: SEARCH_BOX.h };
  rec.headerBefore = pickerSearchWidth(await presented(guest, search));
  notes.push(`(1) F8 から入力の前までの描かれた文字（重複を除く、${Math.min(results.before.drawn.length, LIST_MAX)} 件まで）: ${JSON.stringify(results.before.drawn.slice(0, LIST_MAX))}`);
  notes.push(`(3) F8 から入力の前までの Plugin database 配下の読み: ${results.before.db} 件、Vital のファイルの読み ${results.before.vitalReads} 件（取りこぼし ${before.lost} 行）`);
  notes.push(`(5) F8 から入力の前までの picker-trace: trace_picker_label ${results.before.label} 件、trace_picker_tile_blit ${results.before.blit} 件`);
  const typeFrom = await engineCount(guest);
  const typeStart = Date.now();
  await typeText(guest, WORD);
  for (;;) {
    const now = await since(guest, typeFrom);
    if (now.draws.some((d) => VITAL.test(d.text)) || Date.now() - typeStart >= SEARCH_MS) break;
    await sleep(POLL_MS);
  }
  await sleep(SETTLE_MS);
  const after = await since(guest, typeFrom);
  rec.after = after;
  results.after = summary(after);
  rec.headerAfter = pickerSearchWidth(await presented(guest, search));
  notes.push(`(4) "${WORD}" を入力した後 ${Date.now() - typeStart} ms（検索欄の幅 ${rec.headerBefore} → ${rec.headerAfter} px）: 描かれた文字（重複を除く、${Math.min(results.after.drawn.length, LIST_MAX)} 件まで）: ${JSON.stringify(results.after.drawn.slice(0, LIST_MAX))}`);
  notes.push(`(4) Vital の文字 ${results.after.vitalDrawCount} 件（重複を除く: ${JSON.stringify(results.after.vitalDraws.slice(0, LIST_MAX))}）`);
  notes.push(`(3) "${WORD}" の入力の後の Plugin database 配下の読み: ${results.after.db} 件、Vital のファイルの読み ${results.after.vitalReads} 件（取りこぼし ${after.lost} 行）`);
  notes.push(`(5) "${WORD}" の入力の後の picker-trace: trace_picker_label ${after.label.length} 件、trace_picker_tile_blit ${after.blit.length} 件`);
  for (const [name, xs] of [['trace_picker_label', after.label], ['trace_picker_tile_blit', after.blit]]) {
    const head = xs.slice(0, EXCERPT);
    const tail = xs.length > EXCERPT ? xs.slice(-EXCERPT) : [];
    notes.push(`(5) ${name} の抜粋（先頭 ${head.length} 件${tail.length ? `、末尾 ${tail.length} 件` : ''}）: ${JSON.stringify(tail.length ? [...head, '…', ...tail] : head)}`);
  }
}

export default defineScenario({
  id: 'plugins/vital-picker-stage',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page, log }) {
    const notes = [];
    const results = {};
    const errors = [];
    const rec = { list: null, headerBefore: null, headerAfter: null, after: null };
    let pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      const base = await openLids(guest);
      try {
        await pickerRoute(guest, notes, results, base, rec);
      } catch (e) {
        errors.push('(1)-(5)');
        notes.push(`(1)-(5) の段で例外: ${cut(e?.message ?? e)}`);
      } finally {
        const closed = await closeNew(guest, base);
        const rackAfter = await rackBack(guest);
        notes.push(`閉じた後: 残った新しい窓 ${closed.length} 件、Channel rack の表示 ${rackAfter}`);
      }
      const stage = stageOf({ listed: !!rec.list, headerBefore: rec.headerBefore, headerAfter: rec.headerAfter, after: rec.after && results.after });
      notes.push(`段: ${stage}`);
      results.stage = stage;
      results.picker = rec.list;
      results.header = { before: rec.headerBefore, after: rec.headerAfter };
      const lines = await databaseLines(guest).catch(() => null);
      const listings = lines ? installedListings(lines) : null;
      if (listings === null) {
        notes.push(`(2) Plugin database の Installed の列挙: ${UNREAD}（ページのログを読めない）`);
      } else if (listings.length === 0) {
        notes.push('(2) Plugin database の Installed の列挙: 0 件（この page のログに列挙の行が無い。列挙は Plugin database を開いたときに書かれ、この scenario は開かない）');
      } else {
        const per = listings.map((l) => ({ path: l.path, count: l.count, names: l.entries.length, vital: l.entries.filter((e) => VITAL.test(e)) }));
        notes.push(`(2) Plugin database の Installed の列挙: ${listings.length} 件（名前の合計 ${per.reduce((s, l) => s + l.names, 0)} 件）`);
        for (const l of per) notes.push(`(2) ${l.path}: 件数 ${l.count}、Vital を含む名 ${l.vital.length ? JSON.stringify(l.vital) : 'なし'}`);
      }
      results.listings = listings ? listings.map((l) => ({ path: l.path, count: l.count, names: l.entries.length })) : null;
      const audio = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null').catch(() => UNREAD);
      const end = (await guest.state().catch(() => null)) ?? { state: UNREAD };
      notes.push(`audio.detail(): ${cut(JSON.stringify(audio), 400)}`);
      notes.push(`engine の状態: ${end.state}`);
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      results.audio = audio;
      results.engineState = end.state;
      results.pageErrors = pageErrors;
      results.errors = errors;
      const ok = errors.length === 0;
      notes.push(`ok ${ok}: 実行が例外なく最後まで回ったか。一覧・Vital の読みと文字・trace の件数は ok の条件にしない`);
      log(`stage: ${stage}; engine ${end.state}, page errors ${pageErrors}`);
      return { ok, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
