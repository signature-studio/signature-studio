// plugins/vital-plugin-database-enum (Issue #3178, the next attempt of #3173): a diagnosis, not a check. The Plugin database is opened from the picker (the shared openPluginDatabase,
// with real mouse and key events only; F8 and the Channel rack are not operated). ok is true when the picker's Plugin database item is clicked, the picker closes, and the
// Browser's (TSampleListForm) picture changes between before and after the click. That is the Browser-side check without the listing; a Browser that already showed the
// Plugin database before the click looks the same, so ok is false there and the notes say the open is not confirmed. The engine's listings of Plugin database\Installed that
// the open writes are read from the engine log: only the lines after the position taken before the open (engineCount, engineLogSince). Each listing under Installed (its
// enum-dir line and its enum-dir-entries line) is written in notes with its path, its count and its names (the first 60). Three points are written in notes, not checked: (1)
// whether Installed\Generators lists VST3; (2) whether Installed\Generators\VST3 lists Vital.nfo and Vital.fst; (3) the stage where the listing stops: no listing line, no VST3,
// no Vital line, or all listed. A stage is 確認できない (unread) when the log lost lines, when the open is not confirmed, or when a listing's names cannot be read.
// The listings and Vital are not conditions of ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { newWindows, openLids, pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass } from '../../lib/dump.mjs';
import { openPluginDatabase, parseEnumDirEntries } from '../../lib/plugins.mjs';
import { BROWSER } from '../../lib/windows.mjs';

const LIST_MAX = 60;
const MISSING_MAX = 20;
const UNREAD = '確認できない';
const ENUM_DIR = /enum-dir: (\d+) "([^"]*)"/;
const ENUM_ENTRIES = /enum-dir-entries: \d+/;
const MISSING_NOT_FOUND = /missing-path: \S+ 3 "([^"]*)"/;
const UNDER_INSTALLED = /[\\/]plugin database[\\/]installed[\\/]/i;
const WILDCARD_LAST = /[\\/][^\\/]*[*?][^\\/]*$/;
const GENERATORS = /[\\/]installed[\\/]generators$/i;
const VST3_FOLDER = /[\\/]installed[\\/]generators[\\/]vst3$/i;
const VST3 = /^vst3$/i;
const VITAL_NFO = /^vital\.nfo$/i;
const VITAL_FST = /^vital\.fst$/i;
const NEGATIVE = new Set(['列挙の行なし', 'VST3 なし', 'Vital の行なし']);

const cut = (v, n = 200) => String(v ?? '').slice(0, n);
/** the same as lib's decodeQuotedUnits (not exported from lib): the \uXXXX escapes of a quoted engine path */
const decodeUnits = (s) => s.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const folderOf = (path) => path.replace(/[\\/][^\\/]*$/, '');
const yesNo = (v) => (v === null ? UNREAD : v ? 'はい' : 'いいえ');

/** the Browser (TSampleListForm) in the window table: whether it is shown, and the hash of its whole rectangle (its picture; null when it is not shown) */
async function browserOf(guest) {
  const t = await windowTable(guest);
  const b = childrenOfClass(t, [BROWSER]).find((c) => c.vis);
  const r = b ? absoluteRect(t, b.lid) : null;
  return { shown: !!b, picture: r ? await pixelHashRegion(guest, r) : null };
}

/** every enum-dir under Installed with its following enum-dir-entries line, every pair kept as the engine wrote it: a folder listed again is listed again here, and a malformed
 *  pair stays with names null (lib's installedListings keeps only the latest valid pair per folder) */
function installedPairs(lines) {
  const out = [];
  let pending = null;
  for (const line of lines) {
    const dir = ENUM_DIR.exec(line);
    if (dir) {
      const path = decodeUnits(dir[2]);
      pending = UNDER_INSTALLED.test(path) ? { path, count: Number(dir[1]), entries: false, names: null } : null;
      if (pending) out.push(pending);
      continue;
    }
    if (pending && ENUM_ENTRIES.test(line)) {
      pending.entries = true;
      pending.names = parseEnumDirEntries(line);
      pending = null;
    }
  }
  return out;
}

/** the Installed folders the engine reported missing: a wildcard request (its last component has * or ?) that fails with path not found (3), so its folder is not in
 *  the engine's tree and no listing line is written for it. A file request that is not there, and a wildcard that matches nothing in an existing folder (2), say nothing about a folder */
