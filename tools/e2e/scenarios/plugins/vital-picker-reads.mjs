// plugins/vital-picker-reads (Issue #3198): a diagnosis, not a check. The Plugin picker (TPlugListForm) is opened by F8 with a real key event, as (b) of plugins/vital-channel-rack-probe,
// and the picker is waited for up to PICKER_MS (15000 ms) after F8. The engine log is read from the position before F8 to 15000 ms after it: the file reads (the engine's
// vfs-open and vfs-read lines of the user's files; the window-API trace must be on) and the texts drawn (TextOutW, ExtTextOutW and DrawTextW: the UTF-16 units in hex, not OCR).
// Written in notes, not checked: (1) the list (TPlugListForm) and the texts drawn; (2) the reads under Plugin database: their count, their folders (the most read first), their file
// names, and for Effects and Generators (a path segment): Fruity and VST3 (a folder or file name that starts with them) and Installed (all of Installed\<category>); (3) the reads
// that contain Vital (the first 60) and the Vital texts drawn; (4) a control: the reads of the Fruity tile files (.nfo and .png) under Generators. The stage is the first that
// holds, in this order: no Fruity read of Plugin database (the list does not read the Plugin database); no Vital read
// (the list does not take Vital as a candidate: the data path); Vital reads but no Vital text drawn (the drawing after the read: other than text, or not drawn). A negative
// stage is 確認できない when the log lost lines (lost), since a lost line can hide a read or a text. ok is true when the run goes to its end without an exception: the list,
// the reads and the Vital texts are not conditions of ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { KEYS, PLUGIN_LIST, rackBack } from '../../lib/windows.mjs';