function missingFolders(lines) {
  const out = new Set();
  for (const line of lines) {
    const m = MISSING_NOT_FOUND.exec(line);
    const path = m ? decodeUnits(m[1]) : '';
    if (WILDCARD_LAST.test(path) && UNDER_INSTALLED.test(path)) out.add(folderOf(path));
  }
  return [...out];
}

/** a folder's listing: the names of its latest pair whose names were read (the engine writes a folder's listing again on each open); bad when pairs are written but none has names read */
function listingOf(listings, folder) {
  const mine = listings.filter((l) => folder.test(folderOf(l.path)));
  const read = mine.filter((l) => l.names !== null);
  return { names: read.length ? read.at(-1).names : null, bad: mine.length > 0 && read.length === 0 };
}

/** the three points and the stage: the chain Installed\Generators -> Installed\Generators\VST3 -> Vital.nfo and Vital.fst. The engine lists a folder only when its tree holds it,
 *  so a folder without a listing line is either missing (the guest asked for it and missing-path says so) or not listed. A "no" is kept only when nothing doubts the log:
 *  doubt is the reason a "no" is not sure (lost lines, or an open that is not confirmed), or null */
function chainOf(listings, missing, doubt) {
  const gen = listingOf(listings, GENERATORS);
  const vst3 = listingOf(listings, VST3_FOLDER);
  const absent = (folder) => (missing.some((p) => folder.test(p)) ? 'missing-path で存在しないと報告されている' : '列挙の行が書かれていない');
  const inGen = gen.names === null ? null : gen.names.some((n) => VST3.test(n));
  const nfo = vst3.names === null ? null : vst3.names.some((n) => VITAL_NFO.test(n));
  const fst = vst3.names === null ? null : vst3.names.some((n) => VITAL_FST.test(n));
  let r;
  if (gen.bad) r = { stage: UNREAD, why: 'Installed\\Generators の列挙の名前が読めない（enum-dir-entries が件数と合わない）' };
  else if (gen.names === null) r = { stage: '列挙の行なし', why: `Installed\\Generators の列挙が無い（${absent(GENERATORS)}）` };
  else if (!inGen) r = { stage: 'VST3 なし', why: 'Installed\\Generators の列挙に VST3 が無い' };
  else if (vst3.bad) r = { stage: UNREAD, why: 'Installed\\Generators\\VST3 の列挙の名前が読めない（enum-dir-entries が件数と合わない）' };
  else if (vst3.names === null) r = { stage: '列挙の行なし', why: `Installed\\Generators\\VST3 の列挙が無い（${absent(VST3_FOLDER)}）` };
  else if (!nfo || !fst) r = { stage: 'Vital の行なし', why: 'Installed\\Generators\\VST3 の列挙に Vital.nfo と Vital.fst の一方または両方が無い' };
  else r = { stage: 'すべて出ている', why: 'VST3、Vital.nfo、Vital.fst が列挙に出ている' };
  if (doubt !== null && NEGATIVE.has(r.stage)) r = { stage: UNREAD, why: `${r.why}。ただし${doubt}、無いとは言えない` };
  const sure = (v) => (v === false && doubt !== null ? null : v);
  return { vst3InGenerators: sure(inGen), vitalNfo: sure(nfo), vitalFst: sure(fst), stage: r.stage, why: r.why };
}

function listingNote(l) {
  const names = l.names === null
    ? (l.entries ? '名前は読めない（enum-dir-entries の件数が enum-dir と合わない）' : '名前の行なし（enum-dir-entries が無い）')
    : `名前 ${l.names.length} 件（先頭 ${Math.min(l.names.length, LIST_MAX)} 件まで）: ${JSON.stringify(l.names.slice(0, LIST_MAX))}`;
  return `列挙 ${l.path}: 件数 ${l.count}、${names}`;
}

function missingNote(missing) {
  return `存在しないと報告された Installed 配下のフォルダ（missing-path）: ${missing.length} 件（先頭 ${Math.min(missing.length, MISSING_MAX)} 件まで）: ${JSON.stringify(missing.slice(0, MISSING_MAX))}`;
}

export default defineScenario({
  id: 'plugins/vital-plugin-database-enum',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest }) {
    const notes = [];
    const from = await engineCount(guest);
    const base = await openLids(guest);
    const before = await browserOf(guest);
    const db = await openPluginDatabase(guest);
    const after = db.opened ? await browserOf(guest) : null;
    const pickers = db.opened ? (await newWindows(guest, base)).pops.length : null;
    const changed = db.opened && before.picture !== null && after.picture !== null ? before.picture !== after.picture : null;
    const error = !db.opened
      ? db.error
      : pickers > 0
        ? `the picker is still open after its Plugin database item was clicked (${pickers} drop-down(s))`
        : !after.shown
          ? 'the Browser (TSampleListForm) is not shown after the item was clicked'
          : changed === null
            ? 'the Browser\'s picture cannot be compared (it is not shown before the item was clicked)'
            : changed
              ? null
              : 'the Browser\'s picture did not change after the item was clicked (a Browser that already showed the Plugin database looks the same)';
    const opened = error === null;
    const engineState = (await guest.state())?.state ?? null;
    const read = db.opened ? await guest.ev(`window.__app.engineLogSince(${Number(from)})`) : { lines: [], lost: 0 };
    const listings = installedPairs(read.lines);
    const missing = missingFolders(read.lines);
    const doubts = [!opened && 'Plugin database を開いたことを確認できず', read.lost > 0 && `取りこぼし ${read.lost} 行があり`].filter(Boolean);
    const chain = db.opened
      ? chainOf(listings, missing, doubts.length ? doubts.join('、') : null)
      : { vst3InGenerators: null, vitalNfo: null, vitalFst: null, stage: UNREAD, why: 'Plugin database の項目を押していない' };

    const openedNote = !db.opened ? `開けなかった（${cut(error)}）` : opened ? '開けた' : `開けたことを確認できなかった（${cut(error)}）`;
    notes.push(`Plugin database を開く（picker の Plugin database 項目）: ${openedNote}。開く前の engine log の位置 ${from}、項目を押した後の新しい行 ${read.lines.length} 行（取りこぼし ${read.lost}）`);
    notes.push(`Browser 側の確認（列挙には依らない）: 開く前の Browser の表示 ${yesNo(before.shown)}、項目を押した後の picker の残り ${db.opened ? `${pickers} 件` : '項目を押していない'}、Browser（TSampleListForm）の表示 ${db.opened ? yesNo(after.shown) : '項目を押していない'}、Browser の画素が項目の前後で変わった ${db.opened ? yesNo(changed) : '項目を押していない'}`);
    if (before.shown) notes.push('開く前から Browser が表示されていたため、Browser の表示そのものは開けたことの証拠にならない。判定は picker が閉じたことと、Browser の画素が変わったことに頼る');
    if (db.opened && listings.length === 0) notes.push('Installed 配下の列挙の行（enum-dir）が、項目を押した後の新しい行に無い');
    for (const l of listings) notes.push(listingNote(l));
    if (missing.length > 0) notes.push(missingNote(missing));
    notes.push(`(1) Installed\\Generators に VST3 が出るか: ${yesNo(chain.vst3InGenerators)}`);
    notes.push(`(2) Installed\\Generators\\VST3 に Vital.nfo と Vital.fst が出るか: Vital.nfo ${yesNo(chain.vitalNfo)}、Vital.fst ${yesNo(chain.vitalFst)}`);
    notes.push(`(3) 止まっている段: ${chain.stage}（${chain.why}）`);
    notes.push(`ok ${opened}: Plugin database を開けたか（picker の項目を押し、picker が閉じ、Browser の画素が項目の前後で変わった）。列挙の有無と Vital の有無は ok の条件にしない`);

    const results = {
      opened,
      error: opened ? null : cut(error),
      from,
      newLines: read.lines.length,
      lost: read.lost,
      browser: { before: before.shown, pickersLeft: pickers, shown: after?.shown ?? null, pictureChanged: changed },
      listings: listings.map((l) => ({ path: l.path, count: l.count, entries: l.entries, names: l.names === null ? null : l.names.slice(0, LIST_MAX) })),
      missing: missing.slice(0, MISSING_MAX),
      chain,
    };
    return { ok: opened, engineState, notes, results };
  },
});