const VITAL = /Vital/i;
const DRAW_IN_PAGE = /window-api: (TextOutW|ExtTextOutW|DrawTextW) /;
const DRAW_LINE = /^(?:\[err\] )?window-api: (TextOutW|ExtTextOutW|DrawTextW) hdc=(\S+) x=(-?\d+) y=(-?\d+) c=(\d+) units=(.*)$/;
const READ_IN_PAGE = /^(?:\[err\] )?vfs-(?:open|read): "/;
const READ_LINE = /^(?:\[err\] )?vfs-(open|read): "([^"]*)"/;
const PICKER_MS = 15000;
const POLL_MS = 500;
const LIST_MAX = 60;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const distinct = (xs) => [...new Set(xs)];
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
/** the same as lib's decodeQuotedUnits (not exported from lib): the \uXXXX escapes of a quoted engine path */
const decodeUnits = (s) => s.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
/** a path in lower case with backslashes, for the folder tests */
const norm = (p) => p.replace(/\//g, '\\').toLowerCase();
const inDatabase = (r) => norm(r.path).includes('\\plugin database\\');
/** whether a read is under Plugin database\<rel> (rel in lower case, with backslashes) */
const under = (r, rel) => norm(r.path).includes(`\\plugin database\\${rel}\\`);

/** one drawn text of a trace line: the point (x, y) of the DC, and the text decoded from its UTF-16 units; null for another line */
function drawOf(line) {
  const m = DRAW_LINE.exec(String(line));
  if (!m) return null;
  const units = m[6].split(' truncated')[0].trim();
  const text = units === '' ? '' : units.split(' ').map((u) => String.fromCharCode(parseInt(u, 16))).join('');
  return { api: m[1], x: Number(m[3]), y: Number(m[4]), text };
}

/** one file read of a log line: its kind (open or read) and its decoded path; null for another line */
function readOf(line) {
  const m = READ_LINE.exec(String(line));
  return m ? { kind: m[1], path: decodeUnits(m[2]) } : null;
}

/** the texts drawn since the position `from` (the window-API trace must be on), in drawing order, the empty ones left out */
async function drawsSince(guest, from) {
  const lines = await guest.ev(`window.__app.engineLogSince(${Number(from)}).lines.filter((l) => ${DRAW_IN_PAGE}.test(l))`);
  return lines.map(drawOf).filter((d) => d && d.text !== '');
}

/** the file reads since `from`: the vfs-open and vfs-read lines in order, and the number of lines the log lost since `from` */
async function readsSince(guest, from) {
  const r = await guest.ev(`(() => { const r = window.__app.engineLogSince(${Number(from)}); return { lost: r.lost, lines: r.lines.filter((l) => ${READ_IN_PAGE}.test(l)) }; })()`);
  return { lost: r.lost, reads: r.lines.map(readOf).filter(Boolean) };
}

const listOf = (t, base) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null;

/** (1) F8 opens the picker, which is waited for up to PICKER_MS. At that point the reads and the drawn texts since F8 are kept in pos (before the picker is closed) */
async function pickerRoute(guest, notes, results, pos) {
  const base = await openLids(guest);
  await guest.focusDesktop();
  pos.from = await engineCount(guest);
  await guest.key(...KEYS.F8);
  const t0 = Date.now();
  let list = null, firstSeenMs = null, polls = 0;
  for (;;) {
    const l = listOf(await windowTable(guest), base);
    polls++;
    if (l) {
      list = { x: l.x, y: l.y, w: l.w, h: l.h };
      if (firstSeenMs === null) firstSeenMs = Date.now() - t0;
    }
    if (Date.now() - t0 >= PICKER_MS) break;
    await sleep(POLL_MS);
  }
  pos.elapsedMs = Date.now() - t0;
  pos.span = await readsSince(guest, pos.from);
  pos.draws = await drawsSince(guest, pos.from);
  const drawn = distinct(pos.draws.map((d) => d.text));
  const inList = list ? pos.draws.filter((d) => d.x >= 0 && d.y >= 0 && d.x < list.w && d.y < list.h).length : 0;
  notes.push(`(1) F8 を押した後 ${pos.elapsedMs} ms: 一覧（TPlugListForm）${list ? `あり（${PLUGIN_LIST} ${list.w}x${list.h} at ${list.x},${list.y}、初めて見えた時点 ${firstSeenMs} ms）` : 'なし'}、描かれた文字 ${pos.draws.length} 件（重複を除くと ${drawn.length} 種、一覧の矩形の中 ${inList} 件）`);
  notes.push(`(1) 描かれた文字（重複を除く、${Math.min(drawn.length, LIST_MAX)} 件まで）: ${JSON.stringify(drawn.slice(0, LIST_MAX))}`);
  const closed = await closeNew(guest, base);
  const rackAfter = await rackBack(guest);
  notes.push(`(1) 閉じた後: 残った新しい窓 ${closed.length} 件、Channel rack の表示 ${rackAfter}`);
  results.picker = { list, firstSeenMs, polls, elapsedMs: pos.elapsedMs, drawn: { count: pos.draws.length, distinct: drawn.length, inList, first: drawn.slice(0, LIST_MAX) }, stillOpen: closed.length, rackAfter };
}

/** the stage: the first of the three that holds, else the stage where the Vital reads and texts both exist; a "no" stage is 確認できない when the log lost lines */
function stageOf({ fruity, dbTotal, vitalReads, vitalDrawn, lost }) {
  const doubt = lost > 0 ? `取りこぼし ${lost} 行があり、無いとは言えない` : null;
  const judged = (stage, why) => (doubt ? { stage: UNREAD, why: `「${stage}」とは言えない（${why}。${doubt}）` } : { stage, why });
  if (fruity === 0) return judged('一覧が Plugin database を読んでいない', `Plugin database の Fruity の読みが 0 件（Plugin database 配下の読みは ${dbTotal} 件）`);
  if (vitalReads === 0) return judged('一覧は Vital を候補にしていない（データの経路）', `Fruity の読みは ${fruity} 件あり、Vital を含む読みが 0 件`);
  if (vitalDrawn === 0) return judged('読んだ後の描画（文字以外、または描かれない）', `Vital を含む読みは ${vitalReads} 件あり、Vital の文字が描かれていない`);
  return { stage: 'Vital の読みと Vital の文字がある（読んだ後に描かれている）', why: `Vital を含む読み ${vitalReads} 件、Vital の文字 ${vitalDrawn} 件` };
}

const countOf = (xs) => ({ total: xs.length, open: xs.filter((r) => r.kind === 'open').length, read: xs.filter((r) => r.kind === 'read').length });

export default defineScenario({
  id: 'plugins/vital-picker-reads',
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
      const pos = { from: null, span: null, draws: [], elapsedMs: null };
      try {
        await pickerRoute(guest, notes, results, pos);
      } catch (e) {
        errors.push('(1)');
        notes.push(`(1) の段で例外: ${cut(e?.message ?? e)}`);
      }
      const span = pos.span;
      const lost = span?.lost ?? null;
      const db = span ? span.reads.filter(inDatabase) : [];
      const named = (r, prefix) => norm(r.path).split('\\').some((s) => s.startsWith(prefix));
      const category = (label) => {
        const c = label.toLowerCase();
        const inCategory = db.filter((r) => norm(r.path).split('\\').includes(c));
        return {
          label,
          fruity: countOf(inCategory.filter((r) => named(r, 'fruity'))),
          vst3: countOf(inCategory.filter((r) => named(r, 'vst3'))),
          installed: countOf(db.filter((r) => under(r, `installed\\${c}`))),
        };
      };
      const effects = category('Effects');
      const generators = category('Generators');
      const vitalDb = db.filter((r) => VITAL.test(r.path));
      const vitalOut = span ? span.reads.filter((r) => !inDatabase(r) && VITAL.test(r.path)).length : null;
      const tile = (ext) => db.filter((r) => norm(r.path).split('\\').includes('generators') && named(r, 'fruity') && norm(r.path).endsWith(ext)).length;
      const control = { nfo: tile('.nfo'), png: tile('.png') };
      const vitalDrawn = pos.draws.filter((d) => VITAL.test(d.text));
      const list = results.picker?.list ?? null;
      const vitalInList = list ? vitalDrawn.filter((d) => d.x >= 0 && d.y >= 0 && d.x < list.w && d.y < list.h).length : 0;
      const fruity = effects.fruity.total + generators.fruity.total;
      const judged = span
        ? stageOf({ fruity, dbTotal: db.length, vitalReads: vitalDb.length, vitalDrawn: vitalDrawn.length, lost })
        : { stage: UNREAD, why: 'F8 の段で読みを取れなかった' };
      const folders = [];
      const names = [];
      if (span) {
        const at = `${pos.elapsedMs} ms`;
        const dbCount = countOf(db);
        notes.push(`(2) Plugin database 配下の読み（vfs-open と vfs-read、F8 の後 ${at} まで、取りこぼし ${lost} 行）: ${dbCount.total} 件（開く ${dbCount.open} 件、読む ${dbCount.read} 件）`);
        for (const c of [effects, generators]) {
          notes.push(`(2) ${c.label}: Fruity ${c.fruity.total} 件（開く ${c.fruity.open}、読む ${c.fruity.read}）、VST3 ${c.vst3.total} 件（開く ${c.vst3.open}、読む ${c.vst3.read}）、Installed（Installed\\${c.label} 配下の全件、Fruity と VST3 を含む）${c.installed.total} 件`);
        }
        const byFolder = new Map();
        for (const r of db) {
          const folder = r.path.slice(norm(r.path).indexOf('\\plugin database\\') + 1).replace(/[\\/][^\\/]*$/, '');
          byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1);
        }
        folders.push(...[...byFolder].sort((a, b) => b[1] - a[1]));
        notes.push(`(2) Plugin database 配下の読みを直下のフォルダ別に数える（件数の多い順、${folders.length} 種、先頭 ${Math.min(folders.length, LIST_MAX)} 件）: ${JSON.stringify(folders.slice(0, LIST_MAX).map(([f, n]) => `${f} ${n} 件`))}`);
        names.push(...distinct(db.map((r) => r.path.split(/[\\/]/).pop())));
        notes.push(`(2) Plugin database 配下の読みのファイル名（重複を除く、${names.length} 種、先頭 ${Math.min(names.length, LIST_MAX)} 件）: ${JSON.stringify(names.slice(0, LIST_MAX))}`);
        notes.push(`(3) Vital を含む読み（Plugin database 配下）: ${vitalDb.length} 件（先頭 ${Math.min(vitalDb.length, LIST_MAX)} 件）: ${JSON.stringify(vitalDb.slice(0, LIST_MAX).map((r) => `${r.kind} ${r.path}`))}`);
        notes.push(`(3) Plugin database の外の Vital を含む読み: ${vitalOut} 件`);
        notes.push(`(3) 描かれた文字に Vital を含むもの（F8 の後 ${at} まで）: ${vitalDrawn.length} 件（一覧の矩形の中 ${vitalInList} 件）${vitalDrawn.length ? `: ${JSON.stringify(distinct(vitalDrawn.map((d) => d.text)).slice(0, LIST_MAX))}` : ''}`);
        notes.push(`(4) 対照（Generators の Fruity のタイル、.nfo と .png）の読み: .nfo ${control.nfo} 件、.png ${control.png} 件`);
      } else {
        notes.push(`(2)(3)(4) の読み: ${UNREAD}（F8 の段で読みを取れなかった）`);
      }
      notes.push(`判定: ${judged.stage}（${judged.why}）`);
      results.reads = span
        ? {
            lost,
            total: span.reads.length,
            database: countOf(db),
            folders: folders.slice(0, LIST_MAX).map(([folder, count]) => ({ folder, count })),
            names: names.slice(0, LIST_MAX),
            effects,
            generators,
            vital: { count: vitalDb.length, outside: vitalOut, first: vitalDb.slice(0, LIST_MAX).map((r) => ({ kind: r.kind, path: r.path })) },
            control,
            vitalDrawn: { count: vitalDrawn.length, inList: vitalInList, texts: distinct(vitalDrawn.map((d) => d.text)).slice(0, LIST_MAX) },
          }
        : null;
      results.stage = { stage: judged.stage, why: judged.why };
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
      notes.push(`ok ${ok}: 実行が例外なく最後まで回ったか。一覧・Vital の読み・Vital の文字の有無は ok の条件にしない`);
      log(`(1)-(4) recorded; stage ${judged.stage}; errors ${errors.length}, engine ${end.state}, page errors ${pageErrors}`);
      return { ok, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
